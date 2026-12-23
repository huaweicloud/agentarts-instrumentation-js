// 关闭流程：宿主关闭标记与预算、shutdownOtel（在预算内完成两条通道的最终导出，并留下最终健康快照）。
// 普通卸载（热重载、插件停用）与宿主关闭进程（SIGINT / SIGTERM）走同一条流程，只是预算不同。
import { log, logError } from "../logger.js"
import { healthSummaryLine } from "../health.js"
import { pipelineState, scheduleHealthWrite, syncMetricGauges, waitForHealthWrite } from "./pipeline.js"
import type { HealthRefs } from "./pipeline.js"

/**
 * DSH 宿主关闭进程时留给插件树的总预算，以及探针在宿主关闭路径上的最终导出预算。
 *
 * DSH 在收到 SIGINT / SIGTERM（或主动关闭）后开始卸载整棵插件树，并在 5 秒后无条件
 * `process.exit`（`@deepseek-ai/dsh` 的 profile-boot：`PROCESS_SHUTDOWN_TIMEOUT_MS = 5000`）。
 * 因此插件卸载函数里的最终导出最多只有这 5 秒：普通卸载（热重载、插件停用）使用的
 * SHUTDOWN_TIMEOUT_MS（35s）在这条路径上无法兑现，而且超时的部分来不及输出丢失摘要。
 * 插件在收到信号时调用 markHostShutdown()，关闭流程改用下面这个较小的预算，
 * 给其他插件的卸载与收尾日志留出余量。
 */
export const DSH_HOST_SHUTDOWN_TIMEOUT_MS = 5_000
export const HOST_SHUTDOWN_FLUSH_MS = 3_000

/** 宿主开始关闭进程（收到 SIGINT / SIGTERM）时由插件调用：之后的最终导出按宿主预算进行 */
export function markHostShutdown() {
  if (pipelineState.hostShutdown) return
  pipelineState.hostShutdown = true
  log("[agentarts-dsh] host shutdown signal received; the final flush will use the reduced host shutdown budget")
}

export function isHostShutdown() {
  return pipelineState.hostShutdown
}

/** 关闭流程的预算：宿主关闭路径取 HOST_SHUTDOWN_FLUSH_MS，普通卸载取 SHUTDOWN_TIMEOUT_MS */
export function resolveShutdownBudgetMs(): number {
  return pipelineState.hostShutdown ? HOST_SHUTDOWN_FLUSH_MS : SHUTDOWN_TIMEOUT_MS
}

/** 重新初始化上报管线时清除宿主关闭标记（测试与插件重载用） */
export function resetHostShutdown() {
  pipelineState.hostShutdown = false
}

/**
 * 退出时的 shutdown 超时。
 *
 * MeterProvider.shutdown 自带最后一次采集 + 导出，这里不再额外 forceFlush（会导出两次）；
 * 超时取值盖过单次导出超时（30s）加一次退避，网络不可达时不会无限拖住 DSH 退出。
 */
export const SHUTDOWN_TIMEOUT_MS = 35_000

/**
 * BasicTracerProvider.shutdown() 不接受超时参数，这里用竞速实现有界等待：
 * 超时后不再阻塞退出，后台导出若随后完成也不会有副作用。
 */
export function shutdownWithTimeout(shutdown: () => Promise<void>, timeoutMillis: number, label: string) {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} shutdown timed out after ${timeoutMillis}ms`)), timeoutMillis)
  })
  return Promise.race([shutdown(), timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 关闭上报管线：在关闭预算内完成最终导出，结束时输出健康摘要并把最终快照写入 health.json。
 *
 * - token：initOtel 返回的归属令牌。传入时只有仍持有令牌的调用才会执行关闭——
 *   被替换的旧插件实例不能关闭新实例刚建好的管线；不传则无条件关闭（测试与重新初始化用）。
 * - 预算：普通卸载为 SHUTDOWN_TIMEOUT_MS；宿主进程关闭（SIGINT / SIGTERM）时 DSH 只给插件树
 *   5 秒，改用 HOST_SHUTDOWN_FLUSH_MS。每一步只使用剩余预算，超时的步骤明确记录可能丢失的数据。
 * - 顺序：指标通道与调用链通道并行；调用链先 flush 导出队列、再补报内存缓冲、最后才关闭 provider
 *   （关闭 provider 会关闭 exporter 的 gRPC 通道，之后缓冲里的 span 就发不出去了）。
 * - 先清空管线状态里的引用再异步关闭：关闭过程中的回调不会再碰当前管线，因此紧接着的重新初始化是安全的；
 *   重复调用是空操作。
 */
export async function shutdownOtel(token?: symbol) {
  if (token !== undefined && token !== pipelineState.pipelineToken) {
    log("[agentarts-dsh] OTel pipeline is owned by a newer plugin instance; skipping shutdown")
    return
  }
  pipelineState.pipelineToken = null
  const startedAt = Date.now()
  const budgetMs = resolveShutdownBudgetMs()
  const deadline = startedAt + budgetMs
  const remaining = () => Math.max(0, deadline - Date.now())
  const provider = pipelineState.tracerProvider
  const meter = pipelineState.meterProvider
  // 关闭过程是异步的：await 之后只能使用这里捕获的引用。重新初始化或新实例接管时，
  // 管线状态可能已经指向新管线，旧管线的收尾不能再去读写它们（否则会清掉新管线的 producer，
  // 使新管线的指标失败重发失效）。
  const producer = pipelineState.metricProducer
  const metrics = pipelineState.callMetrics
  const resend = pipelineState.traceResend
  const cancelInFlightExport = pipelineState.cancelInFlightMetricExport
  pipelineState.tracerProvider = null
  pipelineState.tracer = null
  pipelineState.meterProvider = null
  pipelineState.legacyInstruments = null
  pipelineState.callMetrics = null
  pipelineState.metricProducer = null
  pipelineState.cancelInFlightMetricExport = null
  pipelineState.batchSpanProcessor = null
  pipelineState.traceResend = null
  pipelineState.activeSessionsSupplier = null
  if (pipelineState.hostShutdown) {
    log(
      `[agentarts-dsh] host shutdown in progress: final flush budget ${budgetMs}ms (DSH force-exits the process about ${DSH_HOST_SHUTDOWN_TIMEOUT_MS / 1000}s after the shutdown signal)`
    )
  }
  const promises: Promise<void>[] = []
  if (meter) {
    log("[agentarts-dsh] OTel shutting down AOM (Metrics)...")
    // 关闭时仍在重试中的本周期导出：取消它的重试，数据交回补发队列，由下面的最终导出补发。
    // 否则 SDK 会先等这次导出的重试结束（最长到导出超时），而那个窗口既不会补发也不会计入丢弃。
    if (cancelInFlightExport) cancelInFlightExport()
    // 最终导出把未满的当前窗口也取走（时间范围到关闭时刻为止），避免最后一段数据丢失
    if (producer) producer.requestFinalWindow()
    promises.push(
      shutdownWithTimeout(() => meter.shutdown({ timeoutMillis: budgetMs }), budgetMs, "AOM (Metrics)")
        .then(() => {
          log("[agentarts-dsh] OTel AOM shutdown complete")
        })
        .catch((error: unknown) => {
          logError("[agentarts-dsh] OTel AOM shutdown failed:", error)
        })
    )
  }
  if (provider) {
    log("[agentarts-dsh] OTel shutting down APM (Traces)...")
    promises.push(
      (async () => {
        // 1) 先把导出队列里的 span 发出去（不关闭 exporter）
        if (remaining() > 0) {
          await shutdownWithTimeout(() => provider.forceFlush(), remaining(), "APM (Traces) final flush")
        } else {
          logError("[agentarts-dsh] OTel APM final flush skipped: shutdown budget already exhausted")
        }
        // 2) 再补报内存缓冲里的 span：必须在 exporter 关闭之前
        if (resend && resend.stats.spans > 0 && remaining() > 0) {
          const left = await resend.flush(remaining())
          if (left > 0) logError(`[agentarts-dsh] OTel APM resend buffer still holds ${left} span(s) after the final flush`)
        }
        // 3) 最后关闭 provider（会关闭 exporter 的 gRPC 通道）
        if (remaining() > 0) {
          await shutdownWithTimeout(() => provider.shutdown(), remaining(), "APM (Traces) shutdown")
        } else {
          logError("[agentarts-dsh] OTel APM shutdown skipped: shutdown budget already exhausted")
        }
        log("[agentarts-dsh] OTel APM shutdown complete")
      })().catch((error: unknown) => {
        logError("[agentarts-dsh] OTel APM shutdown failed:", error)
      })
    )
  }
  await Promise.allSettled(promises)
  // 调用链：关闭后仍未能发出的缓冲 span 明确记为丢失
  const lostSpans = resend?.close("shutdown before a successful re-send") ?? 0
  if (lostSpans > 0) {
    logError(
      `[agentarts-dsh] ${lostSpans} span(s) failed to export and could not be re-sent before shutdown; their data is lost`
    )
  }
  // 关闭时仍未能重发的指标窗口只能丢弃：明确写出丢弃量，不静默
  const dropped = producer?.discardPending("shutdown before a successful re-export") ?? 0
  if (dropped > 0) {
    logError(
      `[agentarts-dsh] ${dropped} metric unit(s) (pending windows or re-export chunks still in flight) failed to export and could not be re-sent before shutdown; their data is lost`
    )
  }
  // 期间已有新管线接管：健康快照与 health.json 属于新管线，不再用旧管线的计数覆盖
  if (pipelineState.pipelineToken !== null) return
  const finalRefs: HealthRefs = { metrics, producer }
  syncMetricGauges(finalRefs.metrics, finalRefs.producer)
  log(`[agentarts-dsh] OTel shutdown complete in ${Date.now() - startedAt}ms;`, healthSummaryLine())
  // 最终快照落盘后再返回（有界等待）：宿主可能在卸载完成后立刻退出进程
  await waitForHealthWrite(scheduleHealthWrite(true, finalRefs), Math.min(remaining(), 2_000))
}
