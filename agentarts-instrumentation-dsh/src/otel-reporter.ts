// OTel 上报层入口：初始化 APM（trace，OTLP gRPC + authentication 头）与
// AOM（metric，OTLP gRPC + Bearer/projectid/promid 头）两条通道，并对外提供
// plugin.ts / coordinator 需要的上报函数。
//
// 实现按职责拆分在 src/otel/ 下，本文件只保留 initOtel 的编排与再导出，
// 对外的符号名与拆分前完全一致（plugin.ts 与测试的导入不变）：
//   otel/pipeline.ts         两条通道与关闭流程共用：管线类型与共享状态、导出包装（有界重试、
//                            关闭时取消在途导出、地址归一化）、健康快照（health.json）
//   otel/trace.ts            调用链通道（APM）：导出器、按字节分批、失败批次内存缓冲补报、处理器链
//   otel/spans.ts            EventRecord → span 层级（invoke_agent / react step / chat / execute_tool）
//                            与记忆数据面调用的 memory.* 子 span（独立调用见 reportMemoryEvent）
//   otel/metrics.ts          指标通道（AOM）：导出器、失败数据块补发、周期增量指标、旧的累计型指标
//   otel/shutdown.ts         关闭流程：宿主关闭预算、最终导出、最终健康快照
import { diag, DiagLogLevel } from "@opentelemetry/api"
import { resourceFromAttributes } from "@opentelemetry/resources"
import { log, logError, redactEndpoint } from "./logger.js"
import { resetHealth } from "./health.js"
import { PROBE_VERSION } from "./probe-version.generated.js"
import { DEFAULT_RESOURCE_TYPE, detectDshVersion, resolveAgentProjectId, resolveMetricsSettings } from "./config.js"
import {
  EXPORT_MAX_ATTEMPTS,
  EXPORT_RETRY_BACKOFF_MS,
  EXPORT_TIMEOUT_MS,
  EXPORT_TOTAL_DEADLINE_MS,
  pipelineState
} from "./otel/pipeline.js"
import type { AgentArtsOtelConfig, InitOtelOptions } from "./otel/pipeline.js"
import { buildServiceName, ensureContextManager, initTracePipeline } from "./otel/trace.js"
import { initMetricsPipeline } from "./otel/metrics.js"
import { resetHostShutdown, shutdownOtel } from "./otel/shutdown.js"

/**
 * 初始化上报管线，返回本次管线的归属令牌。
 *
 * 同一模块实例内重复调用是安全的：旧管线先被分离并异步关闭，不会重复挂 exporter，
 * 也不会让旧实例的关闭回调误伤新管线（shutdownOtel 只接受持有令牌的调用）。
 */
function initOtel(config: AgentArtsOtelConfig, options: InitOtelOptions = {}): symbol {
  const token = Symbol("agentarts-dsh-pipeline")
  if (pipelineState.tracerProvider || pipelineState.meterProvider) {
    log("[agentarts-dsh] OTel already initialized in this module; shutting down the previous pipeline before re-initializing")
    void shutdownOtel()
  }
  pipelineState.pipelineToken = token
  pipelineState.healthFilePath = options.healthFilePath ?? null
  pipelineState.lastHealthWriteTs = 0
  resetHealth(PROBE_VERSION)
  pipelineState.syncedDroppedWindows = 0
  resetHostShutdown()
  pipelineState.traceInFlightSpans = 0
  pipelineState.cancelInFlightMetricExport = null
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
    // 智能体项目 ID 只记录取值来源（沙箱环境变量 / 配置项），不记录取值：
    // 沙箱注入的标识不落入本地日志
    agentProjectIdSource: resolveAgentProjectId(config).source ?? "(not set)",
    export: {
      timeoutMs: EXPORT_TIMEOUT_MS,
      maxAttempts: EXPORT_MAX_ATTEMPTS,
      retryBackoffMs: EXPORT_RETRY_BACKOFF_MS,
      totalDeadlineMs: EXPORT_TOTAL_DEADLINE_MS
    },
    metrics: {
      exportIntervalSeconds: settings.exportIntervalSeconds,
      legacyMetrics: settings.legacyMetrics,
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
    resource_version: detectDshVersion()
  })
  if (apmEnabled) initTracePipeline(config, resource, options)
  if (aomEnabled) initMetricsPipeline(config, resource, settings, options, apmEnabled)
  return token
}

export { initOtel, shutdownOtel }

// ── 再导出：保持拆分前的对外符号不变 ────────────────────────────────────────
export type { AgentArtsOtelConfig, InitOtelOptions } from "./otel/pipeline.js"

export {
  EXPORT_TOTAL_DEADLINE_MS,
  ExportCancelledError,
  isExportCancelled,
  exportWithRetry,
  toGrpcUrl,
  getHealth
} from "./otel/pipeline.js"

export {
  DSH_HOST_SHUTDOWN_TIMEOUT_MS,
  HOST_SHUTDOWN_FLUSH_MS,
  SHUTDOWN_TIMEOUT_MS,
  markHostShutdown,
  isHostShutdown,
  resolveShutdownBudgetMs,
  shutdownWithTimeout
} from "./otel/shutdown.js"

export type { TraceExportHooks } from "./otel/trace.js"
export {
  DEFAULT_MAX_EXPORT_BATCH_SIZE,
  resolveExportBatchSize,
  DEFAULT_RESEND_MAX_SPANS,
  DEFAULT_RESEND_MAX_BYTES,
  DEFAULT_RESEND_MAX_AGE_MS,
  RESEND_RETRY_MIN_MS,
  RESEND_RETRY_MAX_MS,
  resolveResendOptions,
  createBufferedTraceExport,
  DEFAULT_MAX_EXPORT_BYTES,
  resolveExportMaxBytes,
  estimateSpanBytes,
  splitSpansBySize,
  SERVICE_NAME_PREFIX,
  buildServiceName
} from "./otel/trace.js"

export type { MetricResendController, MetricExportHooks } from "./otel/metrics.js"
export {
  createResendingMetricExport,
  DEFAULT_MAX_EXPORT_DATA_POINTS,
  resolveExportMaxDataPoints,
  countDataPoints,
  splitResourceMetricsByDataPoints,
  recordCallMetric
} from "./otel/metrics.js"

export {
  resolveRootSpanName,
  beginRootSpan,
  reportEvents,
  reportMemoryEvent,
  setAgentName,
  setCaptureContentEnabled,
  setContentCharsLimit,
  maxContentChars,
  llmUsageFromEvents,
  rootUsageAttributes,
  buildCommonSpanAttrs,
  applySpanStatus,
  applyRootFailureAttributes,
  toolCallSucceeded,
  eventsHaveFailure
} from "./otel/spans.js"
