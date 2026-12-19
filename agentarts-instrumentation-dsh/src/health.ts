// 探针自监控：进程内的健康计数与快照。
//
// 回答「通道是否启用、发了多少、丢了多少、最近一次成功 / 失败是什么时候、为什么失败」。
// 计数在内存中累加：其中各通道的导出次数与导出失败次数另作为周期增量指标经 AOM 上报
//（见 producer 的 probeExport），其余经日志摘要与 <outputDir>/health.json 暴露，
// 异常时不必翻整份日志就能判断状态。
import { redactText } from "./logger.js"

export type ChannelName = "trace" | "metrics"

/** 单个上报通道的健康计数 */
export interface ChannelHealth {
  /** trace：交给导出队列的 span 数；metrics：构造出的数据点数 */
  enqueued: number
  /** 成功导出的 span 数 / 数据点数（按成功批次累加） */
  exported: number
  /** 成功的导出调用次数（重试后成功也算一次） */
  exportOk: number
  /** 重试耗尽后仍失败的导出调用次数 */
  exportFail: number
  /** 重试次数（不含首次尝试） */
  retries: number
  /** trace：因导出队列满而未能进入队列的 span 数；metrics：重发仍失败而丢弃的窗口数 */
  dropped: number
  /** trace：当前导出队列深度；metrics：等待合并重发的窗口数 */
  queueDepth: number
  /** trace：已交给导出器、尚未得到最终结果的 span 数（推导丢弃量时扣除） */
  inFlight: number
  /** trace：导出失败后进入内存缓冲、等待网络恢复后补报的 span 数 */
  buffered: number
  /** trace：经内存缓冲补报成功的 span 数 */
  resent: number
  lastSuccessTs: number | null
  lastFailureTs: number | null
  lastError: string | null
}

/** 探针整体健康快照 */
export interface ProbeHealth {
  /** 探针版本 */
  version: string
  /** 本次初始化的时间（毫秒时间戳） */
  startedAt: number
  uptimeSeconds: number
  channels: Record<ChannelName, ChannelHealth>
  /** 观测面自身（协调器、指标派生、span 构建）的异常 */
  observer: {
    errors: number
    lastError: string | null
    /** 因限频而未写出的告警条数 */
    suppressedLogs: number
  }
  /** 指标管道内部计数 */
  metrics: {
    /** 因基数上限归并为 other 的次数 */
    foldedOther: number
    /** 因单窗口序列总数上限而折叠的次数 */
    seriesCapFolded: number
    /** 因超过 Label 字节上限而截断的取值个数 */
    labelsTruncated: number
    /** 当前等待合并重发的窗口数 */
    pendingWindows: number
    /** 已合并到后续窗口重发的窗口数 */
    resentWindows: number
  }
  /** span 内容属性（消息、提示词、工具参数与结果）的长度控制 */
  content: {
    /** 因超过 maxContentChars 被截断的字符串个数 */
    truncated: number
    /** 因预算耗尽被整体省略的字符串个数 */
    omitted: number
    /** 估算字节数超过单批导出预算、只能单独成批的 span 数 */
    oversizeSpans: number
  }
}

const ERROR_TEXT_LIMIT = 300

function newChannelHealth(): ChannelHealth {
  return {
    enqueued: 0,
    exported: 0,
    exportOk: 0,
    exportFail: 0,
    retries: 0,
    dropped: 0,
    queueDepth: 0,
    inFlight: 0,
    buffered: 0,
    resent: 0,
    lastSuccessTs: null,
    lastFailureTs: null,
    lastError: null
  }
}

const state: ProbeHealth = {
  version: "",
  startedAt: 0,
  uptimeSeconds: 0,
  channels: { trace: newChannelHealth(), metrics: newChannelHealth() },
  observer: { errors: 0, lastError: null, suppressedLogs: 0 },
  metrics: { foldedOther: 0, seriesCapFolded: 0, labelsTruncated: 0, pendingWindows: 0, resentWindows: 0 },
  content: { truncated: 0, omitted: 0, oversizeSpans: 0 }
}

/** 重置全部计数（每次初始化上报管线时调用） */
export function resetHealth(version: string, now: number = Date.now()) {
  state.version = version
  state.startedAt = now
  state.channels.trace = newChannelHealth()
  state.channels.metrics = newChannelHealth()
  state.observer = { errors: 0, lastError: null, suppressedLogs: 0 }
  state.metrics = { foldedOther: 0, seriesCapFolded: 0, labelsTruncated: 0, pendingWindows: 0, resentWindows: 0 }
  state.content = { truncated: 0, omitted: 0, oversizeSpans: 0 }
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message || error.name : String(error ?? "unknown error")
  return redactText(text).slice(0, ERROR_TEXT_LIMIT)
}

/** 一次导出调用开始：记录进入导出的 span / 数据点数 */
export function recordExportEnqueued(channel: ChannelName, count: number) {
  state.channels[channel].enqueued += Math.max(0, count)
}

/** 导出失败一次、准备重试 */
export function recordExportRetry(channel: ChannelName, error: unknown) {
  const health = state.channels[channel]
  health.retries += 1
  health.lastFailureTs = Date.now()
  health.lastError = errorText(error)
}

/** 一次导出调用最终成功（含重试后成功）；count 为本次导出的 span / 数据点数 */
export function recordExportSuccess(channel: ChannelName, count: number) {
  const health = state.channels[channel]
  health.exportOk += 1
  health.exported += Math.max(0, count)
  health.lastSuccessTs = Date.now()
}

/** 一次导出调用最终失败（重试耗尽） */
export function recordExportFailure(channel: ChannelName, error: unknown) {
  recordExportPartial(channel, 0, error)
}

/** 一次导出调用最终失败，但其中一部分（已成功的分块）已经导出：exported 计入这部分，整体仍记一次失败 */
export function recordExportPartial(channel: ChannelName, exportedCount: number, error: unknown) {
  const health = state.channels[channel]
  health.exportFail += 1
  health.exported += Math.max(0, exportedCount)
  health.lastFailureTs = Date.now()
  health.lastError = errorText(error)
}

/** 更新当前队列深度（trace）或待重发窗口数（metrics） */
export function setQueueDepth(channel: ChannelName, depth: number) {
  state.channels[channel].queueDepth = Math.max(0, Math.trunc(depth))
}

/** 同步 trace 通道的导出中数量，以及内存缓冲里等待补报 / 已补报成功的 span 数 */
export function setTracePending(inFlight: number, buffered: number, resent: number) {
  const trace = state.channels.trace
  trace.inFlight = Math.max(0, Math.trunc(inFlight))
  trace.buffered = Math.max(0, Math.trunc(buffered))
  trace.resent = Math.max(0, Math.trunc(resent))
}

/** 累加丢弃计数（metrics：重发仍失败而丢弃的窗口） */
export function addDropped(channel: ChannelName, count: number) {
  state.channels[channel].dropped += Math.max(0, count)
}

/** 观测面自身出现异常（协调器事件处理、指标派生、span 构建等） */
export function noteObserverError(error: unknown) {
  state.observer.errors += 1
  state.observer.lastError = errorText(error)
}

/** 同步指标管道的内部计数 */
export function setMetricGauges(gauges: Partial<ProbeHealth["metrics"]>) {
  Object.assign(state.metrics, gauges)
}

/** 同步被限频抑制的告警条数 */
export function setSuppressedLogs(count: number) {
  state.observer.suppressedLogs = Math.max(0, Math.trunc(count))
}

/** 内容属性因超过 maxContentChars 被截断 / 被省略的字符串个数 */
export function recordContentLimited(truncated: number, omitted: number) {
  state.content.truncated += Math.max(0, Math.trunc(truncated))
  state.content.omitted += Math.max(0, Math.trunc(omitted))
}

/** 一个 span 的估算字节数超过单批导出预算：只能单独成批，且可能被服务端拒绝 */
export function recordOversizeSpan() {
  state.content.oversizeSpans += 1
}

/**
 * 生成健康快照（深拷贝，可安全地序列化）。
 *
 * trace 的丢弃数按「入队 − 已导出 − 当前队列深度 − 导出中 − 待补报」推导：队列满时 SDK 会直接丢弃新 span，
 * 内存缓冲溢出 / 超时的 span 也一样离开缓冲且未被导出，这个差值就是被丢掉的 span 数
 * （队列被清空后仍能保留历史丢弃量；导出中与等待补报的 span 尚未丢失，不计入）。
 */
export function healthSnapshot(now: number = Date.now()): ProbeHealth {
  const trace = state.channels.trace
  const derivedDropped = Math.max(0, trace.enqueued - trace.exported - trace.queueDepth - trace.inFlight - trace.buffered)
  const cloneChannel = (channel: ChannelHealth): ChannelHealth => ({ ...channel })
  return {
    version: state.version,
    startedAt: state.startedAt,
    uptimeSeconds: state.startedAt > 0 ? Math.max(0, Math.floor((now - state.startedAt) / 1000)) : 0,
    channels: {
      trace: { ...cloneChannel(trace), dropped: trace.dropped + derivedDropped },
      metrics: cloneChannel(state.channels.metrics)
    },
    observer: { ...state.observer },
    metrics: { ...state.metrics },
    content: { ...state.content }
  }
}

/** 日志里的一行健康摘要（紧凑、不含凭据） */
export function healthSummaryLine(now: number = Date.now()): string {
  const snapshot = healthSnapshot(now)
  const { trace, metrics } = snapshot.channels
  const brief = (channel: ChannelHealth) =>
    `ok=${channel.exportOk} fail=${channel.exportFail} retries=${channel.retries} exported=${channel.exported} dropped=${channel.dropped}`
  return (
    `health: trace[${brief(trace)} queue=${trace.queueDepth} buffered=${trace.buffered} resent=${trace.resent}] ` +
    `metrics[${brief(metrics)} pending=${snapshot.metrics.pendingWindows}] ` +
    `observer[errors=${snapshot.observer.errors}] ` +
    `content[truncated=${snapshot.content.truncated} omitted=${snapshot.content.omitted} oversizeSpans=${snapshot.content.oversizeSpans}]`
  )
}
