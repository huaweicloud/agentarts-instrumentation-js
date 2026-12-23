// 自定义 MetricProducer：把累加器的一个周期快照直接构造成 Gauge 数据点。
//
// 不用 ObservableGauge 的原因：SDK 内部记录从不清理，每个仪表最多 2000 个 Label 集合，
// 超限后新集合全部折叠到 otel.metric.overflow；_bucket 指标每个 le 值算一个集合，
// conversation_id 直接放进去大约一百多个会话就会触顶，并且每个周期都会重发全部历史会话。
// 自定义 producer 只导出本周期有活动的 conversation_id，无粘滞、基数策略完全自控。
import { ValueType } from "@opentelemetry/api"
import type { Attributes, HrTime } from "@opentelemetry/api"
import { AggregationTemporality, DataPointType } from "@opentelemetry/sdk-metrics"
import type {
  CollectionResult,
  GaugeMetricData,
  MetricData,
  MetricProducer,
  ResourceMetrics
} from "@opentelemetry/sdk-metrics"
import { emptyResource } from "@opentelemetry/resources"
import { millisToHrTime, nowHrTime } from "./aggregator.js"
import type { BaseLabelSet, SeriesAccumulator, WindowSnapshot } from "./aggregator.js"
import type { StateMetricsSampler, StateSample } from "./state.js"
import {
  CALL_DURATION_BUCKET_BOUNDARIES,
  INF_LE,
  LABELS,
  METRIC_DESCRIPTIONS,
  METRIC_NAMES,
  TTFT_BUCKET_BOUNDARIES,
  formatLe,
  hasTtft
} from "./types.js"
import type { CommonLabels, SpanKind } from "./types.js"

/** 单个待上报的数据点 */
export interface MetricPoint {
  name: string
  value: number
  attributes: Attributes
  valueType: ValueType
}

/** 一条序列的身份（公共 Label 中进程内恒定的部分由 CommonLabels 提供） */
export interface SeriesIdentity {
  spanKind: SpanKind
  modelName: string
  conversationId: string
  userId: string
}

/** 一条序列在一个周期内的指标值 */
export interface SeriesValues {
  count: number
  errors: Iterable<[string, number]>
  durationSum: number
  durationBuckets: readonly number[]
  ttftSum: number
  ttftBuckets: readonly number[]
  inputTokens: number
  outputTokens: number
}

export interface StateMetricsSource {
  /** 采样器（含口径与实例标识） */
  sampler: StateMetricsSampler
  /** 当前有 turn 进行中的会话数 */
  activeSessions: () => number
}

/** 探针自身的上报通道 */
export type ProbeChannel = "trace" | "metrics"

/** 探针自身导出行为的计数：自监控指标的数据来源 */
export interface ProbeExportCountersSource {
  /** 本管线启用的上报通道（只为它们产出指标） */
  channels: ProbeChannel[]
  /**
   * 每个通道自启动以来的累计值：ok 为成功的导出调用次数，
   * fail 为重试耗尽后仍失败的导出调用次数
   */
  counters: () => Record<ProbeChannel, { ok: number; fail: number }>
  /** 进程级实例标识：与状态类指标一致，区分同一用户同时运行的多个 DSH 进程 */
  instanceId: string
}

export interface GenaiMetricProducerOptions {
  /** 进程内恒定的公共 Label */
  commonLabels: CommonLabels
  /** 进程级用户标识：用于空闲心跳序列与状态类指标 */
  userId: string
  /** 调用类指标累加器：采集时取走应导出的窗口（对齐模式下为已经结束的窗口） */
  aggregator: {
    takeWindowsForExport(nowMs?: number): WindowSnapshot[]
    requestFinalWindow(): void
  }
  scope?: { name: string; version?: string }
  /** 未提供时不上报状态类指标 */
  state?: StateMetricsSource
  /** 状态类指标采样 / 构造失败时的回调（调用类指标不受影响，仍正常导出） */
  onStateError?: (error: unknown) => void
  /** 未提供时不上报探针自监控指标 */
  probeExport?: ProbeExportCountersSource
  /** 当前时刻（毫秒时间戳）的来源，默认取系统时间；测试时可注入固定时刻 */
  now?: () => number
}

const INT = ValueType.INT
const DOUBLE = ValueType.DOUBLE

function seriesAttributes(common: CommonLabels, identity: SeriesIdentity): Attributes {
  return {
    [LABELS.resourceId]: common.resource_id,
    [LABELS.resourceType]: common.resource_type,
    [LABELS.userId]: identity.userId,
    [LABELS.conversationId]: identity.conversationId,
    [LABELS.projectId]: common.agentarts_project_id,
    [LABELS.probeVersion]: common.probe_version,
    [LABELS.spanKind]: identity.spanKind,
    // model_name 只对 LLM 有值；其余类型按空值聚合
    [LABELS.modelName]: identity.modelName
  }
}

/** 追加一条序列的全部调用类指标数据点 */
function pushSeriesPoints(
  points: MetricPoint[],
  common: CommonLabels,
  identity: SeriesIdentity,
  values: SeriesValues
) {
  const attrs = seriesAttributes(common, identity)
  const ttft = hasTtft(identity.spanKind)
  points.push({ name: METRIC_NAMES.callCount, value: values.count, attributes: attrs, valueType: INT })
  for (const [errorType, count] of values.errors) {
    points.push({
      name: METRIC_NAMES.callErrors,
      value: count,
      attributes: { ...attrs, [LABELS.errorType]: errorType },
      valueType: INT
    })
  }
  points.push({ name: METRIC_NAMES.durationSum, value: values.durationSum, attributes: attrs, valueType: DOUBLE })
  for (let i = 0; i < CALL_DURATION_BUCKET_BOUNDARIES.length; i++) {
    points.push({
      name: METRIC_NAMES.durationBucket,
      value: values.durationBuckets[i],
      attributes: { ...attrs, [LABELS.le]: formatLe(CALL_DURATION_BUCKET_BOUNDARIES[i]) },
      valueType: INT
    })
  }
  // +Inf 桶必须上报：分位数计算依赖它
  points.push({
    name: METRIC_NAMES.durationBucket,
    value: values.durationBuckets[CALL_DURATION_BUCKET_BOUNDARIES.length],
    attributes: { ...attrs, [LABELS.le]: INF_LE },
    valueType: INT
  })
  if (ttft) {
    points.push({ name: METRIC_NAMES.ttftSum, value: values.ttftSum, attributes: attrs, valueType: DOUBLE })
    for (let i = 0; i < TTFT_BUCKET_BOUNDARIES.length; i++) {
      points.push({
        name: METRIC_NAMES.ttftBucket,
        value: values.ttftBuckets[i],
        attributes: { ...attrs, [LABELS.le]: formatLe(TTFT_BUCKET_BOUNDARIES[i]) },
        valueType: INT
      })
    }
    points.push({
      name: METRIC_NAMES.ttftBucket,
      value: values.ttftBuckets[TTFT_BUCKET_BOUNDARIES.length],
      attributes: { ...attrs, [LABELS.le]: INF_LE },
      valueType: INT
    })
  }
  if (identity.spanKind === "LLM") {
    points.push({
      name: METRIC_NAMES.tokenUsage,
      value: values.inputTokens,
      attributes: { ...attrs, [LABELS.usageType]: "input" },
      valueType: INT
    })
    points.push({
      name: METRIC_NAMES.tokenUsage,
      value: values.outputTokens,
      attributes: { ...attrs, [LABELS.usageType]: "output" },
      valueType: INT
    })
  }
}

function accumulatorValues(series: SeriesAccumulator): SeriesValues {
  return {
    count: series.count,
    errors: series.errors,
    durationSum: series.durationSum,
    durationBuckets: series.durationBuckets,
    ttftSum: series.ttftSum,
    ttftBuckets: series.ttftBuckets,
    inputTokens: series.inputTokens,
    outputTokens: series.outputTokens
  }
}

/**
 * 空闲心跳序列的取值：恒为 0。本周期增量由活动序列承载，心跳只用来区分「无数据」与「调用量为零」。
 * 错误数不补 0：genai_call_errors_count 只在周期内出现失败调用时才上报（errors 为空表示不产出数据点），
 * 这样空闲周期不会产生 error_type 为空的 0 值序列。
 */
function heartbeatValues(): SeriesValues {
  return {
    count: 0,
    errors: [],
    durationSum: 0,
    durationBuckets: new Array<number>(CALL_DURATION_BUCKET_BOUNDARIES.length + 1).fill(0),
    ttftSum: 0,
    ttftBuckets: new Array<number>(TTFT_BUCKET_BOUNDARIES.length + 1).fill(0),
    inputTokens: 0,
    outputTokens: 0
  }
}

/** 序列身份的字符串键（与 aggregator 的 seriesKey 同构） */
function identityKey(identity: SeriesIdentity): string {
  return `${identity.spanKind}\u0000${identity.modelName}\u0000${identity.conversationId}\u0000${identity.userId}`
}

/**
 * 把一个周期的快照构造成调用类指标（纯函数）。
 *
 * 有活动的 Label 集合按实际值上报；已登记的基础 Label 集合每周期固定上报 0，
 * 其中 conversation_id 取空串，user_id 取进程级用户标识；genai_call_errors_count 不参与补 0。
 * 心跳与某条活动序列的 Label 完全相同时只保留活动序列：同一次导出里出现属性相同的两个数据点，
 * 后端会拒绝整批或任意取其一。
 */
export function buildWindowMetrics(
  snapshot: WindowSnapshot,
  common: CommonLabels,
  heartbeatUserId: string
): MetricData[] {
  const points: MetricPoint[] = []
  const activeIdentities = new Set<string>()
  for (const series of snapshot.series) {
    activeIdentities.add(identityKey(series))
    pushSeriesPoints(points, common, series, accumulatorValues(series))
  }
  for (const base of heartbeatIdentities(snapshot.baseLabelSets, heartbeatUserId)) {
    if (activeIdentities.has(identityKey(base))) continue
    pushSeriesPoints(points, common, base, heartbeatValues())
  }
  return groupGaugeMetrics(points, snapshot.startTime, snapshot.endTime)
}

/** 空闲心跳序列的身份：公共 Label + span_kind（LLM 再加 model_name），conversation_id 为空 */
export function heartbeatIdentities(base: BaseLabelSet[], userId: string): SeriesIdentity[] {
  return base.map((set) => ({
    spanKind: set.spanKind,
    modelName: set.modelName,
    conversationId: "",
    userId
  }))
}

/** 状态类指标：当前活跃会话数、实例数、CPU 与内存使用率 */
export function buildStateMetrics(
  common: CommonLabels,
  userId: string,
  state: StateMetricsSource,
  sample: StateSample,
  startTime: HrTime,
  endTime: HrTime
): MetricData[] {
  // 状态类指标都是进程级的当前值，统一带 instance：同一用户同时运行多个 DSH 进程（如 desktop 与 web）时，
  // 各进程的序列由 instance 区分，不会相互覆盖——否则 agent_instances 永远是 1、
  // agent_active_sessions 只剩最后一个上报进程的值。按 resource_id 对 instance 求和即为总数。
  const attrs: Attributes = {
    [LABELS.resourceId]: common.resource_id,
    [LABELS.resourceType]: common.resource_type,
    [LABELS.userId]: userId,
    [LABELS.conversationId]: "",
    [LABELS.projectId]: common.agentarts_project_id,
    [LABELS.probeVersion]: common.probe_version,
    [LABELS.instance]: state.sampler.instanceId
  }
  const points: MetricPoint[] = [
    {
      name: METRIC_NAMES.activeSessions,
      value: Math.max(0, Math.trunc(state.activeSessions())),
      attributes: attrs,
      valueType: INT
    },
    // 单个 DSH 进程只能感知自己：每个进程上报 1
    { name: METRIC_NAMES.instances, value: 1, attributes: attrs, valueType: INT }
  ]
  if (sample.cpuRatio !== null) {
    points.push({
      name: METRIC_NAMES.cpuUtilization,
      value: sample.cpuRatio,
      attributes: attrs,
      valueType: DOUBLE
    })
  }
  if (sample.memoryRatio !== null) {
    points.push({
      name: METRIC_NAMES.memoryUtilization,
      value: sample.memoryRatio,
      attributes: attrs,
      valueType: DOUBLE
    })
  }
  return groupGaugeMetrics(points, startTime, endTime)
}

/** 按指标名分组并组装成 GaugeMetricData；unit 留空，指标名原样落库 */
export function groupGaugeMetrics(points: MetricPoint[], startTime: HrTime, endTime: HrTime): MetricData[] {
  const grouped = new Map<string, MetricPoint[]>()
  for (const point of points) {
    let bucket = grouped.get(point.name)
    if (bucket === undefined) {
      bucket = []
      grouped.set(point.name, bucket)
    }
    bucket.push(point)
  }
  const metrics: MetricData[] = []
  for (const [name, bucket] of grouped) {
    const data: GaugeMetricData = {
      descriptor: {
        name,
        description: METRIC_DESCRIPTIONS[name as keyof typeof METRIC_DESCRIPTIONS] ?? name,
        unit: "",
        valueType: bucket[0].valueType
      },
      aggregationTemporality: AggregationTemporality.CUMULATIVE,
      dataPointType: DataPointType.GAUGE,
      dataPoints: bucket.map((point) => ({
        startTime,
        endTime,
        attributes: point.attributes,
        value: point.value
      }))
    }
    metrics.push(data)
  }
  return metrics
}

/** 各通道在一个周期内的导出增量 */
export type ProbeExportDeltas = Record<ProbeChannel, { exports: number; failures: number }>

/**
 * 探针自监控指标：本周期内各通道的导出次数与导出失败次数（周期增量 Gauge）。
 * 只上报这两类计数；成功率与缓冲水位不上报，可在本机的 health.json 与日志摘要里查看。
 */
export function buildProbeExportMetrics(
  common: CommonLabels,
  userId: string,
  source: ProbeExportCountersSource,
  deltas: ProbeExportDeltas,
  startTime: HrTime,
  endTime: HrTime
): MetricData[] {
  const points: MetricPoint[] = []
  for (const channel of source.channels) {
    const delta = deltas[channel] ?? { exports: 0, failures: 0 }
    const attributes: Attributes = {
      [LABELS.resourceId]: common.resource_id,
      [LABELS.resourceType]: common.resource_type,
      [LABELS.userId]: userId,
      [LABELS.conversationId]: "",
      [LABELS.projectId]: common.agentarts_project_id,
      [LABELS.probeVersion]: common.probe_version,
      [LABELS.instance]: source.instanceId,
      [LABELS.channel]: channel
    }
    points.push({
      name: METRIC_NAMES.probeExportCount,
      value: Math.max(0, Math.trunc(delta.exports)),
      attributes,
      valueType: INT
    })
    points.push({
      name: METRIC_NAMES.probeExportFailure,
      value: Math.max(0, Math.trunc(delta.failures)),
      attributes,
      valueType: INT
    })
  }
  return groupGaugeMetrics(points, startTime, endTime)
}

/** 等待补发的单元数上限：超过后整体丢弃并计数（连续长时间导出失败才会触发） */
export const MAX_PENDING_WINDOWS = 50

/** 后端永久拒绝时的丢弃原因（health.json / 日志） */
export const PERMANENT_REJECTION_REASON = "rejected by the backend (400); re-sending the same data cannot succeed"

/**
 * 是否为后端对这批数据的永久拒绝（重试同样的数据不会成功）。
 *
 * AOM 把底层 Prometheus / Cortex 的写入错误原样放在 gRPC 错误详情里（状态码为 UNKNOWN），
 * 例如 `cortex returned error status: 400 ... out of order sample`：AOM 只接受时间戳递增的样本，
 * 按原始时间补发的数据块一旦晚于已有样本就会被这样拒绝。gRPC 的 INVALID_ARGUMENT 同理。
 */
export function isPermanentMetricRejection(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  return /\bstatus:\s*400\b/.test(text) || /\bINVALID_ARGUMENT\b/.test(text)
}

/** 一个等待补发的单元：一次失败的导出中没有发送成功的数据 */
interface PendingResend {
  /** 对应的窗口快照；采集阶段构造失败时由它补发（现场构造数据点） */
  snapshot: WindowSnapshot | null
  /** 已按单次导出大小切好的数据块，各自保留原始的时间范围；为 null 时由 snapshot 现场构造 */
  chunks: ResourceMetrics[] | null
}

/**
 * 周期增量 Gauge 的 MetricProducer：每次 collect 取走累加器里已经结束的窗口
 *（窗口边界与上报周期对齐；关闭时的最终导出再加上未满的当前窗口）。
 *
 * 导出失败的数据保留：导出器通过 settleUnsent() 交回一次导出中没有发送成功的数据块
 * （已按单次导出大小切好的 ResourceMetrics，保留各自原始的时间范围）。它们不会并入下一个窗口——
 * 合并会让这些数据在时间轴上挪到后来的位置——而是在下一次导出之前逐块单独补发，每块一个导出请求。
 * 分块导出部分成功时只保留未成功的块，已经入库的部分不会被重复发送。
 * 后端永久拒绝的数据（见 isPermanentMetricRejection，例如 AOM 的 out of order sample）不重试、
 * 不进入补发队列，直接丢弃并计数：同样的数据再发一次也不会被接受。
 */
export class GenaiMetricProducer implements MetricProducer {
  private readonly scope: { name: string; version?: string }
  private readonly startedAt = nowHrTime()
  /** 等待补发的单元，按失败先后排列 */
  private pending: PendingResend[] = []
  private resentWindows = 0
  private droppedWindows = 0
  /** 最近一次交给导出器的窗口（导出器据此回传未发送成功的数据块）；一次采集可能包含多个窗口 */
  private issued: WindowSnapshot[] = []
  /** 最近一次丢弃待补发数据的原因 */
  private discardReason: string | null = null
  /** 上一次采集时的探针导出累计值：用于计算本周期的增量 */
  private lastProbeCounters: Record<ProbeChannel, { ok: number; fail: number }> | null = null
  /**
   * 已交给导出器、尚未得到结果（成功 / 放回）的补发块数。
   * 关闭时这些块若仍未发出即为丢失，discardPending 把它们一并计入丢弃数。
   */
  private inFlightResendChunks = 0

  constructor(private readonly options: GenaiMetricProducerOptions) {
    this.scope = options.scope ?? { name: "agentarts-instrumentation-dsh" }
  }

  /** 最近一次交给导出器的窗口；导出包装层在调用 export 时取走引用，结束时连同未发送成功的数据块回传 */
  peekIssued(): WindowSnapshot | null {
    return this.issued.length > 0 ? this.issued[this.issued.length - 1] : null
  }

  /** 关闭管线前的最终导出：下一次采集把未满的当前窗口也取走 */
  requestFinalWindow(): void {
    this.options.aggregator.requestFinalWindow()
  }

  /** 当前等待补发的单元数（每个单元对应一次失败的导出） */
  get pendingWindowCount(): number {
    return this.pending.length
  }

  /** 已交给导出器、尚未得到结果的补发块数 */
  get inFlightResendChunkCount(): number {
    return this.inFlightResendChunks
  }

  /** 已取出等待补发的单元数 */
  get resentWindowCount(): number {
    return this.resentWindows
  }

  /** 超过保留上限而丢弃的单元数 */
  get droppedWindowCount(): number {
    return this.droppedWindows
  }

  /** 最近一次丢弃待补发数据的原因 */
  get lastDiscardReason(): string | null {
    return this.discardReason
  }

  /**
   * 丢弃全部待补发数据（进程退出、无法再补发时调用），返回丢弃的单元数。
   * 已交给导出器但尚未得到结果的补发块同样无法确认送达，一并计入。
   */
  discardPending(reason: string): number {
    const dropped = this.pending.length + this.inFlightResendChunks
    if (dropped > 0) {
      this.droppedWindows += dropped
      this.discardReason = reason
    }
    this.pending = []
    this.inFlightResendChunks = 0
    return dropped
  }

  /**
   * 导出器交回一次导出中没有发送成功的数据块（整次失败时就是全部数据块）。
   * 只保留这些块，已经成功导出的部分不会被重复发送；没有未发送的数据时不做任何事。
   *
   * 每次失败的导出记为一个单元，连续失败会在 MAX_PENDING_WINDOWS 处触发丢弃，待补发内存有界。
   */
  settleUnsent(snapshot: WindowSnapshot | null, unsent: readonly ResourceMetrics[]): void {
    if (unsent.length === 0) return
    this.enqueue({ snapshot, chunks: [...unsent] })
  }

  /**
   * 采集阶段构造失败时保留已取走的窗口：补发时再由快照构造数据点。
   * 由快照只能重建调用类指标（状态类与自监控指标是采集时构造的，不在快照里）；
   * 经 settleUnsent 保留的已构造数据块则原样补发。
   */
  settle(snapshot: WindowSnapshot | null, ok: boolean): void {
    if (ok || snapshot === null) return
    this.enqueue({ snapshot, chunks: null })
  }

  /**
   * 本次导出没有发送成功的数据被后端永久拒绝：计入丢弃，不进入补发队列。
   * 一次导出记为一个单元，与 settleUnsent 的计数口径一致。
   */
  rejectUnsent(reason: string = PERMANENT_REJECTION_REASON): void {
    this.droppedWindows += 1
    this.discardReason = reason
  }

  /** 补发中途失败时，把剩余的数据块放回队列（保持原有顺序） */
  requeueUnsent(chunks: readonly ResourceMetrics[]): void {
    // 放回的块都已交出过：不再属于「在途」
    this.inFlightResendChunks = Math.max(0, this.inFlightResendChunks - chunks.length)
    if (chunks.length === 0) return
    this.enqueue({ snapshot: null, chunks: [...chunks] })
  }

  /** 补发块发送成功：不再属于本管线，关闭时不再计入可能丢失的数据 */
  noteResendSuccess(count = 1): void {
    this.inFlightResendChunks = Math.max(0, this.inFlightResendChunks - count)
  }

  /** 补发块被后端永久拒绝：不再属于在途，计入丢弃，不放回队列 */
  noteResendRejected(count = 1, reason: string = PERMANENT_REJECTION_REASON): void {
    this.inFlightResendChunks = Math.max(0, this.inFlightResendChunks - count)
    this.droppedWindows += count
    this.discardReason = reason
  }

  /**
   * 取走全部待补发的数据块（按失败先后排列），由导出器在下一次导出之前逐块补发。
   * 取走后队列清空，补发失败的部分由 requeueUnsent 放回。
   * 某个单元无法重建时只丢弃该单元并计数，不影响其余单元——否则一个坏单元会让之后
   * 每个周期的数据都发不出去。
   */
  takeResendChunks(): ResourceMetrics[] {
    if (this.pending.length === 0) return []
    const units = this.pending
    this.pending = []
    const chunks: ResourceMetrics[] = []
    let failed = 0
    for (const unit of units) {
      try {
        if (unit.chunks !== null) chunks.push(...unit.chunks)
        else if (unit.snapshot) chunks.push(this.buildSnapshotPayload(unit.snapshot))
      } catch (error) {
        failed += 1
        this.options.onStateError?.(error)
      }
    }
    if (failed > 0) {
      this.droppedWindows += failed
      this.discardReason = "a retained window could not be rebuilt for re-export"
    }
    this.resentWindows += units.length - failed
    this.inFlightResendChunks += chunks.length
    return chunks
  }

  private enqueue(unit: PendingResend): void {
    this.pending.push(unit)
    if (this.pending.length > MAX_PENDING_WINDOWS) {
      this.droppedWindows += this.pending.length
      this.pending = []
      this.discardReason = `more than ${MAX_PENDING_WINDOWS} failed exports pending`
    }
  }

  /** 由保留的窗口快照构造补发数据（只含调用类指标） */
  private buildSnapshotPayload(snapshot: WindowSnapshot): ResourceMetrics {
    return {
      resource: EMPTY_RESOURCE,
      scopeMetrics: [
        {
          scope: this.scope,
          metrics: buildWindowMetrics(snapshot, this.options.commonLabels, this.options.userId)
        }
      ]
    }
  }

  /** 取走本周期的探针导出增量（导出次数 / 导出失败次数），并记下本次的累计值 */
  private takeProbeExportMetrics(
    source: ProbeExportCountersSource,
    startTime: HrTime,
    endTime: HrTime
  ): MetricData[] {
    const current = source.counters()
    const previous = this.lastProbeCounters
    this.lastProbeCounters = current
    const deltas = {} as ProbeExportDeltas
    for (const channel of source.channels) {
      const now = current[channel] ?? { ok: 0, fail: 0 }
      const before = previous?.[channel] ?? { ok: 0, fail: 0 }
      deltas[channel] = {
        exports: now.ok + now.fail - (before.ok + before.fail),
        failures: now.fail - before.fail
      }
    }
    return buildProbeExportMetrics(this.options.commonLabels, this.options.userId, source, deltas, startTime, endTime)
  }

  async collect(): Promise<CollectionResult> {
    const nowMs = (this.options.now ?? Date.now)()
    const endTime = millisToHrTime(nowMs)
    try {
      // 本次交给导出器的窗口：构造失败时据此把已取走的数据留给下一次重发。
      // 对齐模式下只有已经结束的窗口才会被取走，每个窗口各自带原始的时间范围。
      const windows = this.options.aggregator.takeWindowsForExport(nowMs)
      this.issued = windows
      const metrics: MetricData[] = []
      for (const window of windows) {
        metrics.push(...buildWindowMetrics(window, this.options.commonLabels, this.options.userId))
      }
      // 状态类与自监控指标是采集时刻的当前值 / 自上次采集以来的增量：时间范围从本次最早窗口的起点算起
      const rangeStart = windows.length > 0 ? windows[0].startTime : this.startedAt
      const state = this.options.state
      if (state) {
        try {
          metrics.push(
            ...buildStateMetrics(
              this.options.commonLabels,
              this.options.userId,
              state,
              state.sampler.sample(),
              this.startedAt,
              endTime
            )
          )
        } catch (error) {
          // 状态类指标只是附加信息：采样或构造失败不能带走已取走的调用指标窗口
          this.options.onStateError?.(error)
        }
      }
      const probe = this.options.probeExport
      if (probe) {
        try {
          metrics.push(...this.takeProbeExportMetrics(probe, rangeStart, endTime))
        } catch (error) {
          // 自监控指标同样只是附加信息：构造失败不能带走已取走的调用指标窗口
          this.options.onStateError?.(error)
        }
      }
      return {
        resourceMetrics: {
          // 资源信息由 MeterProvider 提供，这里只需占位（reader 合并时取 SDK 的 Resource）
          resource: EMPTY_RESOURCE,
          scopeMetrics: [{ scope: this.scope, metrics }]
        },
        errors: []
      }
    } catch (error) {
      // 单次采集失败不能拖垮整条导出链路：返回空结果、上报错误，并保留已取走的窗口待重发
      for (const window of this.issued) this.settle(window, false)
      return {
        resourceMetrics: { resource: EMPTY_RESOURCE, scopeMetrics: [] },
        errors: [error]
      }
    }
  }
}

/** 占位资源：reader 合并多个 producer 的结果时只取 SDK（MeterProvider）的 Resource */
const EMPTY_RESOURCE = emptyResource()
