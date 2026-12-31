// 指标产出与导出链路测试：Label 投影、空闲补 0、MeterProvider + reader.collect 端到端导出、
// OTLP protobuf 序列化冒烟，以及指标导出的数据点分批。
import { test } from "node:test"
import assert from "node:assert/strict"
import { ValueType } from "@opentelemetry/api"
import {
  AggregationTemporality,
  DataPointType,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader
} from "@opentelemetry/sdk-metrics"
import type { DataPoint, MetricData, ResourceMetrics } from "@opentelemetry/sdk-metrics"
import { resourceFromAttributes } from "@opentelemetry/resources"
import { CallMetricsAggregator, millisToHrTime } from "../metrics/aggregator.js"
import { GenaiMetricProducer, MAX_PENDING_WINDOWS, buildWindowMetrics } from "../metrics/producer.js"
import {
  CALL_DURATION_BUCKET_BOUNDARIES,
  LABELS,
  METRIC_NAMES,
  TTFT_BUCKET_BOUNDARIES,
  USAGE_TYPES,
  formatLe
} from "../metrics/types.js"
import type { CallMetricEvent, CommonLabels, UsageType } from "../metrics/types.js"
import { countDataPoints, splitResourceMetricsByDataPoints } from "../otel-reporter.js"

const common: CommonLabels = {
  resource_id: "r1",
  resource_type: "agent",
  agentarts_agent_project_id: "ap1",
  probe_version: "1.0.2"
}

const llmEvent = (overrides: Partial<CallMetricEvent> = {}): CallMetricEvent => ({
  spanKind: "LLM",
  modelName: "deepseek-v4",
  conversationId: "conv-1",
  userId: "u1",
  durationSeconds: 0.03,
  ttftSeconds: 0.02,
  inputTokens: 10,
  outputTokens: 5,
  ...overrides
})

function points(metrics: MetricData[], name: string, attrs: Record<string, unknown>): DataPoint<number>[] {
  const metric = metrics.find((m) => m.descriptor.name === name)
  if (!metric) return []
  return (metric.dataPoints as DataPoint<number>[]).filter((dp) =>
    Object.entries(attrs).every(([key, value]) => dp.attributes[key] === value)
  )
}

function value(metrics: MetricData[], name: string, attrs: Record<string, unknown>) {
  const found = points(metrics, name, attrs)
  assert.equal(found.length, 1, `${name} 应恰好有一个数据点匹配 ${JSON.stringify(attrs)}，实际 ${found.length}`)
  return found[0].value
}

const CALL_METRIC_NAMES = [
  METRIC_NAMES.callCount,
  METRIC_NAMES.callErrors,
  METRIC_NAMES.durationSum,
  METRIC_NAMES.durationBucket,
  METRIC_NAMES.ttftSum,
  METRIC_NAMES.ttftBucket,
  METRIC_NAMES.tokenUsage
]

test("buildWindowMetrics：活动序列产出 7 个调用指标，Label 为 Span 属性的去点号投影", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  aggregator.record(llmEvent({ errorType: "rate_limit" }))
  const metrics = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "heartbeat-user")
  assert.deepEqual(
    metrics.map((m) => m.descriptor.name).sort(),
    [...CALL_METRIC_NAMES].sort()
  )
  for (const metric of metrics) {
    assert.equal(metric.descriptor.unit, "", "unit 必须留空，否则 AOM 会追加后缀")
    assert.equal(metric.dataPointType, DataPointType.GAUGE, "周期增量指标是 Gauge，不是累计 Counter")
  }
  const active = { conversation_id: "conv-1" }
  // 公共 6 个 Label + span_kind + model_name（LLM）
  const callPoint = points(metrics, METRIC_NAMES.callCount, active)[0]
  assert.deepEqual(callPoint.attributes, {
    [LABELS.resourceId]: "r1",
    [LABELS.resourceType]: "agent",
    [LABELS.userId]: "u1",
    [LABELS.conversationId]: "conv-1",
    [LABELS.agentProjectId]: "ap1",
    [LABELS.probeVersion]: "1.0.2",
    [LABELS.spanKind]: "LLM",
    [LABELS.modelName]: "deepseek-v4"
  })
  assert.equal(value(metrics, METRIC_NAMES.callCount, active), 1)
  assert.equal(value(metrics, METRIC_NAMES.callErrors, { ...active, error_type: "rate_limit" }), 1)
  assert.equal(value(metrics, METRIC_NAMES.durationSum, active), 0.03)
  assert.equal(value(metrics, METRIC_NAMES.ttftSum, active), 0.02)
  assert.equal(value(metrics, METRIC_NAMES.tokenUsage, { ...active, usage_type: "input" }), 10)
  assert.equal(value(metrics, METRIC_NAMES.tokenUsage, { ...active, usage_type: "output" }), 5)
  // 值类型：计数与桶为整数，耗时 / TTFT 总和为浮点
  assert.equal(points(metrics, METRIC_NAMES.callCount, active)[0].value, 1)
  assert.equal(
    metrics.find((m) => m.descriptor.name === METRIC_NAMES.callCount)!.descriptor.valueType,
    ValueType.INT
  )
  assert.equal(
    metrics.find((m) => m.descriptor.name === METRIC_NAMES.durationSum)!.descriptor.valueType,
    ValueType.DOUBLE
  )
})

test("buildWindowMetrics：任何数据点都不携带 agentarts_project_id（IAM 项目 ID 只走 gRPC projectid 头，不作为 Label 上报）", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  aggregator.record(llmEvent())
  aggregator.record(llmEvent({ spanKind: "TOOL", modelName: undefined, conversationId: "" }))
  const metrics = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "hb")
  let checked = 0
  for (const metric of metrics) {
    for (const dp of metric.dataPoints as DataPoint<number>[]) {
      assert.equal("agentarts_project_id" in dp.attributes, false, `${metric.descriptor.name} 不应携带 IAM 项目 ID Label`)
      checked += 1
    }
  }
  assert.ok(checked > 0, "应有数据点可供检查")
})

test("buildWindowMetrics：model_name 只在 LLM 调用的数据点上上报，AGENT / TOOL / STEP / MEMORY（含心跳）不携带该 Label", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  aggregator.record(llmEvent())
  for (const spanKind of ["AGENT", "TOOL", "STEP", "MEMORY"] as const) {
    aggregator.record(llmEvent({ spanKind, modelName: "ignored" }))
  }
  const metrics = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "hb")
  const seen = new Set<string>()
  for (const metric of metrics) {
    for (const dp of metric.dataPoints as DataPoint<number>[]) {
      const spanKind = String(dp.attributes[LABELS.spanKind])
      seen.add(spanKind)
      const isLlm = spanKind === "LLM"
      assert.equal(
        LABELS.modelName in dp.attributes,
        isLlm,
        `${metric.descriptor.name} span_kind=${spanKind}：${isLlm ? "LLM 必须带 model_name" : "非 LLM 不携带 model_name"}`
      )
      if (isLlm) assert.equal(dp.attributes[LABELS.modelName], "deepseek-v4")
    }
  }
  assert.deepEqual([...seen].sort(), ["AGENT", "LLM", "MEMORY", "STEP", "TOOL"], "覆盖全部调用类型（含心跳）")
})

test("buildWindowMetrics：专用 Label 只出现在对应指标上", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  aggregator.record(llmEvent({ errorType: "timeout" }))
  const metrics = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "hb")
  for (const metric of metrics) {
    for (const dp of metric.dataPoints as DataPoint<number>[]) {
      const attrs = dp.attributes
      if (metric.descriptor.name.endsWith("_bucket")) assert.ok(attrs[LABELS.le] !== undefined, "桶指标必须带 le")
      else assert.equal(LABELS.le in attrs, false, `${metric.descriptor.name} 不应带 le`)
      if (metric.descriptor.name === METRIC_NAMES.tokenUsage) {
        assert.ok(
          (USAGE_TYPES as readonly string[]).includes(String(attrs[LABELS.usageType])),
          `非法 usage_type：${attrs[LABELS.usageType]}`
        )
      } else {
        assert.equal(LABELS.usageType in attrs, false, `${metric.descriptor.name} 不应带 usage_type`)
      }
      if (metric.descriptor.name === METRIC_NAMES.callErrors) {
        assert.equal(typeof attrs[LABELS.errorType], "string")
      } else {
        assert.equal(LABELS.errorType in attrs, false, `${metric.descriptor.name} 不应带 error_type`)
      }
    }
  }
})

test("buildWindowMetrics：桶指标覆盖全部上界并包含 +Inf，桶值随 le 单调累计", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  aggregator.record(llmEvent({ durationSeconds: 0.03, ttftSeconds: 0.02 }))
  aggregator.record(llmEvent({ durationSeconds: 100, ttftSeconds: 3 }))
  const metrics = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "hb")
  const active = { conversation_id: "conv-1" }
  const durationLe = points(metrics, METRIC_NAMES.durationBucket, active).map((dp) => dp.attributes[LABELS.le])
  assert.deepEqual(durationLe, [...CALL_DURATION_BUCKET_BOUNDARIES.map(formatLe), "+Inf"])
  const ttftLe = points(metrics, METRIC_NAMES.ttftBucket, active).map((dp) => dp.attributes[LABELS.le])
  assert.deepEqual(ttftLe, [...TTFT_BUCKET_BOUNDARIES.map(formatLe), "+Inf"])
  assert.ok(ttftLe.includes("1") && ttftLe.includes("2.5") && ttftLe.includes("7.5"), "TTFT 使用专用桶")
  assert.equal(value(metrics, METRIC_NAMES.durationBucket, { ...active, le: "+Inf" }), 2, "+Inf 桶等于调用数")
  assert.equal(value(metrics, METRIC_NAMES.ttftBucket, { ...active, le: "+Inf" }), 2, "TTFT +Inf 桶等于观测到首 token 的调用数")
  assert.equal(value(metrics, METRIC_NAMES.ttftBucket, { ...active, le: "0.04" }), 1)
  assert.equal(value(metrics, METRIC_NAMES.ttftBucket, { ...active, le: "5" }), 2)
})

test("buildWindowMetrics：非 LLM 调用不上报 model_name，TOOL / STEP 不产出 TTFT 与 Token 指标", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  aggregator.record(llmEvent({ spanKind: "TOOL", modelName: "ignored", ttftSeconds: 1, inputTokens: 1 }))
  aggregator.record(llmEvent({ spanKind: "STEP", modelName: "ignored" }))
  const metrics = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "hb")
  const names = metrics.map((m) => m.descriptor.name)
  assert.equal(names.includes(METRIC_NAMES.tokenUsage), false, "没有 LLM / AGENT 调用就不产出 Token 指标")
  assert.equal(points(metrics, METRIC_NAMES.ttftSum, { span_kind: "TOOL" }).length, 0, "TOOL 无 TTFT（含心跳）")
  assert.equal(points(metrics, METRIC_NAMES.ttftSum, { span_kind: "STEP" }).length, 0, "STEP 无 TTFT（含心跳）")
  assert.equal(points(metrics, METRIC_NAMES.ttftSum, { span_kind: "AGENT" }).length, 0, "心跳不为 TTFT 补 0")
  assert.equal(value(metrics, METRIC_NAMES.callCount, { span_kind: "TOOL", conversation_id: "conv-1" }), 1)
  assert.equal(value(metrics, METRIC_NAMES.callCount, { span_kind: "STEP", conversation_id: "conv-1" }), 1)
  const tool = points(metrics, METRIC_NAMES.callCount, { span_kind: "TOOL", conversation_id: "conv-1" })[0]
  assert.equal(LABELS.modelName in tool.attributes, false, "非 LLM 调用不携带 model_name Label")
})

test("buildWindowMetrics：AGENT 不产出 Token 与 TTFT，只上报调用量、错误量与耗时", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  aggregator.record(
    llmEvent({ spanKind: "AGENT", modelName: "ignored", inputTokens: 34, outputTokens: 3, ttftSeconds: 0.5 })
  )
  const metrics = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "hb")
  const active = { span_kind: "AGENT", conversation_id: "conv-1" }
  assert.equal(points(metrics, METRIC_NAMES.tokenUsage, active).length, 0, "经确认 AGENT 不上报 Token（只对 LLM 上报）")
  assert.equal(points(metrics, METRIC_NAMES.ttftSum, active).length, 0, "AGENT 不产出 TTFT")
  assert.equal(points(metrics, METRIC_NAMES.ttftBucket, active).length, 0, "AGENT 不产出 TTFT 桶")
  assert.equal(value(metrics, METRIC_NAMES.callCount, active), 1)
  assert.equal(value(metrics, METRIC_NAMES.durationSum, active), 0.03)
  const callPoint = points(metrics, METRIC_NAMES.callCount, active)[0]
  assert.equal(LABELS.modelName in callPoint.attributes, false, "非 LLM 调用不携带 model_name Label")
})

test("Token 用量：cache_read / cache_creation 作为 input 中缓存部分的拆分上报，input 口径不变（仍含缓存 token）", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  // 两次调用：第一次用到缓存读取，第二次用到缓存写入
  aggregator.record(llmEvent({ inputTokens: 15, outputTokens: 5, cacheReadTokens: 3 }))
  aggregator.record(llmEvent({ inputTokens: 12, outputTokens: 7, cacheCreationTokens: 2 }))
  const metrics = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "hb")
  const active = { conversation_id: "conv-1" }
  assert.equal(value(metrics, METRIC_NAMES.tokenUsage, { ...active, usage_type: "input" }), 27, "input 仍与 span 的 gen_ai.usage.input_tokens 同口径，包含缓存读写 token")
  assert.equal(value(metrics, METRIC_NAMES.tokenUsage, { ...active, usage_type: "output" }), 12)
  assert.equal(value(metrics, METRIC_NAMES.tokenUsage, { ...active, usage_type: "cache_read" }), 3)
  assert.equal(value(metrics, METRIC_NAMES.tokenUsage, { ...active, usage_type: "cache_creation" }), 2)
  const usageTypes = points(metrics, METRIC_NAMES.tokenUsage, active).map((dp) => dp.attributes[LABELS.usageType])
  assert.deepEqual(usageTypes.sort(), ["cache_creation", "cache_read", "input", "output"], "本周期 4 类 usage_type 各一个数据点")
})

test("Token 用量：没有缓存用量的周期不产出 cache_read / cache_creation 数据点（不补 0）；非 LLM 即使事件带有缓存 token 也不产出", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  aggregator.record(llmEvent({ inputTokens: 10, outputTokens: 5 }))
  aggregator.record(llmEvent({ spanKind: "AGENT", modelName: undefined, inputTokens: 34, cacheReadTokens: 9, cacheCreationTokens: 9 }))
  const metrics = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "hb")
  const usageTypes = points(metrics, METRIC_NAMES.tokenUsage, { conversation_id: "conv-1" }).map((dp) => dp.attributes[LABELS.usageType])
  assert.deepEqual(usageTypes.sort(), ["input", "output"], "没有缓存用量时只有 input / output")
  assert.equal(value(metrics, METRIC_NAMES.tokenUsage, { conversation_id: "conv-1", usage_type: "input" }), 10)
})

test("buildWindowMetrics：心跳只上报一条值为 0 的 genai_call_count，不为错误数 / 耗时 / TTFT / Token 补 0", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  aggregator.record(llmEvent({})) // 登记 LLM/deepseek-v4
  const active = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "hb-user")
  assert.equal(points(active, METRIC_NAMES.callCount, { conversation_id: "" }).length, 5, "活动周期同样上报心跳序列（含 MEMORY）")
  // 活动周期里，心跳序列（conversation_id 为空）也只出现在 genai_call_count 上
  for (const metric of active) {
    if (metric.descriptor.name === METRIC_NAMES.callCount) continue
    assert.equal(
      points(active, metric.descriptor.name, { conversation_id: "" }).length,
      0,
      `活动周期的心跳序列不应出现在 ${metric.descriptor.name} 上`
    )
  }
  const idle = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(120_000)), common, "hb-user")
  assert.equal(points(idle, METRIC_NAMES.callCount, { conversation_id: "conv-1" }).length, 0, "无活动序列不再上报")
  for (const spanKind of ["AGENT", "TOOL", "STEP", "MEMORY", "LLM"]) {
    const attrs = { span_kind: spanKind, conversation_id: "" }
    assert.equal(value(idle, METRIC_NAMES.callCount, attrs), 0)
    const heartbeat = points(idle, METRIC_NAMES.callCount, attrs)[0]
    assert.equal(heartbeat.attributes[LABELS.userId], "hb-user", "心跳序列携带进程级用户标识")
    assert.equal(heartbeat.attributes[LABELS.agentProjectId], "ap1", "心跳序列同样携带智能体项目 ID")
  }
  assert.equal(
    LABELS.modelName in points(idle, METRIC_NAMES.callCount, { span_kind: "MEMORY", conversation_id: "" })[0].attributes,
    false,
    "MEMORY 心跳不携带 model_name"
  )
  // 空闲周期只有 genai_call_count：没有调用就没有失败次数、耗时、TTFT 与 Token，不补 0
  assert.deepEqual(
    idle.map((metric) => metric.descriptor.name),
    [METRIC_NAMES.callCount],
    "空闲周期只导出 genai_call_count 的心跳"
  )
  for (const name of [
    METRIC_NAMES.callErrors,
    METRIC_NAMES.durationSum,
    METRIC_NAMES.durationBucket,
    METRIC_NAMES.ttftSum,
    METRIC_NAMES.ttftBucket,
    METRIC_NAMES.tokenUsage
  ]) {
    assert.equal(points(idle, name, { conversation_id: "" }).length, 0, `心跳不为 ${name} 补 0`)
  }
})

test("buildWindowMetrics：活动序列与心跳的 Label 完全相同时只保留活动序列，不产生重复数据点", () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  // 会话 ID 为空、user_id 与心跳相同的真实调用
  aggregator.record(llmEvent({ spanKind: "TOOL", modelName: undefined, conversationId: "", userId: "hb-user" }))
  const metrics = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "hb-user")
  for (const metric of metrics) {
    const keys = (metric.dataPoints as DataPoint<number>[]).map((dp) => JSON.stringify(dp.attributes))
    assert.equal(new Set(keys).size, keys.length, `${metric.descriptor.name} 不应有属性重复的数据点`)
  }
  assert.equal(
    value(metrics, METRIC_NAMES.callCount, { span_kind: "TOOL", conversation_id: "" }),
    1,
    "保留活动序列的真实取值，而不是心跳的 0"
  )
  // 下一个周期没有活动时，该 Label 集合的心跳恢复上报
  const idle = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(120_000)), common, "hb-user")
  assert.equal(value(idle, METRIC_NAMES.callCount, { span_kind: "TOOL", conversation_id: "" }), 0)
})

test("GenaiMetricProducer：经 MeterProvider + reader.collect 导出，资源取 SDK 的 Resource，窗口不重复统计", async () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  const producer = new GenaiMetricProducer({ commonLabels: common, userId: "u1", aggregator })
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
  const reader = new PeriodicExportingMetricReader({
    exporter,
    exportIntervalMillis: 1e9,
    metricProducers: [producer]
  })
  const provider = new MeterProvider({
    resource: resourceFromAttributes({ "service.name": "AgentArts.r1.default" }),
    readers: [reader]
  })
  try {
    aggregator.record(llmEvent())
    const first = await reader.collect()
    assert.deepEqual(first.errors, [])
    const resourceMetrics = first.resourceMetrics
    assert.equal(resourceMetrics.resource.attributes["service.name"], "AgentArts.r1.default", "资源来自 MeterProvider")
    assert.equal(resourceMetrics.scopeMetrics.length, 1)
    assert.equal(resourceMetrics.scopeMetrics[0].scope.name, "agentarts-instrumentation-dsh")
    assert.equal(
      value(resourceMetrics.scopeMetrics[0].metrics, METRIC_NAMES.callCount, { conversation_id: "conv-1" }),
      1
    )
    // 经 exporter.export 走一遍真实导出路径
    await new Promise<void>((resolve, reject) =>
      exporter.export(resourceMetrics, (result) => (result.code === 0 ? resolve() : reject(result.error)))
    )
    assert.equal(exporter.getMetrics().length, 1)

    const second = await reader.collect()
    const metrics = second.resourceMetrics.scopeMetrics[0].metrics
    assert.equal(points(metrics, METRIC_NAMES.callCount, { conversation_id: "conv-1" }).length, 0, "窗口取走后不重复统计")
    assert.equal(value(metrics, METRIC_NAMES.callCount, { span_kind: "LLM", conversation_id: "" }), 0, "空闲周期补 0")
  } finally {
    await provider.shutdown()
  }
})

test("GenaiMetricProducer：不产出 CPU / 内存使用率等状态类指标（agent_*），也不产出探针自监控指标（agentarts_probe_*）", async () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  aggregator.record(llmEvent())
  const producer = new GenaiMetricProducer({ commonLabels: common, userId: "u1", aggregator })
  const names = (await producer.collect()).resourceMetrics.scopeMetrics[0].metrics.map((m) => m.descriptor.name)
  assert.equal(names.some((name) => name.startsWith("agent_")), false, "探针不再上报任何 agent_* 状态类指标")
  assert.equal(names.some((name) => name.startsWith("agentarts_probe_")), false, "探针自监控指标已下线，不再上报")
  // 本次调用没有失败，因此除错误数外的 6 个指标都应出现，且没有规范之外的指标
  const expected = Object.values(METRIC_NAMES).filter((name) => name !== METRIC_NAMES.callErrors)
  assert.deepEqual([...new Set(names)].sort(), [...expected].sort(), "只上报指标定义 2.1 的 genai_* 智能体观测指标")
})

test("METRIC_NAMES：已移除的状态指标（含 CPU / 内存使用率）与探针自监控指标不再上报", () => {
  const names: string[] = Object.values(METRIC_NAMES)
  for (const removed of [
    "agent_active_sessions",
    "agent_instances",
    "agent_network_io_bytes_interval",
    "knowledge_base_remaining_capacity_bytes",
    // 为与 openjiuwen 保持一致，CPU / 内存使用率也不再上报
    "agent_cpu_utilization_ratio",
    "agent_memory_utilization_ratio",
    // 指标定义 2.1 只包含 7 个 genai_* 指标，探针自监控指标随之不再上报
    "agentarts_probe_export_count",
    "agentarts_probe_export_failure_count"
  ]) {
    assert.equal(names.includes(removed), false, `${removed} 已不再上报`)
  }
})

test("OTLP 序列化冒烟：自定义 Gauge 数据点可被 protobuf 序列化器编码", async (t) => {
  let serializer: { serializeRequest(request: unknown): Uint8Array | undefined } | undefined
  try {
    const mod: any = await import("@opentelemetry/otlp-transformer")
    serializer = mod.ProtobufMetricsSerializer
  } catch {
    // 序列化器是 exporter 的传递依赖，不可用时跳过
  }
  if (!serializer) {
    t.skip("@opentelemetry/otlp-transformer 不可用")
    return
  }
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  aggregator.record(llmEvent({ errorType: "unknown" }))
  aggregator.record(llmEvent({ spanKind: "TOOL", modelName: undefined, conversationId: "" }))
  const metrics = buildWindowMetrics(aggregator.takeWindow(millisToHrTime(60_000)), common, "hb")
  const bytes = serializer.serializeRequest({
    resource: resourceFromAttributes({ "service.name": "AgentArts.r1.default" }),
    scopeMetrics: [{ scope: { name: "agentarts-instrumentation-dsh" }, metrics }]
  })
  assert.ok(bytes instanceof Uint8Array, `应返回 Uint8Array，实际 ${typeof bytes}`)
  assert.ok(bytes.length > 0)
})

function makeMetrics(count: number, name: string): ResourceMetrics {
  const dataPoints = Array.from({ length: count }, (_, i) => ({
    startTime: [0, 0] as [number, number],
    endTime: [1, 0] as [number, number],
    attributes: { idx: i },
    value: i
  }))
  return {
    resource: resourceFromAttributes({ "service.name": "x" }),
    scopeMetrics: [
      {
        scope: { name: "scope" },
        metrics: [
          {
            descriptor: { name, description: "", unit: "", valueType: ValueType.INT },
            aggregationTemporality: AggregationTemporality.CUMULATIVE,
            dataPointType: DataPointType.GAUGE,
            dataPoints
          }
        ]
      }
    ]
  }
}

test("countDataPoints / splitResourceMetricsByDataPoints：未超预算时原样返回", () => {
  const metrics = makeMetrics(10, "m")
  assert.equal(countDataPoints(metrics), 10)
  assert.deepEqual(splitResourceMetricsByDataPoints(metrics, 10), [metrics])
  assert.deepEqual(splitResourceMetricsByDataPoints(metrics, 0), [metrics], "0 表示不切分")
})

test("splitResourceMetricsByDataPoints：超过预算时按数据点切分，单指标可跨批", () => {
  const small = makeMetrics(3, "small")
  const big = makeMetrics(7, "big")
  const metrics: ResourceMetrics = {
    resource: small.resource,
    scopeMetrics: [
      { scope: { name: "scope" }, metrics: [small.scopeMetrics[0].metrics[0], big.scopeMetrics[0].metrics[0]] }
    ]
  }
  const chunks = splitResourceMetricsByDataPoints(metrics, 5)
  assert.equal(chunks.length, 2, "small(3) + big 的前 2 个点 | big 的其余 5 个点")
  const totals = chunks.map((chunk) => countDataPoints(chunk))
  assert.deepEqual(totals, [5, 5])
  assert.equal(totals.reduce((a, b) => a + b, 0), 10, "切分不丢点")
  for (const total of totals) assert.ok(total <= 5, `单批 ${total} 不应超过预算`)
  assert.deepEqual(
    chunks.flatMap((chunk) => chunk.scopeMetrics.flatMap((s) => s.metrics.flatMap((m) => m.dataPoints.map((dp) => dp.value)))),
    [0, 1, 2, 0, 1, 2, 3, 4, 5, 6],
    "顺序保持"
  )
  assert.equal(chunks[0].resource.attributes["service.name"], "x", "每批保留资源")
})

const scopeMetricsOf = (result: Awaited<ReturnType<GenaiMetricProducer["collect"]>>) =>
  result.resourceMetrics.scopeMetrics[0]?.metrics ?? []

/** 构造一个可识别的补发数据块：scope 名作为标记 */
const payloadOf = (tag: string, metrics: MetricData[]): ResourceMetrics => ({
  resource: resourceFromAttributes({}),
  scopeMetrics: [{ scope: { name: tag }, metrics }]
})
const tagsOf = (chunks: ResourceMetrics[]) => chunks.map((chunk) => chunk.scopeMetrics[0].scope.name)

test("导出失败保留：只保留未发送成功的数据块，补发时保留原始时间范围，不并入下一窗口", async () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  const producer = new GenaiMetricProducer({ commonLabels: common, userId: "u1", aggregator })

  aggregator.record(llmEvent())
  const first = scopeMetricsOf(await producer.collect())
  assert.equal(value(first, METRIC_NAMES.callCount, { conversation_id: "conv-1" }), 1)
  // 导出器报告整次失败：全部数据块交回，等待补发
  const failedWindow = producer.peekIssued()!
  producer.settleUnsent(failedWindow, [payloadOf("window-1", first)])
  assert.equal(producer.pendingWindowCount, 1)
  assert.equal(producer.droppedWindowCount, 0)

  // 下一个窗口只包含自己的增量，不与失败的窗口合并
  aggregator.record(llmEvent())
  aggregator.record(llmEvent())
  const second = scopeMetricsOf(await producer.collect())
  assert.equal(value(second, METRIC_NAMES.callCount, { conversation_id: "conv-1" }), 2, "新窗口只统计自己的 2 次")
  assert.equal(producer.pendingWindowCount, 1, "新窗口的采集不改变待补发队列")

  // 取出待补发的数据块：数值与时间范围都是失败当时的
  const resends = producer.takeResendChunks()
  assert.equal(resends.length, 1)
  assert.equal(producer.pendingWindowCount, 0)
  assert.equal(producer.resentWindowCount, 1)
  const resent = resends[0].scopeMetrics[0].metrics
  assert.equal(
    value(resent, METRIC_NAMES.callCount, { conversation_id: "conv-1" }),
    1,
    "补发的是失败窗口的 1 次，而不是合并后的 3 次"
  )
  const point = points(resent, METRIC_NAMES.callCount, { conversation_id: "conv-1" })[0]
  assert.deepEqual(point.startTime, failedWindow.startTime)
  assert.deepEqual(point.endTime, failedWindow.endTime)

  // 没有待补发数据时取到空数组；成功导出（没有未发送的数据）不保留任何数据
  assert.deepEqual(producer.takeResendChunks(), [])
  producer.settleUnsent(producer.peekIssued(), [])
  assert.equal(producer.pendingWindowCount, 0)
})

test("导出失败保留：分块导出部分成功时只补发未成功的块；补发中途失败时剩余的块放回队列", () => {
  const producer = new GenaiMetricProducer({
    commonLabels: common,
    userId: "u1",
    aggregator: new CallMetricsAggregator({}, millisToHrTime(0))
  })
  // 3 块中第 1 块已成功：导出器只交回后 2 块
  producer.settleUnsent(producer.peekIssued(), [payloadOf("chunk-2", []), payloadOf("chunk-3", [])])
  assert.equal(producer.pendingWindowCount, 1, "一次失败的导出记为一个单元")
  assert.deepEqual(tagsOf(producer.takeResendChunks()), ["chunk-2", "chunk-3"], "已成功的 chunk-1 不会被重复发送")

  // 补发到第 1 块就失败：剩余的块放回队列，顺序不变
  producer.settleUnsent(null, [payloadOf("chunk-a", []), payloadOf("chunk-b", []), payloadOf("chunk-c", [])])
  const taken = producer.takeResendChunks()
  producer.requeueUnsent(taken.slice(1))
  assert.equal(producer.pendingWindowCount, 1)
  assert.deepEqual(tagsOf(producer.takeResendChunks()), ["chunk-b", "chunk-c"])
  producer.requeueUnsent([])
  assert.equal(producer.pendingWindowCount, 0, "没有剩余的块时不产生待补发单元")
})

test("导出失败保留：连续失败的导出累积为待补发单元，超过上限后丢弃并计数", async () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  const producer = new GenaiMetricProducer({ commonLabels: common, userId: "u1", aggregator })
  for (let i = 0; i < MAX_PENDING_WINDOWS; i++) {
    aggregator.record(llmEvent())
    await producer.collect()
    producer.settleUnsent(producer.peekIssued(), [payloadOf(`failed-${i}`, [])])
  }
  assert.equal(producer.pendingWindowCount, MAX_PENDING_WINDOWS)
  assert.equal(producer.droppedWindowCount, 0)
  aggregator.record(llmEvent())
  await producer.collect()
  producer.settleUnsent(producer.peekIssued(), [payloadOf("overflow", [])])
  assert.equal(producer.pendingWindowCount, 0, "超过上限后整体丢弃，待补发内存有界")
  assert.equal(producer.droppedWindowCount, MAX_PENDING_WINDOWS + 1)
  assert.match(producer.lastDiscardReason ?? "", /more than/)

  // 丢弃后再次失败时，待补发队列从 1 重新开始
  aggregator.record(llmEvent())
  const metrics = scopeMetricsOf(await producer.collect())
  assert.equal(value(metrics, METRIC_NAMES.callCount, { conversation_id: "conv-1" }), 1)
  producer.settleUnsent(producer.peekIssued(), [payloadOf("again", [])])
  assert.equal(producer.pendingWindowCount, 1)
})

test("导出失败保留：进程退出时 discardPending 丢弃待补发数据并返回单元数", async () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  const producer = new GenaiMetricProducer({ commonLabels: common, userId: "u1", aggregator })
  aggregator.record(llmEvent())
  await producer.collect()
  producer.settleUnsent(producer.peekIssued(), [payloadOf("failed", [])])
  assert.equal(producer.discardPending("shutdown"), 1)
  assert.equal(producer.pendingWindowCount, 0)
  assert.equal(producer.droppedWindowCount, 1)
  assert.equal(producer.lastDiscardReason, "shutdown")
  assert.equal(producer.discardPending("shutdown"), 0, "重复调用返回 0")
})

test("采集失败不丢数据：构造指标抛错时返回错误并保留已取走的窗口，补发时由快照按原时间范围构造", async () => {
  const aggregator = new CallMetricsAggregator({}, millisToHrTime(0))
  const broken = new GenaiMetricProducer({ commonLabels: null as unknown as CommonLabels, userId: "u1", aggregator })
  aggregator.record(llmEvent())
  const failed = await broken.collect()
  assert.equal(failed.errors.length, 1)
  assert.equal(failed.resourceMetrics.scopeMetrics.length, 0, "本次不导出半成品")
  assert.equal(broken.pendingWindowCount, 1, "已取走的窗口被保留")
  // 新的 producer 不共享旧 producer 的待补发队列
  const healthy = new GenaiMetricProducer({ commonLabels: common, userId: "u1", aggregator })
  assert.equal(healthy.pendingWindowCount, 0)
  // 采集阶段的失败走 settle(snapshot, false)：补发时由快照构造，数值与时间范围都是当时的
  aggregator.record(llmEvent())
  await healthy.collect()
  const window = healthy.peekIssued()!
  healthy.settle(window, false)
  const [resent] = healthy.takeResendChunks()
  const metrics = resent.scopeMetrics[0].metrics
  assert.equal(value(metrics, METRIC_NAMES.callCount, { conversation_id: "conv-1" }), 1)
  assert.deepEqual(points(metrics, METRIC_NAMES.callCount, { conversation_id: "conv-1" })[0].endTime, window.endTime)
})
