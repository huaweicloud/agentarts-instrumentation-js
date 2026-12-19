// GenAI Agent 指标的类型与常量（口径见 docs/指标定义.md）。
// 调用类指标全部是「周期增量 Gauge」：每个上报周期只统计本周期新增量，
// 窗口值用 sum_over_time 求和，不使用 rate。

/** 指标侧统一使用大写枚举，取值与 Span 的 gen_ai.span.kind 一致 */
export const SPAN_KINDS = ["AGENT", "LLM", "TOOL", "STEP", "MEMORY"] as const
export type SpanKind = (typeof SPAN_KINDS)[number]

/** error_type 受控枚举 */
export const ERROR_TYPES = [
  "timeout",
  "rate_limit",
  "model_error",
  "tool_error",
  "memory_error",
  "invalid_request",
  "content_blocked",
  "internal_error",
  "unknown"
] as const
export type ErrorType = (typeof ERROR_TYPES)[number]

/** Token 消耗种类：只保留 input / output，total 由两者相加得到 */
export const USAGE_TYPES = ["input", "output"] as const
export type UsageType = (typeof USAGE_TYPES)[number]

/** 指标名原样落库，不做任何后缀处理 */
export const METRIC_NAMES = {
  callCount: "genai_call_count",
  callErrors: "genai_call_errors_count",
  durationSum: "genai_call_duration_seconds_sum",
  durationBucket: "genai_call_duration_seconds_bucket",
  ttftSum: "genai_time_to_first_token_seconds_sum",
  ttftBucket: "genai_time_to_first_token_seconds_bucket",
  tokenUsage: "genai_token_usage_count",
  activeSessions: "agent_active_sessions",
  instances: "agent_instances",
  cpuUtilization: "agent_cpu_utilization_ratio",
  memoryUtilization: "agent_memory_utilization_ratio",
  // 探针自监控：只上报导出次数与导出失败次数两类计数
  probeExportCount: "agentarts_probe_export_count",
  probeExportFailure: "agentarts_probe_export_failure_count"
} as const

/** 指标描述（随 MetricDescriptor 上报） */
export const METRIC_DESCRIPTIONS = {
  [METRIC_NAMES.callCount]: "Number of GenAI calls in the current export interval",
  [METRIC_NAMES.callErrors]: "Number of failed GenAI calls in the current export interval",
  [METRIC_NAMES.durationSum]: "Total duration of GenAI calls in the current export interval",
  [METRIC_NAMES.durationBucket]: "Duration histogram buckets of GenAI calls in the current export interval",
  [METRIC_NAMES.ttftSum]: "Total time to first token of streaming calls in the current export interval",
  [METRIC_NAMES.ttftBucket]:
    "Time to first token histogram buckets of streaming calls in the current export interval",
  [METRIC_NAMES.tokenUsage]: "LLM token usage in the current export interval",
  [METRIC_NAMES.activeSessions]: "Number of sessions with a turn in progress",
  [METRIC_NAMES.instances]: "Number of running agent instances reported by this process",
  [METRIC_NAMES.cpuUtilization]: "CPU utilization of the agent process, 0 to 1",
  [METRIC_NAMES.memoryUtilization]: "Memory utilization of the agent process, 0 to 1",
  [METRIC_NAMES.probeExportCount]: "Number of probe export calls completed in the current export interval",
  [METRIC_NAMES.probeExportFailure]:
    "Number of probe export calls that failed after retries in the current export interval"
} as const

/**
 * 调用耗时桶上界（秒），按 OTel GenAI 语义约定取值；+Inf 桶由 formatLe 单独给出。
 */
export const CALL_DURATION_BUCKET_BOUNDARIES = [
  0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92
] as const

/** TTFT 桶上界（秒）：流式调用的首 token 延迟远小于整体耗时，使用更细的专用桶 */
export const TTFT_BUCKET_BOUNDARIES = [
  0.001, 0.005, 0.01, 0.02, 0.04, 0.06, 0.08, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10
] as const

/** 正无穷桶的 le 取值 */
export const INF_LE = "+Inf"

/** 基数超限后高基数 Label 的归并取值 */
export const CARDINALITY_OVERFLOW_VALUE = "other"

/** Label 键名：公共 Label 是 Span 属性去掉点号的投影 */
export const LABELS = {
  resourceId: "resource_id",
  resourceType: "resource_type",
  userId: "user_id",
  conversationId: "conversation_id",
  projectId: "agentarts_project_id",
  probeVersion: "probe_version",
  spanKind: "span_kind",
  modelName: "model_name",
  usageType: "usage_type",
  errorType: "error_type",
  le: "le",
  instance: "instance",
  channel: "channel"
} as const

/**
 * 公共 Label（6 个），对所有调用指标与状态指标默认添加。
 * resource_id / resource_type / agentarts_project_id / probe_version 在进程内恒定，
 * user_id / conversation_id 随调用变化，由事件携带。
 */
export interface CommonLabels {
  resource_id: string
  resource_type: string
  agentarts_project_id: string
  probe_version: string
}

/**
 * 一次调用的指标事件：由 coordinator 在 LLM / 工具 / 步骤 / turn 结束时即时产出。
 * 指标从与 span 同源的数据派生，保证指标与 Trace 可互相关联。
 */
export interface CallMetricEvent {
  spanKind: SpanKind
  /** 仅 LLM 调用有值；其余类型留空 */
  modelName?: string
  /** 会话 ID（session ID） */
  conversationId: string
  userId: string
  /** 调用耗时（秒） */
  durationSeconds: number
  /** 首 token 延迟（秒）；仅流式且实际观测到首 token 的调用携带 */
  ttftSeconds?: number
  /** 失败分类；有值表示这是一次失败调用 */
  errorType?: ErrorType
  /** 仅 LLM 调用携带 */
  inputTokens?: number
  outputTokens?: number
}

/** 桶上界转 le 字符串：0.01 → "0.01"，1 → "1"，2.5 → "2.5" */
export function formatLe(bound: number): string {
  return String(bound)
}

/**
 * 计算一次观测值命中的桶下标：返回第一个「上界 >= 观测值」的桶下标，
 * 全部上界都小于观测值时返回 boundaries.length（即 +Inf 桶）。
 */
export function bucketIndex(boundaries: readonly number[], value: number): number {
  for (let i = 0; i < boundaries.length; i++) {
    if (value <= boundaries[i]) return i
  }
  return boundaries.length
}

/** 把一次观测值累计进「随 le 单调递增」的桶数组（下标 i 表示 <= boundaries[i] 的累计次数） */
export function addBucketCount(counts: number[], boundaries: readonly number[], value: number) {
  const index = bucketIndex(boundaries, value)
  for (let i = index; i < counts.length; i++) counts[i] += 1
}

/** 该类型是否有 TTFT 指标：只有 AGENT 与 LLM 统计首 token 延迟 */
export function hasTtft(spanKind: SpanKind): boolean {
  return spanKind === "AGENT" || spanKind === "LLM"
}
