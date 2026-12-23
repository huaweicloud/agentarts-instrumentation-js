// 指标通道（AOM）：OTLP gRPC 导出器 + 自定义 MetricProducer，按周期以周期增量 Gauge
// （genai_* / agent_* / agentarts_probe_*）上报；导出失败的数据块保留原始时间范围，
// 在下一次导出前逐块补发。调用类指标由 coordinator 在调用结束时经 recordCallMetric 即时累计。
// 旧的累计型指标（过渡期双发，metrics.legacyMetrics）也在本文件：仪表的创建、Label 构造与记录函数。
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics"
import type { PeriodicExportingMetricReaderOptions } from "@opentelemetry/sdk-metrics"
import type { MetricData, ResourceMetrics, ScopeMetrics } from "@opentelemetry/sdk-metrics"
import type { Meter } from "@opentelemetry/api"
import type { ExportResult } from "@opentelemetry/core"
import { ExportResultCode } from "@opentelemetry/core"
import type { Resource } from "@opentelemetry/resources"
import { Metadata } from "@grpc/grpc-js"
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-grpc"
import { log, logDebug, logError, logErrorLimited, isDebugEnabled, redactEndpoint } from "../logger.js"
import {
  healthSnapshot,
  healthSummaryLine,
  noteObserverError,
  recordExportFailure,
  recordExportPartial,
  recordExportSuccess
} from "../health.js"
import { PROBE_VERSION } from "../probe-version.generated.js"
import { DEFAULT_RESOURCE_TYPE, sanitizeHeaderValue } from "../config.js"
import type { MetricsSettings } from "../config.js"
import { CallMetricsAggregator } from "../metrics/aggregator.js"
import { nextWindowBoundary } from "../metrics/aggregator.js"
import type { WindowSnapshot } from "../metrics/aggregator.js"
import { GenaiMetricProducer, isPermanentMetricRejection, PERMANENT_REJECTION_REASON } from "../metrics/producer.js"
import { StateMetricsSampler } from "../metrics/state.js"
import type { CallMetricEvent } from "../metrics/types.js"
import type { TurnEventRecord } from "../coordinator.js"
import {
  EXPORT_MAX_ATTEMPTS,
  EXPORT_RETRY_BACKOFF_MS,
  EXPORT_TIMEOUT_MS,
  EXPORT_TOTAL_DEADLINE_MS,
  exportWithRetry,
  isExportCancelled,
  nanoToMs,
  pipelineState,
  reportObserverError,
  scheduleHealthWrite,
  SCOPE_NAME,
  syncMetricGauges,
  toGrpcUrl
} from "./pipeline.js"
import type { AgentArtsOtelConfig, InitOtelOptions, LegacyMetricInstruments } from "./pipeline.js"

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

/** 指标导出包装的回调：initMetricsPipeline 把它们接到日志与健康计数上；测试只关心 onSettled / onResendSettled */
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

// ── 旧的累计型指标（过渡期双发）─────────────────────────────────────────────
//
// 新规范要求周期增量 Gauge + genai_* 命名（见上文），默认不再上报这些旧指标；
// 只有 metrics.legacyMetrics=true 时才创建仪表。记录时机与拆分前一致：由 span 构建流程
// （spans.ts）在 turn、LLM 调用、工具调用结束时调用下面的记录函数。
// 旧指标的 Label（gen_ai.call.status、tool_name、skill_name 等）不符合新规范，新看板请改用 genai_* 指标。

const DURATION_HISTOGRAM_BUCKETS = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92]

/**
 * 创建旧的累计型指标（Counter / Histogram，gen_ai.* 与下划线别名）。
 *
 * 仅当 metrics.legacyMetrics=true 时调用，用于过渡期与新的周期增量 Gauge 双发；
 * 旧指标的 Label（gen_ai.call.status、tool_name、skill_name 等）不符合新规范，
 * 新看板请改用 genai_* 指标。
 */
export function createLegacyInstruments(meter: Meter): LegacyMetricInstruments {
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

// ── 记录函数：由 spans.ts 在与拆分前相同的事件位置调用 ──────────────────────────

/** turn 级：usage status gauge、agent 请求数与整轮耗时 */
export function recordLegacyTurnMetrics(otherEvent: TurnEventRecord, turnEvents: TurnEventRecord[], turnId: string) {
  const legacyInstruments = pipelineState.legacyInstruments
  if (!legacyInstruments) return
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
    const turnEndMs = nanoToMs(turnEvents[turnEvents.length - 1].time_unix_nano)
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

/** intent 指定的技能：技能调用次数与整轮耗时 */
export function recordLegacyIntentSkillMetrics(
  otherEvent: TurnEventRecord,
  turnEvents: TurnEventRecord[],
  turnId: string,
  intentSkillName: string
) {
  const legacyInstruments = pipelineState.legacyInstruments
  if (!legacyInstruments) return
  try {
    const skillAttrs = buildSkillMetricAttrs(otherEvent, intentSkillName)
    legacyInstruments.skillCallCount.add(1, skillAttrs)
    legacyInstruments.skillCallCountTotal.add(1, skillAttrs)
    const turnStartNs = Number(otherEvent.time_unix_nano || 0)
    const turnEndNs = turnEvents.length > 0 ? Number(turnEvents[turnEvents.length - 1].time_unix_nano || 0) : 0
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

/** 单次 LLM 调用：token 用量、请求数、耗时、TTFT 与 TBT */
export function recordLegacyLlmMetrics(
  responseEvent: TurnEventRecord,
  startTime: number,
  endTime: number,
  stepId: string | undefined,
  model: string | undefined
) {
  const legacyInstruments = pipelineState.legacyInstruments
  if (!legacyInstruments) return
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

/** 会话数 gauge（每个 LLM 请求记一次） */
export function recordLegacySessionCount(requestEvent: TurnEventRecord, stepId: string | undefined) {
  const legacyInstruments = pipelineState.legacyInstruments
  if (!legacyInstruments) return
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

/**
 * 工具调用：调用次数、耗时、按字符数估算的 token，以及 skill 工具的技能指标。
 * skillName 是调用方从工具参数里解析出的技能名（skill 工具才有）；
 * skipSkillMetrics 为真时不记工具级的技能指标（intent 级已经记过）。
 */
export function recordLegacyToolMetrics(
  callEvent: TurnEventRecord | undefined,
  resultEvent: TurnEventRecord | undefined,
  toolName: string | undefined,
  skillName: string | undefined,
  skipSkillMetrics: boolean
) {
  const legacyInstruments = pipelineState.legacyInstruments
  if (!legacyInstruments || !callEvent) return
  const callId = callEvent?.["gen_ai.tool.call.id"] || resultEvent?.["gen_ai.tool.call.id"]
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
      const skillName2 = skillName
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

// ── 旧指标的 Label ──────────────────────────────────────────────────────────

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

/**
 * 边界之后触发采集时距边界的延迟（毫秒）：给恰好落在边界上的事件留出记录时间
 */
const WINDOW_BOUNDARY_GRACE_MS = 50

/**
 * 按对齐边界采集的指标 reader。
 *
 * SDK 的 PeriodicExportingMetricReader 从构造时刻起按固定间隔采集，周期边界取决于进程启动时刻，
 * 定时器抖动还会让相邻周期的边界来回漂移。这里改为在每个窗口边界（UTC 整分）之后触发一次采集：
 * producer 只交出已经结束的窗口（见 CallMetricsAggregator.takeWindowsForExport），
 * 导出的时间范围固定，相邻周期不会重复或遗漏。采集与导出仍复用 SDK 的流程
 *（超时、分批），只是触发时刻不同；与 SDK 一样，上一次导出未结束时跳过本次采集。
 */
export class AlignedPeriodicMetricReader extends PeriodicExportingMetricReader {
  private timer: NodeJS.Timeout | null = null
  /** 上一次由边界触发的导出是否仍在进行（含重试退避） */
  private boundaryExportInFlight = false

  constructor(
    options: PeriodicExportingMetricReaderOptions,
    private readonly intervalMillis: number
  ) {
    super(options)
  }

  /** 不启动 SDK 的固定间隔定时器，改为按边界调度 */
  protected override onInitialized(): void {
    this.scheduleNext()
  }

  protected override async onShutdown(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    await super.onShutdown()
  }

  /** 调度下一次采集：下一个边界之后的 grace 毫秒。每次按当前时刻重新计算，不累积误差 */
  private scheduleNext(): void {
    const now = Date.now()
    const delay = nextWindowBoundary(now, this.intervalMillis) - now + WINDOW_BOUNDARY_GRACE_MS
    this.timer = setTimeout(() => {
      this.timer = null
      this.scheduleNext()
      // 与 SDK 的周期采集一致：上一次导出（含重试退避）尚未结束时跳过本次，
      // 已结束的窗口留在累加器里，随下一次采集一起导出
      if (this.boundaryExportInFlight) return
      this.boundaryExportInFlight = true
      void this.onForceFlush()
        .catch((error: unknown) => {
          logError("[agentarts-dsh] AOM (Metrics) aligned export failed:", error)
        })
        .finally(() => {
          this.boundaryExportInFlight = false
        })
    }, delay)
    // 定时器不能拖住 DSH 进程退出
    this.timer.unref?.()
  }
}

/**
 * 初始化指标通道（AOM）：导出器、带补发的导出包装、指标 producer 与 MeterProvider。
 * 由 initOtel 调用；初始化异常只记录为 AOM init failed，不影响调用链通道。
 */
export function initMetricsPipeline(
  config: AgentArtsOtelConfig,
  resource: Resource,
  settings: MetricsSettings,
  options: InitOtelOptions,
  /** 调用链通道是否启用：决定探针自监控指标里是否包含 trace 通道的导出计数 */
  apmEnabled: boolean
) {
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
          pipelineState.cancelInFlightMetricExport = cancel
        }
      },
      EXPORT_RETRY_BACKOFF_MS
    )
    const exportIntervalMillis = settings.exportIntervalSeconds * 1000
    pipelineState.callMetrics = new CallMetricsAggregator({
      maxConversationCardinality: settings.maxConversationCardinality,
      maxUserCardinality: settings.maxUserCardinality,
      maxSeriesPerWindow: settings.maxSeriesPerWindow,
      // 周期边界与上报周期对齐（UTC 整分），采集只取走已经结束的窗口
      windowIntervalMillis: exportIntervalMillis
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
      aggregator: pipelineState.callMetrics,
      scope: { name: SCOPE_NAME, version: PROBE_VERSION },
      state: settings.stateMetrics
        ? {
            sampler,
            activeSessions: () => pipelineState.activeSessionsSupplier?.() ?? 0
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
    pipelineState.metricProducer = producer
    const metricReader = new AlignedPeriodicMetricReader(
      {
        exporter: metricExporter,
        exportIntervalMillis,
        // 与探针自己的重试总时长对齐；SDK 要求超时不大于导出周期，否则会按周期截断
        exportTimeoutMillis: Math.min(EXPORT_TOTAL_DEADLINE_MS, exportIntervalMillis),
        // 指标全部由自定义 producer 产出：周期增量 Gauge，直接构造数据点，
        // 不受 SDK 仪表的基数上限与「曾观测序列持续重发」限制
        metricProducers: [producer]
      },
      exportIntervalMillis
    )
    pipelineState.meterProvider = new MeterProvider({
      resource,
      readers: [metricReader]
    })
    if (settings.legacyMetrics) {
      pipelineState.legacyInstruments = createLegacyInstruments(pipelineState.meterProvider.getMeter(SCOPE_NAME, PROBE_VERSION))
    }
    log("[agentarts-dsh] AOM (Metrics) initialized", {
      endpoint: redactEndpoint(aomEndpoint),
      protocol: "gRPC",
      exportIntervalSeconds: settings.exportIntervalSeconds,
      // 周期边界对齐 UTC 整分：采集在每个边界之后触发，导出的是刚刚结束的窗口
      windowBoundary: "aligned to UTC whole minutes",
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

/**
 * 记录一次调用的指标事件（由 coordinator 在 LLM / 工具 / 步骤 / turn 结束时即时调用）。
 *
 * 即时产出而不是等 turn 结束后批量算：一个长 turn 内的多次 LLM / 工具调用
 * 否则会全部堆到 turn 结束的那个周期。AOM 未开启时为空操作；
 * 任何异常只记日志（限频），不影响 trace 上报。
 */
export function recordCallMetric(event: CallMetricEvent) {
  if (!pipelineState.callMetrics) return
  try {
    pipelineState.callMetrics.record(event)
  } catch (error) {
    reportObserverError("metric-record", "metric recording failed:", error)
  }
}

/** 注入「当前有 turn 进行中的会话数」来源（状态类指标 agent_active_sessions） */
export function setActiveSessionsSupplier(supplier: (() => number) | null) {
  pipelineState.activeSessionsSupplier = supplier
}
