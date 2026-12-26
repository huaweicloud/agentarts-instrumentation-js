// memory.* 子 span 的构建测试：走真实上报链路（coordinator → reportEvents → 内存导出器），
// 验证挂靠层级（execute_tool → react step → invoke_agent → 独立根）、属性逐项、限长与开关、错误标记。
import { test } from "node:test"
import assert from "node:assert/strict"
import { context, SpanStatusCode, trace } from "@opentelemetry/api"
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base"
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base"
import type { ExportResult } from "@opentelemetry/core"
import {
  beginRootSpan,
  initOtel,
  reportEvents,
  reportMemoryEvent,
  setAgentName,
  setContentCharsLimit,
  shutdownOtel
} from "../otel-reporter.js"
import { DshTraceCoordinator } from "../coordinator.js"
import type { MemoryCallRecord } from "../memory/fetch-patch.js"
import { DEFAULT_MAX_CONTENT_CHARS, TRUNCATED_MARKER } from "../content-limit.js"

const APM_CONFIG = {
  agentarts_agentops_otel_agent_apm_enable: true,
  agentarts_agentops_otel_agent_aom_enable: false,
  agentarts_agentops_apm_token: "t",
  agentarts_agentops_apm_exporter_endpoint: "http://127.0.0.1:14317"
}

/** 在 export 时留存导出 span（基类 shutdown() 会清空内置列表） */
class CapturingSpanExporter extends InMemorySpanExporter {
  readonly exported: ReadableSpan[] = []

  override export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.exported.push(...spans)
    super.export(spans, resultCallback)
  }
}

const silentLogger = { info: () => {}, warn: () => {}, debug: () => {} }
const session = { id: "s1", header: {} }
const ENDPOINT = "https://memory.example.com/v1/core/spaces/space-1/memories/search"
/**
 * 事件时间的基准（真实 epoch 毫秒，取未来时刻）：OTel SDK 把小于 performance.now() 的数字当成性能时间戳，
 * 用 1 / 2 / 1000 这类假时间会让 span 的起止时间失真，这里统一用 BASE + 偏移。
 * 取未来是为了让 memory 调用晚于 runLlm 用 Date.now() 记录的 LLM 事件，这样才能验证
 * 「步骤 / 工具 / 根 span 的结束时刻盖住 memory 调用」确实延长了 span（否则断言恒成立）。
 */
const BASE = Date.now() + 60_000
/** 父 span 的 spanId（根 span 没有父）与所属 trace */
const parentId = (span: ReadableSpan) => span.parentSpanContext?.spanId ?? ""
const traceId = (span: ReadableSpan) => span.spanContext().traceId
/** 毫秒时间戳：HrTime → ms */
const ms = (t: number[]) => t[0] * 1e3 + t[1] / 1e6

function memoryRecord(overrides: Partial<MemoryCallRecord> = {}): MemoryCallRecord {
  return {
    method: "POST",
    spanName: "memory.search_memories",
    operation: "search_memories",
    memoryType: "long_term",
    endpoint: ENDPOINT,
    spaceId: "space-1",
    startMs: BASE + 1_000,
    endMs: BASE + 1_040,
    statusCode: 200,
    responseSizeBytes: 11,
    ...overrides
  }
}

/** 一次 memory 调用：开始 → 结束 */
function memoryCall(coordinator: DshTraceCoordinator, startMs: number, overrides: Partial<MemoryCallRecord> = {}) {
  const record = memoryRecord({ startMs, endMs: startMs + 40, ...overrides })
  const ticket = coordinator.beginMemoryCall(record)
  coordinator.endMemoryCall(ticket, record)
}

async function runLlm(coordinator: DshTraceCoordinator) {
  async function* stream() {
    yield { type: "text-delta", text: "ok" }
    yield { type: "block-end", block: { type: "text", id: "b", text: "ok" } }
    yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: "finish", reason: { kind: "stop" } }
  }
  for await (const _ of coordinator.interceptLlm({ sessionId: session.id, provider: "p", model: "m" }, stream)) {
    // drain
  }
}

/** 驱动一轮带记忆工具调用的对话：react step → chat / execute_tool → memory.search_memories */
async function driveToolTurn(
  coordinator: DshTraceCoordinator,
  memoryOverrides: Partial<MemoryCallRecord> = {},
  userText?: string
) {
  coordinator.adoptSession(session)
  coordinator.onSessionEvent(session, { type: "turn/start", time: BASE + 1, data: { turn: 1 } })
  if (userText !== undefined) {
    coordinator.onSessionEvent(session, {
      type: "user/message",
      time: BASE + 1,
      data: { source: { kind: "user" }, role: "user", content: [{ type: "text", text: userText }] }
    })
  }
  coordinator.onSessionEvent(session, { type: "step/start", time: BASE + 2, data: { turn: 1, step: 1 } })
  await runLlm(coordinator)
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: BASE + 900,
    data: { turn: 1, step: 1, name: "huawei_memory_search", callId: "c1", arguments: "{}" }
  })
  memoryCall(coordinator, BASE + 1_000, memoryOverrides)
  coordinator.onSessionEvent(session, {
    type: "tool/result",
    time: BASE + 1_100,
    data: { turn: 1, step: 1, message: { source: { kind: "tool", callId: "c1" }, content: [] } }
  })
  coordinator.onSessionEvent(session, { type: "step/end", time: BASE + 1_101, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, { type: "turn/end", time: BASE + 1_102, data: { turn: 1, reason: { kind: "stop" } } })
}

/** 在真实的上报管线上跑一段协调器脚本，返回导出的 span */
async function withPipeline(
  run: (coordinator: DshTraceCoordinator) => void | Promise<void>,
  options: { captureMessageContent?: boolean; maxContentChars?: number } = {}
): Promise<ReadableSpan[]> {
  const exporter = new CapturingSpanExporter()
  initOtel(APM_CONFIG, { traceExporter: exporter })
  setAgentName("agent-a")
  setContentCharsLimit(options.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS)
  try {
    const coordinator = new DshTraceCoordinator(
      {
        agent_name: "agent-a",
        features: { debug: false, captureMessageContent: options.captureMessageContent ?? true, linkSubagentTrace: true },
        otel: { agent_resource_id: "r1", agentarts_project_id: "p1" }
      },
      "u1",
      silentLogger
    )
    coordinator.onTurnStart = (startTime, parentContext, name) => beginRootSpan(startTime, parentContext, name, false)
    coordinator.onTurnComplete = (events, handle) => reportEvents(events, handle)
    coordinator.onMemoryStandalone = (event) => reportMemoryEvent(event)
    await run(coordinator)
  } finally {
    setContentCharsLimit(DEFAULT_MAX_CONTENT_CHARS)
    await shutdownOtel()
  }
  return exporter.exported
}

const byName = (spans: ReadableSpan[], name: string) => {
  const span = spans.find((s) => s.name === name)
  assert.ok(span, `应有 span ${name}，实际：${spans.map((s) => s.name).join(" | ")}`)
  return span
}

test("挂靠层级：工具执行过程中的 memory 调用是 execute_tool 的子 span，与 chat 同处 react step 之下", async () => {
  const spans = await withPipeline(async (coordinator) => {
    coordinator.adoptSession(session)
    coordinator.onSessionEvent(session, { type: "turn/start", time: BASE + 1, data: { turn: 1 } })
    coordinator.onSessionEvent(session, { type: "step/start", time: BASE + 2, data: { turn: 1, step: 1 } })
    await runLlm(coordinator)
    coordinator.onSessionEvent(session, {
      type: "tool/call",
      time: BASE + 900,
      data: { turn: 1, step: 1, name: "huawei_memory_search", callId: "c1", arguments: "{}" }
    })
    memoryCall(coordinator, BASE + 1_000)
    coordinator.onSessionEvent(session, {
      type: "tool/result",
      time: BASE + 1_100,
      data: { turn: 1, step: 1, message: { source: { kind: "tool", callId: "c1" }, content: [] } }
    })
    coordinator.onSessionEvent(session, { type: "step/end", time: BASE + 1_101, data: { turn: 1, step: 1 } })
    coordinator.onSessionEvent(session, { type: "turn/end", time: BASE + 1_102, data: { turn: 1, reason: { kind: "stop" } } })
  })
  const root = byName(spans, "invoke_agent agent-a")
  const step = byName(spans, "react step")
  const chat = byName(spans, "chat m")
  const tool = byName(spans, "execute_tool huawei_memory_search")
  const memory = byName(spans, "memory.search_memories")
  assert.equal(parentId(memory), tool.spanContext().spanId, "memory 的父 span 是 execute_tool")
  assert.equal(parentId(tool), step.spanContext().spanId)
  assert.equal(parentId(chat), step.spanContext().spanId)
  assert.equal(parentId(step), root.spanContext().spanId)
  assert.ok(spans.every((s) => traceId(s) === traceId(root)), "整轮在同一个 trace 内")
})

test("属性逐项：gen_ai.span.kind / traceloop.span.type / call.type / operation / memory.* / http.status_code", async () => {
  const spans = await withPipeline((coordinator) =>
    driveToolTurn(coordinator, {
      input: '{"query":"files"}',
      output: '{"hits":[{"id":"m1","content":"a.txt"}]}',
      responseSizeBytes: 32
    })
  )
  const memory = byName(spans, "memory.search_memories")
  const attrs = memory.attributes
  assert.equal(attrs["gen_ai.span.kind"], "MEMORY")
  assert.equal(attrs["traceloop.span.type"], "MEMORY")
  assert.equal(attrs["gen_ai.call.type"], "SDK")
  assert.equal(attrs["gen_ai.operation.name"], "memory.search_memories", "operation.name 取 span 名")
  assert.equal(attrs["gen_ai.memory.operation"], "search_memories")
  assert.equal(attrs["gen_ai.memory.type"], "long_term")
  assert.equal(attrs["gen_ai.memory.space.id"], "space-1")
  assert.equal(attrs["gen_ai.memory.session.id"], undefined, "检索端点没有 memory 会话 ID")
  assert.equal(attrs["gen_ai.memory.endpoint"], ENDPOINT)
  assert.equal(attrs["gen_ai.memory.operation.latency_ms"], 40)
  assert.equal(attrs["http.status_code"], 200)
  assert.equal(attrs["gen_ai.memory.response.size_bytes"], 32)
  assert.equal(attrs["gen_ai.memory.error.type"], undefined, "成功时没有 error.type")
  // 通用属性沿用探针现有注入，不被 memory 属性覆盖
  assert.equal(attrs["gen_ai.conversation.id"], "s1")
  assert.equal(attrs["gen_ai.user.id"], "u1")
  assert.equal(attrs["gen_ai.resource.id"], "r1")
  assert.equal(attrs["gen_ai.project.id"], "p1")
  assert.equal(attrs["gen_ai.agent.name"], "agent-a")
  assert.equal(memory.status.code, SpanStatusCode.OK, "成功路径显式置 OK")
  assert.equal(attrs["gen_ai.call.status"], true)
  // 内部处理键不作为属性上报
  for (const key of ["event.name", "gen_ai.turn.id", "gen_ai.step.id", "dsh.memory.end_time_unix_nano", "dsh.memory.span_name"]) {
    assert.equal(key in attrs, false, `${key} 不应上报`)
  }
  // 时间范围：span 覆盖请求发出到收到响应（纳秒字符串有舍入误差，按 1ms 容差比较）
  assert.ok(Math.abs(ms(memory.endTime) - ms(memory.startTime) - 40) < 1, `耗时应为 40ms：${ms(memory.endTime) - ms(memory.startTime)}`)
})

test("会话级端点：带 gen_ai.memory.session.id，记忆类型为 short_term", async () => {
  const spans = await withPipeline((coordinator) =>
    driveToolTurn(coordinator, {
      spanName: "memory.add_messages",
      operation: "add_messages",
      memoryType: "short_term",
      memorySessionId: "sess-7",
      endpoint: "https://memory.example.com/v1/core/spaces/space-1/sessions/sess-7/messages"
    })
  )
  const memory = byName(spans, "memory.add_messages")
  assert.equal(memory.attributes["gen_ai.memory.session.id"], "sess-7")
  assert.equal(memory.attributes["gen_ai.memory.type"], "short_term")
})

test("挂靠层级：步骤内、工具之外的 memory 调用（recall）是 react step 的子 span；步骤之间的挂在根 span 下", async () => {
  const spans = await withPipeline(async (coordinator) => {
    coordinator.adoptSession(session)
    coordinator.onSessionEvent(session, { type: "turn/start", time: BASE + 1, data: { turn: 1 } })
    // 步骤之间：还没有当前步骤 → 根 span
    memoryCall(coordinator, BASE + 10, { operation: "list_messages", spanName: "memory.list_messages", method: "GET" })
    coordinator.onSessionEvent(session, { type: "step/start", time: BASE + 20, data: { turn: 1, step: 1 } })
    // 步骤内、工具之外（recall 挂在 agent/pre-step）→ react step
    memoryCall(coordinator, BASE + 30, { operation: "search_memories", spanName: "memory.search_memories" })
    await runLlm(coordinator)
    coordinator.onSessionEvent(session, { type: "step/end", time: BASE + 900, data: { turn: 1, step: 1 } })
    coordinator.onSessionEvent(session, { type: "turn/end", time: BASE + 1_000, data: { turn: 1, reason: { kind: "stop" } } })
  })
  const root = byName(spans, "invoke_agent agent-a")
  const step = byName(spans, "react step")
  const recall = byName(spans, "memory.search_memories")
  const between = byName(spans, "memory.list_messages")
  assert.equal(parentId(recall), step.spanContext().spanId, "步骤内的 memory 调用挂在 react step 下")
  assert.equal(parentId(between), root.spanContext().spanId, "步骤之间的 memory 调用挂在根 span 下")
  // 步骤与根 span 的结束时刻盖住其中的 memory 调用：recall 晚于该步骤的 LLM 事件，没有延长时会落在 span 之外
  assert.ok(ms(step.endTime) >= ms(recall.endTime), `react step 的结束时刻 ${ms(step.endTime) - BASE} 应不早于 memory 的结束时刻`)
  assert.ok(ms(root.endTime) >= ms(between.endTime), `根 span 的结束时刻 ${ms(root.endTime) - BASE} 应不早于 memory 的结束时刻`)
})

test("时间范围：晚于本轮最后一个事件的 memory 调用会把工具 / 步骤 / 根 span 的结束时刻一并延后", async () => {
  // memory 调用在 BASE+1000 发出、BASE+1500 结束；tool/result（BASE+1100）与 turn/end（BASE+1102）都早于它结束
  const spans = await withPipeline((coordinator) => driveToolTurn(coordinator, { endMs: BASE + 1_500 }))
  const root = byName(spans, "invoke_agent agent-a")
  const step = byName(spans, "react step")
  const tool = byName(spans, "execute_tool huawei_memory_search")
  const memory = byName(spans, "memory.search_memories")
  assert.ok(Math.abs(ms(memory.endTime) - (BASE + 1_500)) < 1, `memory span 在 BASE+1500 结束：${ms(memory.endTime) - BASE}`)
  assert.equal(memory.attributes["gen_ai.memory.operation.latency_ms"], 500)
  assert.ok(ms(tool.endTime) >= ms(memory.endTime), `execute_tool 的结束时刻 ${ms(tool.endTime) - BASE} 应盖住 memory 调用`)
  assert.ok(ms(step.endTime) >= ms(memory.endTime), `react step 的结束时刻 ${ms(step.endTime) - BASE} 应盖住 memory 调用`)
  assert.ok(ms(root.endTime) >= ms(memory.endTime), `invoke_agent 的结束时刻 ${ms(root.endTime) - BASE} 应盖住 memory 调用`)
})

test("独立根 span：会话销毁后的 capture 推送不再挂在已结束的 turn 上，靠 gen_ai.conversation.id 关联会话", async () => {
  const spans = await withPipeline(async (coordinator) => {
    await driveToolTurn(coordinator, {}, "secret user input")
    coordinator.disposeSession(session)
    // 发起调用时当前上下文里恰有别的 span 处于活动态：独立调用仍须是根 span
    const foreign = beginRootSpan(Date.now(), undefined, "foreign")
    await context.with(trace.setSpan(context.active(), foreign!.span), async () => {
      memoryCall(coordinator, BASE + 5_000, {
        operation: "add_messages",
        spanName: "memory.add_messages",
        memoryType: "short_term",
        memorySessionId: "sess-7"
      })
    })
    foreign!.span.end()
  })
  const root = byName(spans, "invoke_agent agent-a")
  const standalone = byName(spans, "memory.add_messages")
  assert.equal(parentId(standalone), "", "独立根 span 没有父 span（即使调用时上下文里有别的活动 span）")
  assert.notEqual(traceId(standalone), traceId(root), "独立成 trace")
  assert.equal(standalone.attributes["gen_ai.conversation.id"], "s1", "靠会话 ID 关联到同一会话")
  assert.equal(standalone.attributes["gen_ai.span.kind"], "MEMORY")
  assert.equal(standalone.attributes["gen_ai.memory.session.id"], "sess-7")
  assert.equal("gen_ai.input.messages" in standalone.attributes, false, "独立 memory span 不得带上轮对话的用户输入")
  assert.equal("gen_ai.output.messages" in standalone.attributes, false, "独立 memory span 不得带上轮对话的助手输出")
  assert.equal(standalone.status.code, SpanStatusCode.OK)
})

test("失败：memory span 为 ERROR 并带 gen_ai.memory.error.type / error.type / error.message，所在工具 / 步骤 / 根 span 不受影响", async () => {
  const spans = await withPipeline((coordinator) =>
    driveToolTurn(coordinator, { statusCode: 503, errorCode: "HTTP_503", errorMessage: "HTTP 503", responseSizeBytes: undefined })
  )
  const memory = byName(spans, "memory.search_memories")
  assert.equal(memory.status.code, SpanStatusCode.ERROR)
  assert.equal(memory.attributes["gen_ai.memory.error.type"], "HTTP_503")
  assert.equal(memory.attributes["error.type"], "HTTP_503")
  assert.equal(memory.attributes["error.message"], "HTTP 503")
  assert.equal(memory.attributes["http.status_code"], 503)
  assert.equal(memory.attributes["gen_ai.call.status"], false)
  assert.equal(memory.status.message, "HTTP 503")
  assert.equal(byName(spans, "execute_tool huawei_memory_search").status.code, SpanStatusCode.OK, "工具成败以 DSH 的 tool/result 为准")
  assert.equal(byName(spans, "react step").status.code, SpanStatusCode.OK)
  assert.equal(byName(spans, "invoke_agent agent-a").status.code, SpanStatusCode.OK)
})

test("失败（网络错误）：没有 http.status_code，error.type 为分类码", async () => {
  const spans = await withPipeline((coordinator) =>
    driveToolTurn(coordinator, { statusCode: undefined, errorCode: "NETWORK_ERROR", errorMessage: "TypeError: fetch failed" })
  )
  const memory = byName(spans, "memory.search_memories")
  assert.equal(memory.status.code, SpanStatusCode.ERROR)
  assert.equal(memory.attributes["gen_ai.memory.error.type"], "NETWORK_ERROR")
  assert.equal("http.status_code" in memory.attributes, false)
})

test("内容采集：开启时带 gen_ai.memory.input/output.messages 并按 maxContentChars 限长；关闭时不带", async () => {
  const long = "x".repeat(5_000)
  const captured = await withPipeline(
    (coordinator) => driveToolTurn(coordinator, { input: '{"query":"secret"}', output: long }),
    { maxContentChars: 1_000 }
  )
  const memory = byName(captured, "memory.search_memories")
  assert.equal(memory.attributes["gen_ai.memory.input.messages"], '{"query":"secret"}')
  const output = String(memory.attributes["gen_ai.memory.output.messages"])
  assert.ok(output.startsWith("xxxx"), "保留开头")
  assert.ok(output.includes(TRUNCATED_MARKER), `超出预算的部分被截断：${output.slice(-60)}`)
  assert.ok(output.length < long.length)
  // gen_ai.input.messages / gen_ai.output.messages 是 LLM / 根 span 的规范内命名，memory span 不得使用
  assert.equal("gen_ai.input.messages" in memory.attributes, false, "memory span 不使用 LLM / 根 span 的通用属性名")
  assert.equal("gen_ai.output.messages" in memory.attributes, false, "memory span 不使用 LLM / 根 span 的通用属性名")

  const hidden = await withPipeline((coordinator) => driveToolTurn(coordinator, { input: '{"query":"secret"}', output: '{"hits":[]}' }), {
    captureMessageContent: false
  })
  const attrs = byName(hidden, "memory.search_memories").attributes
  assert.equal("gen_ai.memory.input.messages" in attrs, false, "采集关闭时不带请求体")
  assert.equal("gen_ai.memory.output.messages" in attrs, false, "采集关闭时不带响应体")
  assert.equal(attrs["gen_ai.memory.response.size_bytes"], 11, "长度与状态码不受开关影响")
})
