// 周期增量累加器：按 Label 集合累加本周期的调用量 / 错误 / 耗时 / TTFT / Token。
//
// - 每个上报周期结束时由采集回调 takeWindow() 取走当前窗口并开始新窗口（双缓冲 swap），
//   保证每个事件只被计入一个周期。
// - 开启窗口对齐（windowIntervalMillis）时，周期边界固定为自 Unix 纪元（UTC）起的等间隔时刻
//   （整除 60 秒的间隔即整分），采集只取走已经结束的窗口：定时器的抖动只影响窗口何时发出，
//   不影响窗口的时间范围，相邻周期不会重复或遗漏。
// - 空闲周期对「基础 Label 集合」补一条 genai_call_count = 0 的心跳，用于区分「无数据」与「调用量为零」；
//   其余指标（错误数、耗时、TTFT、Token）不补 0，只在周期内有调用时上报（见 producer.ts）。
// - conversation_id / user_id 设基数上限，超限归并为 other，避免时间序列数随会话量膨胀。
// - 另有两道硬上限：单窗口序列总数上限（maxSeriesPerWindow）与 Label 取值的字节上限
//   （maxLabelValueBytes），保证任何输入下窗口内存都有界。
import type { HrTime } from "@opentelemetry/api"
import {
  CALL_DURATION_BUCKET_BOUNDARIES,
  CARDINALITY_OVERFLOW_VALUE,
  TTFT_BUCKET_BOUNDARIES,
  addBucketCount,
  hasTokenUsage,
  hasTtft
} from "./types.js"
import type { CallMetricEvent, ErrorType, SpanKind } from "./types.js"

/** 毫秒时间戳转 OTel HrTime（[秒, 纳秒]） */
export function millisToHrTime(ms: number): HrTime {
  const whole = Math.floor(ms / 1000)
  return [whole, Math.round((ms - whole * 1000) * 1e6)]
}

/** 当前时刻的 HrTime */
export function nowHrTime(): HrTime {
  return millisToHrTime(Date.now())
}

/** Label 取值截断后的后缀（省略号，3 字节） */
const TRUNCATION_SUFFIX = "…"

/** 返回 value 的前缀中能放进 budget 字节的字符数 */
function prefixLengthWithin(value: string, budget: number): number {
  let bytes = 0
  let index = 0
  while (index < value.length) {
    const code = value.codePointAt(index)!
    const charLength = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    if (bytes + charLength > budget) break
    bytes += charLength
    index += code >= 0x10000 ? 2 : 1
  }
  return index
}

/**
 * 按 UTF-8 字节数截断字符串。
 *
 * maxBytes <= 0 表示不限制；超限时结果仍不超过 maxBytes 字节：保留完整的字符
 * （不会截断在多字节字符中间），并为省略号预留位置，便于在平台上辨认出被截断的取值。
 */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value === "") return value
  if (prefixLengthWithin(value, maxBytes) >= value.length) return value
  return value.slice(0, prefixLengthWithin(value, Math.max(0, maxBytes - 3))) + TRUNCATION_SUFFIX
}

/**
 * 高基数 Label 的基数限制器。
 *
 * 最多保留 max 个不同取值；容量满之后出现的新取值一律归并为 overflow，
 * 保证同一个取值在一个周期内只会落到一条序列上。
 * 长期未使用的旧取值在窗口切换时被淘汰（sweep），给新会话让出位置，
 * 因此长生命周期进程里新会话仍有机会保留真实 ID。
 */
export class CardinalityLimiter {
  /** 取值 → 最近一次使用的窗口序号（Map 的插入顺序即登记顺序） */
  private readonly lastSeen = new Map<string, number>()
  private overflowCount = 0

  constructor(
    readonly max: number,
    private readonly overflow: string = CARDINALITY_OVERFLOW_VALUE
  ) {}

  /**
   * 解析某个取值应该上报的实际值。
   * @param window 当前窗口序号，用于淘汰长期未使用的取值
   */
  resolve(value: string, window = 0): string {
    // 空串是空闲心跳的约定取值；max <= 0 表示不限制
    if (value === "" || value === this.overflow || this.max <= 0) return value
    if (this.lastSeen.has(value)) {
      this.lastSeen.set(value, window)
      return value
    }
    if (this.lastSeen.size >= this.max) {
      this.overflowCount += 1
      return this.overflow
    }
    this.lastSeen.set(value, window)
    return value
  }

  /** 淘汰超过 maxIdleWindows 个窗口未使用的取值 */
  sweep(currentWindow: number, maxIdleWindows = 5) {
    for (const [value, seen] of this.lastSeen) {
      if (currentWindow - seen > maxIdleWindows) this.lastSeen.delete(value)
    }
  }

  get size() {
    return this.lastSeen.size
  }

  /** 因容量已满而归并的次数 */
  get overflowed() {
    return this.overflowCount
  }
}

/** 一条时间序列的身份：进程内恒定的公共 Label 之外的维度 */
export interface SeriesIdentity {
  spanKind: SpanKind
  /** 仅 LLM 有值，其余为空串（只用于进程内的序列归并；非 LLM 的数据点不携带 model_name Label，见 producer.ts） */
  modelName: string
  conversationId: string
  userId: string
}

/** 单个 Label 集合在一个周期内的累计值 */
export interface SeriesAccumulator extends SeriesIdentity {
  /** 本周期调用次数 */
  count: number
  /** 本周期各 error_type 的失败次数 */
  errors: Map<ErrorType, number>
  /** 本周期总耗时（秒） */
  durationSum: number
  /** 耗时分桶（随 le 单调累计；最后一项为 +Inf） */
  durationBuckets: number[]
  /** 本周期观测到首 token 的调用数（+Inf 桶的值） */
  ttftCount: number
  /** 本周期 TTFT 总和（秒） */
  ttftSum: number
  ttftBuckets: number[]
  /** 仅 LLM：本周期 Token 用量 */
  inputTokens: number
  outputTokens: number
  /** 仅 LLM：inputTokens 中缓存读取 / 缓存写入（cache_creation）的部分 */
  cacheReadTokens: number
  cacheCreationTokens: number
}

/**
 * 空闲心跳使用的基础 Label 集合：公共 Label + span_kind（LLM 再加 model_name），
 * 其中 conversation_id 取空串。每个周期固定为 genai_call_count 上报一条心跳（空闲为 0）。
 */
export interface BaseLabelSet {
  spanKind: SpanKind
  modelName: string
}

/** 一个上报周期的数据快照 */
export interface WindowSnapshot {
  /** 窗口起点：上一次采集时刻（首个窗口为聚合器创建时刻） */
  startTime: HrTime
  /** 窗口终点：本次采集时刻 */
  endTime: HrTime
  /** 本周期有活动的 Label 集合 */
  series: SeriesAccumulator[]
  /** 已登记的基础 Label 集合（含本周期无活动的） */
  baseLabelSets: BaseLabelSet[]
}

export interface AggregatorOptions {
  /** conversation_id 的基数上限（<= 0 表示不限制） */
  maxConversationCardinality?: number
  /** user_id 的基数上限（<= 0 表示不限制） */
  maxUserCardinality?: number
  /** 单个窗口内允许的序列总数上限（<= 0 表示不限制）；超限的新序列折叠到 other */
  maxSeriesPerWindow?: number
  /** Label 取值的 UTF-8 字节上限（<= 0 表示不限制） */
  maxLabelValueBytes?: number
  /**
   * 窗口长度（毫秒）。> 0 时开启窗口对齐：边界为自 Unix 纪元起每 windowIntervalMillis 一个时刻，
   * 事件按发生时刻归入所在窗口，采集只取走已经结束的窗口。
   * 缺省或 <= 0 表示不对齐：每次采集取走当前窗口（关闭时的最终导出也是如此）。
   */
  windowIntervalMillis?: number
}

/** 累加器的运行计数（供健康快照使用） */
export interface AggregatorStats {
  /** 因 conversation_id / user_id 基数上限归并为 other 的次数 */
  foldedOther: number
  /** 因单窗口序列总数上限而折叠的次数 */
  seriesCapFolded: number
  /** 因超过字节上限而截断的 Label 取值个数 */
  labelsTruncated: number
}

/** 单窗口序列总数上限的默认值 */
export const DEFAULT_MAX_SERIES_PER_WINDOW = 2000

/**
 * 一次采集最多带出多少个已结束的窗口。进程长时间挂起后恢复时会一次跨过很多边界，
 * 这些窗口里只有心跳，只保留最近的若干个。
 */
export const MAX_CATCH_UP_WINDOWS = 10

/**
 * timeMs 之后的下一个窗口边界（毫秒时间戳）：自 Unix 纪元（UTC）起每 intervalMs 一个。
 * intervalMs 整除 60000 或是 60000 的整数倍时，边界即整分时刻。
 */
export function nextWindowBoundary(timeMs: number, intervalMs: number): number {
  return (Math.floor(timeMs / intervalMs) + 1) * intervalMs
}

/** HrTime 转毫秒时间戳 */
function hrTimeToMillis(time: HrTime): number {
  return time[0] * 1000 + time[1] / 1e6
}
/** Label 取值字节上限的默认值 */
export const DEFAULT_MAX_LABEL_VALUE_BYTES = 128

function seriesKey(identity: SeriesIdentity) {
  return `${identity.spanKind}\u0000${identity.modelName}\u0000${identity.conversationId}\u0000${identity.userId}`
}

function baseKey(spanKind: SpanKind, modelName: string) {
  return `${spanKind}\u0000${modelName}`
}

function newSeries(identity: SeriesIdentity): SeriesAccumulator {
  return {
    ...identity,
    count: 0,
    errors: new Map(),
    durationSum: 0,
    durationBuckets: new Array<number>(CALL_DURATION_BUCKET_BOUNDARIES.length + 1).fill(0),
    ttftCount: 0,
    ttftSum: 0,
    ttftBuckets: new Array<number>(TTFT_BUCKET_BOUNDARIES.length + 1).fill(0),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0
  }
}

/** 非有限或负数一律按 0 处理，避免把 NaN/Infinity 写进指标 */
function safeNumber(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

export class CallMetricsAggregator {
  private window = new Map<string, SeriesAccumulator>()
  private readonly baseLabelSets = new Map<string, BaseLabelSet>()
  private windowStart: HrTime
  /** 已结束、等待下一次采集取走的窗口（按时间顺序） */
  private completed: WindowSnapshot[] = []
  /** 下一次采集是否为最终导出：把未满的当前窗口也取走 */
  private finalWindowRequested = false
  private readonly conversationLimiter: CardinalityLimiter
  private readonly userLimiter: CardinalityLimiter
  /** 当前窗口序号：每次 takeWindow 递增 */
  private windowIndex = 0
  private readonly maxSeriesPerWindow: number
  private readonly maxLabelValueBytes: number
  private readonly windowIntervalMs: number
  private seriesCapFolded = 0
  private labelsTruncated = 0

  constructor(
    private readonly options: AggregatorOptions = {},
    startTime: HrTime = nowHrTime()
  ) {
    this.windowStart = startTime
    this.conversationLimiter = new CardinalityLimiter(options.maxConversationCardinality ?? 10_000)
    this.userLimiter = new CardinalityLimiter(options.maxUserCardinality ?? 100)
    this.maxSeriesPerWindow = options.maxSeriesPerWindow ?? DEFAULT_MAX_SERIES_PER_WINDOW
    this.maxLabelValueBytes = options.maxLabelValueBytes ?? DEFAULT_MAX_LABEL_VALUE_BYTES
    this.windowIntervalMs = options.windowIntervalMillis ?? 0
    // DSH 一定能产出的调用类型在启动时即登记心跳；LLM 按模型在实际用到时登记，
    // 避免出现一条「空模型名」的心跳序列。记忆数据面调用（MEMORY）由记忆插件经 fetch 发出，
    // 与 AGENT / TOOL / STEP 一样是进程级固定类型，同样在启动时登记心跳。
    for (const spanKind of ["AGENT", "TOOL", "STEP", "MEMORY"] as const) this.registerBaseLabelSet(spanKind, "")
  }

  /** 登记基础 Label 集合（幂等） */
  registerBaseLabelSet(spanKind: SpanKind, modelName: string) {
    const key = baseKey(spanKind, modelName)
    if (!this.baseLabelSets.has(key)) this.baseLabelSets.set(key, { spanKind, modelName })
  }

  /** 运行计数（基数折叠、序列上限折叠、Label 截断） */
  get stats(): AggregatorStats {
    return {
      foldedOther: this.conversationLimiter.overflowed + this.userLimiter.overflowed,
      seriesCapFolded: this.seriesCapFolded,
      labelsTruncated: this.labelsTruncated
    }
  }

  /** 按 UTF-8 字节上限截断 Label 取值，并记录截断次数 */
  private truncateLabel(value: string): string {
    const truncated = truncateUtf8(value, this.maxLabelValueBytes)
    if (truncated !== value) this.labelsTruncated += 1
    return truncated
  }

  /** 记录一次调用（由 coordinator 在调用结束时调用） */
  record(event: CallMetricEvent, nowMs: number = Date.now()): void {
    // 先把已经跨过的边界封成已结束的窗口，事件才能落进它所属的窗口
    this.advance(nowMs)
    const spanKind = event.spanKind
    const modelName = spanKind === "LLM" ? this.truncateLabel(String(event.modelName ?? "")) : ""
    const identity: SeriesIdentity = {
      spanKind,
      modelName,
      conversationId: this.conversationLimiter.resolve(this.truncateLabel(String(event.conversationId ?? "")), this.windowIndex),
      userId: this.userLimiter.resolve(this.truncateLabel(String(event.userId ?? "")), this.windowIndex)
    }
    let key = seriesKey(identity)
    let series = this.window.get(key)
    if (series === undefined && this.maxSeriesPerWindow > 0 && this.window.size >= this.maxSeriesPerWindow) {
      // 单窗口序列总数已到上限：新序列折叠到 other/other，不再占用新的序列位置
      this.seriesCapFolded += 1
      Object.assign(identity, { conversationId: CARDINALITY_OVERFLOW_VALUE, userId: CARDINALITY_OVERFLOW_VALUE })
      key = seriesKey(identity)
      series = this.window.get(key)
    }
    if (series === undefined) {
      series = newSeries(identity)
      this.window.set(key, series)
    }
    series.count += 1
    if (event.errorType !== undefined) {
      series.errors.set(event.errorType, (series.errors.get(event.errorType) ?? 0) + 1)
    }
    const duration = safeNumber(event.durationSeconds)
    series.durationSum += duration
    addBucketCount(series.durationBuckets, CALL_DURATION_BUCKET_BOUNDARIES, duration)
    // TTFT 非有限（NaN / Infinity）说明没有有效观测：不计入观测数，避免把平均 TTFT 拉向 0；负数按 0 处理
    if (hasTtft(spanKind) && event.ttftSeconds !== undefined && Number.isFinite(event.ttftSeconds)) {
      const ttft = safeNumber(event.ttftSeconds)
      series.ttftCount += 1
      series.ttftSum += ttft
      addBucketCount(series.ttftBuckets, TTFT_BUCKET_BOUNDARIES, ttft)
    }
    if (hasTokenUsage(spanKind)) {
      series.inputTokens += Math.round(safeNumber(event.inputTokens))
      series.outputTokens += Math.round(safeNumber(event.outputTokens))
      series.cacheReadTokens += Math.round(safeNumber(event.cacheReadTokens))
      series.cacheCreationTokens += Math.round(safeNumber(event.cacheCreationTokens))
    }
    this.registerBaseLabelSet(spanKind, modelName)
  }

  /** 关闭当前窗口（结束时刻为 endTime）并开始新窗口 */
  private closeWindow(endTime: HrTime): WindowSnapshot {
    const snapshot: WindowSnapshot = {
      startTime: this.windowStart,
      endTime,
      series: [...this.window.values()],
      baseLabelSets: [...this.baseLabelSets.values()]
    }
    this.window = new Map()
    this.windowStart = endTime
    this.windowIndex += 1
    this.conversationLimiter.sweep(this.windowIndex)
    this.userLimiter.sweep(this.windowIndex)
    return snapshot
  }

  /** 取走当前窗口并开始新窗口（不对齐时每个上报周期调用一次；对齐时用于关闭时的最终导出） */
  takeWindow(endTime: HrTime = nowHrTime()): WindowSnapshot {
    return this.closeWindow(endTime)
  }

  /** 关闭管线前的最终导出：下一次采集把未满的当前窗口也取走（它的时间范围到关闭时刻为止，不对齐） */
  requestFinalWindow(): void {
    this.finalWindowRequested = true
  }

  /**
   * 采集时取走应导出的窗口。
   * 对齐模式：返回 nowMs 之前已经结束的窗口；请求了最终导出时再加上未满的当前窗口。
   * 不对齐：返回当前窗口（在 nowMs 结束）。
   */
  takeWindowsForExport(nowMs: number = Date.now()): WindowSnapshot[] {
    if (this.windowIntervalMs <= 0) {
      this.finalWindowRequested = false
      return [this.closeWindow(millisToHrTime(nowMs))]
    }
    this.advance(nowMs)
    const windows = this.completed
    this.completed = []
    if (this.finalWindowRequested) {
      this.finalWindowRequested = false
      windows.push(this.closeWindow(millisToHrTime(nowMs)))
    }
    return windows
  }

  /**
   * 推进到 nowMs：把 nowMs 之前已经跨过的每个边界封成一个已结束的窗口（没有事件的窗口只含心跳）。
   */
  private advance(nowMs: number): void {
    const interval = this.windowIntervalMs
    if (interval <= 0) return
    let startMs = hrTimeToMillis(this.windowStart)
    // 不大于 nowMs 的最后一个边界
    const lastBoundaryMs = nowMs - (nowMs % interval)
    if (lastBoundaryMs <= startMs) return
    // 一次跨过太多边界（进程挂起后恢复）：只为最近的窗口补心跳，更早的不补
    const skipBeforeMs = lastBoundaryMs - MAX_CATCH_UP_WINDOWS * interval
    if (startMs < skipBeforeMs) {
      startMs = skipBeforeMs
      this.windowStart = millisToHrTime(startMs)
    }
    while (startMs < lastBoundaryMs) {
      // 首个窗口从启动时刻开始、不在网格上：边界按网格计算，而不是「起点 + 间隔」
      const boundaryMs = nextWindowBoundary(startMs, interval)
      this.completed.push(this.closeWindow(millisToHrTime(boundaryMs)))
      startMs = boundaryMs
    }
  }

  /** 当前窗口内已累计的 Label 集合数（调试用） */
  get pendingSeriesCount() {
    return this.window.size
  }
}
