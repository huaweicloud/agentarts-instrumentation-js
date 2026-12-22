// OTel 上报层：初始化 APM（trace，OTLP gRPC + authentication 头）与
// AOM（metric，OTLP gRPC + Bearer/projectid/promid 头），把 coordinator 聚合的
// EventRecord 转成 AgentArts 规范的 span 层级；指标经自定义 MetricProducer 以
// 周期增量 Gauge（genai_* / agent_*）上报。
import { context, trace, diag, DiagLogLevel, SpanStatusCode, TraceFlags } from "@opentelemetry/api"
import type { AttributeValue, Counter, Gauge, Histogram, Meter, Span, SpanContext, Tracer } from "@opentelemetry/api"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base"
import type { ReadableSpan, SpanExporter, SpanProcessor } from "@opentelemetry/sdk-trace-base"
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics"
import type { MetricData, ResourceMetrics, ScopeMetrics } from "@opentelemetry/sdk-metrics"
import type { ExportResult } from "@opentelemetry/core"
import { ExportResultCode } from "@opentelemetry/core"
import { resourceFromAttributes } from "@opentelemetry/resources"
import { Metadata } from "@grpc/grpc-js"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-grpc"
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-grpc"
import * as fs from "node:fs"
import { log, logError, logDebug, isDebugEnabled, logErrorLimited, redactEndpoint, suppressedLogCount } from "./logger.js"
import { PROBE_VERSION } from "./probe-version.generated.js"
import { DEFAULT_RESOURCE_TYPE, detectDshVersion, resolveMetricsSettings, sanitizeHeaderValue } from "./config.js"
import type { MetricsSettings } from "./config.js"
import { resolveProjectSpanAttributesSafely, StaticAttributesSpanProcessor } from "./project-attributes.js"
import type { RootSpanContext, RootSpanHandle, TurnEventRecord } from "./coordinator.js"
import { CallMetricsAggregator } from "./metrics/aggregator.js"
import type { WindowSnapshot } from "./metrics/aggregator.js"
import { GenaiMetricProducer, isPermanentMetricRejection, PERMANENT_REJECTION_REASON } from "./metrics/producer.js"
import { StateMetricsSampler } from "./metrics/state.js"
import type { CallMetricEvent } from "./metrics/types.js"
import { ExportResendBuffer } from "./export-resend.js"
import type { ResendBufferOptions } from "./export-resend.js"
import { DEFAULT_MAX_CONTENT_CHARS, limitContent } from "./content-limit.js"
import {
  addDropped,
  healthSnapshot,
  healthSummaryLine,
  noteObserverError,
  recordContentLimited,
  recordExportEnqueued,
  recordExportFailure,
  recordExportPartial,
  recordExportRetry,
  recordExportSuccess,
  recordOversizeSpan,
  resetHealth,
  setMetricGauges,
  setQueueDepth,
  setTracePending,
  setSuppressedLogs
} from "./health.js"
import type { ChannelName, ProbeHealth } from "./health.js"

/** AgentArts APM/AOM 上报配置（config.json 的 otel 节点） */
export interface AgentArtsOtelConfig {
  agentarts_agentops_otel_agent_apm_enable?: boolean
  agentarts_agentops_otel_agent_aom_enable?: boolean
  agentarts_project_id?: string
  agent_resource_id?: string
  resource_type?: string
  agentarts_agentops_apm_token?: string
  agentarts_agentops_apm_exporter_endpoint?: string
  agentarts_agentops_aom_access_code?: string
  agentarts_agentops_aom_exporter_endpoint?: string
  agentarts_agentops_aom_prometheus_id?: string
  /** 指标上报设置（缺省时使用 config.ts 的默认值） */
  metrics?: Partial<MetricsSettings> | undefined
}

/**
 * 旧的累计型指标（过渡期双发用）。
 *
 * 新规范要求周期增量 Gauge + genai_* 命名，默认不再上报这些旧指标；
 * 只有 metrics.legacyMetrics=true 时才创建并双发，便于旧看板平滑迁移。
 */
interface LegacyMetricInstruments {
  // LLM metrics
  inputTokens: Counter
  outputTokens: Counter
  totalRequests: Counter
  llmDuration: Histogram
  // 诊断别名：直接上报 agent-ops 查询名 gen_ai_client_operation_duration_seconds
  //（若模型平均耗时 Top5 由此别名生效 → 证明 AOM 对 operation.duration 未自动加 seconds 后缀）
  llmDurationSeconds: Histogram
  ttft: Histogram
  // 下划线别名：AOM 对带点 Histogram 不自动加 _seconds 后缀（opencode 2026-10-12 验证），
  // 平台查询名 gen_ai_server_time_to_first_token_seconds 依赖此别名（对齐 llama metrics.py L35-40）
  ttftSeconds: Histogram
  tbt: Histogram
  // Agent/workflow metrics
  totalAgentRequests: Counter
  agentDuration: Histogram
  // 下划线别名：平台查询名 client_operation_duration_seconds（对齐 llama metrics.py L54-59）
  agentDurationSeconds: Histogram
  // Synchronous Gauges (matching Python reference's meter.create_gauge)
  usageStatusGauge: Gauge
  sessionCountGauge: Gauge
  // Tool metrics
  toolCallTotal: Counter
  toolCallDuration: Histogram
  // 下划线别名：平台查询名 gen_ai_client_tool_call_duration_seconds（对齐 llama metrics.py L83-88）
  toolCallDurationSeconds: Histogram
  toolCallInputTokens: Counter
  toolCallOutputTokens: Counter
  // Skill metrics
  skillCallCount: Counter
  skillDuration: Histogram
  // 下划线别名：平台查询名 gen_ai_skill_duration_seconds（对齐 llama metrics.py L96-101）
  skillDurationSeconds: Histogram
  skillErrorCount: Counter
  // 下划线命名副本：值与 gen_ai.skill.call.count 完全一致，用于验证 AOM 指标名转换规则
  skillCallCountTotal: Counter
}

interface StepUnit {
  stepId: string
  startNano: number
  llmEvents: TurnEventRecord[]
  toolEvents: TurnEventRecord[]
}

let tracerProvider: BasicTracerProvider | null = null
let meterProvider: MeterProvider | null = null
let tracer: Tracer | null = null
let legacyInstruments: LegacyMetricInstruments | null = null
/** 调用类指标累加器（AOM 开启时创建） */
let callMetrics: CallMetricsAggregator | null = null
/** 状态类指标的活跃会话数来源（由 plugin.ts 注入 coordinator） */
let activeSessionsSupplier: (() => number) | null = null
/** 带 BSP 队列引用的 span 处理器（读取队列深度用） */
let batchSpanProcessor: (SpanProcessor & { _finishedSpans?: unknown[]; _maxQueueSize?: number }) | null = null
/** 指标 producer（导出失败窗口保留、健康计数用） */
let metricProducer: GenaiMetricProducer | null = null
/**
 * 当前管线里仍在途（含重试退避）的本周期指标导出的取消函数（导出包装器写入）。
 * 关闭管线时先取消它：数据交回补发队列，由最终导出补发，SDK 也不必再等这次导出的重试结束。
 */
let cancelInFlightMetricExport: (() => void) | null = null
/** 调用链导出失败的内存缓冲（APM 开启时创建；随所属管线一起关闭） */
let traceResend: ExportResendBuffer | null = null
/** 已交给导出器、尚未得到最终结果的 span 数（当前管线的导出包装器写入，用于健康快照） */
let traceInFlightSpans = 0
/** health.json 的输出路径；未配置时不写文件 */
let healthFilePath: string | null = null
let lastHealthWriteTs = 0
/** 当前上报管线的归属令牌：只有持有它的插件实例才能关闭这条管线 */
let pipelineToken: symbol | null = null
let captureContentEnabled = true

function setCaptureContentEnabled(enabled: boolean) {
  captureContentEnabled = enabled
}

function captureContent() {
  return captureContentEnabled
}

const SCOPE_NAME = "agentarts-instrumentation-dsh"

// 导出超时（毫秒）。OTLP 默认 10s，在跨境/弱网链路上不足以完成 TCP+TLS+HTTP/2
// 建链（实测有约 40% 连接超时、需要重试），会导致首个周期丢数据。取 30s 折中：
// 足够覆盖建链重试，又不会让 shutdown 阻塞过久。
const EXPORT_TIMEOUT_MS = 30_000

// 导出重试：BatchSpanProcessor 与 PeriodicExportingMetricReader 在 export 回调报告失败后
// 会直接丢弃这一批数据（不重试）。弱网下 gRPC 建链失败（ETIMEDOUT / UNAVAILABLE）是常见且
// 可恢复的，所以在我们自己的 export 包装里做有界重试，复用同一批 payload，避免丢数据。
const EXPORT_MAX_ATTEMPTS = 3
// 退避需要盖过 grpc-js 通道自身的重连退避：通道进入 TRANSIENT_FAILURE 后，过短的重试
// 会复用同一个坏通道并立即失败（实测 1s/3s 的第二次、第三次尝试都是瞬时失败）。
const EXPORT_RETRY_BACKOFF_MS = [2000, 8000]
/** 重试退避的总时长 */
const EXPORT_RETRY_BACKOFF_TOTAL_MS = EXPORT_RETRY_BACKOFF_MS.reduce((sum, ms) => sum + ms, 0)
/**
 * 一次导出调用（含全部重试）的最大时长：单次超时 × 最大尝试次数 + 退避总和 + 余量。
 *
 * BatchSpanProcessor 与指标 reader 各有自己的导出超时，SDK 默认 30s，小于探针的重试总时长；
 * 若不调大，SDK 会在探针还在重试时先判定导出超时（产生假的 Timeout 日志）。
 */
export const EXPORT_TOTAL_DEADLINE_MS = EXPORT_TIMEOUT_MS * EXPORT_MAX_ATTEMPTS + EXPORT_RETRY_BACKOFF_TOTAL_MS + 1_000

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
/** 宿主关闭路径上的重试策略：最多 2 次尝试、退避 500ms（普通路径为 3 次、2s / 8s） */
const HOST_SHUTDOWN_MAX_ATTEMPTS = 2
const HOST_SHUTDOWN_RETRY_BACKOFF_MS = [500]

let hostShutdown = false

/** 宿主开始关闭进程（收到 SIGINT / SIGTERM）时由插件调用：之后的最终导出按宿主预算进行 */
export function markHostShutdown() {
  if (hostShutdown) return
  hostShutdown = true
  log("[agentarts-dsh] host shutdown signal received; the final flush will use the reduced host shutdown budget")
}

export function isHostShutdown() {
  return hostShutdown
}

/** 关闭流程的预算：宿主关闭路径取 HOST_SHUTDOWN_FLUSH_MS，普通卸载取 SHUTDOWN_TIMEOUT_MS */
export function resolveShutdownBudgetMs(): number {
  return hostShutdown ? HOST_SHUTDOWN_FLUSH_MS : SHUTDOWN_TIMEOUT_MS
}

/** 重新初始化上报管线时清除宿主关闭标记（测试与插件重载用） */
function resetHostShutdown() {
  hostShutdown = false
}

/**
 * 每批导出的 span 数量。
 *
 * OTel 默认 512，但实战中一批 429 个 span 就会超出服务端接收上限而整批失败；
 * 改为 64 可显著降低单批体积，代价是请求数变多（同一轮仍会自动分批）。
 * 可用环境变量 `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` 覆盖。
 */
export const DEFAULT_MAX_EXPORT_BATCH_SIZE = 64

export function resolveExportBatchSize(raw: string | undefined = process.env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_EXPORT_BATCH_SIZE
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 1) {
    logError(`[agentarts-dsh] invalid OTEL_BSP_MAX_EXPORT_BATCH_SIZE "${raw}", using ${DEFAULT_MAX_EXPORT_BATCH_SIZE}`)
    return DEFAULT_MAX_EXPORT_BATCH_SIZE
  }
  return Math.floor(parsed)
}

/**
 * 导出被探针主动取消（关闭上报管线时仍在重试中的导出）。
 * 这不是导出失败：数据已交回补发队列，由关闭流程的最终导出补发。
 */
export class ExportCancelledError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ExportCancelledError"
  }
}

export function isExportCancelled(error: unknown): boolean {
  return error instanceof ExportCancelledError
}

/**
 * 带重试的导出：失败后按退避重试，直到成功或尝试次数用尽。
 * 返回取消函数：关闭管线时用它结束仍在退避中等待的导出（以 ExportCancelledError 结算一次），
 * 之后迟到的结果一律忽略，不会再次结算。
 */
function exportWithRetry<T>(
  rawExport: (payload: T, callback: (result: ExportResult) => void) => void,
  payload: T,
  callback: (result: ExportResult) => void,
  label: string,
  describe: () => Record<string, unknown>,
  onSuccess?: () => void,
  channel?: ChannelName,
  backoffMs: readonly number[] = EXPORT_RETRY_BACKOFF_MS
): () => void {
  // 宿主关闭路径上用更短的重试策略：预算只有几秒，2s / 8s 的退避会耗光它
  const maxAttempts = hostShutdown ? Math.min(HOST_SHUTDOWN_MAX_ATTEMPTS, EXPORT_MAX_ATTEMPTS) : EXPORT_MAX_ATTEMPTS
  const delays = hostShutdown && backoffMs === EXPORT_RETRY_BACKOFF_MS ? HOST_SHUTDOWN_RETRY_BACKOFF_MS : backoffMs
  let attempt = 0
  let settled = false
  let cancelled = false
  let retryTimer: NodeJS.Timeout | null = null
  /** 整个导出（含全部重试）只结算一次 */
  const finish = (result: ExportResult) => {
    if (settled) return
    settled = true
    callback(result)
  }
  const run = () => {
    attempt += 1
    if (attempt === 1) log(`[agentarts-dsh] ${label} exporting`, describe())
    const handleResult = (result: ExportResult) => {
      // 已取消：数据已交回补发队列，迟到的结果（成功或失败）不再结算
      if (cancelled) return
      if (result.code === ExportResultCode.SUCCESS) {
        log(`[agentarts-dsh] ${label} export SUCCESS`, { ...describe(), attempt })
        onSuccess?.()
        finish(result)
        return
      }
      const detail = {
        ...describe(),
        attempt,
        maxAttempts,
        code: result.code,
        error: result.error?.message || "unknown"
      }
      if (attempt < maxAttempts) {
        const delay = delays[Math.min(attempt - 1, delays.length - 1)]
        log(`[agentarts-dsh] ${label} export failed, retrying in ${delay}ms`, detail)
        if (channel) recordExportRetry(channel, result.error)
        // unref：重试定时器不能拖住 DSH 进程退出
        retryTimer = setTimeout(() => {
          retryTimer = null
          if (!cancelled) run()
        }, delay)
        retryTimer.unref?.()
        return
      }
      logError(`[agentarts-dsh] ${label} export FAILED`, detail)
      finish(result)
    }
    try {
      rawExport(payload, handleResult)
    } catch (error) {
      // 导出器同步抛错（如地址非法、通道已关闭）同样按一次失败处理：走重试与健康计数，
      // 不能让异常穿回 SDK 的导出回调（那会绕过重试，也不会计入失败数）
      handleResult({
        code: ExportResultCode.FAILED,
        error: error instanceof Error ? error : new Error(String(error))
      })
    }
  }
  run()
  return () => {
    if (settled || cancelled) return
    cancelled = true
    if (retryTimer) clearTimeout(retryTimer)
    finish({
      code: ExportResultCode.FAILED,
      error: new ExportCancelledError("export cancelled because the reporting pipeline is shutting down")
    })
  }
 }

/**
 * 带计数的 span 处理器：包住 BatchSpanProcessor，记录交给导出队列的 span 数。
 * SDK 的队列满时直接丢弃新 span，探针据此与「已导出数」「当前队列深度」做差得到丢弃量。
 */
class CountingSpanProcessor implements SpanProcessor {
  constructor(private readonly inner: SpanProcessor) {}

  onStart(span: Parameters<SpanProcessor["onStart"]>[0], parentContext: Parameters<SpanProcessor["onStart"]>[1]) {
    this.inner.onStart(span, parentContext)
  }

  onEnd(span: ReadableSpan) {
    recordExportEnqueued("trace", 1)
    this.inner.onEnd(span)
  }

  forceFlush() {
    return this.inner.forceFlush()
  }

  shutdown() {
    return this.inner.shutdown()
  }
}

/** 调用链内存缓冲的默认上限：条数、估算字节、最长缓存时间 */
export const DEFAULT_RESEND_MAX_SPANS = 4096
export const DEFAULT_RESEND_MAX_BYTES = 32 * 1024 * 1024
export const DEFAULT_RESEND_MAX_AGE_MS = 30 * 60_000
/** 补报的退避：首次等待与上限 */
export const RESEND_RETRY_MIN_MS = 5_000
export const RESEND_RETRY_MAX_MS = 60_000

/** 读取调用链内存缓冲的上限（环境变量可覆盖；取非负整数，非法值回退默认） */
export function resolveResendOptions(env: NodeJS.ProcessEnv = process.env): ResendBufferOptions {
  const read = (name: string, fallback: number) => {
    const raw = env[name]
    if (raw === undefined || raw.trim() === "") return fallback
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed < 0) {
      logError(`[agentarts-dsh] invalid ${name} "${raw}", using ${fallback}`)
      return fallback
    }
    return Math.floor(parsed)
  }
  return {
    maxSpans: read("AGENTARTS_TRACE_RESEND_MAX_SPANS", DEFAULT_RESEND_MAX_SPANS),
    maxBytes: Math.max(1024, read("AGENTARTS_TRACE_RESEND_MAX_BYTES", DEFAULT_RESEND_MAX_BYTES)),
    maxAgeMs: read("AGENTARTS_TRACE_RESEND_MAX_AGE_SECONDS", DEFAULT_RESEND_MAX_AGE_MS / 1000) * 1000,
    retryMinMs: RESEND_RETRY_MIN_MS,
    retryMaxMs: RESEND_RETRY_MAX_MS
  }
}

/** 多个 span 的估算字节之和 */
function estimateSpansBytes(spans: readonly ReadableSpan[]): number {
  let total = 0
  for (const span of spans) total += estimateSpanBytes(span)
  return total
}

/** 指标导出包装需要从 producer 使用的补发控制接口 */
export interface MetricResendController {
  peekIssued(): WindowSnapshot | null
  settleUnsent(snapshot: WindowSnapshot | null, unsent: readonly ResourceMetrics[]): void
  takeResendChunks(): ResourceMetrics[]
  requeueUnsent(chunks: readonly ResourceMetrics[]): void
  noteResendSuccess(count?: number): void
  /** 本次导出未发送的数据被后端永久拒绝：计入丢弃，不进入补发队列 */
  rejectUnsent(reason?: string): void
  /** 补发块被后端永久拒绝：计入丢弃，不放回队列 */
  noteResendRejected(count?: number, reason?: string): void
}

/** 指标导出包装的回调：initOtel 把它们接到日志与健康计数上；测试只关心 onSettled / onResendSettled */
export interface MetricExportHooks {
  /** 日志附加字段 */
  describe: (info: { totalDataPoints: number; metricNames: string; chunk?: string }) => Record<string, unknown>
  /** 本次数据的明细日志（仅 debug） */
  describeDetails?: (metrics: ResourceMetrics) => void
  /** 本次采集数据的导出结束（可能部分成功）：exportedPoints 为其中已成功导出的数据点数 */
  onSettled: (result: ExportResult, exportedPoints: number, totalDataPoints: number) => void
  /** 一块此前失败的数据补发结束 */
  onResendSettled: (result: ExportResult, dataPoints: number) => void
  /** 取补发块时出错（producer 内部已按单元隔离，这里是最后一道防线） */
  onResendError?: (error: unknown) => void
  /** 本周期数据的导出开始在途（含重试退避）/ 结束在途：关闭管线时用它取消仍在重试的导出 */
  onInFlightChange?: (cancel: (() => void) | null) => void
}

/**
 * 构造指标导出函数：
 * 1. 先补发此前导出失败的数据块——每块一个独立的导出请求，保留原始时间范围，不会被挪到后来的周期。
 *    每块只尝试一次，失败即停止（网络仍不通时不必逐块等待超时），剩余的块放回待补发队列；
 *    被后端永久拒绝的块（如 AOM 的 `out of order sample`）直接丢弃并计数，不影响其余块的补发；
 * 2. 再发送本次采集的数据（按数据点预算分块、每块有界重试）。某一块失败时，它及其后尚未发送的块
 *    交回 producer 等待补发，已经成功导出的块不会被重复发送；被后端永久拒绝的数据同样直接丢弃并计数。
 */
export function createResendingMetricExport(
  rawExport: (metrics: ResourceMetrics, callback: (result: ExportResult) => void) => void,
  maxExportDataPoints: number,
  producer: () => MetricResendController | null,
  hooks: MetricExportHooks,
  retryBackoffMs: readonly number[] = EXPORT_RETRY_BACKOFF_MS
): (metrics: ResourceMetrics, callback: (result: ExportResult) => void) => void {
  const label = "AOM (Metrics)"
  const namesOf = (metrics: ResourceMetrics) => {
    const names: string[] = []
    for (const scopeMetrics of metrics?.scopeMetrics ?? []) {
      for (const metric of scopeMetrics.metrics ?? []) names.push(metric.descriptor?.name || "unknown")
    }
    return names.join(", ")
  }
  return (metrics, callback) => {
    const controller = producer()
    const issued = controller?.peekIssued() ?? null
    const totalDataPoints = countDataPoints(metrics)
    const metricNames = namesOf(metrics)
    const describe = (chunk?: string) => hooks.describe({ totalDataPoints, metricNames, chunk })
    const describeDetails = () => hooks.describeDetails?.(metrics)
    let exportedPoints = 0
    /** 本次导出因关闭管线被取消：数据已交回补发队列，对 SDK 而言这次导出已经结束 */
    let cancelledForShutdown = false
    const settleMetricExport = (result: ExportResult, unsent: readonly ResourceMetrics[]) => {
      if (result.code !== ExportResultCode.SUCCESS && unsent.length > 0 && isPermanentMetricRejection(result.error)) {
        // 后端永久拒绝（如 AOM 的 out of order sample）：同样的数据再发一次也不会被接受，直接丢弃并计数
        controller?.rejectUnsent(PERMANENT_REJECTION_REASON)
        logErrorLimited(
          "metric-rejected",
          `[agentarts-dsh] ${label} rejected ${unsent.reduce((sum, chunk) => sum + countDataPoints(chunk), 0)} data point(s) permanently; they are dropped instead of being re-sent:`,
          result.error
        )
      } else {
        controller?.settleUnsent(issued, unsent)
        if (isExportCancelled(result.error)) {
          // 关闭管线时取消了仍在重试的导出：不是导出失败，数据留在补发队列里由最终导出补发
          cancelledForShutdown = true
          log(
            `[agentarts-dsh] ${label} export cancelled for shutdown; ${unsent.reduce((sum, chunk) => sum + countDataPoints(chunk), 0)} data point(s) are kept for the final export`
          )
        }
      }
      // 成功时全部数据点都已导出；失败时只计已成功导出的分块
      const exported = result.code === ExportResultCode.SUCCESS ? totalDataPoints : exportedPoints
      hooks.onSettled(result, exported, totalDataPoints)
    }
    /** 结束本次导出：被取消的那次对 SDK 报告为成功（数据已由探针接管），避免 SDK 再报一次导出失败 */
    const resultForSdk = (result: ExportResult): ExportResult =>
      cancelledForShutdown ? { code: ExportResultCode.SUCCESS } : result
    /** 本周期数据的导出开始在途；结束时由导出回调清除 */
    let cancelCurrent: (() => void) | null = null
    const beginInFlight = () => hooks.onInFlightChange?.(cancelCurrent)
    const endInFlight = () => {
      cancelCurrent = null
      hooks.onInFlightChange?.(null)
    }
    // 按数据点预算切分，避免单条 gRPC 消息超过服务端接收上限
    const chunks = splitResourceMetricsByDataPoints(metrics, maxExportDataPoints)
    /** 发送本次采集的数据：单块直接导出，多块顺序导出；某一块失败时，它及其后未发送的块都交回 producer */
    const sendCurrent = () => {
      if (chunks.length <= 1) {
        cancelCurrent = exportWithRetry(
          rawExport,
          metrics,
          (result) => {
            endInFlight()
            settleMetricExport(result, result.code === ExportResultCode.SUCCESS ? [] : [metrics])
            callback(resultForSdk(result))
          },
          label,
          describe,
          describeDetails,
          "metrics",
          retryBackoffMs
        )
        beginInFlight()
        return
      }
      log(`[agentarts-dsh] ${label} splitting export by data points`, {
        totalDataPoints,
        chunks: chunks.length,
        maxExportDataPoints
      })
      let index = 0
      const sendNext = () => {
        if (index >= chunks.length) {
          const result = { code: ExportResultCode.SUCCESS }
          settleMetricExport(result, [])
          callback(resultForSdk(result))
          return
        }
        const chunk = chunks[index]
        index += 1
        cancelCurrent = exportWithRetry(
          rawExport,
          chunk,
          (result) => {
            endInFlight()
            if (result.code !== ExportResultCode.SUCCESS) {
              // 失败的这一块（index - 1）及其后尚未发送的分块都需要补发
              settleMetricExport(result, chunks.slice(index - 1))
              callback(resultForSdk(result))
              return
            }
            exportedPoints += countDataPoints(chunk)
            sendNext()
          },
          label,
          () => describe(`${index}/${chunks.length}`),
          index === 1 ? describeDetails : undefined,
          "metrics",
          retryBackoffMs
        )
        beginInFlight()
      }
      sendNext()
    }
    // 取补发块失败不能影响本次数据的发送：补发队列的问题只记录，不中断导出
    let resends: ResourceMetrics[] = []
    try {
      resends = controller?.takeResendChunks() ?? []
    } catch (error) {
      hooks.onResendError?.(error)
    }
    const sendResends = (index: number) => {
      if (index >= resends.length) {
        sendCurrent()
        return
      }
      const chunk = resends[index]
      const position = `${index + 1}/${resends.length}`
      log(`[agentarts-dsh] ${label} re-sending data left over from a failed export`, {
        dataPoints: countDataPoints(chunk),
        metricNames: namesOf(chunk),
        ...hooks.describe({ totalDataPoints: countDataPoints(chunk), metricNames: namesOf(chunk), chunk: position })
      })
      let settled = false
      const settleResend = (result: ExportResult) => {
        if (settled) return
        settled = true
        hooks.onResendSettled(result, countDataPoints(chunk))
        if (result.code === ExportResultCode.SUCCESS) {
          controller?.noteResendSuccess()
          sendResends(index + 1)
          return
        }
        if (isPermanentMetricRejection(result.error)) {
          // 后端永久拒绝这一块（如按原始时间补发时 AOM 的 out of order sample）：丢弃并计数，继续补发其余块
          controller?.noteResendRejected(1, PERMANENT_REJECTION_REASON)
          logErrorLimited(
            "metric-rejected",
            `[agentarts-dsh] ${label} rejected a re-exported chunk permanently; its ${countDataPoints(chunk)} data point(s) are dropped:`,
            result.error
          )
          sendResends(index + 1)
          return
        }
        controller?.requeueUnsent(resends.slice(index))
        sendCurrent()
      }
      try {
        rawExport(chunk, settleResend)
      } catch (error) {
        settleResend({
          code: ExportResultCode.FAILED,
          error: error instanceof Error ? error : new Error(String(error))
        })
      }
    }
    sendResends(0)
  }
}

/** 调用链导出包装的回调：initOtel 把它们接到日志与健康计数上；测试只关心 onSettled / onBuffered */
export interface TraceExportHooks {
  describe: (count: number, chunk?: string) => Record<string, unknown>
  /** 一次导出调用（可能含多个分块）结束：exportedCount 为其中已成功导出的 span 数 */
  onSettled: (exportedCount: number, result: ExportResult) => void
  /** 有 span 进入内存缓冲：buffered 为进入缓冲的数量，dropped 为因缓冲容量不足而丢弃的数量 */
  onBuffered?: (buffered: number, dropped: number) => void
  /** 导出中的 span 数变化 */
  onInFlight?: (count: number) => void
}

/**
 * 构造调用链的导出函数：按字节预算分块，每块有界重试；
 * 重试耗尽后不再丢弃——未成功导出的分块（失败的那一块及其后尚未发送的块）进入内存缓冲，
 * 等待网络恢复后按先进先出补报。
 */
export function createBufferedTraceExport(
  rawExport: (spans: ReadableSpan[], callback: (result: ExportResult) => void) => void,
  maxExportBytes: number,
  resend: ExportResendBuffer,
  hooks: TraceExportHooks,
  retryBackoffMs: readonly number[] = EXPORT_RETRY_BACKOFF_MS
): (spans: ReadableSpan[], callback: (result: ExportResult) => void) => void {
  let inFlight = 0
  const setInFlight = (next: number) => {
    inFlight = next
    hooks.onInFlight?.(inFlight)
  }
  return (spans, callback) => {
    setInFlight(inFlight + spans.length)
    const chunks = splitSpansBySize(spans, maxExportBytes)
    // 单个 span 就超过单批字节预算：只能单独成批，且可能被服务端拒绝。限频告警并计数，提示用 maxContentChars 控制
    for (const chunk of chunks) {
      if (chunk.length === 1) {
        const bytes = estimateSpanBytes(chunk[0])
        if (bytes > maxExportBytes) {
          recordOversizeSpan()
          logErrorLimited(
            "oversize-span",
            `[agentarts-dsh] APM (Traces) a single span is estimated at ${bytes} bytes, above the ${maxExportBytes} byte export budget; it is sent alone and may be rejected by the server (see features.maxContentChars)`
          )
        }
      }
    }
    const finish = (exportedCount: number, result: ExportResult, unsent: readonly ReadableSpan[][] = []) => {
      setInFlight(inFlight - spans.length)
      if (unsent.length > 0) {
        let count = 0
        let dropped = 0
        for (const chunk of unsent) {
          count += chunk.length
          dropped += resend.push(chunk)
        }
        hooks.onBuffered?.(count - dropped, dropped)
      }
      hooks.onSettled(exportedCount, result)
      callback(result)
    }
    if (chunks.length <= 1) {
      exportWithRetry(
        rawExport,
        spans,
        (result) => {
          if (result.code === ExportResultCode.SUCCESS) finish(spans.length, result)
          else finish(0, result, [spans])
        },
        "APM (Traces)",
        () => hooks.describe(spans.length),
        undefined,
        "trace",
        retryBackoffMs
      )
      return
    }
    log("[agentarts-dsh] APM (Traces) splitting export by size", {
      spanCount: spans.length,
      chunks: chunks.length,
      maxExportBytes
    })
    let index = 0
    /** 已成功导出的 span 数（分块部分失败时用于精确计数） */
    let exportedSpans = 0
    const sendNext = () => {
      if (index >= chunks.length) {
        finish(spans.length, { code: ExportResultCode.SUCCESS })
        return
      }
      const chunk = chunks[index]
      index += 1
      exportWithRetry(
        rawExport,
        chunk,
        (result) => {
          if (result.code !== ExportResultCode.SUCCESS) {
            // 失败的这一块（index - 1）及其后尚未发送的分块都进入缓冲
            finish(exportedSpans, result, chunks.slice(index - 1))
            return
          }
          exportedSpans += chunk.length
          sendNext()
        },
        "APM (Traces)",
        () => hooks.describe(chunk.length, `${index}/${chunks.length}`),
        undefined,
        "trace",
        retryBackoffMs
      )
    }
    sendNext()
  }
}

/**
 * 单条导出消息的字节预算。
 *
 * grpc-js 客户端发送不设上限（DEFAULT_MAX_SEND_MESSAGE_LENGTH = -1），
 * 但服务端接收普遍限制 4MB，因此按 3MiB 保守切分（OTLP 序列化后通常比 JSON 估算更小）。
 */
export const DEFAULT_MAX_EXPORT_BYTES = 3 * 1024 * 1024

/** 单个 span 的固定开销估算（字段名、spanId/traceId、时间戳等） */
const SPAN_BASE_OVERHEAD_BYTES = 512

export function resolveExportMaxBytes(raw: string | undefined = process.env.AGENTARTS_EXPORT_MAX_BYTES): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_EXPORT_BYTES
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 64 * 1024) {
    logError(`[agentarts-dsh] invalid AGENTARTS_EXPORT_MAX_BYTES "${raw}", using ${DEFAULT_MAX_EXPORT_BYTES}`)
    return DEFAULT_MAX_EXPORT_BYTES
  }
  return Math.floor(parsed)
}

/**
 * 单次指标导出的数据点预算。
 *
 * 指标 payload 通常远小于 span，但 conversation_id 等高基数 Label 在极端情况下
 * 仍可能让单条 gRPC 消息逼近服务端接收上限；按数据点数切分，避免整窗指标因超限被拒。
 */
export const DEFAULT_MAX_EXPORT_DATA_POINTS = 5000

export function resolveExportMaxDataPoints(
  raw: string | undefined = process.env.AGENTARTS_EXPORT_MAX_DATA_POINTS
): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_EXPORT_DATA_POINTS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 100) {
    logError(
      `[agentarts-dsh] invalid AGENTARTS_EXPORT_MAX_DATA_POINTS "${raw}", using ${DEFAULT_MAX_EXPORT_DATA_POINTS}`
    )
    return DEFAULT_MAX_EXPORT_DATA_POINTS
  }
  return Math.floor(parsed)
}

/** 统计一次导出包含的数据点总数 */
export function countDataPoints(metrics: ResourceMetrics): number {
  let total = 0
  for (const scopeMetrics of metrics.scopeMetrics ?? []) {
    for (const metric of scopeMetrics.metrics ?? []) total += metric.dataPoints?.length ?? 0
  }
  return total
}

/**
 * 按数据点预算把一次导出切成多批（顺序贪心装箱）。
 *
 * - 单个指标的数据点可以跨批切分（同一指标名出现在多批中，后端按 Label 集合合并）
 * - 没有数据点的指标原样放入当前批
 * - maxPoints <= 0 表示不切分
 */
export function splitResourceMetricsByDataPoints(metrics: ResourceMetrics, maxPoints: number): ResourceMetrics[] {
  if (!(maxPoints > 0) || countDataPoints(metrics) <= maxPoints) return [metrics]
  const chunks: ResourceMetrics[] = []
  let currentScopes: ScopeMetrics[] = []
  let currentCount = 0
  const flush = () => {
    const filled = currentScopes.filter((scope) => scope.metrics.length > 0)
    if (filled.length > 0) chunks.push({ resource: metrics.resource, scopeMetrics: filled })
    currentScopes = []
    currentCount = 0
  }
  for (const scopeMetrics of metrics.scopeMetrics ?? []) {
    let bucket: MetricData[] | undefined
    const ensureBucket = (): MetricData[] => {
      if (!bucket) {
        bucket = []
        currentScopes.push({ scope: scopeMetrics.scope, metrics: bucket })
      }
      return bucket
    }
    for (const metric of scopeMetrics.metrics ?? []) {
      const total = metric.dataPoints?.length ?? 0
      if (total === 0) {
        ensureBucket().push(metric)
        continue
      }
      let offset = 0
      while (offset < total) {
        if (currentCount >= maxPoints) {
          flush()
          bucket = undefined
        }
        const take = Math.min(maxPoints - currentCount, total - offset)
        const dataPoints = metric.dataPoints.slice(offset, offset + take)
        ensureBucket().push(take === total ? metric : ({ ...metric, dataPoints } as MetricData))
        currentCount += take
        offset += take
      }
    }
  }
  flush()
  return chunks
}

/**
 * 估算单个 span 序列化后的字节数。
 *
 * 用 JSON 表示做上界估算：protobuf 编码通常小于等价的 JSON，
 * 因此按 JSON 切分是偏保守的（不会低估）。
 */
export function estimateSpanBytes(span: ReadableSpan): number {
  try {
    const payload = {
      name: span.name,
      kind: span.kind,
      attributes: span.attributes,
      events: span.events,
      status: span.status
    }
    return Buffer.byteLength(JSON.stringify(payload), "utf8") + SPAN_BASE_OVERHEAD_BYTES
  } catch {
    // 序列化失败（如循环引用）时按保守上限处理，让它单独成批
    return DEFAULT_MAX_EXPORT_BYTES
  }
}

/**
 * 按字节预算把 span 切成多批。
 *
 * 规则：
 * - 顺序贪心装箱，单批累计字节不超过 maxBytes
 * - span 数不超过 maxCount（BSP 的批大小作为次级上限）
 * - 单个 span 本身就超预算时，单独成批（不丢弃；若该批失败也只影响它自己）
 */
export function splitSpansBySize(
  spans: ReadableSpan[],
  maxBytes: number = DEFAULT_MAX_EXPORT_BYTES,
  maxCount: number = Number.POSITIVE_INFINITY
): ReadableSpan[][] {
  const chunks: ReadableSpan[][] = []
  let current: ReadableSpan[] = []
  let currentBytes = 0

  for (const span of spans) {
    const size = estimateSpanBytes(span)
    const wouldExceedBytes = current.length > 0 && currentBytes + size > maxBytes
    const wouldExceedCount = current.length >= maxCount
    if (wouldExceedBytes || wouldExceedCount) {
      chunks.push(current)
      current = []
      currentBytes = 0
    }
    current.push(span)
    currentBytes += size
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

let agentName: string | null = null

function setAgentName(name: string) {
  agentName = name && name.length > 0 ? name : null
}

function rootSpanName() {
  return `invoke_agent ${agentName ?? "dsh_agent"}`
}

const DURATION_HISTOGRAM_BUCKETS = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92]

let contextManagerRegistered = false

/**
 * 注册全局 context manager（幂等）。
 *
 * 插件被热替换时，DSH 会重新求值本模块，模块级标志会重置，
 * 于是再次调用 setGlobalContextManager 触发 OTel 的
 * "Attempted duplicate registration of API: context" 告警。
 * 把标志挂到 globalThis，使同一进程内的新实例能识别出已注册过。
 */
function ensureContextManager() {
  if (contextManagerRegistered) return
  const holder = globalThis as unknown as { __agentartsDshContextManager?: boolean }
  if (holder.__agentartsDshContextManager) {
    contextManagerRegistered = true
    return
  }
  try {
    const ctxManager = new AsyncLocalStorageContextManager()
    ctxManager.enable()
    context.setGlobalContextManager(ctxManager)
    holder.__agentartsDshContextManager = true
    log("[agentarts-dsh] AsyncLocalStorageContextManager registered")
  } catch (error) {
    // 其他插件已注册同类型 manager：复用现有的即可，不影响本插件
    logDebug("[agentarts-dsh] context manager already registered, reusing it:", error)
  }
  contextManagerRegistered = true
}

/** service.name 前缀，最终形如 AgentArts.<resource_id>.default */
export const SERVICE_NAME_PREFIX = "AgentArts"

/**
 * 由资源 ID 生成 service.name。
 *
 * 平台按 service.name 区分服务，资源 ID 缺失时回退到历史默认值
 * `AgentArts.default.default`，避免升级后新建一个空服务。
 */
export function buildServiceName(resourceId?: string | null): string {
  const id = String(resourceId ?? "").trim()
  return `${SERVICE_NAME_PREFIX}.${id === "" ? "default" : id}.default`
}

/** initOtel 的附加选项 */
export interface InitOtelOptions {
  /** 进程级用户标识：用于指标的空闲心跳序列与状态类指标 */
  userId?: string
  /** 健康快照文件（health.json）的输出路径；不传则只经日志输出摘要 */
  healthFilePath?: string
  /** trace 导出器，缺省为 OTLP gRPC 导出器；测试可传入内存导出器以断言导出的 span */
  traceExporter?: SpanExporter
}

/**
 * 初始化上报管线，返回本次管线的归属令牌。
 *
 * 同一模块实例内重复调用是安全的：旧管线先被分离并异步关闭，不会重复挂 exporter，
 * 也不会让旧实例的关闭回调误伤新管线（shutdownOtel 只接受持有令牌的调用）。
 */
function initOtel(config: AgentArtsOtelConfig, options: InitOtelOptions = {}): symbol {
  const token = Symbol("agentarts-dsh-pipeline")
  if (tracerProvider || meterProvider) {
    log("[agentarts-dsh] OTel already initialized in this module; shutting down the previous pipeline before re-initializing")
    void shutdownOtel()
  }
  pipelineToken = token
  healthFilePath = options.healthFilePath ?? null
  lastHealthWriteTs = 0
  resetHealth(PROBE_VERSION)
  syncedDroppedWindows = 0
  resetHostShutdown()
  traceInFlightSpans = 0
  cancelInFlightMetricExport = null
  const apmEnabled = config.agentarts_agentops_otel_agent_apm_enable === true
  const aomEnabled = config.agentarts_agentops_otel_agent_aom_enable === true
  if (!apmEnabled && !aomEnabled) {
    log("[agentarts-dsh] OTel disabled (both APM and AOM are off)")
    return token
  }
  ensureContextManager()
  const settings = resolveMetricsSettings({ metrics: config.metrics })
  diag.setLogger(
    {
      debug: (msg, ...args) => log("[agentarts-dsh] [OTel]", msg, ...args),
      info: (msg, ...args) => log("[agentarts-dsh] [OTel]", msg, ...args),
      warn: (msg, ...args) => log("[agentarts-dsh] [OTel][WARN]", msg, ...args),
      error: (msg, ...args) => logError("[agentarts-dsh] [OTel]", msg, ...args),
      verbose: () => {}
    },
    DiagLogLevel.INFO
  )
  // 启动摘要：通道开关、端点（脱敏）、协议、导出参数。凭据不进入摘要。
  log("[agentarts-dsh] OTel init config:", {
    apmEnabled,
    aomEnabled,
    protocol: "gRPC",
    apmEndpoint: redactEndpoint(config.agentarts_agentops_apm_exporter_endpoint),
    aomEndpoint: redactEndpoint(config.agentarts_agentops_aom_exporter_endpoint),
    resourceId: config.agent_resource_id,
    resourceType: config.resource_type || DEFAULT_RESOURCE_TYPE,
    promId: config.agentarts_agentops_aom_prometheus_id,
    projectId: config.agentarts_project_id,
    export: {
      timeoutMs: EXPORT_TIMEOUT_MS,
      maxAttempts: EXPORT_MAX_ATTEMPTS,
      retryBackoffMs: EXPORT_RETRY_BACKOFF_MS,
      totalDeadlineMs: EXPORT_TOTAL_DEADLINE_MS
    },
    metrics: {
      exportIntervalSeconds: settings.exportIntervalSeconds,
      legacyMetrics: settings.legacyMetrics,
      stateMetrics: settings.stateMetrics,
      stateScope: settings.stateScope,
      maxConversationCardinality: settings.maxConversationCardinality,
      maxUserCardinality: settings.maxUserCardinality,
      maxSeriesPerWindow: settings.maxSeriesPerWindow
    }
  })
  const serviceName = buildServiceName(config.agent_resource_id)
  const resource = resourceFromAttributes({
    "service.name": serviceName,
    "gen_ai.resource.id": config.agent_resource_id,
    "gen_ai.resource.type": config.resource_type || DEFAULT_RESOURCE_TYPE,
    "resource_version": detectDshVersion()
  })
  if (apmEnabled) {
    try {
      const traceMetadata = new Metadata()
      // metadata 键全部小写（gRPC 要求）；值去掉控制字符，防止 CR/LF 破坏 header 边界
      traceMetadata.set("authentication", sanitizeHeaderValue(config.agentarts_agentops_apm_token))
      const traceExporter =
        options.traceExporter ??
        new OTLPTraceExporter({
          url: toGrpcUrl(config.agentarts_agentops_apm_exporter_endpoint),
          metadata: traceMetadata,
          timeoutMillis: EXPORT_TIMEOUT_MS
        })
      const apmEndpoint = config.agentarts_agentops_apm_exporter_endpoint
      const origTraceExport = traceExporter.export.bind(traceExporter)
      const maxExportBytes = resolveExportMaxBytes()
      // 导出重试耗尽后进入内存缓冲，网络恢复后补报；补报的结果同样进入健康计数
      const resendOptions = resolveResendOptions()
      const resend = new ExportResendBuffer(
        (spans, done) => {
          origTraceExport(spans, (result) => {
            const ok = result.code === ExportResultCode.SUCCESS
            if (ok) recordExportSuccess("trace", spans.length)
            else recordExportFailure("trace", result.error)
            done(result)
            if (ok && resend.stats.spans === 0) {
              log(`[agentarts-dsh] APM (Traces) resend buffer drained; ${resend.stats.resentSpans} span(s) re-sent in total`, {
                endpoint: redactEndpoint(apmEndpoint)
              })
            }
            syncTraceGauges()
            scheduleHealthWrite()
          })
        },
        estimateSpansBytes,
        resendOptions,
        (count, reason) =>
          logErrorLimited(
            "trace-resend-drop",
            `[agentarts-dsh] APM (Traces) ${count} span(s) dropped from the resend buffer: ${reason}`
          )
      )
      traceResend = resend
      traceInFlightSpans = 0
      // 一次导出调用（可能含多个分块）的最终结果 → 健康计数；exportedCount 为本次已成功导出的 span 数
      const settleTraceExport = (exportedCount: number, result: ExportResult) => {
        if (result.code === ExportResultCode.SUCCESS) recordExportSuccess("trace", exportedCount)
        else recordExportPartial("trace", exportedCount, result.error)
        syncTraceGauges()
        scheduleHealthWrite()
      }
      // 按字节预算切分：单条 gRPC 消息不会超过服务端接收上限
      traceExporter.export = createBufferedTraceExport(
        origTraceExport,
        maxExportBytes,
        resend,
        {
          describe: (count, chunk) => ({ spanCount: count, chunk, endpoint: redactEndpoint(apmEndpoint) }),
          onSettled: settleTraceExport,
          onBuffered: (buffered, dropped) => {
            log(`[agentarts-dsh] APM (Traces) ${buffered} span(s) buffered for re-send after export retries were exhausted`, {
              dropped,
              buffered: resend.stats.spans
            })
            syncTraceGauges()
          },
          onInFlight: (count) => {
            // 只接受当前管线的计数：被替换的旧管线的迟到回调不能覆盖新管线的状态
            if (traceResend === resend) traceInFlightSpans = count
          }
        },
        EXPORT_RETRY_BACKOFF_MS
      )
      const maxExportBatchSize = resolveExportBatchSize()
      // 项目维度属性：沙箱环境变量 → 每一个上报 span（root、子 span、非 HTTP span 全覆盖）。
      // 环境变量在初始化时读取一次；变更后需重启 DSH（或重载插件）才生效。
      // 解析带异常兜底：失败时退化为不注入项目维度属性，不影响 trace 上报本身。
      const projectAttributes = resolveProjectSpanAttributesSafely(process.env, (error) => {
        logError("[agentarts-dsh] project span attributes resolution failed; spans are reported without them:", error)
      })
      // 日志只记录已读到的属性键名与缺失的变量名，不记录环境变量的值
      //（用户/项目/工作空间/渠道标识不落入本地日志文件；属性值可在平台端 span 详情中核对）。
      log("[agentarts-dsh] project span attributes:", {
        present: Object.keys(projectAttributes.attributes),
        missingEnv: projectAttributes.missingEnv
      })
      const batchProcessor = new BatchSpanProcessor(traceExporter, {
        maxExportBatchSize,
        // 与探针自己的重试总时长对齐：SDK 不能在重试尚未结束时先判定导出超时
        exportTimeoutMillis: EXPORT_TOTAL_DEADLINE_MS
      })
      batchSpanProcessor = batchProcessor as unknown as SpanProcessor & {
        _finishedSpans?: unknown[]
        _maxQueueSize?: number
      }
      // 处理器链：计数（健康统计的入队数）→ 注入项目维度属性 → 批量导出。
      // batchSpanProcessor 句柄始终指向最内层的 BatchSpanProcessor，用于读取队列深度。
      tracerProvider = new BasicTracerProvider({
        resource,
        spanProcessors: [
          new CountingSpanProcessor(
            new StaticAttributesSpanProcessor(batchProcessor, projectAttributes.attributes)
          )
        ]
      })
      tracer = tracerProvider.getTracer(SCOPE_NAME, PROBE_VERSION)
      log("[agentarts-dsh] APM (Traces) initialized", {
        endpoint: redactEndpoint(apmEndpoint),
        protocol: "gRPC",
        serviceName,
        maxExportBatchSize,
        maxQueueSize: batchSpanProcessor._maxQueueSize,
        maxExportBytes,
        exportTimeoutMs: EXPORT_TIMEOUT_MS,
        maxAttempts: EXPORT_MAX_ATTEMPTS,
        retryBackoffMs: EXPORT_RETRY_BACKOFF_MS,
        // 重试耗尽后的内存缓冲：条数 / 估算字节 / 最长缓存时间；maxSpans 为 0 表示关闭
        resendBuffer: {
          maxSpans: resendOptions.maxSpans,
          maxBytes: resendOptions.maxBytes,
          maxAgeMs: resendOptions.maxAgeMs
        }
      })
    } catch (error) {
      logError("[agentarts-dsh] APM init failed:", error)
    }
  }
  if (aomEnabled) {
    try {
      const aomEndpoint = config.agentarts_agentops_aom_exporter_endpoint
      const metricMetadata = new Metadata()
      // metadata 键全部小写（gRPC 要求）；值去掉控制字符
      metricMetadata.set("authorization", `Bearer ${sanitizeHeaderValue(config.agentarts_agentops_aom_access_code)}`)
      metricMetadata.set("projectid", sanitizeHeaderValue(config.agentarts_project_id))
      metricMetadata.set("promid", sanitizeHeaderValue(config.agentarts_agentops_aom_prometheus_id))
      const metricExporter = new OTLPMetricExporter({
        url: toGrpcUrl(aomEndpoint),
        metadata: metricMetadata,
        timeoutMillis: EXPORT_TIMEOUT_MS
      })
      const origMetricExport = metricExporter.export.bind(metricExporter)
      const maxExportDataPoints = resolveExportMaxDataPoints()
      // 本管线的 producer 引用：导出包装器通过它取补发块。不能读模块级 metricProducer——
      // shutdownOtel 会在调用 meter.shutdown()（最后一次导出）之前把它置空，那样最终导出
      // 就取不到待补发的数据块，只能整体丢弃。
      const pipeline: { producer: GenaiMetricProducer | null } = { producer: null }
      metricExporter.export = createResendingMetricExport(
        origMetricExport,
        maxExportDataPoints,
        () => pipeline.producer,
        {
          describe: ({ chunk }) => ({ chunk, endpoint: redactEndpoint(aomEndpoint), health: healthSummaryLine() }),
          // 仅在 debug 日志开启时收集全量 datapoint 明细：
          // 每次导出对所有 dataPoints 做对象展开开销不小，非 debug 时只保留计数与指标名。
          describeDetails: (metrics) => {
            if (!isDebugEnabled()) return
            const details: unknown[] = []
            for (const sm of metrics?.scopeMetrics ?? []) {
              for (const m of sm.metrics ?? []) {
                const name = m.descriptor?.name || "unknown"
                ;(m.dataPoints ?? []).forEach((dp, idx) => {
                  details.push({ metricName: name, index: idx, value: dp.value, attributes: dp.attributes })
                })
              }
            }
            if (details.length > 0) logDebug("[agentarts-dsh] AOM Metric Details:", { count: details.length, details })
          },
          // 一次导出调用（可能含多个分块）的最终结果 → 健康计数
          onSettled: (result, exportedPoints, totalDataPoints) => {
            if (result.code === ExportResultCode.SUCCESS) recordExportSuccess("metrics", totalDataPoints)
            else if (isExportCancelled(result.error)) {
              // 关闭管线时取消的在途导出：数据已交回补发队列，不计为导出失败
            } else recordExportPartial("metrics", exportedPoints, result.error)
            syncMetricGauges()
            scheduleHealthWrite(true)
          },
          // 补发的一块此前失败的数据有了结果 → 健康计数
          onResendSettled: (result, dataPoints) => {
            if (result.code === ExportResultCode.SUCCESS) recordExportSuccess("metrics", dataPoints)
            else recordExportFailure("metrics", result.error)
            syncMetricGauges()
          },
          onResendError: (error) => {
            reportObserverError("metric-resend", "taking metric re-export chunks failed (current export continues):", error)
          },
          onInFlightChange: (cancel) => {
            cancelInFlightMetricExport = cancel
          }
        },
        EXPORT_RETRY_BACKOFF_MS
      )
      callMetrics = new CallMetricsAggregator({
        maxConversationCardinality: settings.maxConversationCardinality,
        maxUserCardinality: settings.maxUserCardinality,
        maxSeriesPerWindow: settings.maxSeriesPerWindow
      })
      // 采样器同时提供进程级实例标识：状态类指标与探针自监控指标共用同一个，两者的 instance 一致
      const sampler = new StateMetricsSampler(settings.stateScope)
      const producer = new GenaiMetricProducer({
        commonLabels: {
          resource_id: config.agent_resource_id ?? "",
          resource_type: config.resource_type || DEFAULT_RESOURCE_TYPE,
          agentarts_project_id: config.agentarts_project_id ?? "",
          probe_version: PROBE_VERSION
        },
        userId: options.userId ?? "",
        aggregator: callMetrics,
        scope: { name: SCOPE_NAME, version: PROBE_VERSION },
        state: settings.stateMetrics
          ? {
              sampler,
              activeSessions: () => activeSessionsSupplier?.() ?? 0
            }
          : undefined,
        onStateError: (error) => {
          noteObserverError(error)
          logErrorLimited("state-metrics", "[agentarts-dsh] state metrics sampling failed (call metrics unaffected):", error)
        },
        // 探针自监控指标：本周期各通道的导出次数与导出失败次数（周期增量），经 AOM 通道上报；
        // 只上报计数，成功率与缓冲水位不作为指标上报
        probeExport: {
          channels: apmEnabled ? ["trace", "metrics"] : ["metrics"],
          counters: () => {
            const { trace, metrics } = healthSnapshot().channels
            return {
              trace: { ok: trace.exportOk, fail: trace.exportFail },
              metrics: { ok: metrics.exportOk, fail: metrics.exportFail }
            }
          },
          instanceId: sampler.instanceId
        }
      })
      pipeline.producer = producer
      metricProducer = producer
      const exportIntervalMillis = settings.exportIntervalSeconds * 1000
      const metricReader = new PeriodicExportingMetricReader({
        exporter: metricExporter,
        exportIntervalMillis,
        // 与探针自己的重试总时长对齐；SDK 要求超时不大于导出周期，否则会按周期截断
        exportTimeoutMillis: Math.min(EXPORT_TOTAL_DEADLINE_MS, exportIntervalMillis),
        // 指标全部由自定义 producer 产出：周期增量 Gauge，直接构造数据点，
        // 不受 SDK 仪表的基数上限与「曾观测序列持续重发」限制
        metricProducers: [producer]
      })
      meterProvider = new MeterProvider({
        resource,
        readers: [metricReader]
      })
      if (settings.legacyMetrics) {
        legacyInstruments = createLegacyInstruments(meterProvider.getMeter(SCOPE_NAME, PROBE_VERSION))
      }
      log("[agentarts-dsh] AOM (Metrics) initialized", {
        endpoint: redactEndpoint(aomEndpoint),
        protocol: "gRPC",
        exportIntervalSeconds: settings.exportIntervalSeconds,
        exportTimeoutMs: Math.min(EXPORT_TOTAL_DEADLINE_MS, exportIntervalMillis),
        maxAttempts: EXPORT_MAX_ATTEMPTS,
        retryBackoffMs: EXPORT_RETRY_BACKOFF_MS,
        legacyMetrics: settings.legacyMetrics,
        stateMetrics: settings.stateMetrics,
        stateScope: settings.stateScope,
        maxConversationCardinality: settings.maxConversationCardinality,
        maxUserCardinality: settings.maxUserCardinality,
        maxSeriesPerWindow: settings.maxSeriesPerWindow,
        maxExportDataPoints,
        failedWindowResend: "at-least-once"
      })
    } catch (error) {
      logError("[agentarts-dsh] AOM init failed:", error)
    }
  }
  return token
}

/** 当前 trace 导出队列的深度（直接读取 BatchSpanProcessor 的队列；结构变化时返回 0） */
function traceQueueDepth(): number {
  const queue = batchSpanProcessor?._finishedSpans
  return Array.isArray(queue) ? queue.length : 0
}

/** 已同步到健康计数的「指标窗口丢弃数」，用于按增量累加 */
let syncedDroppedWindows = 0

/**
 * 把指标管道的内部计数同步到健康快照。
 * 默认取当前管线；关闭流程传入关闭开始时捕获的引用——await 之后模块级变量可能已经指向新管线。
 */
function syncMetricGauges(
  metrics: CallMetricsAggregator | null = callMetrics,
  producer: GenaiMetricProducer | null = metricProducer
) {
  setMetricGauges({
    ...(metrics ? metrics.stats : {}),
    pendingWindows: producer?.pendingWindowCount ?? 0,
    resentWindows: producer?.resentWindowCount ?? 0
  })
  // 指标通道的「队列深度」即等待重发的窗口数；丢弃数按 producer 的增量累加
  setQueueDepth("metrics", producer?.pendingWindowCount ?? 0)
  const dropped = producer?.droppedWindowCount ?? 0
  if (dropped > syncedDroppedWindows) addDropped("metrics", dropped - syncedDroppedWindows)
  syncedDroppedWindows = Math.max(syncedDroppedWindows, dropped)
  setSuppressedLogs(suppressedLogCount())
}

/** 把 trace 通道的队列深度、导出中数量与内存缓冲（等待补报 / 已补报）状态同步到健康快照 */
function syncTraceGauges() {
  setQueueDepth("trace", traceQueueDepth())
  const stats = traceResend?.stats
  setTracePending(traceInFlightSpans, stats?.spans ?? 0, stats?.resentSpans ?? 0)
}

/** 健康快照的落盘节流间隔 */
const HEALTH_WRITE_MIN_INTERVAL_MS = 5_000

/** 健康快照引用：默认取当前管线；关闭流程传入关闭开始时捕获的引用 */
interface HealthRefs {
  metrics: CallMetricsAggregator | null
  producer: GenaiMetricProducer | null
}

/** 是否有写入在进行；期间到达的强制写入请求合并为一次，在当前写入结束后执行 */
let healthWriteInFlight = false
let healthWritePending: { refs: HealthRefs | undefined; done: Promise<void>; finish: (write: Promise<void>) => void } | undefined

/** 等待一次写入（上限内）：关闭流程用它保证最终快照落盘后再返回 */
function waitForHealthWrite(write: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => resolve(), timeoutMs)
  })
  return Promise.race([write, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 把健康快照写入 health.json（异步、失败静默、原子替换），返回本次写入完成的 Promise。
 * 每次导出结束后调用；force 为真时不节流（关闭前必须留下最终状态）。
 * 先写 .tmp 再 rename，读取方不会看到半截 JSON；同一时刻只有一次写入，
 * 写入期间到达的强制请求合并为一次，在上一次写完后执行，其 Promise 在补写完成时才结束。
 * refs 省略时取当前管线；关闭流程传入关闭开始时捕获的引用。
 */
function scheduleHealthWrite(force = false, refs?: HealthRefs): Promise<void> {
  const target = healthFilePath
  if (!target) return Promise.resolve()
  if (healthWriteInFlight) {
    if (!force) return Promise.resolve()
    if (!healthWritePending) {
      let finish: () => void = () => {}
      const done = new Promise<void>((resolve) => {
        finish = resolve
      })
      healthWritePending = { refs, done, finish }
    } else {
      healthWritePending.refs = refs
    }
    return healthWritePending.done
  }
  const now = Date.now()
  if (!force && now - lastHealthWriteTs < HEALTH_WRITE_MIN_INTERVAL_MS) return Promise.resolve()
  lastHealthWriteTs = now
  let text: string
  try {
    text = `${JSON.stringify(getHealth(refs), null, 2)}\n`
  } catch {
    // 健康文件只是诊断辅助，构造失败不影响上报
    return Promise.resolve()
  }
  healthWriteInFlight = true
  const tmp = `${target}.tmp`
  const write = (async () => {
    try {
      await fs.promises.writeFile(tmp, text)
      await fs.promises.rename(tmp, target)
    } catch {
      // 目标被独占打开等情况下 rename 失败：退回直接覆盖写入，并清理临时文件
      await fs.promises.writeFile(target, text).catch(() => {})
      await fs.promises.rm(tmp, { force: true }).catch(() => {})
    }
  })()
  return write
    .catch(() => {})
    .finally(() => {
      healthWriteInFlight = false
      const pending = healthWritePending
      healthWritePending = undefined
      // 补写请求：其 Promise 在补写完成时结束
      if (pending) pending.finish(scheduleHealthWrite(true, pending.refs))
    })
    .then(() => undefined)
}

/** 进程内健康快照（深拷贝）：通道是否在工作、发了多少、丢了多少、最近一次成功 / 失败 */
export function getHealth(refs?: HealthRefs): ProbeHealth {
  syncMetricGauges(refs?.metrics, refs?.producer)
  syncTraceGauges()
  return healthSnapshot()
}

/**
 * 创建旧的累计型指标（Counter / Histogram，gen_ai.* 与下划线别名）。
 *
 * 仅当 metrics.legacyMetrics=true 时调用，用于过渡期与新的周期增量 Gauge 双发；
 * 旧指标的 Label（gen_ai.call.status、tool_name、skill_name 等）不符合新规范，
 * 新看板请改用 genai_* 指标。
 */
function createLegacyInstruments(meter: Meter): LegacyMetricInstruments {
  return {
    // LLM metrics
    inputTokens: meter.createCounter("gen_ai.usage.input_tokens", { description: "Number of input tokens" }),
    outputTokens: meter.createCounter("gen_ai.usage.output_tokens", { description: "Number of output tokens" }),
    totalRequests: meter.createCounter("gen_ai.total.requests", { description: "Number of requests to GenAI" }),
    llmDuration: meter.createHistogram("gen_ai.client.operation.duration", {
      description: "Time to successful call LLM",
      unit: "s",
      advice: { explicitBucketBoundaries: DURATION_HISTOGRAM_BUCKETS }
    }),
    // 诊断别名：直接上报 agent-ops 查询名 gen_ai_client_operation_duration_seconds
    //（若模型平均耗时 Top5 由此别名生效 → 证明 AOM 对 operation.duration 未自动加 seconds 后缀）
    llmDurationSeconds: meter.createHistogram("gen_ai_client_operation_duration_seconds", {
      description: "Time to successful call LLM (underscore alias)",
      unit: "s",
      advice: { explicitBucketBoundaries: DURATION_HISTOGRAM_BUCKETS }
    }),
    ttft: meter.createHistogram("gen_ai.server.time_to_first_token", { description: "Time to first token", unit: "s" }),
    // 下划线别名：AOM 对带点 Histogram 不自动加 _seconds 后缀（opencode 2026-10-12 验证），
    // 平台查询名 gen_ai_server_time_to_first_token_seconds 依赖此别名（对齐 llama metrics.py L35-40）
    ttftSeconds: meter.createHistogram("gen_ai_server_time_to_first_token_seconds", {
      description: "Time to first token (underscore alias)",
      unit: "s"
    }),
    tbt: meter.createHistogram("gen_ai.server.time_per_output_token", { description: "Time per output token", unit: "s" }),
    // Agent/workflow metrics
    totalAgentRequests: meter.createCounter("total.requests", { description: "Number of requests count processed" }),
    agentDuration: meter.createHistogram("client.operation.duration", {
      description: "Time to successful responses",
      unit: "s"
    }),
    // 下划线别名：平台查询名 client_operation_duration_seconds（对齐 llama metrics.py L54-59）
    agentDurationSeconds: meter.createHistogram("client_operation_duration_seconds", {
      description: "Time to successful responses (underscore alias)",
      unit: "s",
      advice: { explicitBucketBoundaries: DURATION_HISTOGRAM_BUCKETS }
    }),
    // Synchronous Gauges (matching Python reference's meter.create_gauge)
    usageStatusGauge: meter.createGauge("gen_ai.usage.status", {
      description: "Status of processed",
      unit: "1"
    }),
    sessionCountGauge: meter.createGauge("gen_ai.session.count", {
      description: "Number of session count processed",
      unit: "1"
    }),
    // Tool metrics
    toolCallTotal: meter.createCounter("gen_ai.client.tool_call.total", { description: "Number of tool call requests" }),
    toolCallDuration: meter.createHistogram("gen_ai.client.tool_call.duration", {
      description: "Duration of tool call requests",
      unit: "s",
      advice: { explicitBucketBoundaries: DURATION_HISTOGRAM_BUCKETS }
    }),
    // 下划线别名：平台查询名 gen_ai_client_tool_call_duration_seconds（对齐 llama metrics.py L83-88）
    toolCallDurationSeconds: meter.createHistogram("gen_ai_client_tool_call_duration_seconds", {
      description: "Duration of tool call requests (underscore alias)",
      unit: "s",
      advice: { explicitBucketBoundaries: DURATION_HISTOGRAM_BUCKETS }
    }),
    toolCallInputTokens: meter.createCounter("gen_ai.client.tool_call.input_tokens", {
      description: "Number of input tokens in tool call requests"
    }),
    toolCallOutputTokens: meter.createCounter("gen_ai.client.tool_call.output_tokens", {
      description: "Number of output tokens in tool call requests"
    }),
    // Skill metrics
    skillCallCount: meter.createCounter("gen_ai.skill.call.count", { description: "Number of tool call skills", unit: "1" }),
    skillDuration: meter.createHistogram("gen_ai.skill.duration", {
      description: "Duration of tool call skills",
      unit: "s",
      advice: { explicitBucketBoundaries: DURATION_HISTOGRAM_BUCKETS }
    }),
    // 下划线别名：平台查询名 gen_ai_skill_duration_seconds（对齐 llama metrics.py L96-101）
    skillDurationSeconds: meter.createHistogram("gen_ai_skill_duration_seconds", {
      description: "Duration of tool call skills (underscore alias)",
      unit: "s",
      advice: { explicitBucketBoundaries: DURATION_HISTOGRAM_BUCKETS }
    }),
    skillErrorCount: meter.createCounter("gen_ai.skill.error.count", { description: "Number of failed skill calls", unit: "1" }),
    // 下划线命名副本：值与 gen_ai.skill.call.count 完全一致，用于验证 AOM 指标名转换规则
    skillCallCountTotal: meter.createCounter("gen_ai_skill_call_count_total", {
      description: "Number of tool call skills (underscore alias)",
      unit: "1"
    })
  }
}

/**
 * 根 span 的命名规则。
 *
 * 子 agent 若拿不到自己的名称（未收到 subagent/catalog），不能回退成配置里的
 * agent 名——那会和父 span 同名，在 APM 列表里无法区分。因此子 agent 统一
 * 兜底为 `invoke_agent subagent`；顶层会话仍用配置名（缺省 dsh_agent）。
 */
export function resolveRootSpanName(explicitAgentName: string | undefined, isSubagent: boolean) {
  if (explicitAgentName && explicitAgentName.length > 0) return `invoke_agent ${explicitAgentName}`
  if (isSubagent) return "invoke_agent subagent"
  return rootSpanName()
}

function beginRootSpan(
  startTime: number,
  parentContext: RootSpanContext | undefined,
  agentName: string | undefined,
  isSubagent = false
) {
  if (!tracer) return undefined
  try {
    let spanCtx = context.active()
    if (parentContext) {
      const parentSpanContext: SpanContext = {
        traceId: parentContext.traceId,
        spanId: parentContext.spanId,
        traceFlags: TraceFlags.SAMPLED, // 1 = sampled
        isRemote: false
      }
      // 官方 API 把父 SpanContext 包装为只读 Span 作为 parent
      //（等价于此前 duck-typed 的 { spanContext: () => parentSpanContext }）
      spanCtx = trace.setSpan(spanCtx, trace.wrapSpanContext(parentSpanContext))
    }
    const spanName = resolveRootSpanName(agentName, isSubagent || !!parentContext)
    const span = tracer.startSpan(spanName, { startTime }, spanCtx)
    span.setAttribute("gen_ai.operation.name", "invoke_agent")
    span.setAttribute("gen_ai.span.kind", "AGENT")
    if (parentContext) span.setAttribute("dsh.subagent", true)
    const sc = span.spanContext()
    logDebug("[agentarts-dsh] OTel root span begun:", {
      name: spanName,
      traceId: sc.traceId,
      spanId: sc.spanId,
      linked: !!parentContext
    })
    return { span, context: { traceId: sc.traceId, spanId: sc.spanId } }
  } catch (error) {
    reportObserverError("begin-root-span", "OTel beginRootSpan failed:", error)
    return undefined
  }
}

/** 观测面自身异常：计入健康计数，并以限频方式写错误日志（同类异常每个窗口最多一条） */
function reportObserverError(key: string, message: string, error: unknown) {
  noteObserverError(error)
  logErrorLimited(`otel:${key}`, `[agentarts-dsh] ${message}`, error)
}

function reportEvents(events: TurnEventRecord[], handle: RootSpanHandle | undefined) {
  if (!tracer && !legacyInstruments) return undefined
  if (events.length === 0) return undefined
  try {
    const typeCounts: Record<string, number> = {}
    for (const e of events) {
      const name = e["event.name"] || "unknown"
      typeCounts[name] = (typeCounts[name] || 0) + 1
    }
    logDebug("[agentarts-dsh] OTel reportEvents start:", { total: events.length, types: typeCounts })
    const turns = new Map<string, TurnEventRecord[]>()
    for (const event of events) {
      const turnId = event["gen_ai.turn.id"] || event.trace_id || "unknown"
      if (!turns.has(turnId)) turns.set(turnId, [])
      turns.get(turnId)!.push(event)
    }
    logDebug("[agentarts-dsh] OTel processing", turns.size, "turn(s)")
    let rootSpanContext
    for (const [turnId, turnEvents] of turns) {
      const ctx = processTurn(turnId, turnEvents, handle)
      if (ctx) rootSpanContext = ctx
    }
    logDebug("[agentarts-dsh] OTel reportEvents done")
    return rootSpanContext
  } catch (error) {
    reportObserverError("report-events", "OTel reportEvents failed:", error)
    return undefined
  }
}

function processTurn(turnId: string, events: TurnEventRecord[], handle: RootSpanHandle | undefined) {
  events.sort((a, b) => {
    const ta = a.time_unix_nano ? Number(a.time_unix_nano) : 0
    const tb = b.time_unix_nano ? Number(b.time_unix_nano) : 0
    return ta - tb
  })
  logDebug("[agentarts-dsh] OTel processTurn:", turnId, "events:", events.length)
  const otherEvent = events.find((e) => e["event.name"] === "other")
  const firstRequest = events.find((e) => e["event.name"] === "llm.request" && e["gen_ai.input.messages"])
  const lastResponse = [...events].reverse().find((e) => e["event.name"] === "llm.response" && e["gen_ai.output.messages"])
  const steps = new Map<string, TurnEventRecord[]>()
  const toolGroups = new Map<string, TurnEventRecord[]>()
  for (const event of events) {
    const eventName = event["event.name"]
    if (eventName === "llm.request" || eventName === "llm.response") {
      const stepId = event["gen_ai.step.id"]
      if (stepId) {
        if (!steps.has(stepId)) steps.set(stepId, [])
        steps.get(stepId)!.push(event)
      }
    } else if (eventName === "tool.call" || eventName === "tool.result") {
      const callId = event["gen_ai.tool.call.id"]
      if (callId) {
        if (!toolGroups.has(callId)) toolGroups.set(callId, [])
        toolGroups.get(callId)!.push(event)
      }
    }
  }
  logDebug("[agentarts-dsh] OTel turn", turnId, "- LLM steps:", steps.size, "tool calls:", toolGroups.size)
  let rootSpan: Span | null = handle?.span ?? null
  let rootSpanCtx = handle?.context
  if (tracer && otherEvent) {
    try {
      if (!rootSpan) {
        const startTime = nanoToMs(otherEvent.time_unix_nano)
        let spanCtx = context.active()
        rootSpan = tracer.startSpan(
          rootSpanName(),
          {
            startTime,
            attributes: buildCommonSpanAttrs(otherEvent)
          },
          spanCtx
        )
      } else {
        const commonAttrs = buildCommonSpanAttrs(otherEvent)
        for (const [key, value] of Object.entries(commonAttrs)) {
          rootSpan.setAttribute(key, value)
        }
      }
      rootSpan.setAttribute("gen_ai.operation.name", "invoke_agent")
      rootSpan.setAttribute("gen_ai.span.kind", "AGENT")
      if (captureContent()) {
        const inputMessages =
          (otherEvent && otherEvent["gen_ai.input.messages"]) ||
          (firstRequest && messagesWithRole(firstRequest, "gen_ai.input.messages", "user")) ||
          (lastResponse && messagesWithRole(lastResponse, "gen_ai.input.messages", "user"))
        const outputMessages =
          (otherEvent && otherEvent["gen_ai.output.messages"]) ||
          (lastResponse && messagesWithRole(lastResponse, "gen_ai.output.messages", "assistant")) ||
          (firstRequest && messagesWithRole(firstRequest, "gen_ai.output.messages", "assistant"))
        if (inputMessages) {
          setAttr(rootSpan, "gen_ai.input.messages", contentAttribute(inputMessages))
        }
        if (outputMessages) {
          setAttr(rootSpan, "gen_ai.output.messages", contentAttribute(outputMessages))
        }
      }
      logDebug("[agentarts-dsh] OTel root agent span created:", turnId)
    } catch (error) {
      reportObserverError("root-span", "OTel root agent span creation failed:", { turnId, error })
    }
  }
  if (legacyInstruments && otherEvent) {
    try {
      const userId = String(otherEvent["user.id"] || "")
      if (userId) {
        const statusAttrs = buildUsageStatusAttrs(otherEvent)
        legacyInstruments.usageStatusGauge.record(1, statusAttrs)
        log("[agentarts-dsh] OTel usage status gauge recorded:", { userId, attrs: statusAttrs })
      }
      const genAttrs = buildGenerationAttrs(otherEvent)
      legacyInstruments.totalAgentRequests.add(1, genAttrs)
      const turnStartMs = nanoToMs(otherEvent.time_unix_nano)
      const turnEndMs = nanoToMs(events[events.length - 1].time_unix_nano)
      const turnDurationS = (turnEndMs - turnStartMs) / 1e3
      if (turnDurationS > 0) {
        legacyInstruments.agentDuration.record(turnDurationS, genAttrs)
        if (legacyInstruments.agentDurationSeconds) {
          legacyInstruments.agentDurationSeconds.record(turnDurationS, genAttrs)
        }
      }
      log("[agentarts-dsh] OTel agent metrics recorded:", { turnId, turnDurationS })
    } catch (error) {
      reportObserverError("agent-metric", "OTel agent metric recording failed:", { turnId, error })
    }
  }
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalTokens = 0
  let totalCacheReadTokens = 0
  let totalCacheWriteTokens = 0
  const stepUnits = new Map<string, StepUnit>()
  for (const [stepId, stepEvents] of steps) {
    const req = stepEvents.find((e) => e["event.name"] === "llm.request")
    const resp = stepEvents.find((e) => e["event.name"] === "llm.response")
    let startNano = Number(req?.time_unix_nano || resp?.time_unix_nano || 0)
    for (const ev of stepEvents) {
      const n = Number(ev.time_unix_nano || 0)
      if (n > 0 && (startNano === 0 || n < startNano)) startNano = n
    }
    stepUnits.set(stepId, { stepId, startNano, llmEvents: stepEvents, toolEvents: [] })
  }
  for (const [, toolEvents] of toolGroups) {
    const call = toolEvents.find((e) => e["event.name"] === "tool.call")
    const toolStepId = call?.["gen_ai.step.id"] || toolEvents[0]?.["gen_ai.step.id"]
    if (toolStepId && stepUnits.has(toolStepId)) {
      stepUnits.get(toolStepId)!.toolEvents.push(...toolEvents)
    } else {
      const orphanNano = Number(call?.time_unix_nano || toolEvents[0]?.time_unix_nano || 0)
      let bestStep: StepUnit | undefined
      for (const unit of stepUnits.values()) {
        if (orphanNano >= unit.startNano) {
          if (!bestStep || unit.startNano > bestStep.startNano) bestStep = unit
        }
      }
      if (bestStep) {
        bestStep.toolEvents.push(...toolEvents)
      }
    }
  }
  for (const unit of stepUnits.values()) {
    for (const ev of unit.toolEvents) {
      const n = Number(ev.time_unix_nano || 0)
      if (n > 0 && (unit.startNano === 0 || n < unit.startNano)) unit.startNano = n
    }
  }
  const orderedStepUnits = [...stepUnits.values()].sort((a, b) => a.startNano - b.startNano)
  const intentSkillName = otherEvent && otherEvent["gen_ai.intent.skill"] ? String(otherEvent["gen_ai.intent.skill"]) : undefined
  const processAll = () => {
    for (const unit of orderedStepUnits) {
      let lastNano = unit.startNano
      for (const ev of unit.llmEvents) {
        const n = Number(ev.time_unix_nano || 0)
        if (n > lastNano) lastNano = n
      }
      for (const ev of unit.toolEvents) {
        const n = Number(ev.time_unix_nano || 0)
        if (n > lastNano) lastNano = n
      }
      const llmReqEvent = unit.llmEvents.find((e) => e["event.name"] === "llm.request")
      const stepStartMs = nanoToMs(String(unit.startNano)) || undefined
      const stepSpan = tracer && rootSpan ? tracer.startSpan("react step", {
        startTime: stepStartMs,
        attributes: buildCommonSpanAttrs(otherEvent || events[0])
      }) : null
      logDebug("[agentarts-dsh] OTel react step created:", {
        stepId: unit.stepId,
        llmRequestTimeRaw: llmReqEvent?.time_unix_nano ?? "(missing)",
        startNano: unit.startNano,
        stepStartMs,
        llmEvents: unit.llmEvents.length,
        toolEvents: unit.toolEvents.length
      })
      if (stepSpan) {
        stepSpan.setAttribute("gen_ai.span.kind", "STEP")
        stepSpan.setAttribute("gen_ai.operation.name", "react_step")
        const lastRespEvent = sortByTime(unit.llmEvents).filter((e) => e["event.name"] === "llm.response").pop()
        const stepFinishReasons = lastRespEvent?.["gen_ai.response.finish_reasons"]
        const stepFinishReason = Array.isArray(stepFinishReasons) ? stepFinishReasons[0] : stepFinishReasons
        if (stepFinishReason) {
          stepSpan.setAttribute("gen_ai.react.finish_reason", String(stepFinishReason))
        }
        const roundNo = llmReqEvent?.["dsh.step"] ?? lastRespEvent?.["dsh.step"]
        if (typeof roundNo === "number") {
          stepSpan.setAttribute("gen_ai.react.round", roundNo)
        }
      }
      const stepCtx = stepSpan ? trace.setSpan(context.active(), stepSpan) : context.active()
      context.with(stepCtx, () => {
        // per-step 全量时间戳明细，仅 debug 记录（信息量大、无日常排障价值）
        logDebug("[agentarts-dsh] Step event timestamps:", {
          stepId: unit.stepId,
          llmEvents: unit.llmEvents.map((e) => ({
            name: e["event.name"],
            time_unix_nano: e.time_unix_nano,
            time_ms: nanoToMs(e.time_unix_nano)
          })),
          toolEvents: unit.toolEvents.map((e) => ({
            name: e["event.name"],
            tool_name: e["gen_ai.tool.name"],
            time_unix_nano: e.time_unix_nano,
            time_ms: nanoToMs(e.time_unix_nano)
          }))
        })
        const llmCalls = splitLlmCalls(unit.llmEvents)
        llmCalls.forEach((callEvents) => {
          const callResp = processLlmSpan(callEvents)
          if (callResp) {
            totalInputTokens += callResp.inputTokens || 0
            totalOutputTokens += callResp.outputTokens || 0
            totalTokens += callResp.totalTokens || 0
            totalCacheReadTokens += callResp.cacheReadTokens || 0
            totalCacheWriteTokens += callResp.cacheWriteTokens || 0
          }
        })
        const toolSubGroups = new Map<string, TurnEventRecord[]>()
        for (const ev of unit.toolEvents) {
          const cid = ev["gen_ai.tool.call.id"] || "orphan"
          if (!toolSubGroups.has(cid)) toolSubGroups.set(cid, [])
          toolSubGroups.get(cid)!.push(ev)
        }
        for (const [, subEvents] of toolSubGroups) {
          processToolSpan(subEvents, !!intentSkillName)
        }
      })
      if (stepSpan) {
        try {
          // 该 step 内任一 LLM 调用或工具调用失败，step 整体记为 ERROR
          const stepEvents = [...unit.llmEvents, ...unit.toolEvents]
          applySpanStatus(stepSpan, !eventsHaveFailure(stepEvents), firstErrorMessage(stepEvents))
          stepSpan.end(nanoToMs(String(lastNano)))
          logDebug("[agentarts-dsh] OTel react step closed:", {
            stepId: unit.stepId,
            startNano: unit.startNano,
            lastNano,
            durationS: lastNano > unit.startNano ? (lastNano - unit.startNano) / 1e9 : 0,
            llmEvents: unit.llmEvents.length,
            toolEvents: unit.toolEvents.length
          })
        } catch (error) {
          reportObserverError("step-end", "OTel react step end failed:", { error })
        }
      }
    }
  }
  if (rootSpan) {
    context.with(trace.setSpan(context.active(), rootSpan), processAll)
  } else {
    processAll()
  }
  if (legacyInstruments && otherEvent && intentSkillName) {
    try {
      const skillAttrs = buildSkillMetricAttrs(otherEvent, intentSkillName)
      legacyInstruments.skillCallCount.add(1, skillAttrs)
      legacyInstruments.skillCallCountTotal.add(1, skillAttrs)
      const turnStartNs = Number(otherEvent.time_unix_nano || 0)
      const turnEndNs = events.length > 0 ? Number(events[events.length - 1].time_unix_nano || 0) : 0
      const turnDurationS = turnEndNs > turnStartNs ? (turnEndNs - turnStartNs) / 1e9 : 0
      legacyInstruments.skillDuration.record(turnDurationS, skillAttrs)
      if (legacyInstruments.skillDurationSeconds) {
        legacyInstruments.skillDurationSeconds.record(turnDurationS, skillAttrs)
      }
      log("[agentarts-dsh] OTel intent skill metrics recorded:", {
        turnId,
        intentSkillName,
        turnDurationS,
        attrs: skillAttrs
      })
    } catch (error) {
      reportObserverError("intent-skill-metric", "OTel intent skill metric recording failed:", { turnId, intentSkillName, error })
    }
  }
  if (rootSpan) {
    try {
      const usageAttrs = rootUsageAttributes({
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        totalTokens,
        cacheReadTokens: totalCacheReadTokens,
        cacheWriteTokens: totalCacheWriteTokens
      })
      for (const [key, value] of Object.entries(usageAttrs)) {
        rootSpan.setAttribute(key, value)
      }
      const failedResponse = [...events].reverse().find((e) => e["event.name"] === "llm.response" && e["error.type"])
      if (failedResponse) {
        const errMsg = String(failedResponse["error.message"] || failedResponse["error.type"]).slice(
          0,
          ERROR_MESSAGE_MAX_CHARS
        )
        rootSpan.setAttribute("gen_ai.call.status", false)
        // 失败原因同步到根 span：此前只置 call.status=false，属性里没有原因，平台列表上只能看到"失败"
        applyRootFailureAttributes(rootSpan, failedResponse)
        applySpanStatus(rootSpan, false, errMsg)
        logDebug("[agentarts-dsh] OTel root agent span marked ERROR:", { turnId, errorMessage: errMsg })
      } else {
        // 成功路径显式置 OK（默认 UNSET 会让平台无法判定成功）
        applySpanStatus(rootSpan, true)
      }
      rootSpan.end(nanoToMs(events[events.length - 1].time_unix_nano))
      const sc = rootSpan.spanContext()
      rootSpanCtx = { traceId: sc.traceId, spanId: sc.spanId }
      logDebug("[agentarts-dsh] OTel root agent span ended:", turnId, {
        totalInputTokens,
        totalOutputTokens,
        totalTokens,
        totalCacheReadTokens,
        totalCacheWriteTokens
      })
    } catch (error) {
      reportObserverError("root-span-end", "OTel root agent span end failed:", { turnId, error })
    }
  }
  return rootSpanCtx
}

/**
 * 从一次 LLM 调用的事件中提取 token 用量。
 *
 * 单次 LLM span 与根 span 的累计值都走这里，保证两处口径一致——
 * 尤其是缓存读写 token：它们只出现在 llm.response 事件上，
 * 早期实现漏掉了它们，导致根节点没有累计值。
 */
export function llmUsageFromEvents(events: TurnEventRecord[]) {
  const responseEvent = events.find((e) => e["event.name"] === "llm.response")
  if (!responseEvent) return null
  const num = (value: unknown) => (typeof value === "number" ? value : 0)
  return {
    inputTokens: num(responseEvent["gen_ai.usage.input_tokens"]),
    outputTokens: num(responseEvent["gen_ai.usage.output_tokens"]),
    totalTokens: num(responseEvent["gen_ai.usage.total_tokens"]),
    cacheReadTokens: num(responseEvent["gen_ai.usage.cache_read.input_tokens"]),
    cacheWriteTokens: num(responseEvent["gen_ai.usage.cache_write.input_tokens"])
  }
}

/**
 * 根 span 的 token 用量属性。
 *
 * 缓存读写 token 与 input/output 同一口径在根节点汇总；为 0 时不写属性，
 * 避免为未启用缓存的调用产出无意义的 0。
 */
export function rootUsageAttributes(totals: {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}) {
  const attrs: Record<string, number> = {
    "gen_ai.usage.input_tokens": totals.inputTokens,
    "gen_ai.usage.output_tokens": totals.outputTokens,
    "gen_ai.usage.total_tokens": totals.totalTokens
  }
  if (totals.cacheReadTokens > 0) {
    attrs["gen_ai.usage.cache_read.input_tokens"] = totals.cacheReadTokens
  }
  if (totals.cacheWriteTokens > 0) {
    attrs["gen_ai.usage.cache_write.input_tokens"] = totals.cacheWriteTokens
    // 与单次 LLM span 保持一致：cache_creation 是 cache_write 的别名
    attrs["gen_ai.usage.cache_creation.input_tokens"] = totals.cacheWriteTokens
  }
  return attrs
}

function processLlmSpan(events: TurnEventRecord[]) {
  const requestEvent = events.find((e) => e["event.name"] === "llm.request")
  const responseEvent = events.find((e) => e["event.name"] === "llm.response")
  if (!tracer && !legacyInstruments) return null
  if (!requestEvent && !responseEvent) return null
  const startTime = requestEvent
    ? nanoToMs(requestEvent.time_unix_nano)
    : responseEvent
      ? nanoToMs(responseEvent.time_unix_nano)
      : Date.now()
  const endTime = responseEvent ? nanoToMs(responseEvent.time_unix_nano) : startTime
  const spanEndTime = endTime
  const stepId = requestEvent?.["gen_ai.step.id"] || responseEvent?.["gen_ai.step.id"]
  const model = responseEvent?.["gen_ai.response.model"] || requestEvent?.["gen_ai.request.model"]
  const provider = requestEvent?.["gen_ai.provider.name"] || responseEvent?.["gen_ai.provider.name"]
  logDebug("[agentarts-dsh] OTel LLM span:", { stepId, model, provider, hasRequest: !!requestEvent, hasResponse: !!responseEvent })
  if (tracer) {
    try {
      const llmSpanName = model ? `chat ${model}` : "chat"
      const span = tracer.startSpan(llmSpanName, {
        startTime,
        attributes: buildCommonSpanAttrs(requestEvent || responseEvent!)
      })
      span.setAttribute("gen_ai.operation.name", "chat")
      span.setAttribute("gen_ai.span.kind", "LLM")
      if (requestEvent) {
        setAttr(span, "gen_ai.provider.name", requestEvent["gen_ai.provider.name"])
        setAttr(span, "gen_ai.request.model", requestEvent["gen_ai.request.model"])
        setAttr(span, "gen_ai.model.id", requestEvent["gen_ai.model.id"])
        setAttr(span, "dsh.message.id", requestEvent["dsh.message.id"])
        setAttr(span, "gen_ai.request.temperature", requestEvent["gen_ai.request.temperature"])
        setAttr(span, "gen_ai.request.stop_sequences", requestEvent["gen_ai.request.stop_sequences"])
        setAttr(span, "gen_ai.request.max_tokens", requestEvent["gen_ai.request.max_tokens"])
        setAttr(span, "gen_ai.request.is_stream", requestEvent["gen_ai.request.is_stream"])
        if (captureContent()) {
          if (requestEvent["gen_ai.input.messages"]) {
            setAttr(span, "gen_ai.input.messages", contentAttribute(requestEvent["gen_ai.input.messages"]))
          }
        }
      }
      if (responseEvent) {
        setAttr(span, "gen_ai.provider.name", responseEvent["gen_ai.provider.name"])
        setAttr(span, "gen_ai.request.model", responseEvent["gen_ai.request.model"])
        setAttr(span, "gen_ai.response.model", responseEvent["gen_ai.response.model"])
        setAttr(span, "gen_ai.model.id", responseEvent["gen_ai.model.id"])
        setAttr(span, "gen_ai.response.id", responseEvent["gen_ai.response.id"])
        const finishReasons = responseEvent["gen_ai.response.finish_reasons"]
        if (finishReasons !== undefined && finishReasons !== null) {
          setAttr(span, "gen_ai.response.finish_reasons", JSON.stringify(finishReasons))
        }
        setAttr(span, "gen_ai.usage.input_tokens", responseEvent["gen_ai.usage.input_tokens"])
        setAttr(span, "gen_ai.usage.output_tokens", responseEvent["gen_ai.usage.output_tokens"])
        setAttr(span, "gen_ai.usage.total_tokens", responseEvent["gen_ai.usage.total_tokens"])
        setAttr(span, "gen_ai.usage.cache_read.input_tokens", responseEvent["gen_ai.usage.cache_read.input_tokens"])
        setAttr(span, "gen_ai.usage.cache_write.input_tokens", responseEvent["gen_ai.usage.cache_write.input_tokens"])
        const cacheWriteTokens = responseEvent["gen_ai.usage.cache_write.input_tokens"]
        const cacheCreationTokens = responseEvent["gen_ai.usage.cache_creation.input_tokens"] ?? cacheWriteTokens
        setAttr(span, "gen_ai.usage.cache_creation.input_tokens", cacheCreationTokens)
        setAttr(span, "gen_ai.usage.reasoning_tokens", responseEvent["gen_ai.usage.reasoning_tokens"])
        const ttftSec = responseEvent["gen_ai.response.ttft"]
        if (typeof ttftSec === "number" && ttftSec > 0) {
          const ttftMs = Math.round(ttftSec * 1e3)
          setAttr(span, "gen_ai.response.time_to_first_token", ttftMs)
        }
        setAttr(span, "cost_usd", responseEvent["cost_usd"])
        if (captureContent()) {
          if (responseEvent["gen_ai.input.messages"]) {
            setAttr(span, "gen_ai.input.messages", contentAttribute(responseEvent["gen_ai.input.messages"]))
          }
          if (responseEvent["gen_ai.output.messages"]) {
            setAttr(span, "gen_ai.output.messages", contentAttribute(responseEvent["gen_ai.output.messages"]))
          }
        }
        if (responseEvent["error.type"]) {
          setAttr(span, "error.type", responseEvent["error.type"])
          setAttr(span, "error.message", responseEvent["error.message"])
          span.setAttribute("gen_ai.call.status", false)
          applySpanStatus(span, false, responseEvent["error.message"] || responseEvent["error.type"])
        } else {
          // 成功路径必须显式置 OK，否则会停留在 UNSET
          applySpanStatus(span, true)
        }
      }
      span.end(spanEndTime)
      logDebug("[agentarts-dsh] OTel LLM span created:", stepId)
    } catch (error) {
      reportObserverError("llm-span", "OTel LLM span creation failed:", { stepId, error })
    }
  }
  if (legacyInstruments && responseEvent) {
    try {
      const attrs = buildLLMMetricAttrs(responseEvent)
      const inputTokens = responseEvent["gen_ai.usage.input_tokens"]
      const outputTokens = responseEvent["gen_ai.usage.output_tokens"]
      if (typeof inputTokens === "number") {
        legacyInstruments.inputTokens.add(inputTokens, attrs)
      }
      if (typeof outputTokens === "number") {
        legacyInstruments.outputTokens.add(outputTokens, attrs)
      }
      legacyInstruments.totalRequests.add(1, attrs)
      const llmDurationS = (endTime - startTime) / 1e3
      if (llmDurationS > 0) {
        legacyInstruments.llmDuration.record(llmDurationS, attrs)
        if (legacyInstruments.llmDurationSeconds) {
          legacyInstruments.llmDurationSeconds.record(llmDurationS, attrs)
        }
      }
      const ttft = responseEvent["gen_ai.response.ttft"]
      if (typeof ttft === "number" && ttft > 0) {
        legacyInstruments.ttft.record(ttft, buildTTOMetricAttrs(responseEvent))
        if (legacyInstruments.ttftSeconds) {
          legacyInstruments.ttftSeconds.record(ttft, buildTTOMetricAttrs(responseEvent))
        }
      }
      const tbt = responseEvent["gen_ai.response.tbt"]
      if (typeof tbt === "number" && tbt > 0) {
        legacyInstruments.tbt.record(tbt, buildTTOMetricAttrs(responseEvent))
      }
      log("[agentarts-dsh] OTel LLM metrics recorded:", { stepId, inputTokens, outputTokens, model, llmDurationS, ttft, tbt })
    } catch (error) {
      reportObserverError("llm-metric", "OTel LLM metric recording failed:", { stepId, error })
    }
  }
  if (legacyInstruments && requestEvent) {
    try {
      const sessionId = String(requestEvent["gen_ai.session.id"] || requestEvent["gen_ai.conversation.id"] || "")
      if (sessionId) {
        const countAttrs = buildSessionCountAttrs(requestEvent)
        legacyInstruments.sessionCountGauge.record(1, countAttrs)
        log("[agentarts-dsh] OTel session count gauge recorded:", { sessionId, attrs: countAttrs })
      }
    } catch (error) {
      reportObserverError("session-count", "OTel session count failed:", { stepId, error })
    }
  }
  if (responseEvent) {
    return llmUsageFromEvents(events)
  }
  return null
}

function processToolSpan(events: TurnEventRecord[], skipSkillMetrics = false) {
  const callEvent = events.find((e) => e["event.name"] === "tool.call")
  const resultEvent = events.find((e) => e["event.name"] === "tool.result")
  if (!tracer && !legacyInstruments) return
  if (!callEvent && !resultEvent) return
  const startTime = callEvent ? nanoToMs(callEvent.time_unix_nano) : resultEvent ? nanoToMs(resultEvent.time_unix_nano) : Date.now()
  const endTime = resultEvent ? nanoToMs(resultEvent.time_unix_nano) : startTime
  const toolName = callEvent?.["gen_ai.tool.name"] || resultEvent?.["gen_ai.tool.name"]
  const callId = callEvent?.["gen_ai.tool.call.id"] || resultEvent?.["gen_ai.tool.call.id"]
  logDebug("[agentarts-dsh] OTel tool span:", { toolName, callId, hasCall: !!callEvent, hasResult: !!resultEvent })
  const skillName = parseSkillNameFromTool(callEvent, resultEvent)
  if (tracer) {
    try {
      const toolSpanName = skillName ? `execute_tool ${skillName}` : toolName ? `execute_tool ${toolName}` : "execute_tool unknown"
      const span = tracer.startSpan(toolSpanName, {
        startTime,
        attributes: buildCommonSpanAttrs(callEvent || resultEvent!)
      })
      span.setAttribute("gen_ai.operation.name", "execute_tool")
      span.setAttribute("gen_ai.span.kind", "TOOL")
      span.setAttribute("gen_ai.tool.type", "function")
      // 工具描述：来自 LLM 请求携带的工具定义（tool/call 事件本身不含描述）
      setAttr(span, "gen_ai.tool.description", callEvent?.["gen_ai.tool.description"] ?? resultEvent?.["gen_ai.tool.description"])
      if (skillName) {
        setAttr(span, "gen_ai.skill.name", skillName)
      }
      if (callEvent) {
        setAttr(span, "gen_ai.tool.name", callEvent["gen_ai.tool.name"])
        setAttr(span, "gen_ai.tool.call.id", callEvent["gen_ai.tool.call.id"])
        if (captureContent()) {
          setAttr(span, "gen_ai.tool.call.arguments", contentAttribute(callEvent["gen_ai.tool.call.arguments"]))
        }
      }
      if (resultEvent) {
        setAttr(span, "gen_ai.tool.name", resultEvent["gen_ai.tool.name"])
        setAttr(span, "gen_ai.tool.call.id", resultEvent["gen_ai.tool.call.id"])
        if (captureContent()) {
          setAttr(span, "gen_ai.tool.call.result", contentAttribute(resultEvent["gen_ai.tool.call.result"]))
        }
      }
      const toolCallStatus = resultEvent
        ? resultEvent["gen_ai.call.status"] !== false && resultEvent["gen_ai.call.status"] !== "false"
        : true
      setAttr(span, "gen_ai.call.status", toolCallStatus)
      // 工具失败（含 step 结束前没有结果、结果里带 error.type）一律置 ERROR
      if (!toolCallSucceeded(resultEvent)) {
        applySpanStatus(
          span,
          false,
          resultEvent?.["error.message"] || resultEvent?.["error.type"] || `tool ${String(toolName || "unknown")} failed`
        )
      } else {
        applySpanStatus(span, true)
      }

      span.end(endTime)
      logDebug("[agentarts-dsh] OTel tool span created:", toolName, callId)
    } catch (error) {
      reportObserverError("tool-span", "OTel tool span creation failed:", { toolName, callId, error })
    }
  }
  if (legacyInstruments && callEvent) {
    try {
      const metricEvent = resultEvent || callEvent
      const attrs = buildToolMetricAttrs(metricEvent)
      legacyInstruments.toolCallTotal.add(1, attrs)
      const durationMs = resultEvent?.["gen_ai.tool.call.duration"]
      if (typeof durationMs === "number" && durationMs > 0) {
        legacyInstruments.toolCallDuration.record(durationMs / 1e3, attrs)
        if (legacyInstruments.toolCallDurationSeconds) {
          legacyInstruments.toolCallDurationSeconds.record(durationMs / 1e3, attrs)
        }
      }
      const argsStr = callEvent["gen_ai.tool.call.arguments"]
      if (argsStr) {
        const estimatedInput = Math.ceil(String(argsStr).length / 4)
        legacyInstruments.toolCallInputTokens.add(estimatedInput, attrs)
      }
      const resultStr = resultEvent?.["gen_ai.tool.call.result"]
      if (resultStr) {
        const estimatedOutput = Math.ceil(String(resultStr).length / 4)
        legacyInstruments.toolCallOutputTokens.add(estimatedOutput, attrs)
      }
      log("[agentarts-dsh] OTel tool metrics recorded:", toolName)
      if (skipSkillMetrics) {
        log("[agentarts-dsh] OTel skip tool-level skill metrics (intent already recorded):", toolName)
      } else if (toolName && toolName.toLowerCase() === "skill") {
        const skillName2 = parseSkillNameFromTool(callEvent, resultEvent)
        if (skillName2) {
          const skillAttrs = buildSkillMetricAttrs(metricEvent, skillName2)
          logDebug("[agentarts-dsh] OTel skill metric attributes:", {
            skillName: skillName2,
            resourceId: skillAttrs["gen_ai.resource.id"],
            resourceType: skillAttrs["gen_ai.resource.type"],
            callStatus: skillAttrs["gen_ai.call.status"],
            durationMs,
            fullAttrs: skillAttrs
          })
          try {
            legacyInstruments.skillCallCount.add(1, skillAttrs)
            log("[agentarts-dsh] OTel skillCallCount.add(1) succeeded for:", skillName2)
          } catch (error) {
            logError("[agentarts-dsh] OTel skillCallCount.add(1) failed:", { skillName: skillName2, error })
          }
          try {
            legacyInstruments.skillCallCountTotal.add(1, skillAttrs)
            log("[agentarts-dsh] OTel skillCallCountTotal.add(1) succeeded for:", skillName2)
          } catch (error) {
            logError("[agentarts-dsh] OTel skillCallCountTotal.add(1) failed:", { skillName: skillName2, error })
          }
          if (skillAttrs["gen_ai.call.status"] === false) {
            try {
              legacyInstruments.skillErrorCount.add(1, skillAttrs)
              log("[agentarts-dsh] OTel skillErrorCount.add(1) succeeded for failed skill:", skillName2)
            } catch (error) {
              logError("[agentarts-dsh] OTel skillErrorCount.add(1) failed:", { skillName: skillName2, error })
            }
          }
          if (typeof durationMs === "number" && durationMs > 0) {
            const durationSeconds = durationMs / 1e3
            try {
              legacyInstruments.skillDuration.record(durationSeconds, skillAttrs)
              if (legacyInstruments.skillDurationSeconds) {
                legacyInstruments.skillDurationSeconds.record(durationSeconds, skillAttrs)
              }
              log("[agentarts-dsh] OTel skillDuration.record() succeeded:", {
                skillName: skillName2,
                durationMs,
                durationSeconds
              })
            } catch (error) {
              logError("[agentarts-dsh] OTel skillDuration.record() failed:", {
                skillName: skillName2,
                durationMs,
                durationSeconds,
                error
              })
            }
          } else {
            log("[agentarts-dsh] OTel skill duration not recorded:", {
              skillName: skillName2,
              durationMs,
              type: typeof durationMs
            })
          }
          log("[agentarts-dsh] OTel skill metrics recording completed:", skillName2)
        } else {
          log("[agentarts-dsh] OTel skill detected but no skill name parsed from args:", argsStr)
        }
      }
    } catch (error) {
      reportObserverError("tool-metric", "OTel tool metric recording failed:", { toolName, callId, error })
    }
  }
}

// 子 agent 归属信息：这些字段由 coordinator 写在事件上，但此前没有复制到 span，
// 导致在 APM 里只能靠 trace 层级看父子关系，无法按父会话 ID 过滤或聚合。
export function buildCommonSpanAttrs(event: TurnEventRecord) {
  const attrs: Record<string, any> = {}
  if (event["gen_ai.conversation.id"]) attrs["gen_ai.conversation.id"] = event["gen_ai.conversation.id"]
  else if (event["gen_ai.session.id"]) attrs["gen_ai.conversation.id"] = event["gen_ai.session.id"]
  if (event["user.id"]) attrs["gen_ai.user.id"] = event["user.id"]
  attrs["probe_version"] = PROBE_VERSION
  if (event["gen_ai.resource.id"]) attrs["gen_ai.resource.id"] = event["gen_ai.resource.id"]
  if (event["gen_ai.resource.type"]) attrs["gen_ai.resource.type"] = event["gen_ai.resource.type"]
  // gen_ai.project.id 与 domain.id 不再作为 span 属性上报（1846fd1）；项目标识见需求要求的项目维度属性 agentarts.project.id
  if (event["gen_ai.call.status"]) attrs["gen_ai.call.status"] = event["gen_ai.call.status"]
  if (event["gen_ai.agent.type"]) attrs["gen_ai.agent.type"] = event["gen_ai.agent.type"]
  if (event["gen_ai.agent.name"]) attrs["gen_ai.agent.name"] = event["gen_ai.agent.name"]
  if (event["resource_version"]) attrs["resource_version"] = event["resource_version"]
  // ── 子 agent 归属 ──
  // 父会话 ID：即便关闭 trace 串联，也能据此把子 span 归到父会话之下
  if (event["dsh.session.parent_id"]) attrs["dsh.session.parent_id"] = event["dsh.session.parent_id"]
  // 委派深度：0 是有效值，需用 undefined 判断而非真值判断

  if (event["dsh.session.origin"]) attrs["dsh.session.origin"] = event["dsh.session.origin"]
  return attrs
}

function buildUsageStatusAttrs(event: TurnEventRecord) {
  const attrs: Record<string, string> = {}
  if (event["gen_ai.resource.id"]) attrs["gen_ai.resource.id"] = String(event["gen_ai.resource.id"])
  if (event["gen_ai.resource.type"]) attrs["gen_ai.resource.type"] = String(event["gen_ai.resource.type"])
  if (event["user.id"]) attrs["user.id"] = String(event["user.id"])
  return attrs
}

function buildSessionCountAttrs(event: TurnEventRecord) {
  const attrs: Record<string, string> = {}
  if (event["gen_ai.resource.id"]) attrs["gen_ai.resource.id"] = String(event["gen_ai.resource.id"])
  if (event["gen_ai.resource.type"]) attrs["gen_ai.resource.type"] = String(event["gen_ai.resource.type"])
  const convId = event["gen_ai.conversation.id"] || event["gen_ai.session.id"]
  if (convId) attrs["gen_ai.conversation.id"] = String(convId)
  return attrs
}

function buildGenerationAttrs(event: TurnEventRecord) {
  const attrs: Record<string, string | boolean> = {}
  if (event["gen_ai.resource.id"]) attrs["gen_ai.resource.id"] = String(event["gen_ai.resource.id"])
  if (event["gen_ai.resource.type"]) attrs["gen_ai.resource.type"] = String(event["gen_ai.resource.type"])
  const convId = event["gen_ai.conversation.id"] || event["gen_ai.session.id"]
  if (convId) attrs["gen_ai.conversation.id"] = String(convId)
  attrs["gen_ai.call.status"] = event["gen_ai.call.status"] !== false && event["gen_ai.call.status"] !== "false"
  return attrs
}

function buildLLMMetricAttrs(event: TurnEventRecord) {
  const attrs: Record<string, string | boolean> = {}
  if (event["gen_ai.resource.id"]) attrs["gen_ai.resource.id"] = String(event["gen_ai.resource.id"])
  if (event["gen_ai.resource.type"]) attrs["gen_ai.resource.type"] = String(event["gen_ai.resource.type"])
  const model = event["gen_ai.model.id"] || event["gen_ai.response.model"] || event["gen_ai.request.model"]
  if (model) attrs["gen_ai.model.id"] = String(model)
  attrs["gen_ai.call.status"] = event["gen_ai.call.status"] !== false && event["gen_ai.call.status"] !== "false"
  return attrs
}

function buildTTOMetricAttrs(event: TurnEventRecord) {
  const attrs: Record<string, string> = {}
  if (event["gen_ai.resource.id"]) attrs["gen_ai.resource.id"] = String(event["gen_ai.resource.id"])
  if (event["gen_ai.resource.type"]) attrs["gen_ai.resource.type"] = String(event["gen_ai.resource.type"])
  const model = event["gen_ai.model.id"] || event["gen_ai.response.model"] || event["gen_ai.request.model"]
  if (model) attrs["gen_ai.model.id"] = String(model)
  return attrs
}

function buildToolMetricAttrs(event: TurnEventRecord) {
  const attrs: Record<string, string | boolean> = {}
  if (event["gen_ai.resource.id"]) attrs["gen_ai.resource.id"] = String(event["gen_ai.resource.id"])
  if (event["gen_ai.resource.type"]) attrs["gen_ai.resource.type"] = String(event["gen_ai.resource.type"])
  if (event["gen_ai.tool.name"]) attrs["tool_name"] = String(event["gen_ai.tool.name"])
  const convId = event["gen_ai.conversation.id"] || event["gen_ai.session.id"]
  if (convId) attrs["gen_ai.conversation.id"] = String(convId)
  const callStatus = event["gen_ai.call.status"] !== false && event["gen_ai.call.status"] !== "false"
  attrs["gen_ai.call.status"] = callStatus
  return attrs
}

function parseSkillNameFromTool(callEvent: TurnEventRecord | undefined, resultEvent: TurnEventRecord | undefined) {
  const toolName = callEvent?.["gen_ai.tool.name"] || resultEvent?.["gen_ai.tool.name"]
  if (!toolName || String(toolName).toLowerCase() !== "skill") {
    return undefined
  }
  const argsStr = callEvent?.["gen_ai.tool.call.arguments"] || resultEvent?.["gen_ai.tool.call.arguments"]
  if (!argsStr) return undefined
  try {
    const parsed = JSON.parse(String(argsStr))
    const name = parsed.skill || parsed.name
    return name ? String(name) : undefined
  } catch {
    return undefined
  }
}

function buildSkillMetricAttrs(event: TurnEventRecord, skillName: string) {
  const attrs: Record<string, string | boolean> = {}
  if (event["gen_ai.resource.id"]) attrs["gen_ai.resource.id"] = String(event["gen_ai.resource.id"])
  if (event["gen_ai.resource.type"]) attrs["gen_ai.resource.type"] = String(event["gen_ai.resource.type"])
  const convId = event["gen_ai.conversation.id"] || event["gen_ai.session.id"]
  if (convId) attrs["gen_ai.conversation.id"] = String(convId)
  attrs["gen_ai.skill.name"] = skillName
  const callStatus = event["gen_ai.call.status"] !== false && event["gen_ai.call.status"] !== "false"
  attrs["gen_ai.call.status"] = callStatus
  return attrs
}

function sortByTime(events: TurnEventRecord[]) {
  return [...events].sort((a, b) => Number(a.time_unix_nano || 0) - Number(b.time_unix_nano || 0))
}

let contentCharsLimit = DEFAULT_MAX_CONTENT_CHARS

/** 设置每个内容属性的字符预算（features.maxContentChars；0 表示不限制）。支持热更新 */
export function setContentCharsLimit(maxChars: number) {
  contentCharsLimit = Number.isFinite(maxChars) && maxChars >= 0 ? Math.floor(maxChars) : DEFAULT_MAX_CONTENT_CHARS
}

export function maxContentChars() {
  return contentCharsLimit
}

/**
 * 内容属性（输入 / 输出消息、工具参数与结果）写入 span 之前按字符预算截断，返回可直接作为属性值的字符串。
 * 截断与省略的个数计入健康快照（content.truncated / content.omitted）。
 */
function contentAttribute(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const limited = limitContent(value, contentCharsLimit)
  if (limited.truncated > 0 || limited.omitted > 0) recordContentLimited(limited.truncated, limited.omitted)
  return typeof limited.value === "string" ? limited.value : JSON.stringify(limited.value)
}

function messagesWithRole(event: TurnEventRecord | undefined, key: string, role: string) {
  const messages = event?.[key]
  if (!Array.isArray(messages)) return undefined
  const filtered = messages.filter((m) => m && m.role === role)
  return filtered.length > 0 ? filtered : undefined
}

function splitLlmCalls(llmEvents: TurnEventRecord[]) {
  const sorted = sortByTime(llmEvents)
  const groups = new Map<string, TurnEventRecord[]>()
  const order: string[] = []
  let seq = 0
  let openKey: string | null = null
  let lastRequestKey: string | null = null
  const groupOf = (key: string) => {
    let group = groups.get(key)
    if (group === undefined) {
      group = []
      groups.set(key, group)
      order.push(key)
    }
    return group
  }
  for (const e of sorted) {
    const attempt = e["dsh.llm.attempt"]
    let key: string
    if (typeof attempt === "number") {
      key = `attempt-${attempt}`
    } else if (e["event.name"] === "llm.request") {
      key = `seq-${seq++}`
    } else if (openKey !== null) {
      key = openKey
    } else if (lastRequestKey !== null) {
      key = lastRequestKey
    } else {
      key = `seq-${seq++}`
    }
    groupOf(key).push(e)
    if (e["event.name"] === "llm.request") {
      openKey = key
      lastRequestKey = key
    } else if (e["event.name"] === "llm.response") {
      openKey = null
    }
  }
  return order.map((k) => groups.get(k)!)
}

function setAttr(span: Span, key: string, value: AttributeValue | null | undefined) {
  if (value !== undefined && value !== null) {
    span.setAttribute(key, value)
  }
}

/**
 * 统一设置 span 状态。
 *
 * OTel 的默认状态是 UNSET，必须在成功路径上显式置为 OK，否则平台侧无法区分
 * "成功"与"未设置"。失败路径统一置 ERROR，并附带截断后的错误信息。
 */
/** 错误信息写入 span 时的长度上限（status message 与根 span 的 error.message 共用） */
const ERROR_MESSAGE_MAX_CHARS = 500

export function applySpanStatus(span: Span, ok: boolean, message?: unknown) {
  if (ok) {
    span.setStatus({ code: SpanStatusCode.OK })
    return
  }
  // ERROR 必须带 status_message，否则平台侧显示为空、无法据此排障
  const text =
    message === undefined || message === null || message === ""
      ? "unknown error"
      : String(message).slice(0, ERROR_MESSAGE_MAX_CHARS)
  span.setStatus({ code: SpanStatusCode.ERROR, message: text })
}

/**
 * 把导致整轮失败的 LLM 调用原因写到根 span 上。
 *
 * 根 span 此前只置 gen_ai.call.status=false 与 ERROR 状态，属性里没有任何原因，
 * 平台列表与详情页只能看到一个"失败"，必须下钻到子 span 才知道原因。
 * 这里补上与子 span 同名的 error.type / error.message；error.message 与
 * status message 截断到相同长度。
 */
export function applyRootFailureAttributes(span: Span, failed: TurnEventRecord) {
  setAttr(span, "error.type", failed["error.type"])
  const message = failed["error.message"]
  if (message !== undefined && message !== null && String(message) !== "") {
    span.setAttribute("error.message", String(message).slice(0, ERROR_MESSAGE_MAX_CHARS))
  }
}

/** 工具调用是否成功：无结果事件视为成功，结果显式标记失败或带 error.type 视为失败。 */
export function toolCallSucceeded(resultEvent: TurnEventRecord | undefined): boolean {
  if (!resultEvent) return true
  const status = resultEvent["gen_ai.call.status"]
  if (status === false || status === "false") return false
  return !resultEvent["error.type"]
}

/** 这组事件里是否存在失败（LLM 响应或工具结果带 error.type）。 */
export function eventsHaveFailure(events: TurnEventRecord[]): boolean {
  return events.some((e) => e["error.type"])
}

/** 从一组事件里取第一条错误信息，用于 span 的 status message。 */
function firstErrorMessage(events: TurnEventRecord[]): string | undefined {
  for (const event of events) {
    if (!event["error.type"] && !event["error.message"]) continue
    return String(event["error.message"] || event["error.type"])
  }
  return undefined
}

function nanoToMs(nano: string | undefined) {
  if (!nano) return Date.now()
  const n = Number(nano)
  if (!Number.isFinite(n)) return Date.now()
  return n / 1e6
}

/**
 * 归一化上报地址为可用的 gRPC URL。
 *
 * 上报地址不做强校验：以下形式都合法，按规则统一归一化即可，绝不拒绝输入。
 *   https://apm-access.cn-southwest-2.myhuaweicloud.com   （生产域名，TLS/443）
 *   http://10.0.0.1:4317                                 （内网明文 gRPC）
 *   aom-access.cn-southwest-2.myhuaweicloud.com:443      （域名:端口）
 *   10.0.0.1:4317                                        （IP:端口）
 *   10.0.0.1                                             （裸 IP，补内网默认端口）
 *   localhost                                            （裸主机名）
 *
 * 推断规则（仅补全缺省值，不改变已显式给出的部分）：
 *   已带 http(s)://            → 原样
 *   带端口且端口为 443          → 补 https://
 *   带端口（其他）              → 补 http://
 *   无端口、形如域名            → 补 https://（默认 443）
 *   无端口、形如 IPv4           → 补 http:// 与 :4317（内网 gRPC 默认端口）
 *   其余（localhost 等）        → 补 http://
 */
function toGrpcUrl(endpoint: string | undefined) {
  const ep = String(endpoint || "").trim()
  if (!ep) return ep
  if (/^https?:\/\//i.test(ep)) return ep
  // 域名:端口 / IP:端口
  const withPort = ep.match(/^([^/]+):(\d+)\/?$/)
  if (withPort) {
    const port = Number(withPort[2])
    return `${port === 443 ? "https" : "http"}://${withPort[1]}:${port}`
  }
  // 无端口的裸 IPv4：沿用内网 gRPC 默认端口（必须在域名判断之前：
  // 数字同样满足域名字符集，先判域名会把 10.0.0.1 误当成公网域名）
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ep)) return `http://${ep}:4317`
  // 无端口：域名按生产 TLS 处理
  if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(ep)) {
    return `https://${ep}`
  }
  return `http://${ep}`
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
function shutdownWithTimeout(shutdown: () => Promise<void>, timeoutMillis: number, label: string) {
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
 * - 先清空模块级引用再异步关闭：关闭过程中的回调不会再碰模块状态，因此紧接着的重新初始化是安全的；
 *   重复调用是空操作。
 */
async function shutdownOtel(token?: symbol) {
  if (token !== undefined && token !== pipelineToken) {
    log("[agentarts-dsh] OTel pipeline is owned by a newer plugin instance; skipping shutdown")
    return
  }
  pipelineToken = null
  const startedAt = Date.now()
  const budgetMs = resolveShutdownBudgetMs()
  const deadline = startedAt + budgetMs
  const remaining = () => Math.max(0, deadline - Date.now())
  const provider = tracerProvider
  const meter = meterProvider
  // 关闭过程是异步的：await 之后只能使用这里捕获的引用。重新初始化或新实例接管时，
  // 模块级变量可能已经指向新管线，旧管线的收尾不能再去读写它们（否则会清掉新管线的 producer，
  // 使新管线的指标失败重发失效）。
  const producer = metricProducer
  const metrics = callMetrics
  const resend = traceResend
  const cancelInFlightExport = cancelInFlightMetricExport
  tracerProvider = null
  tracer = null
  meterProvider = null
  legacyInstruments = null
  callMetrics = null
  metricProducer = null
  cancelInFlightMetricExport = null
  batchSpanProcessor = null
  traceResend = null
  activeSessionsSupplier = null
  if (hostShutdown) {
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
  if (pipelineToken !== null) return
  const finalRefs: HealthRefs = { metrics, producer }
  syncMetricGauges(finalRefs.metrics, finalRefs.producer)
  log(`[agentarts-dsh] OTel shutdown complete in ${Date.now() - startedAt}ms;`, healthSummaryLine())
  // 最终快照落盘后再返回（有界等待）：宿主可能在卸载完成后立刻退出进程
  await waitForHealthWrite(scheduleHealthWrite(true, finalRefs), Math.min(remaining(), 2_000))
}

/**
 * 记录一次调用的指标事件（由 coordinator 在 LLM / 工具 / 步骤 / turn 结束时即时调用）。
 *
 * 即时产出而不是等 turn 结束后批量算：一个长 turn 内的多次 LLM / 工具调用
 * 否则会全部堆到 turn 结束的那个周期。AOM 未开启时为空操作；
 * 任何异常只记日志（限频），不影响 trace 上报。
 */
function recordCallMetric(event: CallMetricEvent) {
  if (!callMetrics) return
  try {
    callMetrics.record(event)
  } catch (error) {
    reportObserverError("metric-record", "metric recording failed:", error)
  }
}

/** 注入「当前有 turn 进行中的会话数」来源（状态类指标 agent_active_sessions） */
function setActiveSessionsSupplier(supplier: (() => number) | null) {
  activeSessionsSupplier = supplier
}

export {
  initOtel,
  beginRootSpan,
  reportEvents,
  shutdownOtel,
  setAgentName,
  setCaptureContentEnabled,
  recordCallMetric,
  setActiveSessionsSupplier,
  exportWithRetry,
  toGrpcUrl,
  shutdownWithTimeout
}
