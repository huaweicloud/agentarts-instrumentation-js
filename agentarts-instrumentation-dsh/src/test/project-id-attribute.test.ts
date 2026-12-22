// 项目 ID span 属性测试：配置项 otel.agentarts_project_id 由协调器写进每条 turn 事件的 gen_ai.project.id，
// 再由 buildCommonSpanAttrs 复制到 span 上。它是指标公共 Label agentarts_project_id 对应的 span 属性，
// 与来自沙箱环境变量的项目维度属性 agentarts.project.id 相互独立（见 project-attributes.test.ts）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { DshTraceCoordinator } from "../coordinator.js"
import { buildCommonSpanAttrs } from "../otel-reporter.js"

const silentLogger = { info: () => {}, warn: () => {}, debug: () => {} }

function runTurn(otel: Record<string, string>) {
  const events: any[] = []
  const coordinator = new DshTraceCoordinator(
    { agent_name: "a", features: { debug: false, captureMessageContent: false, linkSubagentTrace: true }, otel },
    "u",
    silentLogger
  )
  coordinator.onTurnComplete = (turnEvents) => {
    events.push(...turnEvents)
    return undefined
  }
  const session = { id: "s1", header: {} }
  coordinator.adoptSession(session)
  coordinator.onSessionEvent(session, { type: "turn/start", time: 1, data: { turn: 1 } })
  coordinator.onSessionEvent(session, { type: "step/start", time: 2, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, {
    type: "tool/call",
    time: 3,
    data: { turn: 1, step: 1, name: "bash", callId: "c1", arguments: "{}" }
  })
  coordinator.onSessionEvent(session, {
    type: "tool/result",
    time: 4,
    data: { turn: 1, step: 1, message: { source: { callId: "c1" }, content: [{ type: "text", text: "ok" }] } }
  })
  coordinator.onSessionEvent(session, { type: "step/end", time: 5, data: { turn: 1, step: 1 } })
  coordinator.onSessionEvent(session, { type: "turn/end", time: 6, data: { turn: 1, reason: { kind: "stop" } } })
  return events
}

test("协调器：配置 otel.agentarts_project_id 后，每条 turn 事件都带 gen_ai.project.id，并复制到 span 属性", () => {
  const events = runTurn({ agentarts_project_id: "proj-1" })
  assert.ok(events.length > 0, "应有 turn 事件")
  for (const event of events) {
    assert.equal(event["gen_ai.project.id"], "proj-1", `${event["event.name"]}：事件带配置的项目 ID`)
    assert.equal(
      buildCommonSpanAttrs(event)["gen_ai.project.id"],
      "proj-1",
      `${event["event.name"]}：gen_ai.project.id 随配置上报到 span`
    )
  }
})

test("协调器：未配置项目 ID 时，事件里的 gen_ai.project.id 为空串，span 上不写该属性", () => {
  const events = runTurn({})
  assert.ok(events.length > 0, "应有 turn 事件")
  for (const event of events) {
    assert.equal(event["gen_ai.project.id"], "")
    assert.equal("gen_ai.project.id" in buildCommonSpanAttrs(event), false, `${event["event.name"]}：不写空值`)
  }
})
