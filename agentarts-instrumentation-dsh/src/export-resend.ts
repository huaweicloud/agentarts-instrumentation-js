// 导出失败的内存缓冲：调用链（trace）批次重试耗尽后不立即丢弃，而是进入有界内存缓冲，
// 网络恢复后按先进先出补报。
//
// - 容量按 span 条数与估算字节双重封顶，满了丢弃最旧的批次；
// - 每个批次有最长缓存时间，超时丢弃；
// - 补报按指数退避定时重试（首次 retryMinMs，逐次翻倍，封顶 retryMaxMs），
//   一次成功后立即继续发送后续批次，直到缓冲清空；
// - 只在内存中缓冲：进程退出时未发出的数据会丢失（关闭时会在给定预算内尽力清空）。
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base"
import { ExportResultCode } from "@opentelemetry/core"
import type { ExportResult } from "@opentelemetry/core"

export interface ResendBufferOptions {
  /** 最多缓冲的 span 条数（<= 0 表示不缓冲，失败即丢弃） */
  maxSpans: number
  /** 缓冲的估算字节上限 */
  maxBytes: number
  /** 单个批次的最长缓存时间（毫秒），超时丢弃 */
  maxAgeMs: number
  /** 补报的起始退避与上限（毫秒） */
  retryMinMs: number
  retryMaxMs: number
}

export interface ResendStats {
  /** 当前缓冲的批次数 / span 数 / 估算字节 */
  batches: number
  spans: number
  bytes: number
  /** 补报成功的 span 数 */
  resentSpans: number
  /** 补报的尝试次数与失败次数 */
  attempts: number
  failures: number
  /** 因缓冲关闭、容量不足或超时而被丢弃的 span 数 */
  droppedSpans: number
  /** 最近一次丢弃的原因 */
  lastDropReason: string | null
}

interface PendingBatch {
  spans: ReadableSpan[]
  bytes: number
  enqueuedAt: number
  /** 正在补报中：容量淘汰与关闭时跳过，结果由在途的回调结算 */
  sending: boolean
}

export type ResendSender = (spans: ReadableSpan[], callback: (result: ExportResult) => void) => void

/** 等待补报进度时的轮询间隔（只在 flush 期间使用） */
const FLUSH_POLL_MS = 20

export class ExportResendBuffer {
  private readonly queue: PendingBatch[] = []
  private bytes = 0
  private delayMs: number
  private timer: NodeJS.Timeout | null = null
  private draining = false
  private closed = false
  private resentSpans = 0
  private attempts = 0
  private failures = 0
  private droppedSpans = 0
  private lastDropReason: string | null = null

  constructor(
    private readonly sender: ResendSender,
    private readonly estimateBytes: (spans: ReadableSpan[]) => number,
    private readonly options: ResendBufferOptions,
    private readonly onDrop?: (count: number, reason: string) => void
  ) {
    this.delayMs = Math.max(0, options.retryMinMs)
  }

  /** 是否启用缓冲（maxSpans <= 0 时关闭） */
  get enabled(): boolean {
    return this.options.maxSpans > 0
  }

  get stats(): ResendStats {
    let spans = 0
    for (const batch of this.queue) spans += batch.spans.length
    return {
      batches: this.queue.length,
      spans,
      bytes: this.bytes,
      resentSpans: this.resentSpans,
      attempts: this.attempts,
      failures: this.failures,
      droppedSpans: this.droppedSpans,
      lastDropReason: this.lastDropReason
    }
  }

  /**
   * 缓存一批导出失败的 span（调用方已按单次导出的字节预算切分）。
   * 容量不足时丢弃最旧的批次；返回本次因容量不足（或缓冲已关闭 / 未启用）而丢弃的 span 数。
   */
  push(spans: ReadableSpan[]): number {
    if (spans.length === 0) return 0
    if (this.closed) {
      this.noteDrop(spans.length, "resend buffer is closed")
      return spans.length
    }
    if (!this.enabled) {
      this.noteDrop(spans.length, "resend buffer is disabled")
      return spans.length
    }
    const bytes = this.estimateBytes(spans)
    const { maxSpans, maxBytes } = this.options
    // 单批本身超过总容量：缓存它会挤掉全部已有批次，直接丢弃
    if (spans.length > maxSpans || bytes > maxBytes) {
      this.noteDrop(spans.length, "a single batch exceeds the resend buffer capacity")
      return spans.length
    }
    let dropped = 0
    let bufferedSpans = this.stats.spans
    while (bufferedSpans + spans.length > maxSpans || this.bytes + bytes > maxBytes) {
      const evicted = this.dropOldest("resend buffer is full")
      // 只剩在途批次时无法继续腾出空间：仍然缓存本批，超出量以这一个在途批次为限
      if (evicted === 0) break
      dropped += evicted
      bufferedSpans -= evicted
    }
    this.queue.push({ spans, bytes, enqueuedAt: Date.now(), sending: false })
    this.bytes += bytes
    // 正在补报时无需另约定时器：当前批次结束后会接着发送新进来的批次
    if (!this.draining) this.schedule(this.delayMs)
    return dropped
  }

  /**
   * 在给定预算内尽力补报：立即开始一次补报，缓冲清空或超时后返回仍在缓冲中的 span 数。
   * 供关闭流程使用；不改变缓冲自身的退避状态。
   */
  flush(timeoutMs: number): Promise<number> {
    // 预算已用完时不再发起补报：一次网络调用最长可能挂到导出超时，会拖住进程退出
    if (timeoutMs <= 0 || this.closed) return Promise.resolve(this.stats.spans)
    const deadline = Date.now() + Math.max(0, timeoutMs)
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.draining && this.queue.length > 0) {
      this.delayMs = 0
      this.drain()
    }
    return new Promise((resolve) => {
      const check = () => {
        if (this.closed || this.queue.length === 0 || Date.now() >= deadline) {
          resolve(this.stats.spans)
          return
        }
        const poll = setTimeout(check, FLUSH_POLL_MS)
        poll.unref?.()
      }
      check()
    })
  }

  /** 关闭缓冲：停止补报并丢弃仍在排队的批次，返回丢弃的 span 数。在途批次由其回调自行结算。 */
  close(reason: string): number {
    if (this.closed) return 0
    this.closed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const inFlight = this.queue.find((batch) => batch.sending)
    let dropped = 0
    for (const batch of this.queue) {
      if (batch === inFlight) continue
      dropped += batch.spans.length
      this.noteDrop(batch.spans.length, reason)
    }
    this.queue.length = 0
    this.bytes = 0
    if (inFlight) {
      this.queue.push(inFlight)
      this.bytes = inFlight.bytes
    }
    return dropped
  }

  private drain = () => {
    this.timer = null
    if (this.closed || this.draining) return
    this.draining = true
    this.step()
  }

  /** 发送队首的批次；成功后立即发送下一个，失败则按退避约定下一次补报 */
  private step() {
    if (this.closed) {
      this.draining = false
      return
    }
    const batch = this.queue[0]
    if (batch === undefined) {
      // 缓冲已清空：下一次失败后的退避从起始值重新开始
      this.draining = false
      this.delayMs = Math.max(0, this.options.retryMinMs)
      return
    }
    if (Date.now() - batch.enqueuedAt > this.options.maxAgeMs) {
      this.remove(batch, "waited longer than the resend buffer's max age")
      this.step()
      return
    }
    batch.sending = true
    this.attempts += 1
    let settled = false
    const settle = (result: ExportResult) => {
      if (settled) return
      settled = true
      batch.sending = false
      if (result.code === ExportResultCode.SUCCESS) {
        this.resentSpans += batch.spans.length
        this.remove(batch)
        this.delayMs = Math.max(0, this.options.retryMinMs)
        this.step()
        return
      }
      this.failures += 1
      this.draining = false
      if (this.closed) {
        this.remove(batch, "resend buffer is closed")
        return
      }
      this.delayMs = Math.min(Math.max(this.delayMs, this.options.retryMinMs) * 2, this.options.retryMaxMs)
      this.schedule(this.delayMs)
    }
    try {
      this.sender(batch.spans, settle)
    } catch (error) {
      // 导出器同步抛错视同本次补报失败
      settle({ code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error(String(error)) })
    }
  }

  private schedule(delay: number) {
    if (this.timer || this.closed) return
    // unref：补报定时器不能拖住 DSH 进程退出
    const timer = setTimeout(this.drain, Math.max(0, delay))
    timer.unref?.()
    this.timer = timer
  }

  /** 丢弃最旧的未在途批次，返回其 span 数（没有可丢弃的批次时返回 0） */
  private dropOldest(reason: string): number {
    const batch = this.queue.find((item) => !item.sending)
    if (batch === undefined) return 0
    const count = batch.spans.length
    this.remove(batch, reason)
    return count
  }

  private remove(batch: PendingBatch, reason?: string) {
    const index = this.queue.indexOf(batch)
    if (index >= 0) this.queue.splice(index, 1)
    this.bytes = Math.max(0, this.bytes - batch.bytes)
    if (reason) this.noteDrop(batch.spans.length, reason)
  }

  private noteDrop(count: number, reason: string) {
    this.droppedSpans += count
    this.lastDropReason = reason
    this.onDrop?.(count, reason)
  }
}
