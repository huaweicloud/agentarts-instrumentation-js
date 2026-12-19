// 指标聚合模块单元测试：桶边界与 le 格式、周期增量与重置、空闲补 0、基数上限、error_type 映射。
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  DEFAULT_MAX_LABEL_VALUE_BYTES,
  DEFAULT_MAX_SERIES_PER_WINDOW,
  CallMetricsAggregator,
  CardinalityLimiter,
  mergeSnapshots,
  millisToHrTime,
  truncateUtf8
} from "../metrics/aggregator.js"
import { classifyErrorType, ERROR_CODE_MAPPING } from "../metrics/error-type.js"
import {
  CALL_DURATION_BUCKET_BOUNDARIES,
  ERROR_TYPES,
  TTFT_BUCKET_BOUNDARIES,
  bucketIndex,
  formatLe
} from "../metrics/types.js"
import type { CallMetricEvent } from "../metrics/types.js"

const base = (overrides: Partial<CallMetricEvent>): CallMetricEvent => ({
  spanKind: "LLM",
  modelName: "m1",
  conversationId: "c1",
  userId: "u1",
  durationSeconds: 0.5,
  ...overrides
})

function kinds(snapshot: ReturnType<CallMetricsAggregator["takeWindow"]>) {
  return snapshot.series.map((s) => s.spanKind).sort()
}

test("桶边界：调用耗时 14 个上界、TTFT 16 个上界，均严格递增", () => {
  assert.equal(CALL_DURATION_BUCKET_BOUNDARIES.length, 14)
  assert.equal(TTFT_BUCKET_BOUNDARIES.length, 16)
  assert.equal(CALL_DURATION_BUCKET_BOUNDARIES[0], 0.01)
  assert.equal(CALL_DURATION_BUCKET_BOUNDARIES[13], 81.92)
  assert.equal(TTFT_BUCKET_BOUNDARIES[0], 0.001)
  assert.equal(TTFT_BUCKET_BOUNDARIES[15], 10)
  for (const boundaries of [CALL_DURATION_BUCKET_BOUNDARIES, TTFT_BUCKET_BOUNDARIES]) {
    for (let i = 1; i < boundaries.length; i++) {
      assert.ok(boundaries[i] > boundaries[i - 1], "上界必须严格递增")
    }
  }
})

test("formatLe：le 字符串用 String(number)，不补零不补小数", () => {
  assert.equal(formatLe(0.01), "0.01")
  assert.equal(formatLe(1), "1")
  assert.equal(formatLe(2.5), "2.5")
  assert.equal(formatLe(0.001), "0.001")
  assert.equal(formatLe(10), "10")
})

test("bucketIndex：落在第一个上界 >= 观测值的桶，超出全部上界则为 +Inf 桶", () => {
  assert.equal(bucketIndex(CALL_DURATION_BUCKET_BOUNDARIES, 0.005), 0)
  assert.equal(bucketIndex(CALL_DURATION_BUCKET_BOUNDARIES, 0.01), 0, "等于上界归入该桶")
  assert.equal(bucketIndex(CALL_DURATION_BUCKET_BOUNDARIES, 0.011), 1)
  assert.equal(bucketIndex(CALL_DURATION_BUCKET_BOUNDARIES, 81.92), 13)
  assert.equal(bucketIndex(CALL_DURATION_BUCKET_BOUNDARIES, 81.93), 14, "+Inf")
})

test("累加器：同一周期内按 Label 集合累加，取走后下一周期从零开始", () => {
  const aggregator = new CallMetricsAggregator(
    { maxConversationCardinality: 10, maxUserCardinality: 10 },
    millisToHrTime(0)
  )
  aggregator.record(base({}))
  aggregator.record(base({ durationSeconds: 1 }))
  aggregator.record(base({ errorType: "rate_limit", durationSeconds: 2 }))
  aggregator.record(base({ spanKind: "TOOL", modelName: undefined, durationSeconds: 3 }))

  const first = aggregator.takeWindow(millisToHrTime(60_000))
  assert.deepEqual(kinds(first), ["LLM", "TOOL"])
  const llm = first.series.find((s) => s.spanKind === "LLM")!
  assert.equal(llm.count, 3)
  assert.equal(llm.durationSum, 3.5)
  assert.deepEqual([...llm.errors.entries()], [["rate_limit", 1]])
  assert.deepEqual(first.startTime, [0, 0], "窗口起点为聚合器创建时刻")
  assert.deepEqual(first.endTime, [60, 0], "窗口终点为采集时刻")

  const second = aggregator.takeWindow(millisToHrTime(120_000))
  assert.equal(second.series.length, 0, "事件只计入一个周期，下一周期没有活动序列")
  assert.deepEqual(second.startTime, [60, 0], "下一窗口从本次采集时刻开始")
})

test("累加器：空闲周期对基础 Label 集合补 0，用于区分无数据与调用量为零", () => {
  const aggregator = new CallMetricsAggregator()
  const idle = aggregator.takeWindow()
  assert.equal(idle.series.length, 0)
  const registered = idle.baseLabelSets.map((b) => `${b.spanKind}/${b.modelName}`).sort()
  assert.deepEqual(registered, ["AGENT/", "STEP/", "TOOL/"], "启动即登记 DSH 可产出的无模型维度类型")
})

test("累加器：LLM 按模型登记基础 Label 集合，其余类型不登记模型", () => {
  const aggregator = new CallMetricsAggregator()
  aggregator.record(base({}))
  aggregator.record(base({ modelName: "m2" }))
  aggregator.record(base({ spanKind: "TOOL", modelName: "ignored" }))
  const registered = aggregator.takeWindow().baseLabelSets.map((b) => `${b.spanKind}/${b.modelName}`).sort()
  assert.deepEqual(registered, ["AGENT/", "LLM/m1", "LLM/m2", "STEP/", "TOOL/"])
})

test("累加器：耗时桶随 le 单调累计，+Inf 桶等于调用数", () => {
  const aggregator = new CallMetricsAggregator()
  aggregator.record(base({ durationSeconds: 0.005 }))
  aggregator.record(base({ durationSeconds: 0.03 }))
  aggregator.record(base({ durationSeconds: 100 }))
  const llm = aggregator.takeWindow().series[0]
  assert.equal(llm.durationBuckets.length, CALL_DURATION_BUCKET_BOUNDARIES.length + 1)
  assert.deepEqual(llm.durationBuckets, [1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3])
  for (let i = 1; i < llm.durationBuckets.length; i++) {
    assert.ok(llm.durationBuckets[i] >= llm.durationBuckets[i - 1], "桶值必须单调不减")
  }
  assert.equal(llm.durationBuckets[llm.durationBuckets.length - 1], llm.count, "+Inf 桶等于调用数")
})

test("累加器：TTFT 只对 AGENT / LLM 统计，桶与总和使用 TTFT 专用边界", () => {
  const aggregator = new CallMetricsAggregator()
  aggregator.record(base({ ttftSeconds: 0.004 }))
  aggregator.record(base({ ttftSeconds: 0.02 }))
  aggregator.record(base({ spanKind: "AGENT", modelName: undefined, ttftSeconds: 0.5 }))
  aggregator.record(base({ spanKind: "TOOL", modelName: undefined, ttftSeconds: 9 }))
  const snapshot = aggregator.takeWindow()
  const llm = snapshot.series.find((s) => s.spanKind === "LLM")!
  assert.equal(llm.ttftCount, 2)
  assert.equal(llm.ttftSum, 0.024)
  assert.equal(llm.ttftBuckets.length, TTFT_BUCKET_BOUNDARIES.length + 1)
  assert.deepEqual(llm.ttftBuckets.slice(0, 5), [0, 1, 1, 2, 2], "0.004 落入 le=0.005，0.02 落入 le=0.02")
  const agent = snapshot.series.find((s) => s.spanKind === "AGENT")!
  assert.equal(agent.ttftCount, 1)
  const tool = snapshot.series.find((s) => s.spanKind === "TOOL")!
  assert.equal(tool.ttftCount, 0, "TOOL 不统计 TTFT")
})

test("累加器：Token 用量只对 LLM 累计", () => {
  const aggregator = new CallMetricsAggregator()
  aggregator.record(base({ inputTokens: 10, outputTokens: 5 }))
  aggregator.record(base({ spanKind: "TOOL", modelName: undefined, inputTokens: 99, outputTokens: 99 }))
  const snapshot = aggregator.takeWindow()
  assert.equal(snapshot.series.find((s) => s.spanKind === "LLM")!.inputTokens, 10)
  assert.equal(snapshot.series.find((s) => s.spanKind === "LLM")!.outputTokens, 5)
  assert.equal(snapshot.series.find((s) => s.spanKind === "TOOL")!.inputTokens, 0)
})

test("累加器：非有限或负数按 0 处理，不产生 NaN", () => {
  const aggregator = new CallMetricsAggregator()
  aggregator.record(base({ durationSeconds: Number.NaN, ttftSeconds: -1, inputTokens: Number.POSITIVE_INFINITY }))
  const llm = aggregator.takeWindow().series[0]
  assert.equal(llm.count, 1)
  assert.equal(llm.durationSum, 0)
  assert.ok(Number.isFinite(llm.durationBuckets[0]))
  assert.equal(llm.ttftCount, 1)
  assert.equal(llm.ttftSum, 0)
  assert.equal(llm.inputTokens, 0)
})

test("累加器：非有限的 TTFT 不计入观测，避免把平均 TTFT 拉向 0", () => {
  const aggregator = new CallMetricsAggregator()
  aggregator.record(base({ ttftSeconds: Number.NaN }))
  aggregator.record(base({ ttftSeconds: Number.POSITIVE_INFINITY }))
  aggregator.record(base({ ttftSeconds: 0.5 }))
  const llm = aggregator.takeWindow().series[0]
  assert.equal(llm.count, 3, "调用本身仍然计数")
  assert.equal(llm.ttftCount, 1, "只有有效的 TTFT 才计为一次观测")
  assert.equal(llm.ttftSum, 0.5)
  assert.equal(llm.ttftBuckets[TTFT_BUCKET_BOUNDARIES.length], 1, "+Inf 桶等于有效观测数")
})

test("基数上限：conversation_id 超限后归并为 other", () => {
  const aggregator = new CallMetricsAggregator({ maxConversationCardinality: 2, maxUserCardinality: 10 })
  aggregator.record(base({ conversationId: "c1" }))
  aggregator.record(base({ conversationId: "c2" }))
  aggregator.record(base({ conversationId: "c3" }))
  aggregator.record(base({ conversationId: "c4" }))
  const conversations = aggregator.takeWindow().series.map((s) => s.conversationId).sort()
  assert.deepEqual(conversations, ["c1", "c2", "other"])
})

test("基数上限：容量满后新取值归并 other；长期未使用的旧取值在窗口切换时被淘汰", () => {
  const limiter = new CardinalityLimiter(2)
  assert.equal(limiter.resolve("c1", 0), "c1")
  assert.equal(limiter.resolve("c2", 0), "c2")
  assert.equal(limiter.resolve("c3", 0), "other", "容量已满：新取值归并")
  assert.equal(limiter.resolve("c1", 1), "c1")
  assert.equal(limiter.resolve("c3", 1), "other", "未淘汰前仍归并，同一周期内取值一致")
  limiter.sweep(1, 0) // c2 自窗口 0 后未再使用 → 淘汰
  assert.equal(limiter.size, 1)
  assert.equal(limiter.resolve("c3", 2), "c3", "让出位置后新取值可登记")
  assert.equal(limiter.resolve("c2", 2), "other", "c2 已被淘汰，需等待空位")
  assert.equal(limiter.resolve(""), "", "空串是空闲心跳的约定取值，不参与归并")
  assert.equal(limiter.overflowed, 3, "c3 两次 + 被淘汰后的 c2 一次")
})

test("基数上限：user_id 同样受限；上限为 0 表示不限制", () => {
  const aggregator = new CallMetricsAggregator({ maxConversationCardinality: 0, maxUserCardinality: 1 })
  for (let i = 0; i < 5; i++) aggregator.record(base({ conversationId: `c${i}` }))
  aggregator.record(base({ userId: "u2" }))
  const snapshot = aggregator.takeWindow()
  assert.equal(snapshot.series.filter((s) => s.userId === "u1").length, 5, "conversation_id 不限制")
  assert.equal(snapshot.series.find((s) => s.userId === "other")!.userId, "other")
})

test("基数上限：旧会话连续多个周期不活跃后被淘汰，新会话可重新登记真实 ID", () => {
  const aggregator = new CallMetricsAggregator({ maxConversationCardinality: 1 })
  aggregator.record(base({ conversationId: "c1" }))
  aggregator.record(base({ conversationId: "c2" }))
  assert.deepEqual(aggregator.takeWindow().series.map((s) => s.conversationId).sort(), ["c1", "other"])
  for (let i = 0; i < 6; i++) aggregator.takeWindow()
  aggregator.record(base({ conversationId: "c2" }))
  assert.deepEqual(aggregator.takeWindow().series.map((s) => s.conversationId), ["c2"])
})

test("error_type：DSH LLM_FAILURE_CODES 全量码都有明确分类，且取值都在受控枚举内", () => {
  // 来源：@deepseek-ai/dsh-llm/src/error.ts（LLM_FAILURE_CODES）
  const dshCodes = [
    "ABORTED", "ABORTED_BEFORE_DISPATCH", "ACCOUNT_QUOTA", "ACCOUNT_SIGN_IN_REQUIRED",
    "ACCOUNT_TOKEN_INVALID", "AUTH", "CLIENT_UPGRADE_REQUIRED", "CONTENT_REFUSED",
    "CONTEXT_WINDOW_EXCEEDED", "DISCOVERY_FAILED",
    "DISCOVERY_UNSUPPORTED", "DUPLICATE_ADAPTER", "DUPLICATE_DIRECTORY", "DUPLICATE_DISCOVERY",
    "EMPTY_RESPONSE", "FILES_API", "IMAGE_OFFLOAD_REQUIRED", "INVALID_ADAPTER", "INVALID_CATALOG",
    "INVALID_CONFIG", "INVALID_CREDENTIAL", "INVALID_DIRECTORY", "INVALID_DISCOVERY",
    "INVALID_MODEL_CONTEXT", "INVALID_MODEL_INFO", "INVALID_MODEL_MAX_TOKENS", "INVALID_MODEL_REASONING",
    "INVALID_PREPARED_CALL", "INVALID_REPLAY_STATE", "INVALID_REQUEST", "INVALID_RESPONSE",
    "INVALID_TOOL_ARGUMENTS", "MALFORMED_RESPONSE", "MISSING_CREDENTIAL", "MODEL_SWITCH_COMPACTION_FAILED",
    "MODEL_UNSUPPORTED", "NO_ADAPTER", "NO_CREDENTIAL_STORE", "NO_DISCOVERY", "PI_AI_ERROR", "QUOTA",
    "RATE_LIMIT", "REGISTRATION_DISPOSED", "REQUEST_EXTENSION", "REQUEST_HEADERS", "SERVER",
    "STREAM_CLOSED", "TIMEOUT", "TRANSPORT", "UNKNOWN", "UNKNOWN_MODEL", "UNSTORABLE_PROVIDER_ID",
    "UNSUPPORTED_CONTENT", "UNSUPPORTED_OPTION", "UNSUPPORTED_REASONING_EFFORT"
  ]
  for (const code of dshCodes) {
    const type = classifyErrorType("LLM", code)
    if (code === "ABORTED" || code === "ABORTED_BEFORE_DISPATCH") {
      assert.equal(type, undefined, "用户取消不计入错误")
      continue
    }
    assert.ok(type !== undefined, `${code} 应有分类`)
    assert.ok((ERROR_TYPES as readonly string[]).includes(type!), `${code} 的分类 ${type} 不在枚举内`)
  }
  for (const [code, type] of Object.entries(ERROR_CODE_MAPPING)) {
    assert.ok((ERROR_TYPES as readonly string[]).includes(type), `${code} 的分类 ${type} 不在枚举内`)
  }
})

test("error_type：代表性映射符合规范建议", () => {
  const cases: Array<[string, string, string]> = [
    ["TIMEOUT", "LLM", "timeout"],
    ["RATE_LIMIT", "LLM", "rate_limit"],
    ["QUOTA", "LLM", "rate_limit"],
    ["ACCOUNT_QUOTA", "LLM", "rate_limit"],
    ["CONTENT_REFUSED", "LLM", "content_blocked"],
    ["INVALID_REQUEST", "LLM", "invalid_request"],
    ["CONTEXT_WINDOW_EXCEEDED", "LLM", "invalid_request"],
    ["UNKNOWN_MODEL", "LLM", "invalid_request"],
    ["AUTH", "LLM", "invalid_request"],
    ["INVALID_CREDENTIAL", "LLM", "invalid_request"],
    ["MISSING_CREDENTIAL", "LLM", "invalid_request"],
    ["SERVER", "LLM", "model_error"],
    ["EMPTY_RESPONSE", "LLM", "model_error"],
    ["MALFORMED_RESPONSE", "LLM", "model_error"],
    ["INVALID_TOOL_ARGUMENTS", "LLM", "model_error"],
    ["STREAM_CLOSED", "LLM", "model_error"],
    ["NO_ADAPTER", "LLM", "internal_error"],
    ["INVALID_CONFIG", "LLM", "internal_error"],
    ["PI_AI_ERROR", "LLM", "internal_error"],
    ["TRANSPORT", "LLM", "internal_error"],
    ["UNKNOWN", "LLM", "internal_error"]
  ]
  for (const [code, kind, expected] of cases) {
    assert.equal(classifyErrorType(kind as never, code), expected, `${code} 应归为 ${expected}`)
  }
})

test("error_type：HTTP_<status> 兜底分类", () => {
  assert.equal(classifyErrorType("LLM", "HTTP_408"), "timeout")
  assert.equal(classifyErrorType("LLM", "HTTP_504"), "timeout")
  assert.equal(classifyErrorType("LLM", "HTTP_429"), "rate_limit")
  assert.equal(classifyErrorType("LLM", "HTTP_400"), "invalid_request")
  assert.equal(classifyErrorType("LLM", "HTTP_404"), "invalid_request")
  assert.equal(classifyErrorType("LLM", "HTTP_500"), "model_error")
  assert.equal(classifyErrorType("LLM", "HTTP_503"), "model_error")
  assert.equal(classifyErrorType("LLM", "HTTP_302"), "unknown")
})

test("error_type：工具与记忆失败按调用类型归类，未识别码与缺失码兜底为 unknown", () => {
  assert.equal(classifyErrorType("TOOL", "E_FAIL"), "tool_error")
  assert.equal(classifyErrorType("TOOL", "RATE_LIMIT"), "tool_error", "工具失败一律 tool_error")
  assert.equal(classifyErrorType("MEMORY", "ANYTHING"), "memory_error")
  assert.equal(classifyErrorType("LLM", "SOME_NEW_CODE"), "unknown")
  assert.equal(classifyErrorType("LLM", undefined), "unknown")
  assert.equal(classifyErrorType("LLM", ""), "unknown")
  assert.equal(classifyErrorType("LLM", "TIMEOUT"), "timeout", "大小写与空白不敏感")
  assert.equal(classifyErrorType("TOOL", "ABORTED"), undefined, "用户取消的工具调用不计入错误")
  assert.equal(
    classifyErrorType("TOOL", "INTERRUPTED"),
    "internal_error",
    "被 harness 强制结束的工具调用不是工具自身失败，与同场景的 LLM 保持一致"
  )
  assert.equal(classifyErrorType("TOOL", "PLUGIN_UNLOADED"), "internal_error")
  assert.equal(classifyErrorType("MEMORY", "INTERRUPTED"), "internal_error", "harness 中断码不区分调用类型")
  assert.equal(classifyErrorType("LLM", "ABORTED_BEFORE_DISPATCH"), undefined, "请求发出前被取消同样不计入错误")
  assert.equal(classifyErrorType("AGENT", "ABORTED_BEFORE_DISPATCH"), undefined, "turn 级的提前取消同样不计入错误")
})

test("truncateUtf8：按 UTF-8 字节截断，结果不超过上限且不截断多字节字符", () => {
  const bytes = (text: string) => Buffer.byteLength(text, "utf8")
  assert.equal(truncateUtf8("abcdef", 0), "abcdef", "<= 0 表示不限制")
  assert.equal(truncateUtf8("", 10), "")
  assert.equal(truncateUtf8("abcdef", 6), "abcdef", "恰好放得下时原样返回")
  assert.equal(truncateUtf8("abcdef", 5), "ab…", "为省略号预留 3 字节")
  assert.equal(bytes(truncateUtf8("abcdef", 5)), 5)
  assert.equal(truncateUtf8("中文", 6), "中文")
  assert.equal(truncateUtf8("中文字", 7), "中…")
  assert.equal(bytes(truncateUtf8("中文字", 7)), 6)
  assert.equal(truncateUtf8("😀😀", 4), "…", "放不下一个完整字符时只剩省略号")
  const long = "a".repeat(500)
  assert.equal(bytes(truncateUtf8(long, DEFAULT_MAX_LABEL_VALUE_BYTES)), DEFAULT_MAX_LABEL_VALUE_BYTES)
  assert.ok(truncateUtf8(long, DEFAULT_MAX_LABEL_VALUE_BYTES).endsWith("…"))
})

test("Label 字节上限：超长的 conversation_id / user_id / model_name 被截断并计数，正常长度不受影响", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  const longId = "c".repeat(300)
  aggregator.record(base({ conversationId: longId, userId: "u".repeat(300), modelName: "m".repeat(300) }))
  aggregator.record(base({ conversationId: "c-normal" }))
  const snapshot = aggregator.takeWindow(millisToHrTime(1_000))
  const truncated = snapshot.series.find((s) => s.conversationId !== "c-normal")!
  assert.equal(Buffer.byteLength(truncated.conversationId, "utf8"), DEFAULT_MAX_LABEL_VALUE_BYTES)
  assert.ok(truncated.conversationId.endsWith("…"))
  assert.equal(Buffer.byteLength(truncated.userId, "utf8"), DEFAULT_MAX_LABEL_VALUE_BYTES)
  assert.equal(Buffer.byteLength(truncated.modelName, "utf8"), DEFAULT_MAX_LABEL_VALUE_BYTES)
  const normal = snapshot.series.find((s) => s.conversationId === "c-normal")!
  assert.equal(normal.conversationId, "c-normal")
  assert.equal(normal.modelName, "m1", "默认 128 字节上限不影响正常的模型名")
  assert.deepEqual(aggregator.stats, { foldedOther: 0, seriesCapFolded: 0, labelsTruncated: 3 })
  // 上限可配置；0 表示不限制
  const unlimited = new CallMetricsAggregator({ maxLabelValueBytes: 0 }, millisToHrTime(0))
  unlimited.record(base({ conversationId: longId }))
  assert.equal(unlimited.takeWindow(millisToHrTime(1_000)).series[0].conversationId, longId)
  assert.equal(unlimited.stats.labelsTruncated, 0)
})

test("单窗口序列总数上限：超限的新序列折叠到 other/other，窗口内序列数有界", () => {
  const aggregator = new CallMetricsAggregator({ maxSeriesPerWindow: 2 }, millisToHrTime(0))
  for (const conversationId of ["c1", "c2", "c3", "c4"]) aggregator.record(base({ conversationId }))
  const snapshot = aggregator.takeWindow(millisToHrTime(1_000))
  assert.equal(snapshot.series.length, 3, "两条真实序列 + 一条折叠序列")
  assert.deepEqual(snapshot.series.map((s) => s.conversationId).sort(), ["c1", "c2", "other"])
  const folded = snapshot.series.find((s) => s.conversationId === "other")!
  assert.equal(folded.userId, "other")
  assert.equal(folded.count, 2, "c3 与 c4 都计入折叠序列")
  assert.equal(aggregator.stats.seriesCapFolded, 2)
  // 新窗口重新计数
  aggregator.record(base({ conversationId: "c5" }))
  assert.equal(aggregator.takeWindow(millisToHrTime(2_000)).series[0].conversationId, "c5")
  // 默认上限与 0（不限制）
  assert.equal(DEFAULT_MAX_SERIES_PER_WINDOW, 2000)
  const unlimited = new CallMetricsAggregator({ maxSeriesPerWindow: 0 }, millisToHrTime(0))
  for (let i = 0; i < 5; i++) unlimited.record(base({ conversationId: `c${i}` }))
  assert.equal(unlimited.takeWindow(millisToHrTime(1_000)).series.length, 5)
})

test("mergeSnapshots：身份相同的序列累加，时间范围与基础 Label 集合取并集，不修改入参", () => {
  const first = new CallMetricsAggregator({}, millisToHrTime(0))
  first.record(base({ durationSeconds: 1 }))
  first.record(base({ errorType: "timeout" }))
  first.record(base({ spanKind: "TOOL", modelName: undefined, conversationId: "tool-conv" }))
  const a = first.takeWindow(millisToHrTime(60_000))
  const second = new CallMetricsAggregator({}, millisToHrTime(60_000))
  second.record(base({ durationSeconds: 3, errorType: "rate_limit" }))
  second.record(base({ spanKind: "LLM", modelName: "m2", conversationId: "c2" }))
  const b = second.takeWindow(millisToHrTime(120_000))
  const beforeA = JSON.stringify(a, (_key, value) => (value instanceof Map ? [...value.entries()] : value))
  const beforeB = JSON.stringify(b, (_key, value) => (value instanceof Map ? [...value.entries()] : value))

  const merged = mergeSnapshots(a, b)
  assert.deepEqual(merged.startTime, millisToHrTime(0))
  assert.deepEqual(merged.endTime, millisToHrTime(120_000))
  assert.equal(merged.series.length, 3)
  const shared = merged.series.find((s) => s.spanKind === "LLM" && s.conversationId === "c1")!
  assert.equal(shared.count, 3)
  assert.equal(shared.durationSum, 4.5, "1 + 0.5 + 3")
  assert.equal(shared.errors.get("timeout"), 1)
  assert.equal(shared.errors.get("rate_limit"), 1)
  assert.equal(shared.durationBuckets[shared.durationBuckets.length - 1], 3, "+Inf 桶等于合并后的调用数")
  assert.equal(shared.durationBuckets[6], 1, "只有 0.5s 落在 <= 0.64 的桶里")
  assert.equal(shared.durationBuckets[7], 2, "0.5s 与 1s 落在 <= 1.28 的桶里")
  assert.equal(shared.durationBuckets[9], 3, "三个观测值都落在 <= 5.12 的桶里")
  assert.equal(shared.inputTokens, 0)
  // 合并顺序不影响结果
  const reversed = mergeSnapshots(b, a)
  assert.equal(reversed.series.length, merged.series.length)
  assert.equal(
    reversed.series.find((s) => s.spanKind === "LLM" && s.conversationId === "c1")!.durationSum,
    shared.durationSum
  )
  // 入参未被修改
  assert.equal(
    JSON.stringify(a, (_key, value) => (value instanceof Map ? [...value.entries()] : value)),
    beforeA
  )
  assert.equal(
    JSON.stringify(b, (_key, value) => (value instanceof Map ? [...value.entries()] : value)),
    beforeB
  )
  assert.equal(a.series[0].count, 2, "原快照的序列保持原值")
})
