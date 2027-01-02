// 智能体项目 ID 上报测试：指标公共 Label agentarts_agent_project_id 的取值来源
//（沙箱环境变量 AGENTARTS_AGENT_PROJECT_ID 优先，其次配置项 otel.agentarts_agent_project_id），
// 以及它作为选填公共 Label 出现在每一个导出的数据点上（调用类指标与探针自监控指标）；
// 未配置时数据点仍带该 Label，取值为空串。
// IAM 项目 ID（agentarts_project_id）不再作为 Label 上报（只走 AOM 的 gRPC projectid 头），数据点上不出现。
import { test } from "node:test"
import assert from "node:assert/strict"
import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics"
import type { DataPoint, ResourceMetrics } from "@opentelemetry/sdk-metrics"
import type { ExportResult } from "@opentelemetry/core"
import { initOtel, recordCallMetric, shutdownOtel } from "../otel-reporter.js"
import { LABELS } from "../metrics/types.js"

/** 在 export 时留存导出数据；基类的 shutdown() 会清空内置列表 */
class CapturingMetricExporter extends InMemoryMetricExporter {
  readonly exported: ResourceMetrics[] = []

  override export(items: ResourceMetrics, resultCallback: (result: ExportResult) => void): void {
    this.exported.push(items)
    super.export(items, resultCallback)
  }
}

async function withEnv(values: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key]
    if (values[key] === undefined) delete process.env[key]
    else process.env[key] = values[key]
  }
  try {
    fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/** 只开启指标通道的配置：IAM 项目 ID 与智能体项目 ID 都来自配置项 */
const AOM_CONFIG = {
  agentarts_agentops_otel_agent_apm_enable: false,
  agentarts_agentops_otel_agent_aom_enable: true,
  // 不会被使用：测试传入内存导出器
  agentarts_agentops_aom_exporter_endpoint: "http://127.0.0.1:1",
  agentarts_agentops_aom_access_code: "c",
  agentarts_agentops_aom_prometheus_id: "prom",
  agentarts_project_id: "iam-project",
  agentarts_agent_project_id: "agent-project-from-config",
  agent_resource_id: "agent-1",
  metrics: { exportIntervalSeconds: 60 }
}

/** 初始化指标通道、记录一次调用并关闭（最终导出包含未满的当前窗口），返回导出的数据点属性 */
async function exportOneCall(
  sandboxEnv: Record<string, string | undefined>,
  config: Record<string, unknown> = AOM_CONFIG
) {
  const exporter = new CapturingMetricExporter(AggregationTemporality.CUMULATIVE)
  await withEnv(sandboxEnv, () => {
    initOtel(config, { metricExporter: exporter })
    recordCallMetric({
      spanKind: "LLM",
      modelName: "m1",
      conversationId: "c1",
      userId: "u1",
      durationSeconds: 0.5,
      ttftSeconds: 0.1,
      inputTokens: 3,
      outputTokens: 2
    })
  })
  await shutdownOtel()
  return exporter.exported.flatMap((resource) =>
    resource.scopeMetrics.flatMap((scope) =>
      scope.metrics.flatMap((metric) => (metric.dataPoints as DataPoint<number>[]).map((point) => point.attributes))
    )
  )
}

test("指标通道：agentarts_agent_project_id 取自配置项并出现在每一个数据点上；IAM 项目 ID 不作为 Label 上报", async () => {
  const attributes = await exportOneCall({ AGENTARTS_AGENT_PROJECT_ID: undefined })
  assert.ok(attributes.length > 0, "应有导出的数据点")
  for (const attrs of attributes) {
    assert.equal("agentarts_project_id" in attrs, false, "IAM 项目 ID 不再作为指标 Label 上报（一个项目对应一个 Prometheus 实例）")
    assert.equal(attrs[LABELS.agentProjectId], "agent-project-from-config", "智能体项目 ID 来自配置项")
  }
})

test("指标通道：沙箱注入 AGENTARTS_AGENT_PROJECT_ID 时，Label 取沙箱变量的值而不是配置项", async () => {
  const attributes = await exportOneCall({ AGENTARTS_AGENT_PROJECT_ID: " sandbox-agent-project " })
  assert.ok(attributes.length > 0, "应有导出的数据点")
  for (const attrs of attributes) {
    assert.equal("agentarts_project_id" in attrs, false, "IAM 项目 ID 不作为 Label 上报")
    assert.equal(attrs[LABELS.agentProjectId], "sandbox-agent-project", "智能体项目 ID 以沙箱变量为准（去除首尾空白）")
  }
})

test("指标通道：智能体项目 ID 是选填 Label，配置项与沙箱变量都没有时指标通道照常启用，Label 取值为空串", async () => {
  const { agentarts_agent_project_id: _omitted, ...withoutAgentProject } = AOM_CONFIG
  const attributes = await exportOneCall({ AGENTARTS_AGENT_PROJECT_ID: undefined }, withoutAgentProject)
  assert.ok(attributes.length > 0, "缺少智能体项目 ID 时指标通道仍启用并有数据点")
  for (const attrs of attributes) {
    assert.equal("agentarts_project_id" in attrs, false, "IAM 项目 ID 不作为 Label 上报")
    assert.equal(LABELS.agentProjectId in attrs, true, "选填 Label 仍出现在数据点上")
    assert.equal(attrs[LABELS.agentProjectId], "", "未配置时按空值上报")
  }
})
