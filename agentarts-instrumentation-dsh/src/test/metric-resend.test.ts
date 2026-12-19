// 指标导出包装（createResendingMetricExport）单元测试：先补发此前失败的数据块并保留原始时间范围、
// 分块导出部分成功时只交回未成功的块、补发中途失败时剩余的块放回队列。
import { test } from "node:test"
import assert from "node:assert/strict"
import { ValueType } from "@opentelemetry/api"
import { ExportResultCode } from "@opentelemetry/core"
import type { ExportResult } from "@opentelemetry/core"
import { AggregationTemporality, DataPointType } from "@opentelemetry/sdk-metrics"
import type { ResourceMetrics } from "@opentelemetry/sdk-metrics"
import { resourceFromAttributes } from "@opentelemetry/resources"
import { CallMetricsAggregator, millisToHrTime } from "../metrics/aggregator.js"
import { GenaiMetricProducer } from "../metrics/producer.js"
import type { CommonLabels } from "../metrics/types.js"
import { countDataPoints, createResendingMetricExport } from "../otel-reporter.js"

const ok = (): ExportResult => ({ code: ExportResultCode.SUCCESS })
const fail = (message: string): ExportResult => ({ code: ExportResultCode.FAILED, error: new Error(message) })
const SUCCESS = ExportResultCode.SUCCESS
const FAILED = ExportResultCode.FAILED

/** 构造含 count 个数据点的指标数据：每个数据点一个指标，便于按块核对数量 */
const payload = (count: number): ResourceMetrics => ({
  resource: resourceFromAttributes({}),
  scopeMetrics: [
    {
      scope: { name: "probe" },
      metrics: Array.from({ length: count }, (_, index) => ({
        descriptor: { name: `metric_${index}`, description: "", unit: "", valueType: ValueType.INT },
        aggregationTemporality: AggregationTemporality.CUMULATIVE,
        dataPointType: DataPointType.GAUGE,
        dataPoints: [{ startTime: [0, 0], endTime: [60, 0], attributes: { index: String(index) }, value: 1 }]
      }))
    }
  ]
})

function setup(maxExportDataPoints: number) {
  const common: CommonLabels = {
    resource_id: "r1",
    resource_type: "agent",
    agentarts_project_id: "p1",
    probe_version: "1.0.2"
  }
  const producer = new GenaiMetricProducer({
    commonLabels: common,
    userId: "u1",
    aggregator: new CallMetricsAggregator({}, millisToHrTime(0))
  })
  const sent: ResourceMetrics[] = []
  /** 这些序号（从 0 起）的导出调用会失败 */
  let failCalls = new Set<number>()
  const rawExport = (metrics: ResourceMetrics, callback: (result: ExportResult) => void) => {
    const call = sent.length
    sent.push(metrics)
    callback(failCalls.has(call) ? fail("network down") : ok())
  }
  const settled: Array<[ExportResultCode, number, number]> = []
  const resendSettled: Array<[ExportResultCode, number]> = []
  const exportFn = createResendingMetricExport(
    rawExport,
    maxExportDataPoints,
    () => producer,
    {
      describe: () => ({}),
      onSettled: (result, exported, total) => settled.push([result.code, exported, total]),
      onResendSettled: (result, dataPoints) => resendSettled.push([result.code, dataPoints])
    },
    [1, 1]
  )
  return {
    producer,
    sent,
    settled,
    resendSettled,
    exportFn,
    failFrom: (calls: number[]) => {
      failCalls = new Set(calls)
    }
  }
}

const run = (exportFn: (metrics: ResourceMetrics, callback: (result: ExportResult) => void) => void, metrics: ResourceMetrics) =>
  new Promise<ExportResult>((resolve) => exportFn(metrics, resolve))

test("整次失败后：下一次导出先原样补发失败的数据，再发送本次数据", async () => {
  const { producer, sent, settled, resendSettled, exportFn, failFrom } = setup(5000)
  const first = payload(3)
  failFrom([0, 1, 2])
  const failed = await run(exportFn, first)
  assert.equal(failed.code, FAILED)
  assert.equal(producer.pendingWindowCount, 1, "失败的导出交回全部数据块")

  // 网络恢复：先补发 first（一次成功），再发送 second
  failFrom([])
  const second = payload(2)
  const recovered = await run(exportFn, second)
  assert.equal(recovered.code, SUCCESS)
  assert.equal(sent.length, 5, "3 次失败尝试 + 1 次补发 + 1 次本次导出")
  assert.equal(sent[3], first, "补发的是原来的数据对象：内容与时间范围都不变，不会并入本次窗口")
  assert.equal(sent[4], second)
  assert.equal(producer.pendingWindowCount, 0)
  assert.deepEqual(settled, [
    [FAILED, 0, 3],
    [SUCCESS, 2, 2]
  ])
  assert.deepEqual(resendSettled, [[SUCCESS, 3]])
})

test("分块导出部分成功：只交回未成功的块，已成功的块不会被重复发送", async () => {
  const { producer, sent, settled, exportFn, failFrom } = setup(2)
  const data = payload(5)
  // 第 1 块（2 个数据点）成功；第 2 块的三次尝试全部失败；第 3 块不再发送
  failFrom([1, 2, 3])
  const result = await run(exportFn, data)
  assert.equal(result.code, FAILED)
  assert.equal(sent.length, 4, "第 1 块 1 次 + 第 2 块 3 次尝试")
  assert.deepEqual(settled, [[FAILED, 2, 5]], "已成功导出 2 个数据点")
  const resends = producer.takeResendChunks()
  assert.equal(resends.length, 2, "需要补发的是第 2、3 块，不包含已成功的第 1 块")
  assert.equal(resends.reduce((sum, chunk) => sum + countDataPoints(chunk), 0), 3)
})

test("补发中途失败：剩余的块放回待补发队列，本次数据照常发送", async () => {
  const { producer, sent, resendSettled, exportFn, failFrom } = setup(5000)
  producer.settleUnsent(null, [payload(1), payload(1)])
  // 第 1 次调用（补发第一块）成功，第 2 次调用（补发第二块）失败；之后正常
  failFrom([1])
  const result = await run(exportFn, payload(1))
  assert.equal(result.code, SUCCESS, "补发失败不影响本次数据的发送")
  assert.equal(sent.length, 3, "补发 2 次 + 本次 1 次")
  assert.deepEqual(resendSettled, [
    [SUCCESS, 1],
    [FAILED, 1]
  ])
  assert.equal(producer.pendingWindowCount, 1, "补发失败的块（含其后未尝试的块）被放回队列")
  assert.equal(producer.takeResendChunks().length, 1)
})
