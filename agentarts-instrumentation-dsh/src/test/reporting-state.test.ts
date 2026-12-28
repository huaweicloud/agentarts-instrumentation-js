// 上报能力判定测试：未配置 / 半配置 / 完整配置。
import { test } from "node:test"
import assert from "node:assert/strict"
import { resolveReportingState } from "../config.js"

const completeApm = {
  agentarts_agentops_otel_agent_apm_enable: true,
  agentarts_agentops_apm_exporter_endpoint: "https://apm.example",
  agentarts_agentops_apm_token: "t"
}

const completeAom = {
  agentarts_agentops_otel_agent_aom_enable: true,
  agentarts_agentops_aom_exporter_endpoint: "https://aom.example",
  agentarts_agentops_aom_access_code: "c",
  agentarts_agentops_aom_prometheus_id: "p",
  // 既是 AOM 的 projectid 头，也是指标必填公共 Label agentarts_project_id
  agentarts_project_id: "proj-1",
  // 智能体项目 ID：指标必填公共 Label agentarts_agent_project_id（沙箱变量 AGENTARTS_AGENT_PROJECT_ID 或配置项）
  agentarts_agent_project_id: "aproj-1",
  // 指标必填公共 Label resource_id
  agent_resource_id: "agent-1"
}

test("resolveReportingState：无 otel 配置时不就绪", () => {
  const state = resolveReportingState({ enabled: true })
  assert.equal(state.ready, false)
  assert.equal(state.apmEnabled, false)
  assert.equal(state.aomEnabled, false)
  assert.deepEqual(state.missing, [])
})

test("resolveReportingState：APM 完整时只启用 APM", () => {
  const state = resolveReportingState({ enabled: true, otel: { ...completeApm } })
  assert.equal(state.ready, true)
  assert.equal(state.apmEnabled, true)
  assert.equal(state.aomEnabled, false)
})

test("resolveReportingState：AOM 完整时只启用 AOM", () => {
  const state = resolveReportingState({ enabled: true, otel: { ...completeAom } })
  assert.equal(state.ready, true)
  assert.equal(state.apmEnabled, false)
  assert.equal(state.aomEnabled, true)
})

test("resolveReportingState：声明启用但缺端点/凭证时不就绪并给出缺失项", () => {
  const state = resolveReportingState({
    enabled: true,
    otel: { agentarts_agentops_otel_agent_apm_enable: true, agentarts_agentops_apm_token: "t" }
  })
  assert.equal(state.ready, false)
  assert.equal(state.apmEnabled, false)
  assert.equal(state.missing.length, 1)
  assert.match(state.missing[0], /APM/)
})

test("resolveReportingState：AOM 缺少 prometheus id 时不就绪", () => {
  const state = resolveReportingState({
    enabled: true,
    otel: { ...completeAom, agentarts_agentops_aom_prometheus_id: "" }
  })
  assert.equal(state.ready, false)
  assert.equal(state.aomEnabled, false)
  assert.match(state.missing[0], /AOM/)
})

test("resolveReportingState：AOM 缺少项目 ID 时不就绪（agentarts_project_id 是指标必填 Label）", () => {
  const { agentarts_project_id: _omitted, ...withoutProject } = completeAom
  const state = resolveReportingState({ enabled: true, otel: { ...withoutProject } })
  assert.equal(state.ready, false)
  assert.equal(state.aomEnabled, false)
  assert.match(state.missing[0], /project id/)
})

test("resolveReportingState：AOM 缺少 agent_resource_id 时不就绪（resource_id 是指标必填 Label）", () => {
  const { agent_resource_id: _omitted, ...withoutResource } = completeAom
  const state = resolveReportingState({ enabled: true, otel: { ...withoutResource } })
  assert.equal(state.ready, false)
  assert.equal(state.aomEnabled, false)
  assert.match(state.missing[0], /resource id/)
})

test("resolveReportingState：AOM 缺少智能体项目 ID（配置项与沙箱变量都没有）时不就绪（agentarts_agent_project_id 是指标必填 Label）", () => {
  const { agentarts_agent_project_id: _omitted, ...withoutAgentProject } = completeAom
  // 显式传空环境：开发机上可能模拟了沙箱变量，不能让结果依赖进程环境
  const state = resolveReportingState({ enabled: true, otel: { ...withoutAgentProject } }, {})
  assert.equal(state.ready, false)
  assert.equal(state.aomEnabled, false)
  assert.match(state.missing[0], /agent project id/)
})

test("resolveReportingState：未配置智能体项目 ID 但沙箱注入了 AGENTARTS_AGENT_PROJECT_ID 时 AOM 就绪", () => {
  const { agentarts_agent_project_id: _omitted, ...withoutAgentProject } = completeAom
  const state = resolveReportingState({ enabled: true, otel: { ...withoutAgentProject } }, {
    AGENTARTS_AGENT_PROJECT_ID: "sandbox-agent-project"
  })
  assert.equal(state.ready, true)
  assert.equal(state.aomEnabled, true)
  assert.deepEqual(state.missing, [])
})

test("resolveReportingState：只开 APM 时不要求 agent_resource_id", () => {
  const state = resolveReportingState({ enabled: true, otel: { ...completeApm } })
  assert.equal(state.ready, true)
  assert.equal(state.apmEnabled, true)
})

test("resolveReportingState：enabled=false 时即使配置完整也不就绪", () => {
  const state = resolveReportingState({ enabled: false, otel: { ...completeApm } })
  assert.equal(state.ready, false)
  assert.equal(state.apmEnabled, true, "通道本身可用，但总开关关闭")
})

test("resolveReportingState：APM 与 AOM 同时完整时两路都启用", () => {
  const state = resolveReportingState({ enabled: true, otel: { ...completeApm, ...completeAom } })
  assert.equal(state.ready, true)
  assert.equal(state.apmEnabled, true)
  assert.equal(state.aomEnabled, true)
})
