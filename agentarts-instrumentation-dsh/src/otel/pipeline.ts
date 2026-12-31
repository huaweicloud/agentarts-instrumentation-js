// 上报管线的公共部分，供调用链通道（trace.ts / spans.ts）、指标通道（metrics.ts）与关闭流程
// （shutdown.ts）共用：
// - 管线的公共类型与共享状态（pipelineState）；
// - 导出包装：有界重试、关闭管线时取消在途导出、上报地址归一化；
// - 健康快照：把两条通道的队列 / 缓冲 / 在途状态同步进 health.ts 的计数器、写入 health.json、
//   观测面自身异常的上报。
//
// otel-reporter.ts 原先把 APM、AOM、关闭流程与健康快照写在同一个文件里，用模块级变量共享状态。
// 拆分后这些状态集中在本模块的 pipelineState：同一模块实例内仍然只有「一条当前管线」，重新初始化、
// 关闭流程与健康快照读写的是同一份状态，行为与拆分前一致；插件被 DSH 热替换时整模块重新求值，
// 这份状态也一起重置。本模块不依赖 src/otel/ 下的其他模块。
import * as fs from "node:fs"
import type { Counter, Gauge, Histogram, Tracer } from "@opentelemetry/api"
import type { BasicTracerProvider, SpanExporter, SpanProcessor } from "@opentelemetry/sdk-trace-base"
import type { MeterProvider, PushMetricExporter } from "@opentelemetry/sdk-metrics"
import type { ExportResult } from "@opentelemetry/core"
import { ExportResultCode } from "@opentelemetry/core"
import type { CallMetricsAggregator } from "../metrics/aggregator.js"
import type { GenaiMetricProducer } from "../metrics/producer.js"
import type { ExportResendBuffer } from "../export-resend.js"
import type { MetricsSettings } from "../config.js"
import { DEFAULT_MAX_CONTENT_CHARS } from "../content-limit.js"
import { log, logError, logErrorLimited, suppressedLogCount } from "../logger.js"
import {
  addDropped,
  healthSnapshot,
  noteObserverError,
  recordExportRetry,
  setMetricGauges,
  setQueueDepth,
  setTracePending,
  setSuppressedLogs
} from "../health.js"
import type { ChannelName, ProbeHealth } from "../health.js"

// ── 管线的公共类型与共享状态 ─────────────────────────────────────────────────

/** AgentArts APM/AOM 上报配置（config.json 的 otel 节点） */
export interface AgentArtsOtelConfig {
  agentarts_agentops_otel_agent_apm_enable?: boolean
  agentarts_agentops_otel_agent_aom_enable?: boolean
  /** IAM 项目 ID：AOM 的 projectid 头、span 属性 gen_ai.project.id（不作为指标 Label 上报） */
  agentarts_project_id?: string
  /** 智能体项目 ID：指标公共 Label agentarts_agent_project_id（沙箱环境变量 AGENTARTS_AGENT_PROJECT_ID 优先） */
  agentarts_agent_project_id?: string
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

/** initOtel 的附加选项 */
export interface InitOtelOptions {
  /** 进程级用户标识：用于指标的空闲心跳序列与状态类指标 */
  userId?: string
  /** 健康快照文件（health.json）的输出路径；不传则只经日志输出摘要 */
  healthFilePath?: string
  /** trace 导出器，缺省为 OTLP gRPC 导出器；测试可传入内存导出器以断言导出的 span */
  traceExporter?: SpanExporter
  /** metric 导出器，缺省为 OTLP gRPC 导出器；测试可传入内存导出器以断言导出的数据点 */
  metricExporter?: PushMetricExporter
}

export const SCOPE_NAME = "agentarts-instrumentation-dsh"

/** 带 BSP 队列引用的 span 处理器（读取队列深度用） */
export type QueueAwareSpanProcessor = SpanProcessor & { _finishedSpans?: unknown[]; _maxQueueSize?: number }

/** 健康快照引用：默认取当前管线；关闭流程传入关闭开始时捕获的引用 */
export interface HealthRefs {
  metrics: CallMetricsAggregator | null
  producer: GenaiMetricProducer | null
}

/** 等待中的补写请求：写入进行期间到达的强制写入请求合并为一次 */
export interface PendingHealthWrite {
  refs: HealthRefs | undefined
  done: Promise<void>
  finish: (write: Promise<void>) => void
}

/**
 * 旧的累计型指标的仪表（Counter / Histogram / Gauge，gen_ai.* 与下划线别名）。
 * 仅当 metrics.legacyMetrics=true 时由 metrics.ts 创建，用于过渡期与新的周期增量 Gauge 双发。
 */
export interface LegacyMetricInstruments {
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

/** 当前上报管线的全部可变状态（字段按归属分组，含义见各模块） */
export interface OtelPipelineState {
  // ── 调用链（APM）：trace.ts / spans.ts ──
  tracerProvider: BasicTracerProvider | null
  tracer: Tracer | null
  /** 带 BSP 队列引用的 span 处理器（读取队列深度用） */
  batchSpanProcessor: QueueAwareSpanProcessor | null
  /** 调用链导出失败的内存缓冲（APM 开启时创建；随所属管线一起关闭） */
  traceResend: ExportResendBuffer | null
  /** 已交给导出器、尚未得到最终结果的 span 数（当前管线的导出包装器写入，用于健康快照） */
  traceInFlightSpans: number
  agentName: string | null
  captureContentEnabled: boolean
  contentCharsLimit: number
  contextManagerRegistered: boolean

  // ── 指标（AOM）：metrics.ts ──
  meterProvider: MeterProvider | null
  /** 旧的累计型指标（仅 metrics.legacyMetrics=true 时创建） */
  legacyInstruments: LegacyMetricInstruments | null
  /** 调用类指标累加器（AOM 开启时创建） */
  callMetrics: CallMetricsAggregator | null
  /** 指标 producer（导出失败窗口保留、健康计数用） */
  metricProducer: GenaiMetricProducer | null
  /**
   * 当前管线里仍在途（含重试退避）的本周期指标导出的取消函数（导出包装器写入）。
   * 关闭管线时先取消它：数据交回补发队列，由最终导出补发，SDK 也不必再等这次导出的重试结束。
   */
  cancelInFlightMetricExport: (() => void) | null

  // ── 管线归属 / 关闭流程 / 健康快照：shutdown.ts / pipeline.ts ──
  /** 当前上报管线的归属令牌：只有持有它的插件实例才能关闭这条管线 */
  pipelineToken: symbol | null
  /** 宿主开始关闭进程（收到 SIGINT / SIGTERM）后的最终导出改用宿主预算 */
  hostShutdown: boolean
  /** health.json 的输出路径；未配置时不写文件 */
  healthFilePath: string | null
  lastHealthWriteTs: number
  /** 已同步到健康计数的「指标窗口丢弃数」，用于按增量累加 */
  syncedDroppedWindows: number
  /** 是否有 health.json 写入在进行 */
  healthWriteInFlight: boolean
  healthWritePending: PendingHealthWrite | undefined
}

export const pipelineState: OtelPipelineState = {
  tracerProvider: null,
  tracer: null,
  batchSpanProcessor: null,
  traceResend: null,
  traceInFlightSpans: 0,
  agentName: null,
  captureContentEnabled: true,
  contentCharsLimit: DEFAULT_MAX_CONTENT_CHARS,
  contextManagerRegistered: false,

  meterProvider: null,
  legacyInstruments: null,
  callMetrics: null,
  metricProducer: null,
  cancelInFlightMetricExport: null,

  pipelineToken: null,
  hostShutdown: false,
  healthFilePath: null,
  lastHealthWriteTs: 0,
  syncedDroppedWindows: 0,
  healthWriteInFlight: false,
  healthWritePending: undefined
}

/** 事件时间戳（纳秒字符串）转毫秒；缺失或非法时取当前时间 */
export function nanoToMs(nano: string | undefined): number {
  if (!nano) return Date.now()
  const n = Number(nano)
  if (!Number.isFinite(n)) return Date.now()
  return n / 1e6
}

// ── 导出包装（两条通道共用）─────────────────────────────────────────────────
//
// BatchSpanProcessor 与 PeriodicExportingMetricReader 在 export 回调报告失败后会直接丢弃
// 这一批数据（不重试）。弱网下 gRPC 建链失败是常见且可恢复的，所以探针用自己的导出包装
// 做有界重试；各通道的分批、补发逻辑见 trace.ts / metrics.ts。

// 导出超时（毫秒）。OTLP 默认 10s，在跨境/弱网链路上不足以完成 TCP+TLS+HTTP/2
// 建链（实测有约 40% 连接超时、需要重试），会导致首个周期丢数据。取 30s 折中：
// 足够覆盖建链重试，又不会让 shutdown 阻塞过久。
export const EXPORT_TIMEOUT_MS = 30_000

// 导出重试：BatchSpanProcessor 与 PeriodicExportingMetricReader 在 export 回调报告失败后
// 会直接丢弃这一批数据（不重试）。弱网下 gRPC 建链失败（ETIMEDOUT / UNAVAILABLE）是常见且
// 可恢复的，所以在我们自己的 export 包装里做有界重试，复用同一批 payload，避免丢数据。
export const EXPORT_MAX_ATTEMPTS = 3
// 退避需要盖过 grpc-js 通道自身的重连退避：通道进入 TRANSIENT_FAILURE 后，过短的重试
// 会复用同一个坏通道并立即失败（实测 1s/3s 的第二次、第三次尝试都是瞬时失败）。
export const EXPORT_RETRY_BACKOFF_MS = [2000, 8000]
/** 重试退避的总时长 */
const EXPORT_RETRY_BACKOFF_TOTAL_MS = EXPORT_RETRY_BACKOFF_MS.reduce((sum, ms) => sum + ms, 0)
/**
 * 一次导出调用（含全部重试）的最大时长：单次超时 × 最大尝试次数 + 退避总和 + 余量。
 *
 * BatchSpanProcessor 与指标 reader 各有自己的导出超时，SDK 默认 30s，小于探针的重试总时长；
 * 若不调大，SDK 会在探针还在重试时先判定导出超时（产生假的 Timeout 日志）。
 */
export const EXPORT_TOTAL_DEADLINE_MS = EXPORT_TIMEOUT_MS * EXPORT_MAX_ATTEMPTS + EXPORT_RETRY_BACKOFF_TOTAL_MS + 1_000

/** 宿主关闭路径上的重试策略：最多 2 次尝试、退避 500ms（普通路径为 3 次、2s / 8s） */
const HOST_SHUTDOWN_MAX_ATTEMPTS = 2
const HOST_SHUTDOWN_RETRY_BACKOFF_MS = [500]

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
export function exportWithRetry<T>(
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
  const maxAttempts = pipelineState.hostShutdown
    ? Math.min(HOST_SHUTDOWN_MAX_ATTEMPTS, EXPORT_MAX_ATTEMPTS)
    : EXPORT_MAX_ATTEMPTS
  const delays =
    pipelineState.hostShutdown && backoffMs === EXPORT_RETRY_BACKOFF_MS ? HOST_SHUTDOWN_RETRY_BACKOFF_MS : backoffMs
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
export function toGrpcUrl(endpoint: string | undefined) {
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

// ── 健康快照 ─────────────────────────────────────────────────────────────────
// health.ts 维护的是计数器本身；这里负责把管线状态同步进去、把快照异步原子地写入 health.json
// （healthFilePath 未配置时只经日志输出摘要），以及观测面自身的异常上报（计入健康计数 + 限频日志）。

/** 当前 trace 导出队列的深度（直接读取 BatchSpanProcessor 的队列；结构变化时返回 0） */
function traceQueueDepth(): number {
  const queue = pipelineState.batchSpanProcessor?._finishedSpans
  return Array.isArray(queue) ? queue.length : 0
}

/**
 * 把指标管道的内部计数同步到健康快照。
 * 默认取当前管线；关闭流程传入关闭开始时捕获的引用——await 之后模块级变量可能已经指向新管线。
 */
export function syncMetricGauges(
  metrics: CallMetricsAggregator | null = pipelineState.callMetrics,
  producer: GenaiMetricProducer | null = pipelineState.metricProducer
) {
  setMetricGauges({
    ...(metrics ? metrics.stats : {}),
    pendingWindows: producer?.pendingWindowCount ?? 0,
    resentWindows: producer?.resentWindowCount ?? 0
  })
  // 指标通道的「队列深度」即等待重发的窗口数；丢弃数按 producer 的增量累加
  setQueueDepth("metrics", producer?.pendingWindowCount ?? 0)
  const dropped = producer?.droppedWindowCount ?? 0
  if (dropped > pipelineState.syncedDroppedWindows) addDropped("metrics", dropped - pipelineState.syncedDroppedWindows)
  pipelineState.syncedDroppedWindows = Math.max(pipelineState.syncedDroppedWindows, dropped)
  setSuppressedLogs(suppressedLogCount())
}

/** 把 trace 通道的队列深度、导出中数量与内存缓冲（等待补报 / 已补报）状态同步到健康快照 */
export function syncTraceGauges() {
  setQueueDepth("trace", traceQueueDepth())
  const stats = pipelineState.traceResend?.stats
  setTracePending(pipelineState.traceInFlightSpans, stats?.spans ?? 0, stats?.resentSpans ?? 0)
}

/** 健康快照的落盘节流间隔 */
const HEALTH_WRITE_MIN_INTERVAL_MS = 5_000

/** 等待一次写入（上限内）：关闭流程用它保证最终快照落盘后再返回 */
export function waitForHealthWrite(write: Promise<void>, timeoutMs: number): Promise<void> {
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
export function scheduleHealthWrite(force = false, refs?: HealthRefs): Promise<void> {
  const target = pipelineState.healthFilePath
  if (!target) return Promise.resolve()
  if (pipelineState.healthWriteInFlight) {
    if (!force) return Promise.resolve()
    if (!pipelineState.healthWritePending) {
      let finish: (write: Promise<void>) => void = () => {}
      const done = new Promise<void>((resolve) => {
        finish = resolve
      })
      pipelineState.healthWritePending = { refs, done, finish }
    } else {
      pipelineState.healthWritePending.refs = refs
    }
    return pipelineState.healthWritePending.done
  }
  const now = Date.now()
  if (!force && now - pipelineState.lastHealthWriteTs < HEALTH_WRITE_MIN_INTERVAL_MS) return Promise.resolve()
  pipelineState.lastHealthWriteTs = now
  let text: string
  try {
    text = `${JSON.stringify(getHealth(refs), null, 2)}\n`
  } catch {
    // 健康文件只是诊断辅助，构造失败不影响上报
    return Promise.resolve()
  }
  pipelineState.healthWriteInFlight = true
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
      pipelineState.healthWriteInFlight = false
      const pending = pipelineState.healthWritePending
      pipelineState.healthWritePending = undefined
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

/** 观测面自身异常：计入健康计数，并以限频方式写错误日志（同类异常每个窗口最多一条） */
export function reportObserverError(key: string, message: string, error: unknown) {
  noteObserverError(error)
  logErrorLimited(`otel:${key}`, `[agentarts-dsh] ${message}`, error)
}
