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

/**
 * Token 消耗种类。input / output 是主分类（总量由两者相加得到，不单独上报 total）；
 * cache_read / cache_creation 是 input 中缓存读写部分的拆分，不能与 input 相加。
 */
export const USAGE_TYPES = ["input", "output", "cache_read", "cache_creation"] as const
export type UsageType = (typeof USAGE_TYPES)[number]

/** 指标名原样落库，不做任何后缀处理（指标定义 2.1 的 7 个智能体观测指标；探针自身不再上报任何指标） */
export const METRIC_NAMES = {
  callCount: "genai_call_count",
  callErrors: "genai_call_errors_count",
  durationSum: "genai_call_duration_seconds_sum",
  durationBucket: "genai_call_duration_seconds_bucket",
  ttftSum: "genai_time_to_first_token_seconds_sum",
  ttftBucket: "genai_time_to_first_token_seconds_bucket",
  tokenUsage: "genai_token_usage_count"
} as const

/** 指标描述（随 MetricDescriptor 上报） */
export const METRIC_DESCRIPTIONS = {
  [METRIC_NAMES.callCount]: "Number of GenAI calls in the current export interval",
  [METRIC_NAMES.callErrors]: "Number of failed GenAI calls in the current export interval",
  [METRIC_NAMES.durationSum]: "Total duration of GenAI calls in the current export interval",
  [METRIC_NAMES.durationBucket]: "Duration histogram buckets of GenAI calls in the current export interval",
  [METRIC_NAMES.ttftSum]: "Total time to first token of streaming LLM calls in the current export interval",
  [METRIC_NAMES.ttftBucket]:
    "Time to first token histogram buckets of streaming LLM calls in the current export interval",
  [METRIC_NAMES.tokenUsage]: "LLM token usage in the current export interval"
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
  // 智能体项目 ID（span 属性 agentarts.project.id）
  agentProjectId: "agentarts_agent_project_id",
  probeVersion: "probe_version",
  spanKind: "span_kind",
  modelName: "model_name",
  usageType: "usage_type",
  errorType: "error_type",
  le: "le"
} as const

/**
 * 公共 Label（6 个），对所有调用指标默认添加。
 * 其中 probe_version 是探针的扩展 Label，指标定义 1.1 的公共 Label 为其余 5 个。
 * resource_id / resource_type / agentarts_agent_project_id / probe_version 在进程内恒定，
 * user_id / conversation_id 随调用变化，由事件携带。
 *
 * IAM 项目 ID（配置项 otel.agentarts_project_id）不作为 Label 上报：一个 IAM 项目对应一个
 * Prometheus 实例，数据按 gRPC 的 projectid 头归属，每个数据点再重复携带没有意义。
 */
export interface CommonLabels {
  resource_id: string
  resource_type: string
  /** 智能体项目 ID（指标定义中的选填公共 Label；未配置时按空值上报） */
  agentarts_agent_project_id: string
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
  /** 首 token 延迟（秒）；仅 LLM 调用在流式且实际观测到首 token 时携带 */
  ttftSeconds?: number
  /** 失败分类；有值表示这是一次失败调用 */
  errorType?: ErrorType
  /**
   * Token 用量：仅 LLM 调用携带本次调用的用量，其余类型不携带。
   * inputTokens 含缓存读写 token，与 span 的 gen_ai.usage.input_tokens 同口径；
   * cacheReadTokens / cacheCreationTokens 是其中缓存部分的拆分，
   * 分别等于 span 的 gen_ai.usage.cache_read.input_tokens / gen_ai.usage.cache_creation.input_tokens。
   */
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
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

/**
 * 该类型是否有 TTFT 指标：按指标定义表 3，只有 LLM 统计首 token 延迟
 *（AGENT 只产出调用量、错误量、耗时与 Token；其中 Token 经确认不由探针上报，见 hasTokenUsage）。
 */
export function hasTtft(spanKind: SpanKind): boolean {
  return spanKind === "LLM"
}

/**
 * 该类型是否有 Token 指标：只有 LLM 上报本次调用的 Token 用量。
 * 指标定义表 3、表 4 把 AGENT 也列为产出 Token 的类型（回合累计值）；经确认探针不对 AGENT 上报，
 * 避免 LLM 与 AGENT 的 Token 相加时重复计算。
 */
export function hasTokenUsage(spanKind: SpanKind): boolean {
  return spanKind === "LLM"
}
