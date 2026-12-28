// 关闭上报管线时取消仍在重试中的指标导出：exportWithRetry 的取消函数、指标导出包装的在途通知。
// 场景：某个上报周期的导出失败后处于 2s / 8s 退避中时插件被卸载。此前这个窗口既不会在最终导出中补发，
// 也不会计入丢弃；现在取消它的重试，数据回到补发队列，由关闭流程的最终导出先补发。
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
import { createResendingMetricExport, exportWithRetry, isExportCancelled } from "../otel-reporter.js"

const ok = (): ExportResult => ({ code: ExportResultCode.SUCCESS })
const fail = (message: string): ExportResult => ({ code: ExportResultCode.FAILED, error: new Error(message) })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 单个数据点的指标数据：取值标识是哪一次采集，结束时间标识原始时间范围 */
const payloadOf = (value: number, endTimeSec: number): ResourceMetrics => ({
  resource: resourceFromAttributes({}),
  scopeMetrics: [
    {
      scope: { name: "probe" },
      metrics: [
        {
          descriptor: { name: "genai_call_count", description: "", unit: "", valueType: ValueType.INT },
          aggregationTemporality: AggregationTemporality.CUMULATIVE,
          dataPointType: DataPointType.GAUGE,
          dataPoints: [{ startTime: [0, 0], endTime: [endTimeSec, 0], attributes: {}, value }]
        }
      ]
    }
  ]
})
const valueOf = (metrics: ResourceMetrics): number => metrics.scopeMetrics[0].metrics[0].dataPoints[0].value as number

function setup(retryBackoffMs: readonly number[]) {
  const common: CommonLabels = {
    resource_id: "r1",
    resource_type: "agent",
    agentarts_project_id: "p1",
    agentarts_agent_project_id: "ap1",
    probe_version: "1.0.2"
  }
  const producer = new GenaiMetricProducer({
    commonLabels: common,
    userId: "u1",
    aggregator: new CallMetricsAggregator({}, millisToHrTime(0))
  })
  /** rawExport 收到的数据点取值，按调用顺序 */
  const sent: number[] = []
  /** 这些序号（从 0 起）的导出调用会失败 */
  const failCalls = new Set<number>()
  const rawExport = (metrics: ResourceMetrics, callback: (result: ExportResult) => void) => {
    const call = sent.length
    sent.push(valueOf(metrics))
    callback(failCalls.has(call) ? fail("14 UNAVAILABLE") : ok())
  }
  let inFlight: (() => void) | null = null
  const settled: ExportResult[] = []
  const sdkResults: ExportResult[] = []
  const exportFn = createResendingMetricExport(
    rawExport,
    10_000,
    () => producer,
    {
      describe: () => ({}),
      onSettled: (result) => settled.push(result),
      onResendSettled: () => {},
      onInFlightChange: (cancel) => {
        inFlight = cancel
      }
    },
    retryBackoffMs
  )
  return {
    producer,
    sent,
    failCalls,
    exportFn,
    get inFlight() {
      return inFlight
    },
    settled,
    sdkResults
  }
}

test("exportWithRetry：取消后立即以 ExportCancelledError 结算一次，不再重试，迟到的结果被忽略", async () => {
  let attempts = 0
  const late: Array<(result: ExportResult) => void> = []
  const results: ExportResult[] = []
  const cancel = exportWithRetry(
    (_payload, callback) => {
      attempts += 1
      // 第一次立即失败（进入退避），之后的调用挂起不回调（模拟正在等待网络）
      if (attempts === 1) callback(fail("14 UNAVAILABLE"))
      else late.push(callback)
    },
    {},
    (result) => results.push(result),
    "T",
    () => ({}),
    undefined,
    undefined,
    [40]
  )
  await sleep(120)
  assert.equal(attempts, 2, "第一次失败后按退避重试")
  assert.equal(results.length, 0)

  cancel()
  assert.equal(results.length, 1, "取消后只结算一次")
  assert.equal(results[0].code, ExportResultCode.FAILED)
  assert.ok(isExportCancelled(results[0].error), "结算原因是导出被取消")
  cancel()
  assert.equal(results.length, 1, "重复取消不再结算")

  // 挂起的那次调用迟到返回成功：数据已交回补发队列，不能再当作导出成功
  late[0](ok())
  assert.equal(results.length, 1, "迟到成功不再结算")
  await sleep(100)
  assert.equal(attempts, 2, "取消后不再发起新的重试")
})

test("指标导出包装：关闭时取消在途重试，数据回到补发队列，并由下一次（最终）导出先补发", async () => {
  const h = setup([60_000])
  h.failCalls.add(0)
  // 第一次采集（取值 1，原始时间范围 0–60s）导出失败，进入退避：此时导出在途
  h.exportFn(payloadOf(1, 60), (result) => h.sdkResults.push(result))
  assert.deepEqual(h.sent, [1])
  assert.equal(h.producer.pendingWindowCount, 0, "重试尚未结束时数据还没有进入补发队列")
  assert.equal(typeof h.inFlight, "function", "在途导出应登记取消函数")

  // 关闭管线：取消在途导出
  h.inFlight!()
  assert.equal(h.producer.pendingWindowCount, 1, "取消后数据回到补发队列")
  assert.equal(h.sdkResults.length, 1)
  assert.equal(h.sdkResults[0].code, ExportResultCode.SUCCESS, "对 SDK 而言这次导出已经结束（数据由探针接管）")
  assert.equal(h.settled.length, 1)
  assert.ok(isExportCancelled(h.settled[0].error), "onSettled 带取消标记：关闭流程据此不把它计为导出失败")
  assert.equal(h.inFlight, null, "取消后不再有在途导出")

  // 关闭流程的最终导出：先补发原来的窗口（取值 1，时间范围不变），再发送当前窗口（取值 2）
  h.exportFn(payloadOf(2, 120), (result) => h.sdkResults.push(result))
  assert.deepEqual(h.sent, [1, 1, 2], "最终导出先补发被取消的窗口，再发当前窗口")
  assert.deepEqual(
    h.settled.slice(1).map((result) => result.code),
    [ExportResultCode.SUCCESS]
  )
  assert.equal(h.producer.pendingWindowCount, 0, "补发成功后队列清空")
  assert.equal(h.producer.discardPending("test end"), 0, "没有需要丢弃的数据")

  // 被取消的那次导出不会再发出迟到的重试
  await sleep(50)
  assert.deepEqual(h.sent, [1, 1, 2])
})

test("指标导出包装：导出不在途时没有取消函数；正常失败的导出不受影响", async () => {
  const h = setup([1, 1])
  // 前三次导出调用（同一窗口的三次尝试）都失败：按原有逻辑进入补发队列，SDK 收到失败
  for (const call of [0, 1, 2]) h.failCalls.add(call)
  const result = await new Promise<ExportResult>((resolve) => h.exportFn(payloadOf(1, 60), resolve))
  assert.deepEqual(h.sent, [1, 1, 1])
  assert.equal(result.code, ExportResultCode.FAILED, "未经取消的失败仍如实报告给 SDK")
  assert.equal(h.sdkResults.length, 0, "回调只结算一次")
  assert.equal(h.producer.pendingWindowCount, 1)
  assert.equal(h.inFlight, null, "导出结束后不再有在途导出")
  assert.ok(!isExportCancelled(h.settled[0].error), "普通失败不带取消标记")
})
