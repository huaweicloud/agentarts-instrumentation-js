// 记忆数据面调用的挂靠测试：fetch 补丁 → 协调器 → memory.call 事件 / MEMORY 指标。
// 验证挂靠优先级（工具 → 步骤 → 根 span → 独立根 span）、多会话归属、会话销毁后的 capture 推送与错误分类。
import { test } from "node:test"
import assert from "node:assert/strict"
import { DshTraceCoordinator } from "../coordinator.js"
import type { TurnEventRecord } from "../coordinator.js"
import type { MemoryCallRecord } from "../memory/fetch-patch.js"

const silentLogger = { info: () => {}, warn: () => {}, debug: () => {} }

function makeCoordinator(captureMessageContent = false) {
  const turns: TurnEventRecord[][] = []
  const standalone: TurnEventRecord[] = []
  const metrics: Array<Record<string, unknown>> = []
  const coordinator = new DshTraceCoordinator(
    { agent_name: "a", features: { debug: false, captureMessageContent, linkSubagentTrace: true }, otel: {} },
    "u1",
    silentLogger
  )
  coordinator.onTurnStart = () => undefined
  coordinator.onTurnComplete = (events) => {
    turns.push(events)
    return undefined
  }
  coordinator.onMemoryStandalone = (event) => standalone.push(event)
  coordinator.onMetricEvent = (event) => metrics.push({ ...event })
  return { coordinator, turns, standalone, metrics }
}

/** 一条成功的 memory 调用记录（耗时 40ms） */
function record(overrides: Partial<MemoryCallRecord> = {}): MemoryCallRecord {
  return {
    method: "POST",
    spanName: "memory.search_memories",
    operation: "search_memories",
    memoryType: "long_term",
    endpoint: "https://memory.example.com/v1/core/spaces/space-1/memories/search",
    spaceId: "space-1",
    startMs: 1_000,
    endMs: 1_040,
    statusCode: 200,
    responseSizeBytes: 11,
    ...overrides
  }
}

/** 模拟一次完整的 memory 调用：开始（截取挂靠票据）→ 结束（生成事件与指标） */
function memoryCall(coordinator: DshTraceCoordinator, overrides: Partial<MemoryCallRecord> = {}) {
  const data = record(overrides)
  const ticket = coordinator.beginMemoryCall(data)
  coordinator.endMemoryCall(ticket, data)
  return ticket
}

const memoryMetricsOf = (metrics: Array<Record<string, unknown>>) => metrics.filter((m) => m.spanKind === "MEMORY")

const session = { id: "s1", header: {} }

test("挂靠优先级：工具执行过程中的 memory 调用归入该工具调用（execute_tool 之下）", () => {
  const { coordinator, turns } = makeCoordinator()
  coordinator.adoptSession(session)
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 2, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 3,
    data: { turn: 1, step: 1, name: "huawei_memory_search", callId: "c1", arguments: "{}" }
  })
  const ticket = memoryCall(coordinator)
  assert.equal(ticket.toolCallId, "c1")
  assert.equal(ticket.stepId, "s1:1:1", "挂靠票据记录所在步骤")
  coordinator.onSessionEvent(session, {
    type: "tool/result",
    time: 50,
    data: { turn: 1, step: 1, message: { source: { kind: "tool", callId: "c1" } } }
  })
  coordinator.onSessionEvent(session, { type: "turn/end", time: 60, data: { turn: 1, reason: { kind: "stop" } } })

  const events = turns[0]
  const memory = events.find((e) => e["event.name"] === "memory.call")
  assert.ok(memory, "memory 事件并入 turn 的事件列表")
  assert.equal(memory!["gen_ai.tool.call.id"], "c1", "带上所在工具调用 ID")
  assert.equal(memory!["gen_ai.step.id"], "s1:1:1")
  assert.equal(memory!["gen_ai.session.id"], "s1", "公共属性沿用探针的会话属性")
  assert.equal(memory!["gen_ai.memory.operation"], "search_memories")
  assert.equal(memory!["gen_ai.memory.operation.latency_ms"], 40)
  assert.equal(memory!["dsh.memory.end_time_unix_nano"], "1040000000", "结束时刻用于建 span")
})

test("挂靠优先级：步骤内、工具之外发起的 memory 调用归入当前步骤", () => {
  const { coordinator, turns } = makeCoordinator()
  coordinator.adoptSession(session)
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 2, data: { turn: 1, step: 3 } })
  const ticket = memoryCall(coordinator)
  assert.equal(ticket.stepId, "s1:1:3")
  assert.equal(ticket.toolCallId, undefined, "没有正在执行的工具")
  coordinator.onSessionEvent(session, { type: "turn/end", time: 60, data: { turn: 1, reason: { kind: "stop" } } })
  const memory = turns[0].find((e) => e["event.name"] === "memory.call")!
  assert.equal(memory["gen_ai.step.id"], "s1:1:3")
  assert.equal("gen_ai.tool.call.id" in memory, false)
})

test("挂靠优先级：步骤之间（没有当前步骤）发起的 memory 调用直接挂在 turn 的根 span 下", () => {
  const { coordinator, turns } = makeCoordinator()
  coordinator.adoptSession(session)
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  const ticket = memoryCall(coordinator)
  assert.equal(ticket.stepId, undefined)
  assert.equal(ticket.toolCallId, undefined)
  assert.ok(ticket.turn, "仍归属到活动 turn")
  coordinator.onSessionEvent(session, { type: "turn/end", time: 60, data: { turn: 1, reason: { kind: "stop" } } })
  const memory = turns[0].find((e) => e["event.name"] === "memory.call")!
  assert.equal("gen_ai.step.id" in memory, false)
})

test("工具已结束、步骤已结束后的 memory 调用依次退到步骤 / 根 span", () => {
  const { coordinator } = makeCoordinator()
  coordinator.adoptSession(session)
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 2, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 3,
    data: { turn: 1, step: 1, name: "t", callId: "c1", arguments: "{}" }
  })
  coordinator.onSessionEvent(session, {
    type: "tool/result",
    time: 4,
    data: { turn: 1, step: 1, message: { source: { kind: "tool", callId: "c1" } } }
  })
  const afterTool = coordinator.beginMemoryCall(record())
  assert.equal(afterTool.toolCallId, undefined, "工具已结束：不再挂到该工具")
  assert.equal(afterTool.stepId, "s1:1:1", "仍挂到当前步骤")
  coordinator.onSessionEvent(session, { type: "step/end", time: 6, data: { turn: 1, step: 1 } })
  const afterStep = coordinator.beginMemoryCall(record())
  assert.equal(afterStep.stepId, undefined, "步骤已结束：挂到根 span")
})

test("并行工具调用时取最近开始、尚未结束的那个", () => {
  const { coordinator } = makeCoordinator()
  coordinator.adoptSession(session)
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 2, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 3,
    data: { turn: 1, step: 1, name: "read", callId: "c1", arguments: "{}" }
  })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 4,
    data: { turn: 1, step: 1, name: "huawei_memory_search", callId: "c2", arguments: "{}" }
  })
  assert.equal(coordinator.beginMemoryCall(record()).toolCallId, "c2")
})

test("多个会话同时活跃：工具刚开始的 turn 优先，哪怕别的会话在随后片刻插入了事件", () => {
  const { coordinator, turns } = makeCoordinator()
  const other = { id: "s2", header: {} }
  coordinator.adoptSession(session)
  coordinator.adoptSession(other)
  for (const s of [session, other]) {
    coordinator.onSessionEvent(s, { type: "turn/start", time: 1, data: { turn: 1 } })
    coordinator.onSessionEvent(s, { type: "step/start", time: 2, data: { turn: 1, step: 1 } })
  }
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 3,
    data: { turn: 1, step: 1, name: "huawei_memory_search", callId: "c1", arguments: "{}" }
  })
  // s2 在 s1 的工具开始后 20ms 有活动：记忆工具的调用随即发出，仍归 s1 的工具
  coordinator.onSessionEvent(other, { type: "step/start", time: 23, data: { turn: 1, step: 2 } })
  const ticket = coordinator.beginMemoryCall(record())
  coordinator.endMemoryCall(ticket, record({ startMs: 30, endMs: 35 }))
  assert.equal(ticket.sessionId, "s1")
  assert.equal(ticket.toolCallId, "c1")

  // s1 的 turn 结束后没有任何工具在执行：取最近有活动的 turn（s2）
  coordinator.onSessionEvent(session, { type: "turn/end", time: 70, data: { turn: 1, reason: { kind: "stop" } } })
  const latest = coordinator.beginMemoryCall(record())
  coordinator.endMemoryCall(latest, record({ startMs: 80, endMs: 85 }))
  assert.equal(String(latest.turn?.session.id), "s2")
  assert.equal(latest.stepId, "s2:1:2")
  coordinator.onSessionEvent(other, { type: "turn/end", time: 90, data: { turn: 1, reason: { kind: "stop" } } })
  assert.equal(turns.length, 2)
  const memorySessions = turns
    .flatMap((events) => events.filter((e) => e["event.name"] === "memory.call"))
    .map((e) => e["gen_ai.session.id"])
  assert.deepEqual(memorySessions, ["s1", "s2"], "两次 memory 调用分别并入各自归属的 turn")
})

test("多个会话同时活跃：别的会话的工具长时间运行时，最近有活动的会话发起的调用不归到那个工具下", () => {
  const { coordinator } = makeCoordinator()
  const other = { id: "s2", header: {} }
  coordinator.adoptSession(session)
  coordinator.adoptSession(other)
  for (const s of [session, other]) {
    coordinator.onSessionEvent(s, { type: "turn/start", time: 1, data: { turn: 1 } })
    coordinator.onSessionEvent(s, { type: "step/start", time: 2, data: { turn: 1, step: 1 } })
  }
  // s2 有一个长时间运行的工具；s1 在 5 秒后才有活动（新一轮步骤 / recall）
  coordinator.onSessionEvent(other, {
    type: "tool/call",
    time: 3,
    data: { turn: 1, step: 1, name: "long_running", callId: "c9", arguments: "{}" }
  })
  coordinator.onSessionEvent(session, { type: "step/start", time: 5_000, data: { turn: 1, step: 2 } })
  const ticket = coordinator.beginMemoryCall(record())
  assert.equal(String(ticket.turn?.session.id), "s1", "归最近有活动的 s1")
  assert.equal(ticket.toolCallId, undefined, "不挂到 s2 的工具下")
  assert.equal(ticket.stepId, "s1:1:2")
})

test("memory 调用本身不算会话活动：挂靠推断不会因为一次调用而自我强化", () => {
  const { coordinator } = makeCoordinator()
  const other = { id: "s2", header: {} }
  coordinator.adoptSession(session)
  coordinator.adoptSession(other)
  for (const s of [session, other]) {
    coordinator.onSessionEvent(s, { type: "turn/start", time: 1, data: { turn: 1 } })
  }
  coordinator.onSessionEvent(other, { type: "step/start", time: 50, data: { turn: 1, step: 1 } })
  // 一次被推断给 s2 的调用，不应让 s2 在之后一直比 s1「更活跃」
  coordinator.beginMemoryCall(record())
  coordinator.onSessionEvent(session, { type: "step/start", time: 60, data: { turn: 1, step: 1 } })
  assert.equal(String(coordinator.beginMemoryCall(record()).turn?.session.id), "s1")
})

test("带 memory 会话 ID 的调用登记归属：之后的调用按登记精确归属，不再靠活动上下文推断", () => {
  const { coordinator, standalone, metrics } = makeCoordinator()
  const other = { id: "s2", header: {} }
  const withSession = { spanName: "memory.add_messages", operation: "add_messages", memoryType: "short_term" as const, memorySessionId: "sess-7" }
  coordinator.adoptSession(session)
  coordinator.adoptSession(other)
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  memoryCall(coordinator, withSession)
  coordinator.onSessionEvent(session, { type: "turn/end", time: 10, data: { turn: 1, reason: { kind: "stop" } } })
  coordinator.disposeSession(session)
  // 另一个会话随后销毁：按「最近销毁的会话」会猜错，按登记的归属则不会
  coordinator.onSessionEvent(other, { type: "turn/start", time: 11, data: { turn: 1 } })
  coordinator.onSessionEvent(other, { type: "turn/end", time: 12, data: { turn: 1, reason: { kind: "stop" } } })
  coordinator.disposeSession(other)
  memoryCall(coordinator, withSession)
  assert.equal(standalone.length, 1)
  assert.equal(standalone[0]["gen_ai.session.id"], "s1", "capture 推送按登记归属到 s1")
  assert.equal(memoryMetricsOf(metrics).at(-1)!.conversationId, "s1")

  // 已登记的 memory 会话属于 s1：即使 s2 正有工具在执行，也不挂到 s2 的 span 树上
  coordinator.adoptSession(other)
  coordinator.onSessionEvent(other, { type: "turn/start", time: 20, data: { turn: 2 } })
  coordinator.onSessionEvent(other, { type: "step/start", time: 21, data: { turn: 2, step: 1 } })
  coordinator.onSessionEvent(other, {
    type: "tool/call",
    time: 22,
    data: { turn: 2, step: 1, name: "huawei_memory_search", callId: "c1", arguments: "{}" }
  })
  const ticket = coordinator.beginMemoryCall(record(withSession))
  assert.equal(ticket.turn, undefined, "s1 没有活动 turn：按独立调用处理，不挂到 s2")
  coordinator.endMemoryCall(ticket, record(withSession))
  assert.equal(standalone.length, 2)
  assert.equal(standalone[1]["gen_ai.session.id"], "s1")
})

test("会话销毁后的 capture 推送：独立事件只带标识类字段，不带上一轮对话的内容与用量", () => {
  const { coordinator, standalone, metrics } = makeCoordinator(true)
  coordinator.adoptSession(session)
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  coordinator.onSessionEvent(session, {
    type: "user/message",
    time: 2,
    data: { source: { kind: "user" }, role: "user", content: [{ type: "text", text: "secret user input" }] }
  })
  coordinator.onSessionEvent(session, { type: "turn/end", time: 10, data: { turn: 1, reason: { kind: "stop" } } })
  const root = coordinator["sessions"].get("s1")!.lastTurnEvent!
  assert.ok(root["gen_ai.input.messages"], "前置条件：turn 结束后根事件上有本轮的用户输入")
  coordinator.disposeSession(session)
  // 记忆插件在 session/disposed 之后才推送 capture；GET 没有请求体，响应体副本也可能读取失败
  memoryCall(coordinator, {
    method: "GET",
    spanName: "memory.list_messages",
    operation: "list_messages",
    memoryType: "short_term",
    memorySessionId: "sess-7",
    responseSizeBytes: undefined
  })
  assert.equal(standalone.length, 1, "交给独立根 span 回调")
  const event = standalone[0]
  assert.equal(event["gen_ai.session.id"], "s1", "靠最近销毁的会话关联到同一会话")
  assert.equal(event["gen_ai.memory.session.id"], "sess-7")
  for (const key of ["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.usage.input_tokens", "dsh.turn.end_reason"]) {
    assert.equal(key in event, false, `独立 memory 事件不应带上轮的 ${key}`)
  }
  for (const key of ["gen_ai.memory.input.messages", "gen_ai.memory.output.messages"]) {
    assert.equal(key in event, false, `没有读到正文的调用不应带 ${key}`)
  }
  const memoryMetrics = memoryMetricsOf(metrics)
  assert.equal(memoryMetrics.length, 1, "会话销毁时 AGENT 指标照常产出，MEMORY 指标只有这一条")
  assert.equal(memoryMetrics[0].conversationId, "s1")
  assert.equal(memoryMetrics[0].durationSeconds, 0.04)
})

test("请求结束前所属 turn 已结束：改为独立事件，同样不带上轮内容", () => {
  const { coordinator, standalone } = makeCoordinator(true)
  coordinator.adoptSession(session)
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  coordinator.onSessionEvent(session, {
    type: "user/message",
    time: 2,
    data: { source: { kind: "user" }, role: "user", content: [{ type: "text", text: "secret user input" }] }
  })
  const ticket = coordinator.beginMemoryCall(record())
  coordinator.onSessionEvent(session, { type: "turn/end", time: 10, data: { turn: 1, reason: { kind: "stop" } } })
  coordinator.endMemoryCall(ticket, record({ endMs: 20 }))
  assert.equal(standalone.length, 1)
  assert.equal(standalone[0]["gen_ai.session.id"], "s1")
  assert.equal("gen_ai.input.messages" in standalone[0], false, "GET / 读取失败的调用不得继承根事件上的用户输入")
  assert.equal(standalone[0]["gen_ai.memory.operation"], "search_memories")
})

test("没有活动 turn 时归属给最近结束 turn 的存活会话（会话销毁的监听器可能晚于记忆插件的推送）", () => {
  const { coordinator, standalone, metrics } = makeCoordinator()
  const other = { id: "s2", header: {} }
  // 归属窗口按真实时间计算（60 秒内结束过 turn 的会话），事件时间取当前时刻之前的几秒
  const now = Date.now()
  coordinator.adoptSession(session)
  coordinator.adoptSession(other)
  coordinator.onSessionEvent(session, { type: "turn/start", time: now - 3_000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "turn/end", time: now - 2_000, data: { turn: 1, reason: { kind: "stop" } } })
  coordinator.onSessionEvent(other, { type: "turn/start", time: now - 9_000, data: { turn: 1 } })
  coordinator.onSessionEvent(other, { type: "turn/end", time: now - 8_000, data: { turn: 1, reason: { kind: "stop" } } })
  memoryCall(coordinator)
  assert.equal(standalone.length, 1)
  assert.equal(standalone[0]["gen_ai.session.id"], "s1", "取最近结束 turn 的存活会话")
  assert.equal(memoryMetricsOf(metrics)[0].conversationId, "s1")
})

test("完全没有会话信息时：独立事件的会话字段留空，指标 conversation_id 为空串", () => {
  const { coordinator, standalone, metrics } = makeCoordinator()
  memoryCall(coordinator)
  assert.equal(standalone.length, 1)
  assert.equal(standalone[0]["gen_ai.session.id"], "")
  assert.equal(memoryMetricsOf(metrics)[0].conversationId, "")
})

test("错误分类：HTTP 状态码 / 网络错误归 memory_error，调用方取消（ABORTED）不计入错误", () => {
  const { coordinator, metrics } = makeCoordinator()
  coordinator.adoptSession(session)
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  memoryCall(coordinator, { statusCode: 503, errorCode: "HTTP_503" })
  memoryCall(coordinator, { statusCode: undefined, errorCode: "NETWORK_ERROR", errorMessage: "TypeError: fetch failed" })
  memoryCall(coordinator, { statusCode: undefined, errorCode: "ABORTED", errorMessage: "AbortError: aborted" })
  memoryCall(coordinator, { statusCode: 200 })
  const memoryMetrics = memoryMetricsOf(metrics)
  assert.deepEqual(
    memoryMetrics.map((m) => m.errorType),
    ["memory_error", "memory_error", undefined, undefined]
  )
  assert.ok(memoryMetrics.every((m) => m.conversationId === "s1" && m.userId === "u1"))
})

test("内容采集：开启时事件以 gen_ai.memory.input/output.messages 带请求体 / 响应体，关闭时不带；失败时带 error.message", () => {
  const off = makeCoordinator(false)
  off.coordinator.adoptSession(session)
  off.coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  memoryCall(off.coordinator, { input: '{"query":"secret"}', output: '{"hits":[]}' })
  off.coordinator.onSessionEvent(session, { type: "turn/end", time: 60, data: { turn: 1, reason: { kind: "stop" } } })
  const offEvent = off.turns[0].find((e) => e["event.name"] === "memory.call")!
  assert.equal("gen_ai.memory.input.messages" in offEvent, false)
  assert.equal("gen_ai.memory.output.messages" in offEvent, false)
  assert.equal(offEvent["http.status_code"], 200, "状态码不受内容开关影响")
  assert.equal(offEvent["gen_ai.memory.response.size_bytes"], 11, "长度不受内容开关影响")

  const on = makeCoordinator(true)
  on.coordinator.adoptSession(session)
  on.coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  memoryCall(on.coordinator, { input: '{"query":"secret"}', output: '{"hits":[]}' })
  memoryCall(on.coordinator, { statusCode: 404, errorCode: "HTTP_404", errorMessage: "not found" })
  on.coordinator.onSessionEvent(session, { type: "turn/end", time: 60, data: { turn: 1, reason: { kind: "stop" } } })
  const events = on.turns[0].filter((e) => e["event.name"] === "memory.call")
  assert.equal(events[0]["gen_ai.memory.input.messages"], '{"query":"secret"}')
  assert.equal(events[0]["gen_ai.memory.output.messages"], '{"hits":[]}')
  // gen_ai.input.messages / gen_ai.output.messages 是 LLM / 根 span 的规范内命名，memory 事件不得使用
  assert.equal("gen_ai.input.messages" in events[0], false, "memory 事件不使用 LLM / 根 span 的通用属性名")
  assert.equal("gen_ai.output.messages" in events[0], false, "memory 事件不使用 LLM / 根 span 的通用属性名")
  assert.equal(events[0]["gen_ai.call.status"], true)
  assert.equal(events[1]["gen_ai.memory.error.type"], "HTTP_404")
  assert.equal(events[1]["error.message"], "not found")
  assert.equal(events[1]["gen_ai.call.status"], false)
})

test("协调器关闭后到达的 memory 调用不再归属到任何 turn", () => {
  const { coordinator, standalone } = makeCoordinator()
  coordinator.adoptSession(session)
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  const ticket = coordinator.beginMemoryCall(record())
  coordinator.closeAll()
  coordinator.endMemoryCall(ticket, record({ endMs: 20 }))
  assert.equal(standalone.length, 1)
  assert.equal(standalone[0]["gen_ai.session.id"], "", "closeAll 清空了会话登记，推断不出会话")
})
