// 指标导出包装（createResendingMetricExport）单元测试：先补发此前失败的数据块并保留原始时间范围、
// 分块导出部分成功时只交回未成功的块、补发中途失败时剩余的块放回队列、后端永久拒绝的数据直接丢弃并计数。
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
import { isPermanentMetricRejection, PERMANENT_REJECTION_REASON } from "../metrics/producer.js"
import type { CommonLabels } from "../metrics/types.js"
import { resetHealth } from "../health.js"
import { countDataPoints, createResendingMetricExport, getHealth } from "../otel-reporter.js"

const ok = (): ExportResult => ({ code: ExportResultCode.SUCCESS })
const fail = (message: string): ExportResult => ({ code: ExportResultCode.FAILED, error: new Error(message) })
/** AOM 对乱序样本的拒绝：底层 Cortex 的 400 原样放在 gRPC UNKNOWN 的错误详情里 */
const CORTEX_OUT_OF_ORDER =
  "2 UNKNOWN: remote write error:cortex returned error status: 400, body: user=p_8a7e: err: out of order sample. timestamp=2026-12-21T07:36:12.701Z, series={__name__=\"genai_call_count\"}"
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
    agentarts_agent_project_id: "ap1",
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
  /** 这些序号（从 0 起）的导出调用会被后端永久拒绝 */
  let rejectCalls = new Set<number>()
  const rawExport = (metrics: ResourceMetrics, callback: (result: ExportResult) => void) => {
    const call = sent.length
    sent.push(metrics)
    if (rejectCalls.has(call)) {
      callback(fail(CORTEX_OUT_OF_ORDER))
      return
    }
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
    },
    rejectFrom: (calls: number[]) => {
      rejectCalls = new Set(calls)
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

test("isPermanentMetricRejection：只把后端的 400 / INVALID_ARGUMENT 当作永久拒绝，网络错误不算", () => {
  assert.equal(isPermanentMetricRejection(new Error(CORTEX_OUT_OF_ORDER)), true)
  assert.equal(isPermanentMetricRejection(new Error("3 INVALID_ARGUMENT: invalid metric")), true)
  assert.equal(isPermanentMetricRejection(new Error("14 UNAVAILABLE: No connection established")), false)
  assert.equal(isPermanentMetricRejection(new Error("4 DEADLINE_EXCEEDED: Deadline exceeded after 30s")), false)
  assert.equal(isPermanentMetricRejection("boom"), false)
  assert.equal(isPermanentMetricRejection(undefined), false)
})

test("补发块被后端永久拒绝：丢弃并计数、不放回队列，其余补发块与本周期数据照常发送", async () => {
  const { producer, sent, resendSettled, exportFn, rejectFrom } = setup(5000)
  producer.settleUnsent(null, [payload(1), payload(1)])
  // 第 1 次调用（补发第一块）被 AOM 以 out of order sample 拒绝；之后的调用成功
  rejectFrom([0])
  const result = await run(exportFn, payload(1))
  assert.equal(result.code, SUCCESS, "本周期数据照常发送")
  assert.equal(sent.length, 3, "补发 2 次 + 本次 1 次：被拒的块不会再被放回队列")
  assert.deepEqual(resendSettled, [
    [FAILED, 1],
    [SUCCESS, 1]
  ])
  assert.equal(producer.pendingWindowCount, 0, "被拒的块不放回队列")
  assert.equal(producer.inFlightResendChunkCount, 0)
  assert.equal(producer.droppedWindowCount, 1, "被拒的块计入丢弃")
  assert.equal(producer.lastDiscardReason, PERMANENT_REJECTION_REASON)
})

test("本周期数据被后端永久拒绝：不进入补发队列，直接计入丢弃", async () => {
  const { producer, sent, settled, exportFn, rejectFrom } = setup(5000)
  // 三次尝试都被拒绝
  rejectFrom([0, 1, 2])
  const result = await run(exportFn, payload(1))
  assert.equal(result.code, FAILED)
  assert.equal(sent.length, 3)
  assert.deepEqual(settled, [[FAILED, 0, 1]])
  assert.equal(producer.pendingWindowCount, 0, "永久拒绝的数据不进入补发队列")
  assert.equal(producer.droppedWindowCount, 1)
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

test("关闭前取走的补发块：成功的不计入丢弃，未结算的在关闭时计入丢弃", () => {
  const { producer } = setup(5000)
  producer.settleUnsent(null, [payload(2), payload(3)])
  assert.equal(producer.takeResendChunks().length, 2)
  assert.equal(producer.pendingWindowCount, 0, "取走后队列清空")
  assert.equal(producer.inFlightResendChunkCount, 2, "两块在途")
  producer.noteResendSuccess()
  assert.equal(producer.inFlightResendChunkCount, 1, "成功一块后不再属于在途")
  // 关闭：仍在途的一块无法确认送达，计入丢弃而不是静默消失
  assert.equal(producer.discardPending("shutdown"), 1)
  assert.equal(producer.droppedWindowCount, 1)
  assert.equal(producer.inFlightResendChunkCount, 0)
})

test("补发中途失败：放回队列的块不再属于在途，关闭时只按队列计数", async () => {
  const { producer, exportFn, failFrom } = setup(5000)
  producer.settleUnsent(null, [payload(1), payload(1)])
  failFrom([0, 1])
  await run(exportFn, payload(1))
  assert.equal(producer.pendingWindowCount, 1, "失败的一块（及其后未尝试的块）被放回")
  assert.equal(producer.inFlightResendChunkCount, 0)
  assert.equal(producer.discardPending("shutdown"), 1, "不会把放回的块重复计一次")
})

test("无法重建的保留快照只丢弃自身：其余单元照常补发，本周期数据照常发送", async () => {
  const { producer, sent, exportFn } = setup(5000)
  // series 含 null：重建数据点时抛错，模拟采集阶段构造失败的快照再次失败
  const poison = { startTime: [0, 0], endTime: [1, 0], series: [null], baseLabelSets: [] } as unknown as Parameters<
    GenaiMetricProducer["settle"]
  >[0]
  const ancillaryErrors: unknown[] = []
  const guarded = new GenaiMetricProducer({
    commonLabels: {
      resource_id: "r1",
      resource_type: "agent",
      agentarts_project_id: "p1",
      agentarts_agent_project_id: "ap1",
      probe_version: "1.0.2"
    },
    userId: "u1",
    aggregator: new CallMetricsAggregator({}, millisToHrTime(0)),
    onAncillaryError: (error) => ancillaryErrors.push(error)
  })
  guarded.settle(poison, false)
  guarded.settleUnsent(null, [payload(1)])
  const sentChunks: ResourceMetrics[] = []
  const exportFn2 = createResendingMetricExport(
    (metrics, callback) => {
      sentChunks.push(metrics)
      callback(ok())
    },
    5000,
    () => guarded,
    { describe: () => ({}), onSettled: () => {}, onResendSettled: () => {} },
    [1, 1]
  )
  const result = await run(exportFn2, payload(1))
  assert.equal(result.code, SUCCESS, "坏单元不影响本周期数据")
  assert.equal(sentChunks.length, 2, "正常的补发块 + 本周期数据")
  assert.equal(guarded.droppedWindowCount, 1, "坏单元被丢弃并计数")
  assert.equal(guarded.lastDiscardReason, "a retained window could not be rebuilt for re-export")
  assert.equal(guarded.pendingWindowCount, 0, "坏单元不会留在队列里卡住后续周期")
  assert.equal(ancillaryErrors.length, 1)
  assert.equal(sent.length, 0)
})

test("取补发块时抛错：记录后本次数据照常发送", async () => {
  const sentChunks: ResourceMetrics[] = []
  const errors: unknown[] = []
  const controller = {
    peekIssued: () => null,
    settleUnsent: () => {},
    takeResendChunks: () => {
      throw new Error("rebuild failed")
    },
    requeueUnsent: () => {},
    noteResendSuccess: () => {},
    rejectUnsent: () => {},
    noteResendRejected: () => {}
  }
  const exportFn = createResendingMetricExport(
    (metrics, callback) => {
      sentChunks.push(metrics)
      callback(ok())
    },
    5000,
    () => controller,
    { describe: () => ({}), onSettled: () => {}, onResendSettled: () => {}, onResendError: (error) => errors.push(error) },
    [1, 1]
  )
  const result = await run(exportFn, payload(1))
  assert.equal(result.code, SUCCESS)
  assert.equal(sentChunks.length, 1, "本次数据已发送")
  assert.equal(errors.length, 1, "取补发块的错误被上报")
})

test("最终健康快照：传入关闭时捕获的 producer 引用时，指标计数不会被当前管线（已置空）覆盖", () => {
  resetHealth("1.0.2", 0)
  const { producer } = setup(5000)
  producer.settleUnsent(null, [payload(1)])
  producer.takeResendChunks()
  assert.equal(producer.resentWindowCount, 1)
  assert.equal(getHealth().metrics.resentWindows, 0, "模块级没有管线时为 0")
  assert.equal(getHealth({ metrics: null, producer }).metrics.resentWindows, 1, "按传入的引用读取")
})
