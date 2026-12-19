// 自定义 MetricProducer：把累加器的一个周期快照直接构造成 Gauge 数据点。
//
// 不用 ObservableGauge 的原因：SDK 内部记录从不清理，每个仪表最多 2000 个 Label 集合，
// 超限后新集合全部折叠到 otel.metric.overflow；_bucket 指标每个 le 值算一个集合，
// conversation_id 直接放进去大约一百多个会话就会触顶，并且每个周期都会重发全部历史会话。
// 自定义 producer 只导出本周期有活动的 conversation_id，无粘滞、基数策略完全自控。
import { ValueType } from "@opentelemetry/api"
import type { Attributes, HrTime } from "@opentelemetry/api"
import { AggregationTemporality, DataPointType } from "@opentelemetry/sdk-metrics"
import type { CollectionResult, GaugeMetricData, MetricData, MetricProducer } from "@opentelemetry/sdk-metrics"
import { emptyResource } from "@opentelemetry/resources"
import type { BaseLabelSet, SeriesAccumulator, WindowSnapshot } from "./aggregator.js"
import { nowHrTime } from "./aggregator.js"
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

export interface GenaiMetricProducerOptions {
  /** 进程内恒定的公共 Label */
  commonLabels: CommonLabels
  /** 进程级用户标识：用于空闲心跳序列与状态类指标 */
  userId: string
  aggregator: { takeWindow(endTime?: HrTime): WindowSnapshot }
  scope?: { name: string; version?: string }
  /** 未提供时不上报状态类指标 */
  state?: StateMetricsSource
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
 */
function heartbeatValues(): SeriesValues {
  return {
    count: 0,
    // 空闲心跳的错误数恒为 0，error_type 取空串
    errors: [["", 0]],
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
 * 其中 conversation_id 与 error_type 取空串，user_id 取进程级用户标识。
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

/** 周期增量 Gauge 的 MetricProducer：每次 collect 取走累加器的当前窗口 */
export class GenaiMetricProducer implements MetricProducer {
  private readonly scope: { name: string; version?: string }
  private readonly startedAt = nowHrTime()

  constructor(private readonly options: GenaiMetricProducerOptions) {
    this.scope = options.scope ?? { name: "agentarts-instrumentation-dsh" }
  }

  async collect(): Promise<CollectionResult> {
    const endTime = nowHrTime()
    try {
      const snapshot = this.options.aggregator.takeWindow(endTime)
      const metrics = buildWindowMetrics(snapshot, this.options.commonLabels, this.options.userId)
      const state = this.options.state
      if (state) {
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
      // 单次采集失败不能拖垮整条导出链路：返回空结果并上报错误
      return {
        resourceMetrics: { resource: EMPTY_RESOURCE, scopeMetrics: [] },
        errors: [error]
      }
    }
  }
}

/** 占位资源：reader 合并多个 producer 的结果时只取 SDK（MeterProvider）的 Resource */
const EMPTY_RESOURCE = emptyResource()
