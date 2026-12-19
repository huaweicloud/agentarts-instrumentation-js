// 探针自监控（health.ts）单元测试：通道计数、丢弃量推导、快照深拷贝、摘要行。
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  addDropped,
  healthSnapshot,
  healthSummaryLine,
  noteObserverError,
  recordExportEnqueued,
  recordExportFailure,
  recordExportPartial,
  recordExportRetry,
  recordExportSuccess,
  resetHealth,
  setMetricGauges,
  setQueueDepth,
  setTracePending,
  setSuppressedLogs
} from "../health.js"
import { REDACTED_PLACEHOLDER, setRedactedValues } from "../logger.js"

test("resetHealth：每次初始化后计数从零开始并记录起始时间", () => {
  resetHealth("1.0.2", 1_000)
  recordExportEnqueued("trace", 5)
  assert.equal(healthSnapshot(2_000).channels.trace.enqueued, 5)
  resetHealth("1.0.3", 5_000)
  const snapshot = healthSnapshot(6_000)
  assert.equal(snapshot.version, "1.0.3")
  assert.equal(snapshot.channels.trace.enqueued, 0)
  assert.equal(snapshot.startedAt, 5_000)
  assert.equal(snapshot.uptimeSeconds, 1)
})

test("trace 通道：入队、导出成功 / 失败、重试与时间戳", () => {
  resetHealth("t", 0)
  for (let i = 0; i < 10; i++) recordExportEnqueued("trace", 1)
  setQueueDepth("trace", 4)
  recordExportRetry("trace", new Error("14 UNAVAILABLE"))
  recordExportSuccess("trace", 6)
  const trace = healthSnapshot(1_000).channels.trace
  assert.equal(trace.enqueued, 10)
  assert.equal(trace.exported, 6)
  assert.equal(trace.exportOk, 1)
  assert.equal(trace.exportFail, 0)
  assert.equal(trace.retries, 1)
  assert.equal(trace.queueDepth, 4)
  assert.equal(trace.dropped, 0, "入队 10 = 导出 6 + 队列 4，没有丢弃")
  assert.equal(trace.lastSuccessTs !== null, true)
  assert.match(trace.lastError ?? "", /UNAVAILABLE/)

  recordExportFailure("trace", new Error("DEADLINE_EXCEEDED"))
  const failed = healthSnapshot(1_000).channels.trace
  assert.equal(failed.exportFail, 1)
  assert.equal(failed.exported, 6, "失败的导出不计入已导出")
  assert.equal(failed.lastError, "DEADLINE_EXCEEDED")
  assert.ok(failed.lastFailureTs! >= failed.lastSuccessTs!)
})

test("trace 丢弃量：入队 − 已导出 − 当前队列深度（扣除导出中与待补报），队列清空后仍保留历史丢弃量", () => {
  resetHealth("t", 0)
  recordExportEnqueued("trace", 100)
  setQueueDepth("trace", 10)
  // 导出成功 80 条：10 条在队列里，剩下 10 条是被队列满丢弃的
  recordExportSuccess("trace", 80)
  assert.equal(healthSnapshot().channels.trace.dropped, 10)
  setQueueDepth("trace", 0)
  assert.equal(healthSnapshot().channels.trace.dropped, 20, "队列清空后，仍在队列里的 10 条若未导出也计为丢弃")
  addDropped("trace", 3)
  assert.equal(healthSnapshot().channels.trace.dropped, 23)
  // 导出数不会超过入队数产生负的丢弃量
  resetHealth("t", 0)
  recordExportSuccess("trace", 5)
  assert.equal(healthSnapshot().channels.trace.dropped, 0)
})

test("trace 丢弃量：导出中与等待补报的 span 不计为丢弃，离开缓冲且未导出时才计为丢弃", () => {
  resetHealth("t", 0)
  recordExportEnqueued("trace", 100)
  // 64 条正在导出、36 条还在队列里：此时没有任何丢失
  setQueueDepth("trace", 36)
  setTracePending(64, 0, 0)
  assert.equal(healthSnapshot().channels.trace.dropped, 0, "导出中的 span 不是丢弃")
  // 这 64 条导出失败，进入内存缓冲等待补报：仍然不是丢失
  setTracePending(0, 64, 0)
  assert.equal(healthSnapshot().channels.trace.dropped, 0, "等待补报的 span 不是丢弃")
  // 补报成功 40 条，其余 24 条因超过缓存时限被丢弃
  recordExportSuccess("trace", 40)
  setTracePending(0, 0, 40)
  const trace = healthSnapshot().channels.trace
  assert.equal(trace.dropped, 24)
  assert.equal(trace.buffered, 0)
  assert.equal(trace.resent, 40)
})

test("metrics 通道：分块部分成功时 exported 计入已成功的部分，整体记一次失败", () => {
  resetHealth("t", 0)
  recordExportEnqueued("metrics", 120)
  recordExportPartial("metrics", 80, new Error("chunk 2 failed"))
  const metrics = healthSnapshot().channels.metrics
  assert.equal(metrics.exported, 80)
  assert.equal(metrics.exportFail, 1)
  assert.equal(metrics.exportOk, 0)
  assert.equal(metrics.lastError, "chunk 2 failed")
})

test("观测面异常与指标管道计数进入快照；错误文本经过凭据脱敏并截断", () => {
  resetHealth("t", 0)
  setRedactedValues(["super-secret-token-000"])
  try {
    noteObserverError(new Error(`failed with super-secret-token-000 ${"x".repeat(500)}`))
    noteObserverError("plain string error")
    setMetricGauges({ foldedOther: 7, seriesCapFolded: 2, labelsTruncated: 1, pendingWindows: 1, resentWindows: 3 })
    setSuppressedLogs(11)
    const snapshot = healthSnapshot()
    assert.equal(snapshot.observer.errors, 2)
    assert.equal(snapshot.observer.lastError, "plain string error")
    assert.equal(snapshot.observer.suppressedLogs, 11)
    assert.deepEqual(snapshot.metrics, { foldedOther: 7, seriesCapFolded: 2, labelsTruncated: 1, pendingWindows: 1, resentWindows: 3 })
    noteObserverError(new Error("again super-secret-token-000"))
    const lastError = healthSnapshot().observer.lastError!
    assert.equal(lastError.includes("super-secret-token-000"), false)
    assert.ok(lastError.includes(REDACTED_PLACEHOLDER))
    assert.ok(lastError.length <= 300, "错误文本应截断到 300 字符以内")
  } finally {
    setRedactedValues([])
  }
})

test("healthSnapshot 返回深拷贝：修改快照不影响内部计数", () => {
  resetHealth("t", 0)
  const snapshot = healthSnapshot()
  snapshot.channels.trace.exported = 999
  snapshot.metrics.pendingWindows = 999
  snapshot.observer.errors = 999
  const again = healthSnapshot()
  assert.equal(again.channels.trace.exported, 0)
  assert.equal(again.metrics.pendingWindows, 0)
  assert.equal(again.observer.errors, 0)
  // 快照可直接序列化（health.json）
  assert.equal(typeof JSON.stringify(again), "string")
})

test("healthSummaryLine：一行内包含两条通道的关键计数", () => {
  resetHealth("t", 0)
  recordExportEnqueued("trace", 3)
  recordExportSuccess("trace", 3)
  recordExportFailure("metrics", new Error("x"))
  setMetricGauges({ pendingWindows: 2 })
  const line = healthSummaryLine()
  assert.match(line, /trace\[ok=1 fail=0 retries=0 exported=3 dropped=0 queue=0 buffered=0 resent=0\]/)
  assert.match(line, /metrics\[ok=0 fail=1 retries=0 exported=0 dropped=0 pending=2\]/)
  assert.match(line, /observer\[errors=0\]/)
})
