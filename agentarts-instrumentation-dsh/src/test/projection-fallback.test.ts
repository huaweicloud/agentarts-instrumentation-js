// 投影失败回退与告警限频测试：畸形的 DSH 事件负载不能让事件丢失或把调用误判为失败；
// 观测面异常计入健康计数，日志按类别限频。
import { test } from "node:test"
import assert from "node:assert/strict"
import { resetRateLimits } from "../logger.js"
import { DshTraceCoordinator } from "../coordinator.js"
import { extractToolResultText, mapContent, mapInputMessages, mapOutputMessage, mapToolDefinitions } from "../mapping.js"
import type { CallMetricEvent } from "../metrics/types.js"

function setup() {
  const events: CallMetricEvent[] = []
  const turns: Array<Record<string, any>[]> = []
  const warnings: string[] = []
  const observerErrors: string[] = []
  const logger = {
    info: () => {},
    debug: () => {},
    warn: (message: string) => warnings.push(message)
  }
  const coordinator = new DshTraceCoordinator(
    { agent_name: "a", features: { debug: false, captureMessageContent: true, linkSubagentTrace: true }, otel: {} },
    "u1",
    logger
  )
  coordinator.onMetricEvent = (event) => events.push(event)
  coordinator.onTurnComplete = (turnEvents) => {
    turns.push(turnEvents)
    return undefined
  }
  coordinator.onObserverError = (message) => observerErrors.push(message)
  const session = { id: "s1", header: {} }
  coordinator.adoptSession(session)
  return { coordinator, session, events, turns, warnings, observerErrors }
}

test("投影失败回退：tool/result 的 content 不是数组时仍生成 tool.result 事件，工具不被误判为失败", () => {
  const { coordinator, session, events, turns, observerErrors } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 1200,
    data: { turn: 1, step: 1, name: "bash", callId: "c1", arguments: "{}" }
  })
  // 畸形负载：content 是字符串而不是数组
  coordinator.onSessionEvent(session, {
    type: "tool/result",
    time: 1500,
    data: { turn: 1, step: 1, message: { source: { callId: "c1" }, content: "plain text, not an array" } }
  })
  coordinator.onSessionEvent(session, { type: "step/end", time: 1600, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, { type: "turn/end", time: 1700, data: { turn: 1, reason: { kind: "stop" } } })

  assert.deepEqual(observerErrors, [], "畸形负载不应触发观测面异常")
  const tool = events.find((e) => e.spanKind === "TOOL")!
  assert.equal(tool.errorType, undefined, "工具成功结束，而不是在步骤结束时被强制记为 INTERRUPTED 失败")
  assert.equal(tool.durationSeconds, 0.3)
  const resultEvent = turns[0].find((e) => e["event.name"] === "tool.result")!
  assert.ok(resultEvent, "tool.result 事件仍然生成")
  assert.equal(resultEvent["gen_ai.call.status"], true)
  assert.equal("gen_ai.tool.call.result" in resultEvent, false, "无法解析的结果文本不写入，而不是丢掉整个事件")
  const step = events.find((e) => e.spanKind === "STEP")!
  assert.equal(step.errorType, undefined)
})

test("投影失败回退：tool/result 不带 source 时跳过，不抛错；缺字段的 assistant 消息也能映射", () => {
  const { coordinator, session, turns, warnings } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1000, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 1100, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 1200,
    data: { turn: 1, step: 1, name: "bash", callId: "c1", arguments: "{}" }
  })
  // 非工具来源的消息：没有 callId，无法对应到工具调用
  coordinator.onSessionEvent(session, {
    type: "tool/result",
    time: 1300,
    data: { turn: 1, step: 1, message: { role: "user", content: [] } }
  })
  coordinator.onSessionEvent(session, { type: "assistant/message", time: 1400, data: { turn: 1, step: 1, message: {} } })
  coordinator.onSessionEvent(session, { type: "step/end", time: 1500, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, { type: "turn/end", time: 1600, data: { turn: 1, reason: { kind: "stop" } } })
  assert.deepEqual(warnings, [], "缺字段的消息不应产生告警")
  const root = turns[0][0]
  assert.equal(root["gen_ai.output.messages"], undefined, "空消息没有可上报的文本")
})

test("映射层对畸形输入设防：非数组 content 返回空结果，循环引用不会抛错", () => {
  assert.deepEqual(mapContent(undefined), [])
  assert.deepEqual(mapContent("text"), [])
  assert.deepEqual(mapContent([null, { type: "text", text: "hi" }]), [
    { type: undefined, content: "null" },
    { type: "text", content: "hi" }
  ])
  const circular: any = { type: "custom" }
  circular.self = circular
  assert.equal(mapContent([circular])[0].type, "custom")
  assert.equal(typeof mapContent([circular])[0].content, "string")
  assert.deepEqual(mapInputMessages(undefined), [])
  assert.deepEqual(mapOutputMessage({}, "stop"), { role: undefined, parts: [], finish_reason: "stop" })
  assert.deepEqual(mapToolDefinitions("not an array" as any), [])
  assert.deepEqual(mapToolDefinitions([{ name: "t", description: "d", parameters: { a: 1 } }]), [
    { type: "function", name: "t", content: "d", arguments: '{"a":1}' }
  ])
  assert.equal(extractToolResultText({}), "")
  assert.equal(extractToolResultText(undefined), "")
  assert.equal(extractToolResultText({ content: "raw" }), "")
  assert.equal(extractToolResultText({ content: [{ type: "text", text: "ok" }] }), "ok")
})

test("告警限频：同一类事件处理失败只告警一条，其余累计；观测面异常每次都计数", () => {
  resetRateLimits()
  const { coordinator, session, warnings, observerErrors } = setup()
  coordinator.onSessionEvent(session, { type: "turn/start", time: 900, data: { turn: 1 } })
  // 用户消息的 source 为 null 会让 captureTurnInput 抛错，模拟持续性故障
  for (let i = 0; i < 20; i++) {
    coordinator.onSessionEvent(session, { type: "user/message", time: 1000 + i, data: { source: null, content: [] } })
  }
  assert.equal(observerErrors.length, 20, "每次异常都计入健康计数，不受限频影响")
  assert.equal(warnings.length, 1, "DSH 主日志里同类告警每个窗口只输出一条")
  assert.match(warnings[0], /failed to observe user\/message/)
  // 另一类告警不受影响
  coordinator.onSessionEvent(session, { type: "turn/end", time: 2000, data: { turn: 1, reason: null } })
  const secondKind = warnings.filter((message) => /failed to observe turn\/end/.test(message))
  assert.equal(secondKind.length, 1)
  resetRateLimits()
})
