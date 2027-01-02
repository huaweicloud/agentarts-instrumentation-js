// 调用链通道（APM）：OTLP gRPC 导出器（authentication 头）、带内存缓冲补发的导出包装、
// 按字节预算分批，以及 TracerProvider 与处理器链（计数 → 注入项目维度属性 → 批量导出）。
// EventRecord → span 层级（invoke_agent / react step / chat / execute_tool）的构建见 spans.ts。
import { context } from "@opentelemetry/api"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base"
import type { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-base"
import type { ExportResult } from "@opentelemetry/core"
import { ExportResultCode } from "@opentelemetry/core"
import type { Resource } from "@opentelemetry/resources"
import { Metadata } from "@grpc/grpc-js"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-grpc"
import { log, logDebug, logError, logErrorLimited, redactEndpoint } from "../logger.js"
import {
  recordExportEnqueued,
  recordExportFailure,
  recordExportPartial,
  recordExportSuccess,
  recordOversizeSpan
} from "../health.js"
import { PROBE_VERSION } from "../probe-version.generated.js"
import { resolveAgentProjectId, sanitizeHeaderValue } from "../config.js"
import {
  PROJECT_ATTRIBUTE_ENV_KEYS,
  PROCESS_SCOPED_ENV_NAMES,
  resolveProjectSpanAttributesSafely,
  StaticAttributesSpanProcessor
} from "../project-attributes.js"
import { ExportResendBuffer } from "../export-resend.js"
import type { ResendBufferOptions } from "../export-resend.js"
import {
  EXPORT_MAX_ATTEMPTS,
  EXPORT_RETRY_BACKOFF_MS,
  EXPORT_TIMEOUT_MS,
  EXPORT_TOTAL_DEADLINE_MS,
  exportWithRetry,
  pipelineState,
  scheduleHealthWrite,
  SCOPE_NAME,
  syncTraceGauges,
  toGrpcUrl
} from "./pipeline.js"
import type { AgentArtsOtelConfig, InitOtelOptions, QueueAwareSpanProcessor } from "./pipeline.js"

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

/** 调用链导出包装的回调：initTracePipeline 把它们接到日志与健康计数上；测试只关心 onSettled / onBuffered */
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

/**
 * 注册全局 context manager（幂等）。
 *
 * 插件被热替换时，DSH 会重新求值本模块，模块级标志会重置，
 * 于是再次调用 setGlobalContextManager 触发 OTel 的
 * "Attempted duplicate registration of API: context" 告警。
 * 把标志挂到 globalThis，使同一进程内的新实例能识别出已注册过。
 */
export function ensureContextManager() {
  if (pipelineState.contextManagerRegistered) return
  const holder = globalThis as unknown as { __agentartsDshContextManager?: boolean }
  if (holder.__agentartsDshContextManager) {
    pipelineState.contextManagerRegistered = true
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
  pipelineState.contextManagerRegistered = true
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

/**
 * 初始化调用链通道（APM）：导出器、带内存缓冲补发的导出包装、处理器链与 TracerProvider。
 * 由 initOtel 调用；初始化异常只记录为 APM init failed，不影响指标通道。
 */
export function initTracePipeline(config: AgentArtsOtelConfig, resource: Resource, options: InitOtelOptions) {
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
    pipelineState.traceResend = resend
    pipelineState.traceInFlightSpans = 0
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
          if (pipelineState.traceResend === resend) pipelineState.traceInFlightSpans = count
        }
      },
      EXPORT_RETRY_BACKOFF_MS
    )
    const maxExportBatchSize = resolveExportBatchSize()
    // 项目维度属性分两类写入每一个上报 span（root、子 span、非 HTTP span 全覆盖）：
    // - 进程级常量（AGENT_VERSION）：在这里读取一次，由静态处理器注入；变更后需重启 DSH（或重载插件）才生效。
    // - 请求级（项目 / 工作空间 / 用户 / 渠道）：托管运行时可复用同一个 DSH 进程逐轮切换，
    //   由协调器在每轮开始时重新读取并写到该轮的 span 上（见 coordinator.ts 的 startTurn），
    //   不放在静态处理器里——否则之后的轮次仍会带上初始化时（首个用户）的标识。
    // 解析带异常兜底：失败时退化为不注入项目维度属性，不影响 trace 上报本身。
    const processAttributes = resolveProjectSpanAttributesSafely(process.env, (error) => {
      logError("[agentarts-dsh] project span attributes resolution failed; spans are reported without them:", error)
    }, PROCESS_SCOPED_ENV_NAMES)
    // 智能体项目 ID：沙箱未注入 AGENTARTS_AGENT_PROJECT_ID 时回退到配置项 otel.agentarts_agent_project_id，
    // 使 span 属性 agentarts.project.id 与指标公共 Label agentarts_agent_project_id 取同一个值；
    // 沙箱已注入时不覆盖（平台注入的值优先，与指标侧 resolveAgentProjectId 的顺序一致）。
    // 请求级的 AGENTARTS_AGENT_PROJECT_ID 若在某轮出现，由协调器以该轮的取值覆盖配置回填值
    const agentProjectId = resolveAgentProjectId(config)
    const configFallback: string[] = []
    const staticAttributes: Record<string, string> = { ...processAttributes.attributes }
    const agentProjectKey = PROJECT_ATTRIBUTE_ENV_KEYS.AGENTARTS_AGENT_PROJECT_ID
    if (agentProjectId.source === "config") {
      staticAttributes[agentProjectKey] = agentProjectId.value
      configFallback.push(agentProjectKey)
    }
    // 日志只记录已读到的属性键名与缺失的变量名，不记录环境变量的值
    //（用户/项目/工作空间/渠道标识不落入本地日志文件；属性值可在平台端 span 详情中核对）。
    log("[agentarts-dsh] project span attributes:", {
      present: Object.keys(staticAttributes),
      // 由配置项回填的属性键（沙箱未注入对应的环境变量）
      configFallback,
      missingEnv: processAttributes.missingEnv,
      // 请求级属性不在初始化时读取（逐轮变化，见 coordinator.ts 的 startTurn）
      requestScopedEnv: Object.keys(PROJECT_ATTRIBUTE_ENV_KEYS).filter((name) => !(PROCESS_SCOPED_ENV_NAMES as readonly string[]).includes(name))
    })
    const batchProcessor = new BatchSpanProcessor(traceExporter, {
      maxExportBatchSize,
      // 与探针自己的重试总时长对齐：SDK 不能在重试尚未结束时先判定导出超时
      exportTimeoutMillis: EXPORT_TOTAL_DEADLINE_MS
    })
    const queueHandle = batchProcessor as unknown as QueueAwareSpanProcessor
    pipelineState.batchSpanProcessor = queueHandle
    // 处理器链：计数（健康统计的入队数）→ 注入项目维度属性 → 批量导出。
    // batchSpanProcessor 句柄始终指向最内层的 BatchSpanProcessor，用于读取队列深度。
    pipelineState.tracerProvider = new BasicTracerProvider({
      resource,
      spanProcessors: [
        new CountingSpanProcessor(new StaticAttributesSpanProcessor(batchProcessor, staticAttributes))
      ]
    })
    pipelineState.tracer = pipelineState.tracerProvider.getTracer(SCOPE_NAME, PROBE_VERSION)
    log("[agentarts-dsh] APM (Traces) initialized", {
      endpoint: redactEndpoint(apmEndpoint),
      protocol: "gRPC",
      serviceName: buildServiceName(config.agent_resource_id),
      maxExportBatchSize,
      maxQueueSize: queueHandle._maxQueueSize,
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
