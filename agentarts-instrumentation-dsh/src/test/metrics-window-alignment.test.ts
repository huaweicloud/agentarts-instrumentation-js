// 上报周期边界对齐测试：窗口边界固定为自 Unix 纪元（UTC）起的等间隔时刻（整除 60 秒的间隔即整分），
// 采集只取走已经结束的窗口；关闭时的最终导出把未满的当前窗口一并取走。
import { test } from "node:test"
import assert from "node:assert/strict"
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider } from "@opentelemetry/sdk-metrics"
import type { GaugeMetricData } from "@opentelemetry/sdk-metrics"
import { CallMetricsAggregator, MAX_CATCH_UP_WINDOWS, millisToHrTime, nextWindowBoundary } from "../metrics/aggregator.js"
import { GenaiMetricProducer } from "../metrics/producer.js"
import { METRIC_NAMES } from "../metrics/types.js"
import type { CallMetricEvent } from "../metrics/types.js"
import { AlignedPeriodicMetricReader } from "../otel/metrics.js"

const MINUTE = 60_000

const event = (overrides: Partial<CallMetricEvent> = {}): CallMetricEvent => ({
  spanKind: "LLM",
  modelName: "m1",
  conversationId: "c1",
  userId: "u1",
  durationSeconds: 0.5,
  ...overrides
})

/** 窗口的 [起点, 终点]（秒） */
const range = (window: { startTime: [number, number]; endTime: [number, number] }) => [
  window.startTime[0],
  window.endTime[0]
]

test("nextWindowBoundary：自 Unix 纪元起按间隔对齐；整除 60 秒的间隔落在整分", () => {
  assert.equal(nextWindowBoundary(65_000, MINUTE), 120_000)
  assert.equal(nextWindowBoundary(120_000, MINUTE), 180_000, "恰好落在边界上时取下一个边界")
  const tenPastHalf = Date.UTC(2026, 0, 1, 10, 5, 30)
  assert.equal(nextWindowBoundary(tenPastHalf, MINUTE), Date.UTC(2026, 0, 1, 10, 6, 0))
  assert.equal(nextWindowBoundary(tenPastHalf, 10_000), Date.UTC(2026, 0, 1, 10, 5, 40))
  assert.equal(nextWindowBoundary(tenPastHalf, 300_000), Date.UTC(2026, 0, 1, 10, 10, 0))
})

test("对齐窗口：事件按发生时刻归入所在窗口，采集只取走已经结束的窗口", () => {
  // 进程在 01:05 启动：第一个窗口从启动时刻到第一个整分（01:10）
  const aggregator = new CallMetricsAggregator({ windowIntervalMillis: MINUTE }, millisToHrTime(65_000))
  assert.deepEqual(aggregator.takeWindowsForExport(100_000), [], "还没有跨过边界：没有可导出的窗口")

  aggregator.record(event({}), 70_000)
  // 02:05 的事件：跨过 02:00 的边界，[01:05, 02:00) 成为已结束的窗口
  aggregator.record(event({ spanKind: "TOOL", modelName: undefined }), 125_000)

  const windows = aggregator.takeWindowsForExport(130_000)
  assert.equal(windows.length, 1)
  assert.deepEqual(range(windows[0]), [65, 120], "窗口终点是对齐的边界，而不是采集时刻")
  assert.deepEqual(
    windows[0].series.map((s) => s.spanKind),
    ["LLM"],
    "只包含 01:10 之前的事件"
  )

  assert.deepEqual(aggregator.takeWindowsForExport(170_000), [], "03:00 的边界未到：当前窗口的事件不会被提前导出")

  // 之后没有事件：跨过 03:00、04:00 后一次采集得到两个窗口，各自带原始时间范围（第二个只含心跳）
  const idle = aggregator.takeWindowsForExport(245_000)
  assert.deepEqual(idle.map(range), [
    [120, 180],
    [180, 240]
  ])
  assert.deepEqual(
    idle[0].series.map((s) => s.spanKind),
    ["TOOL"]
  )
  assert.equal(idle[1].series.length, 0, "空闲窗口没有活动序列，由心跳补 0")
})

test("对齐窗口：关闭时的最终导出把未满的当前窗口一并取走", () => {
  const aggregator = new CallMetricsAggregator({ windowIntervalMillis: MINUTE }, millisToHrTime(65_000))
  aggregator.record(event({}), 70_000)
  aggregator.requestFinalWindow()
  const windows = aggregator.takeWindowsForExport(100_000)
  assert.equal(windows.length, 1)
  assert.deepEqual(range(windows[0]), [65, 100], "未满的窗口以关闭时刻为终点")
  assert.deepEqual(aggregator.takeWindowsForExport(110_000), [], "最终导出只生效一次：之后的采集仍只取已结束的窗口")
  const later = aggregator.takeWindowsForExport(130_000)
  assert.deepEqual(later.map(range), [[100, 120]], "后续窗口的终点仍然对齐")
  assert.equal(later[0].series.length, 0)
})

test("对齐窗口：长时间挂起后恢复，只补最近若干个窗口的心跳", () => {
  const aggregator = new CallMetricsAggregator({ windowIntervalMillis: MINUTE }, millisToHrTime(0))
  const windows = aggregator.takeWindowsForExport(100 * MINUTE)
  assert.equal(windows.length, MAX_CATCH_UP_WINDOWS)
  assert.deepEqual(range(windows[0]), [(100 - MAX_CATCH_UP_WINDOWS) * 60, (101 - MAX_CATCH_UP_WINDOWS) * 60])
  assert.deepEqual(range(windows[windows.length - 1]), [99 * 60, 100 * 60])
})

test("producer：边界之前采集不导出调用类指标，边界之后导出刚结束的窗口", async () => {
  const clock = { now: 65_000 }
  const aggregator = new CallMetricsAggregator({ windowIntervalMillis: MINUTE }, millisToHrTime(65_000))
  const producer = new GenaiMetricProducer({
    commonLabels: {
      resource_id: "r1",
      resource_type: "agent",
      agentarts_project_id: "p1",
      agentarts_agent_project_id: "ap1",
      probe_version: "t"
    },
    userId: "u1",
    aggregator,
    now: () => clock.now
  })
  aggregator.record(event({}), 70_000)

  clock.now = 100_000
  const before = (await producer.collect()).resourceMetrics.scopeMetrics[0].metrics
  assert.equal(before.length, 0, "窗口尚未结束：调用类指标不会被提前导出")

  clock.now = 121_000
  const after = (await producer.collect()).resourceMetrics.scopeMetrics[0].metrics
  const callCount = after.find((metric) => metric.descriptor.name === METRIC_NAMES.callCount) as GaugeMetricData
  assert.ok(callCount, "边界之后导出调用类指标")
  const active = callCount.dataPoints.find((point) => point.attributes.conversation_id === "c1")!
  assert.equal(active.value, 1)
  assert.deepEqual([active.startTime, active.endTime], [
    [65, 0],
    [120, 0]
  ])

  aggregator.record(event({}), 125_000)
  producer.requestFinalWindow()
  clock.now = 130_000
  const final = (await producer.collect()).resourceMetrics.scopeMetrics[0].metrics
  const finalCount = final.find((metric) => metric.descriptor.name === METRIC_NAMES.callCount) as GaugeMetricData
  const finalActive = finalCount.dataPoints.find((point) => point.attributes.conversation_id === "c1")!
  assert.deepEqual([finalActive.startTime, finalActive.endTime], [
    [120, 0],
    [130, 0]
  ])
})

test("AlignedPeriodicMetricReader：在每个边界之后采集，导出的窗口终点与间隔对齐", async () => {
  const interval = 200
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
  const createdMs = Date.now()
  const aggregator = new CallMetricsAggregator({ windowIntervalMillis: interval }, millisToHrTime(createdMs))
  const producer = new GenaiMetricProducer({
    commonLabels: {
      resource_id: "r1",
      resource_type: "agent",
      agentarts_project_id: "p1",
      agentarts_agent_project_id: "ap1",
      probe_version: "t"
    },
    userId: "u1",
    aggregator
  })
  const reader = new AlignedPeriodicMetricReader(
    { exporter, exportIntervalMillis: interval, exportTimeoutMillis: interval, metricProducers: [producer] },
    interval
  )
  const meter = new MeterProvider({ readers: [reader] })
  try {
    aggregator.record(event({}), Date.now())
    const deadline = Date.now() + 3_000
    while (exporter.getMetrics().length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const exports = exporter.getMetrics()
    assert.ok(exports.length > 0, "边界之后应触发采集")
    const points = exports.flatMap((resourceMetrics) =>
      resourceMetrics.scopeMetrics.flatMap((scope) =>
        (scope.metrics.find((metric) => metric.descriptor.name === METRIC_NAMES.callCount) as GaugeMetricData | undefined)
          ?.dataPoints ?? []
      )
    )
    assert.ok(points.length > 0)
    for (const point of points) {
      const pointStartMs = point.startTime[0] * 1000 + point.startTime[1] / 1e6
      const pointEndMs = point.endTime[0] * 1000 + point.endTime[1] / 1e6
      assert.equal(pointEndMs % interval, 0, `窗口终点 ${pointEndMs} 应与间隔对齐`)
      assert.ok(
        pointEndMs - pointStartMs === interval || Math.abs(pointStartMs - createdMs) < 1,
        "完整的窗口长为一个间隔；首个窗口从启动时刻开始"
      )
    }
  } finally {
    await meter.shutdown()
  }
})
