// 调用链导出失败的内存缓冲（export-resend.ts）与导出包装（createBufferedTraceExport）单元测试：
// 重试耗尽后进入缓冲、网络恢复后先进先出补报、容量与时效封顶、关闭时尽力清空。
import { test } from "node:test"
import assert from "node:assert/strict"
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base"
import { ExportResultCode } from "@opentelemetry/core"
import type { ExportResult } from "@opentelemetry/core"
import { ExportResendBuffer } from "../export-resend.js"
import type { ResendBufferOptions } from "../export-resend.js"
import {
  DEFAULT_RESEND_MAX_AGE_MS,
  DEFAULT_RESEND_MAX_BYTES,
  DEFAULT_RESEND_MAX_SPANS,
  createBufferedTraceExport,
  resolveResendOptions
} from "../otel-reporter.js"

const ok = (): ExportResult => ({ code: ExportResultCode.SUCCESS })
const fail = (message: string): ExportResult => ({ code: ExportResultCode.FAILED, error: new Error(message) })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const fastOptions = (overrides: Partial<ResendBufferOptions> = {}): ResendBufferOptions => ({
  maxSpans: 100,
  maxBytes: 1024 * 1024,
  maxAgeMs: 60_000,
  retryMinMs: 20,
  retryMaxMs: 80,
  ...overrides
})

/** 估算字节 = 条数 × 10，便于构造按字节封顶的场景 */
const estimate = (spans: ReadableSpan[]) => spans.length * 10
const makeSpans = (n: number): ReadableSpan[] =>
  Array.from({ length: n }, () => ({ name: "span" } as unknown as ReadableSpan))

type Callback = (result: ExportResult) => void

/** 按脚本依次成功 / 失败的补报端，并记录每次发送的条数 */
function scriptedSender(script: Array<"ok" | "fail">) {
  const sent: number[] = []
  const sender = (batch: ReadableSpan[], callback: Callback) => {
    sent.push(batch.length)
    callback(script.shift() === "fail" ? fail("network down") : ok())
  }
  return { sender, sent }
}

test("补报：网络恢复后按先进先出补报，一次成功后立即继续发送后续批次", async () => {
  const { sender, sent } = scriptedSender(["ok", "ok"])
  const buffer = new ExportResendBuffer(sender, estimate, fastOptions())
  buffer.push(makeSpans(3))
  buffer.push(makeSpans(2))
  assert.equal(buffer.stats.spans, 5)
  await sleep(80)
  assert.deepEqual(sent, [3, 2], "先进入缓冲的批次先补报")
  const stats = buffer.stats
  assert.equal(stats.spans, 0)
  assert.equal(stats.resentSpans, 5)
  assert.equal(stats.attempts, 2)
  assert.equal(stats.failures, 0)
})

test("补报：失败后按指数退避重试并在上限封顶，成功后退避复位", async () => {
  const { sender } = scriptedSender(["fail", "fail", "fail", "ok"])
  const attemptsAt: number[] = []
  const timed = (batch: ReadableSpan[], callback: Callback) => {
    attemptsAt.push(Date.now())
    sender(batch, callback)
  }
  const buffer = new ExportResendBuffer(timed, estimate, fastOptions({ retryMinMs: 20, retryMaxMs: 50 }))
  buffer.push(makeSpans(4))
  await sleep(280)
  const stats = buffer.stats
  assert.equal(stats.attempts, 4, "首次补报 + 3 次重试")
  assert.equal(stats.failures, 3)
  assert.equal(stats.resentSpans, 4, "最终补报成功")
  const gaps = attemptsAt.slice(1).map((time, index) => time - attemptsAt[index])
  assert.ok(gaps[0] >= 35, `第一次重试应等待约 2 倍起始退避，实际 ${gaps[0]}ms`)
  assert.ok(gaps[1] >= 45, `第二次重试应继续翻倍（封顶 50ms），实际 ${gaps[1]}ms`)
  assert.ok(gaps[2] >= 45 && gaps[2] < 120, `退避封顶后不再增长，实际 ${gaps[2]}ms`)
})

test("容量：条数或字节封顶后丢弃最旧的批次；单批超过总容量直接丢弃", () => {
  const drops: Array<[number, string]> = []
  const { sender } = scriptedSender(["ok"])
  const byCount = new ExportResendBuffer(sender, estimate, fastOptions({ maxSpans: 5 }), (count, reason) =>
    drops.push([count, reason])
  )
  assert.equal(byCount.push(makeSpans(3)), 0)
  assert.equal(byCount.push(makeSpans(3)), 3, "新批次放不下时丢弃最旧的批次")
  assert.equal(byCount.stats.spans, 3)
  assert.equal(byCount.stats.droppedSpans, 3)
  assert.match(drops[0][1], /buffer is full/)
  assert.equal(byCount.push(makeSpans(6)), 6, "单批超过总容量：不缓存，直接丢弃")
  assert.match(drops[1][1], /exceeds the resend buffer capacity/)
  byCount.close("test done")

  const byBytes = new ExportResendBuffer(sender, estimate, fastOptions({ maxBytes: 25 }))
  assert.equal(byBytes.push(makeSpans(2)), 0, "20 字节放得下")
  assert.equal(byBytes.push(makeSpans(2)), 2, "再加 20 字节超过 25 字节上限：丢弃最旧的批次")
  assert.equal(byBytes.stats.spans, 2)
  assert.equal(byBytes.stats.bytes, 20)
  byBytes.close("test done")
})

test("时效：超过最长缓存时间的批次在补报前被丢弃", async () => {
  const { sender, sent } = scriptedSender(["ok"])
  const drops: string[] = []
  const buffer = new ExportResendBuffer(
    sender,
    estimate,
    fastOptions({ retryMinMs: 60, maxAgeMs: 30 }),
    (_, reason) => drops.push(reason)
  )
  buffer.push(makeSpans(2))
  await sleep(120)
  assert.deepEqual(sent, [], "超时的批次不再补报")
  assert.equal(buffer.stats.spans, 0)
  assert.equal(buffer.stats.droppedSpans, 2)
  assert.match(drops[0], /max age/)
})

test("flush 与 close：预算内尽力补报并返回剩余数量；关闭丢弃排队中的批次，在途批次由回调结算", async () => {
  // 补报端一直不回调：模拟网络挂起
  let pendingCallback: Callback | null = null
  const hanging = (_batch: ReadableSpan[], callback: Callback) => {
    pendingCallback = callback
  }
  const drops: Array<[number, string]> = []
  const buffer = new ExportResendBuffer(hanging, estimate, fastOptions(), (count, reason) => drops.push([count, reason]))
  buffer.push(makeSpans(2))
  buffer.push(makeSpans(3))
  const started = Date.now()
  const left = await buffer.flush(40)
  assert.ok(Date.now() - started >= 35, "flush 等到预算用尽才返回")
  assert.equal(left, 5, "挂起的 2 条 + 排队的 3 条都还在缓冲里")
  assert.equal(buffer.close("shutdown"), 3, "关闭时丢弃排队中的批次，在途的 2 条留给它的回调结算")
  assert.deepEqual(
    drops.map(([count]) => count),
    [3]
  )
  pendingCallback?.(fail("still down"))
  assert.equal(buffer.stats.spans, 0)
  assert.equal(buffer.stats.droppedSpans, 5)
  assert.equal(buffer.push(makeSpans(1)), 1, "关闭后进入的批次直接计为丢弃")
})

test("未启用（maxSpans 为 0）时不缓冲，失败的批次直接计为丢弃", () => {
  const { sender, sent } = scriptedSender(["ok"])
  const buffer = new ExportResendBuffer(sender, estimate, fastOptions({ maxSpans: 0 }))
  assert.equal(buffer.enabled, false)
  assert.equal(buffer.push(makeSpans(2)), 2)
  assert.equal(buffer.stats.droppedSpans, 2)
  assert.equal(buffer.stats.spans, 0)
  assert.deepEqual(sent, [])
})

test("导出包装：重试耗尽后进入内存缓冲而不是丢弃，网络恢复后补报成功", async () => {
  let attempts = 0
  const rawExport = (_spans: ReadableSpan[], callback: Callback) => {
    attempts += 1
    callback(fail("14 UNAVAILABLE"))
  }
  const { sender, sent } = scriptedSender(["ok"])
  const buffer = new ExportResendBuffer(sender, estimate, fastOptions())
  const inFlight: number[] = []
  const buffered: Array<[number, number]> = []
  const settled: Array<[number, ExportResult]> = []
  const exportFn = createBufferedTraceExport(
    rawExport,
    1024 * 1024,
    buffer,
    {
      describe: (count) => ({ spanCount: count }),
      onSettled: (exported, result) => settled.push([exported, result]),
      onBuffered: (count, dropped) => buffered.push([count, dropped]),
      onInFlight: (count) => inFlight.push(count)
    },
    [1, 1]
  )

  const result = await new Promise<ExportResult>((resolve) => exportFn(makeSpans(3), resolve))
  assert.equal(result.code, ExportResultCode.FAILED, "对调用方（BatchSpanProcessor）仍如实报告失败")
  assert.equal(attempts, 3, "先做有界重试")
  assert.deepEqual(
    settled.map(([exported]) => exported),
    [0]
  )
  assert.deepEqual(buffered, [[3, 0]], "重试耗尽的 3 条全部进入缓冲，没有因容量丢弃")
  assert.equal(inFlight.at(-1), 0, "导出调用结束后导出中数量回到 0")
  assert.deepEqual(sent, [], "尚未到补报时间")

  await sleep(80)
  assert.deepEqual(sent, [3], "网络恢复后补报")
  assert.equal(buffer.stats.resentSpans, 3)
  buffer.close("test done")
})

test("导出包装：分块导出时某一块失败，该块及其后未发送的块都进入缓冲，已成功的块计数正确", async () => {
  const bigSpan = (index: number) =>
    ({
      name: `span-${index}`,
      kind: 1,
      attributes: { pad: "x".repeat(400) },
      events: [],
      status: { code: 0 }
    }) as unknown as ReadableSpan
  const exportedNames: string[] = []
  let calls = 0
  const rawExport = (spans: ReadableSpan[], callback: Callback) => {
    exportedNames.push(spans.map((span) => span.name).join(","))
    calls += 1
    // 第 1 块成功；第 2 块的三次尝试全部失败
    callback(calls === 1 ? ok() : fail("network down"))
  }
  const { sender, sent } = scriptedSender(["ok", "ok"])
  const buffer = new ExportResendBuffer(sender, estimate, fastOptions())
  const settled: Array<[number, ExportResult]> = []
  const buffered: Array<[number, number]> = []
  const exportFn = createBufferedTraceExport(
    rawExport,
    1000,
    buffer,
    {
      describe: (count, chunk) => ({ spanCount: count, chunk }),
      onSettled: (exported, result) => settled.push([exported, result]),
      onBuffered: (count, dropped) => buffered.push([count, dropped])
    },
    [1, 1]
  )

  const result = await new Promise<ExportResult>((resolve) => exportFn([bigSpan(0), bigSpan(1), bigSpan(2)], resolve))
  assert.equal(result.code, ExportResultCode.FAILED)
  assert.deepEqual(
    settled.map(([exported]) => exported),
    [1],
    "第 1 块已成功导出"
  )
  assert.equal(calls, 4, "第 1 块 1 次 + 第 2 块 3 次尝试；第 3 块不再单独发送")
  assert.deepEqual(buffered, [[2, 0]], "失败的第 2 块与尚未发送的第 3 块都进入缓冲")
  assert.equal(buffer.stats.batches, 2, "按块缓存，补报时仍满足单次导出的字节预算")
  await sleep(80)
  assert.deepEqual(sent, [1, 1], "两块按先进先出补报")
  assert.equal(buffer.stats.resentSpans, 2)
  buffer.close("test done")
})

test("导出包装：全部成功时不进入缓冲", async () => {
  const rawExport = (_spans: ReadableSpan[], callback: Callback) => callback(ok())
  const { sender, sent } = scriptedSender(["ok"])
  const buffer = new ExportResendBuffer(sender, estimate, fastOptions())
  let bufferedCalls = 0
  const settled: Array<[number, ExportResult]> = []
  const exportFn = createBufferedTraceExport(
    rawExport,
    1024 * 1024,
    buffer,
    {
      describe: (count) => ({ spanCount: count }),
      onSettled: (exported, result) => settled.push([exported, result]),
      onBuffered: () => {
        bufferedCalls += 1
      }
    },
    [1, 1]
  )
  const result = await new Promise<ExportResult>((resolve) => exportFn(makeSpans(4), resolve))
  assert.equal(result.code, ExportResultCode.SUCCESS)
  assert.deepEqual(settled, [[4, ok()]])
  assert.equal(bufferedCalls, 0)
  assert.deepEqual(sent, [])
  buffer.close("test done")
})

test("resolveResendOptions：默认值、环境变量覆盖与非法值回退", () => {
  const defaults = resolveResendOptions({})
  assert.equal(defaults.maxSpans, DEFAULT_RESEND_MAX_SPANS)
  assert.equal(defaults.maxBytes, DEFAULT_RESEND_MAX_BYTES)
  assert.equal(defaults.maxAgeMs, DEFAULT_RESEND_MAX_AGE_MS)
  const custom = resolveResendOptions({
    AGENTARTS_TRACE_RESEND_MAX_SPANS: "0",
    AGENTARTS_TRACE_RESEND_MAX_BYTES: "2048",
    AGENTARTS_TRACE_RESEND_MAX_AGE_SECONDS: "5"
  })
  assert.equal(custom.maxSpans, 0, "0 表示关闭缓冲")
  assert.equal(custom.maxBytes, 2048)
  assert.equal(custom.maxAgeMs, 5_000)
  const invalid = resolveResendOptions({
    AGENTARTS_TRACE_RESEND_MAX_SPANS: "many",
    AGENTARTS_TRACE_RESEND_MAX_AGE_SECONDS: "-1"
  })
  assert.equal(invalid.maxSpans, DEFAULT_RESEND_MAX_SPANS)
  assert.equal(invalid.maxAgeMs, DEFAULT_RESEND_MAX_AGE_MS)
})
