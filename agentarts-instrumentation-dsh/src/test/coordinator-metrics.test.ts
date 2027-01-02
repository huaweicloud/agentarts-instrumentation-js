// 协调器指标事件测试：LLM / 工具 / 步骤 / turn 四个结束点即时产出指标事件，
// 口径与 span 一致（耗时、失败判定、TTFT、Token）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { DshTraceCoordinator } from "../coordinator.js"
import type { TurnEventRecord } from "../coordinator.js"
import type { CallMetricEvent } from "../metrics/types.js"

const silentLogger = { info: () => {}, warn: () => {}, debug: () => {} }

function setup() {
  const events: CallMetricEvent[] = []
  const completed: number[] = []
  const coordinator = new DshTraceCoordinator(
    { agent_name: "a", features: { debug: false, captureMessageContent: false, linkSubagentTrace: true }, otel: {} },
    "u1",
    silentLogger
  )
  coordinator.onMetricEvent = (event) => events.push(event)
  coordinator.onTurnComplete = (turnEvents) => {
    completed.push(turnEvents.length)
    return undefined
  }
  const session = { id: "s1", header: {} }
  coordinator.adoptSession(session)
  return { coordinator, session, events, completed }
}

async function runLlm(coordinator: DshTraceCoordinator, session: any, chunks: any[], options: Record<string, any> = {}) {
  async function* stream() {
    for (const chunk of chunks) yield chunk
  }
  for await (const _ of coordinator.interceptLlm(
    { sessionId: session.id, provider: "p", model: "deepseek-v4", ...options },
    stream
  )) {
    // drain
  }
}

const textThenStop = [
  { type: "text-delta", text: "h" },
  { type: "usage", usage: { inputTokens: 12, outputTokens: 7, cacheReadTokens: 3 } },
  { type: "finish", reason: { kind: "stop" } }
]

test("成功的一轮：四个结束点各产出一条事件，耗时与事件时间一致", async () => {
  const { coordinator, session, events } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  await runLlm(coordinator, session, textThenStop)
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 2000,
    data: { turn: 1, step: 1, name: "bash", callId: "c1", arguments: "{}" }
  })
  coordinator.onSessionEvent(session, {
    type: "tool/result",
    time: 2500,
    data: { turn: 1, step: 1, message: { source: { callId: "c1" }, content: [{ type: "text", text: "ok" }] } }
  })
  coordinator.onSessionEvent(session, { type: "step/end", time: 2600, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, { type: "turn/end", time: 3000, data: { turn: 1, reason: { kind: "stop" } } })

  assert.deepEqual(
    events.map((e) => e.spanKind),
    ["LLM", "TOOL", "STEP", "AGENT"],
    "按调用结束的先后顺序即时产出"
  )
  const [llm, tool, step, agent] = events
  assert.equal(llm.modelName, "deepseek-v4")
  assert.equal(llm.conversationId, "s1")
  assert.equal(llm.userId, "u1")
  assert.equal(llm.errorType, undefined)
  assert.ok(llm.durationSeconds !== undefined && llm.durationSeconds >= 0)
  assert.ok(llm.ttftSeconds !== undefined && llm.ttftSeconds >= 0, "流式调用观测到首 token")
  assert.equal(llm.inputTokens, 15, "input 含缓存读 token，与 span 的 gen_ai.usage.input_tokens 同口径")
  assert.equal(llm.outputTokens, 7)
  assert.equal(llm.cacheReadTokens, 3, "缓存读取 token 是 input 的拆分，与 span 的 gen_ai.usage.cache_read.input_tokens 一致")
  assert.equal(llm.cacheCreationTokens, 0, "DSH 未给出缓存写入用量时为 0（指标侧不产出 cache_creation 数据点）")

  assert.equal(tool.durationSeconds, 0.5, "工具耗时 = tool/result - tool/call")
  assert.equal(tool.modelName, undefined)
  assert.equal(step.durationSeconds, 1.5, "步骤耗时 = step/end - step/start")
  assert.equal(agent.durationSeconds, 2, "AGENT 耗时 = turn/end - turn/start")
  assert.equal(agent.ttftSeconds, undefined, "按指标定义 AGENT 不产出 TTFT，即使回合内观测到首 token")
  assert.equal(agent.modelName, undefined)
})

test("LLM 事件携带缓存读写 token：input 口径不变，cache_read / cache_creation 分别等于 span 的对应属性", async () => {
  const reported: TurnEventRecord[][] = []
  const { coordinator, session, events } = setup()
  coordinator.onTurnComplete = (turnEvents) => {
    reported.push(turnEvents)
    return undefined
  }
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  await runLlm(coordinator, session, [
    { type: "text-delta", text: "h" },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 3, cacheWriteTokens: 2 } },
    { type: "finish", reason: { kind: "stop" } }
  ])
  coordinator.onSessionEvent(session, { type: "turn/end", time: 1400, data: { turn: 1, reason: { kind: "stop" } } })
  const llm = events.find((e) => e.spanKind === "LLM")!
  assert.equal(llm.inputTokens, 15, "input 仍含缓存读写 token，口径不变")
  assert.equal(llm.outputTokens, 4)
  assert.equal(llm.cacheReadTokens, 3)
  assert.equal(llm.cacheCreationTokens, 2, "cache_creation 对应 DSH 的 cacheWriteTokens（span 的 gen_ai.usage.cache_creation.input_tokens）")
  const response = reported[0].find((e) => e["event.name"] === "llm.response")!
  assert.equal(response["gen_ai.usage.cache_read.input_tokens"], 3)
  assert.equal(response["gen_ai.usage.cache_creation.input_tokens"], 2)
})

test("AGENT 不上报 Token：回合内多次 LLM 调用时只有 LLM 事件各计本次用量，AGENT 事件不携带 Token", async () => {
  const { coordinator, session, events } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  for (const step of [1, 2]) {
    coordinator.onSessionEvent(session, { type: "step/start", time: 1100 + step * 1000, data: { turn: 1, step } })
    await runLlm(coordinator, session, [
      { type: "text-delta", text: "h" },
      { type: "usage", usage: { inputTokens: 10 * step, outputTokens: step, cacheReadTokens: 2 } },
      { type: "finish", reason: { kind: "stop" } }
    ])
    coordinator.onSessionEvent(session, { type: "step/end", time: 1500 + step * 1000, data: { turn: 1, step } })
  }
  coordinator.onSessionEvent(session, { type: "turn/end", time: 5000, data: { turn: 1, reason: { kind: "stop" } } })

  const llmEvents = events.filter((e) => e.spanKind === "LLM")
  const agent = events.find((e) => e.spanKind === "AGENT")!
  assert.deepEqual(
    llmEvents.map((e) => e.inputTokens),
    [12, 22],
    "两次 LLM 调用各计本次用量"
  )
  assert.equal(agent.inputTokens, undefined, "经确认 AGENT 不上报回合累计 Token，避免与 LLM 的 Token 重复计算")
  assert.equal(agent.outputTokens, undefined)
  assert.equal(agent.modelName, undefined)
  assert.equal(agent.ttftSeconds, undefined)
})

test("LLM 失败：finish 带失败码时 LLM / 步骤 / AGENT 事件按同一失败码分类", async () => {
  const { coordinator, session, events } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  await runLlm(coordinator, session, [
    { type: "finish", reason: { kind: "error", failure: { message: "slow down", code: "RATE_LIMIT" } } }
  ])
  coordinator.onSessionEvent(session, { type: "step/end", time: 1500, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, { type: "turn/end", time: 1600, data: { turn: 1, reason: { kind: "stop" } } })
  assert.deepEqual(
    events.map((e) => [e.spanKind, e.errorType]),
    [
      ["LLM", "rate_limit"],
      ["STEP", "rate_limit"],
      ["AGENT", "rate_limit"]
    ]
  )
  assert.equal(events[0].ttftSeconds, undefined, "没有首 token 就没有 TTFT")
})

test("LLM 失败：流中抛出的 HarnessError 保留稳定失败码", async () => {
  const { coordinator, session, events } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  const throwing = () =>
    (async function* () {
      yield { type: "text-delta", text: "x" }
      throw Object.assign(new Error("deadline"), { code: "TIMEOUT" })
    })()
  await assert.rejects(async () => {
    for await (const _ of coordinator.interceptLlm({ sessionId: "s1", provider: "p", model: "m" }, throwing)) {
      // drain
    }
  })
  assert.equal(events.length, 1)
  assert.equal(events[0].spanKind, "LLM")
  assert.equal(events[0].errorType, "timeout")
  assert.equal(events[0].modelName, "m")
  assert.ok(events[0].ttftSeconds !== undefined, "抛错前已产出首 token")
})

test("用户取消：ABORTED 的调用仍计数但不计入错误", async () => {
  const { coordinator, session, events } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  await runLlm(coordinator, session, [
    { type: "text-delta", text: "h" },
    { type: "finish", reason: { kind: "aborted", failure: { message: "cancelled", code: "ABORTED" } } }
  ])
  coordinator.onSessionEvent(session, { type: "turn/end", time: 1400, data: { turn: 1, reason: { kind: "aborted" } } })
  assert.deepEqual(
    events.map((e) => [e.spanKind, e.errorType]),
    [
      ["LLM", undefined],
      ["STEP", undefined],
      ["AGENT", undefined]
    ]
  )
})

test("工具失败：工具 / 步骤 / AGENT 事件均为 tool_error", async () => {
  const { coordinator, session, events } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 1200,
    data: { turn: 1, step: 1, name: "bash", callId: "c1", arguments: "{}" }
  })
  coordinator.onSessionEvent(session, {
    type: "tool/result",
    time: 1300,
    data: {
      turn: 1,
      step: 1,
      error: { name: "ToolError", code: "E_FAIL" },
      message: { source: { callId: "c1" }, content: [] }
    }
  })
  coordinator.onSessionEvent(session, { type: "turn/end", time: 1400, data: { turn: 1, reason: { kind: "stop" } } })
  assert.deepEqual(
    events.map((e) => [e.spanKind, e.errorType]),
    [
      ["TOOL", "tool_error"],
      ["STEP", "tool_error"],
      ["AGENT", "tool_error"]
    ]
  )
})

test("turn 级失败：按 turn/end 的失败码分类，优先于子调用失败", async () => {
  const { coordinator, session, events } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  await runLlm(coordinator, session, [
    { type: "finish", reason: { kind: "error", failure: { message: "x", code: "RATE_LIMIT" } } }
  ])
  coordinator.onSessionEvent(session, {
    type: "turn/end",
    time: 1500,
    data: { turn: 1, reason: { kind: "error", error: { message: "unloading", code: "PLUGIN_UNLOADED" } } }
  })
  assert.deepEqual(
    events.map((e) => [e.spanKind, e.errorType]),
    [
      ["LLM", "rate_limit"],
      ["STEP", "rate_limit"],
      ["AGENT", "internal_error"]
    ]
  )
})

test("指标回调抛错不影响 turn 正常完成与 trace 上报", async () => {
  const { coordinator, session, completed } = setup()
  coordinator.onMetricEvent = () => {
    throw new Error("boom")
  }
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  await runLlm(coordinator, session, textThenStop)
  coordinator.onSessionEvent(session, { type: "turn/end", time: 1200, data: { turn: 1, reason: { kind: "stop" } } })
  assert.deepEqual(completed, [3], "trace 事件（turn / llm.request / llm.response）照常上报")
})

test("LLM 限流后重试成功：失败的 attempt 仍计入 LLM 失败，步骤与 AGENT 不计失败", async () => {
  const { coordinator, session, events } = setup()
  const reported: TurnEventRecord[][] = []
  coordinator.onTurnComplete = (turnEvents) => {
    reported.push(turnEvents)
    return undefined
  }
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  // 第一次 attempt 被限流
  await runLlm(coordinator, session, [
    { type: "finish", reason: { kind: "error", failure: { message: "slow down", code: "RATE_LIMIT" } } }
  ])
  // DSH 自动重试：同一步骤内的第二次 attempt 成功
  await runLlm(coordinator, session, textThenStop)
  coordinator.onSessionEvent(session, { type: "step/end", time: 1500, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, { type: "turn/end", time: 1600, data: { turn: 1, reason: { kind: "stop" } } })

  assert.deepEqual(
    events.map((e) => [e.spanKind, e.errorType]),
    [
      ["LLM", "rate_limit"],
      ["LLM", undefined],
      ["STEP", undefined],
      ["AGENT", undefined]
    ],
    "失败的 attempt 计入 LLM 失败次数；步骤与 AGENT 以最终结果为准，不计失败"
  )
  const responses = reported[0].filter((e) => e["event.name"] === "llm.response")
  assert.equal(responses.length, 2)
  assert.equal(responses[0]["error.type"], "RATE_LIMIT", "失败的 attempt 自身保留失败信息（其 chat span 仍为 ERROR）")
  assert.equal(responses[0]["dsh.llm.retry_recovered"], true, "被重试覆盖的失败 attempt 打上标记，span 状态据此忽略它")
  assert.equal(responses[1]["dsh.llm.retry_recovered"], undefined)
})

test("LLM 重试后仍失败：步骤与 AGENT 仍计失败", async () => {
  const { coordinator, session, events } = setup()
  const rateLimited = [
    { type: "finish", reason: { kind: "error", failure: { message: "slow down", code: "RATE_LIMIT" } } }
  ]
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  await runLlm(coordinator, session, rateLimited)
  await runLlm(coordinator, session, rateLimited)
  coordinator.onSessionEvent(session, { type: "step/end", time: 1500, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, { type: "turn/end", time: 1600, data: { turn: 1, reason: { kind: "stop" } } })
  assert.deepEqual(
    events.map((e) => [e.spanKind, e.errorType]),
    [
      ["LLM", "rate_limit"],
      ["LLM", "rate_limit"],
      ["STEP", "rate_limit"],
      ["AGENT", "rate_limit"]
    ]
  )
})

test("子 agent 的 turn 也计为 AGENT 调用，conversation_id 取子会话 ID", async () => {
  const { coordinator, events } = setup()
  const child = { id: "child-1", header: { parentSession: "s1" } }
  coordinator.adoptSession(child)
  coordinator.onSessionEvent(child, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(child, { type: "turn/end", time: 1300, data: { turn: 1, reason: { kind: "stop" } } })
  const agent = events.find((e) => e.spanKind === "AGENT")
  assert.ok(agent, "子 agent turn 产出 AGENT 事件")
  assert.equal(agent.conversationId, "child-1")
  assert.equal(agent.durationSeconds, 0.3)
})

test("会话被替代导致进行中的调用被强制结束：计入失败，被强制结束的调用（含工具）归 internal_error", () => {
  const { coordinator, session, events } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 1200,
    data: { turn: 1, step: 1, name: "bash", callId: "c1", arguments: "{}" }
  })
  // 同一会话开始新一轮 turn：上一轮被 interrupted 收尾
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1300, data: { turn: 2 } })
  assert.deepEqual(
    events.map((e) => [e.spanKind, e.errorType]),
    [
      ["TOOL", "internal_error"],
      ["STEP", "internal_error"],
      ["AGENT", "internal_error"]
    ],
    "被 harness 强制结束不是工具自身失败：与同场景的 LLM 一致归 internal_error，不记成 tool_error"
  )
})

test("用户取消时工具仍在执行：被强制结束的调用计入次数与耗时，但不计入错误", () => {
  const { coordinator, session, events } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 1200,
    data: { turn: 1, step: 1, name: "bash", callId: "c1", arguments: "{}" }
  })
  coordinator.onSessionEvent(session, { type: "turn/end", time: 2000, data: { turn: 1, reason: { kind: "aborted" } } })
  assert.deepEqual(
    events.map((e) => [e.spanKind, e.errorType]),
    [
      ["TOOL", undefined],
      ["STEP", undefined],
      ["AGENT", undefined]
    ],
    "取消不是调用失败：避免错误率告警因用户主动停止而误报"
  )
  assert.equal(events[0].durationSeconds, 0.8, "被取消的工具调用仍计入耗时")
})

test("用户取消前已有真实失败的子调用：该子调用仍计错，步骤与 AGENT 沿用其分类", () => {
  const { coordinator, session, events } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 1200,
    data: { turn: 1, step: 1, name: "bash", callId: "c1", arguments: "{}" }
  })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 1250,
    data: { turn: 1, step: 1, name: "bash", callId: "c2", arguments: "{}" }
  })
  coordinator.onSessionEvent(session, {
    type: "tool/result",
    time: 1300,
    data: {
      turn: 1,
      step: 1,
      error: { name: "ToolError", code: "E_FAIL" },
      message: { source: { callId: "c1" }, content: [] }
    }
  })
  // 第二个工具尚未返回时用户取消
  coordinator.onSessionEvent(session, { type: "turn/end", time: 2000, data: { turn: 1, reason: { kind: "aborted" } } })
  assert.deepEqual(
    events.map((e) => [e.spanKind, e.errorType]),
    [
      ["TOOL", "tool_error"],
      ["TOOL", undefined],
      ["STEP", "tool_error"],
      ["AGENT", "tool_error"]
    ],
    "真实失败不被取消掩盖；被取消的调用本身不计错"
  )
})
