// 周期增量累加器：按 Label 集合累加本周期的调用量 / 错误 / 耗时 / TTFT / Token。
//
// - 每个上报周期结束时由采集回调 takeWindow() 取走当前窗口并开始新窗口（双缓冲 swap），
//   保证每个事件只被计入一个周期。
// - 空闲周期对「基础 Label 集合」补 0，用于区分「无数据」与「调用量为零」。
// - conversation_id / user_id 设基数上限，超限归并为 other，避免时间序列数随会话量膨胀。
import type { HrTime } from "@opentelemetry/api"
import {
  CALL_DURATION_BUCKET_BOUNDARIES,
  CARDINALITY_OVERFLOW_VALUE,
  TTFT_BUCKET_BOUNDARIES,
  addBucketCount,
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

  /** 因容量已满而归并的次数（调试用） */
  get overflowed() {
    return this.overflowCount
  }
}

/** 一条时间序列的身份：进程内恒定的公共 Label 之外的维度 */
export interface SeriesIdentity {
  spanKind: SpanKind
  /** 仅 LLM 有值，其余为空串 */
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
}

/**
 * 空闲心跳使用的基础 Label 集合：公共 Label + span_kind（LLM 再加 model_name），
 * 其中 conversation_id 取空串。每个周期固定上报（空闲为 0）。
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
}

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
    outputTokens: 0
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
  private readonly conversationLimiter: CardinalityLimiter
  private readonly userLimiter: CardinalityLimiter
  /** 当前窗口序号：每次 takeWindow 递增 */
  private windowIndex = 0

  constructor(
    private readonly options: AggregatorOptions = {},
    startTime: HrTime = nowHrTime()
  ) {
    this.windowStart = startTime
    this.conversationLimiter = new CardinalityLimiter(options.maxConversationCardinality ?? 100)
    this.userLimiter = new CardinalityLimiter(options.maxUserCardinality ?? 100)
    // DSH 一定能产出的调用类型在启动时即登记心跳；LLM 按模型在实际用到时登记，
    // 避免出现一条「空模型名」的心跳序列。DSH 没有记忆读写，不登记 MEMORY。
    for (const spanKind of ["AGENT", "TOOL", "STEP"] as const) this.registerBaseLabelSet(spanKind, "")
  }

  /** 登记基础 Label 集合（幂等） */
  registerBaseLabelSet(spanKind: SpanKind, modelName: string) {
    const key = baseKey(spanKind, modelName)
    if (!this.baseLabelSets.has(key)) this.baseLabelSets.set(key, { spanKind, modelName })
  }

  /** 记录一次调用（由 coordinator 在调用结束时调用） */
  record(event: CallMetricEvent): void {
    const spanKind = event.spanKind
    const modelName = spanKind === "LLM" ? String(event.modelName ?? "") : ""
    const identity: SeriesIdentity = {
      spanKind,
      modelName,
      conversationId: this.conversationLimiter.resolve(String(event.conversationId ?? ""), this.windowIndex),
      userId: this.userLimiter.resolve(String(event.userId ?? ""), this.windowIndex)
    }
    const key = seriesKey(identity)
    let series = this.window.get(key)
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
    if (spanKind === "LLM") {
      series.inputTokens += Math.round(safeNumber(event.inputTokens))
      series.outputTokens += Math.round(safeNumber(event.outputTokens))
    }
    this.registerBaseLabelSet(spanKind, modelName)
  }

  /** 取走当前窗口并开始新窗口（每个上报周期调用一次） */
  takeWindow(endTime: HrTime = nowHrTime()): WindowSnapshot {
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

  /** 当前窗口内已累计的 Label 集合数（调试用） */
  get pendingSeriesCount() {
    return this.window.size
  }
}
