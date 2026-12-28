// globalThis.fetch 补丁：观测记忆插件发往 AgentArts memory 数据面的 REST 调用。
//
// 宿主事件目录里没有 memory 事件、记忆插件也不发事件，探针只能在进程内包一层 globalThis.fetch，
// 按 URL 模式（/v1/core/spaces/，见 operations.ts）识别 memory 数据面调用并产出观测记录。
//
// 约束：
// - 非 memory 请求原样透传：this、参数与返回值（同一个 Promise）完全不变，不做任何观测；
// - memory 请求返回的 Promise 与原始调用同生同灭（同样的响应对象 / 同样的拒绝原因），只是多了一个
//   观测分支；观测逻辑整体 try/catch，任何异常都不会影响业务请求；
// - 内容采集（features.captureMessageContent）关闭时不读请求体与响应体，只记录状态码与长度；
//   开启时请求体按形态读取（字符串 / 字节 / URLSearchParams / 表单直接读，Request 对象、Blob 与流从
//   副本读），响应体必须先 clone 再读。
// - 副本一律用显式 reader 读取：超时、调用方取消信号触发或累计读取量超限时，通过这个持有锁的 reader
//   取消副本并释放锁，连接随之释放（直接对已锁定的流调用 cancel 会被拒绝，读操作会一直占着连接）；
// - 失败判定：fetch 拒绝时保留原始错误；响应头已到但正文阶段被调用方取消（如 AbortSignal.timeout）
//   或响应流中断时，同样按实际错误记录，不按 2xx 判成功；
// - 每个探针实例只安装一层补丁，开关经 setEnabled 热切换（关闭时补丁是纯透传），不反复装卸。
import { identifyMemoryRequest, memoryErrorCode } from "./operations.js"
import type { MemoryErrorCode, MemoryRequestInfo } from "./operations.js"

/** 一次 memory 数据面调用的观测记录（请求结束时交给 onEnd） */
export interface MemoryCallRecord extends MemoryRequestInfo {
  /** 发出请求的时刻 */
  startMs: number
  /** 收到响应头或请求失败的时刻（与内容采集无关，latency_ms 由此计算；正文阶段才发现失败时为发现时刻） */
  endMs: number
  /** HTTP 状态码；请求本身失败（网络错误 / 超时 / 取消）时没有 */
  statusCode?: number
  /** 失败分类码（成功时没有） */
  errorCode?: MemoryErrorCode
  /** 失败原因（错误名 + 消息，URL 的查询串已脱敏，截断到 500 字符） */
  errorMessage?: string
  /** 请求体原文：仅内容采集开启且有请求体时（字符串 / 字节直接读取，Request 对象 / Blob / 流从副本读取） */
  input?: string
  /** 响应体原文：仅内容采集开启且读取成功时 */
  output?: string
  /** 响应体字节数：取 Content-Length，或实际读取到的响应体长度 */
  responseSizeBytes?: number
}

/** 探针注入的观测回调 */
export interface MemoryFetchObserver<T> {
  /** memory 请求发出前同步调用：返回本次调用的挂靠票据（探针当前活动上下文），结束时原样回传 */
  onStart?: (info: MemoryRequestInfo) => T
  /** 请求结束后调用，每次请求恰好一次（内容采集开启时会等响应体读完、超时或被取消） */
  onEnd: (ticket: T, record: MemoryCallRecord) => void
  /** 是否采集请求 / 响应体内容（features.captureMessageContent；热重载时即时生效） */
  captureContent?: () => boolean
  /** 诊断日志（请求体读不了时说明形态；只在 features.debug 开启时由探针写入日志） */
  debug?: (message: string) => void
}

/** fetch 补丁的句柄：开关热切换与卸载 */
export interface MemoryFetchPatchHandle {
  /** 开启 / 关闭观测；关闭时补丁是纯透传（与未安装时行为一致），不需要卸载重装 */
  setEnabled(enabled: boolean): void
  /**
   * 卸载并返回是否已从 globalThis.fetch 上摘除。
   * 当前 fetch 仍是本补丁时还原为原始 fetch；若此后又有别的代码在补丁之外包了一层，无法安全摘除，
   * 此时改为关闭观测（补丁保持纯透传）并返回 false。
   */
  restore(): boolean
}

/** 响应体 / 请求体副本的读取超时：调用方消费响应体很慢或不消费时，观测记录至多延迟这么久 */
export const MEMORY_BODY_READ_TIMEOUT_MS = 5_000
/**
 * 副本的累计读取上限：超过后放弃采集正文（只记长度）并取消副本。
 * 记忆数据面的请求 / 响应是 JSON 文本（单次 capture 最多 40 条消息、每条 4000 字符），远低于此上限；
 * 上限只用于防止异常大的响应被无界地缓存进内存。
 */
export const MEMORY_BODY_READ_MAX_BYTES = 2 * 1024 * 1024

/** 错误信息的长度上限（与 span 的 status message 一致） */
const ERROR_MESSAGE_MAX_CHARS = 500

/** 补丁登记：标记在补丁函数上，供同进程的新探针实例识别并还原遗留补丁 */
const PATCH_KEY = "__agentartsDshMemoryFetchPatch__"

type AnyFetch = (this: unknown, input?: any, init?: any) => any
/** fetch 的取消信号（只列出补丁用到的成员） */
type CancelSignal = {
  aborted?: boolean
  reason?: unknown
  addEventListener?: (type: "abort", listener: () => void, options?: { once?: boolean }) => void
  removeEventListener?: (type: "abort", listener: () => void) => void
}
interface MemoryFetchPatch {
  /** 被包装的原始 fetch */
  original: AnyFetch
  /** 还原（见 MemoryFetchPatchHandle.restore） */
  restore: () => boolean
}
type PatchedFetch = AnyFetch & { [PATCH_KEY]?: MemoryFetchPatch }

/** 请求方法：优先取 init.method，其次取 Request 对象自带的 method */
function requestMethod(input: any, init: any | undefined): unknown {
  if (typeof init?.method === "string" && init.method !== "") return init.method
  if (input && typeof input === "object" && typeof input.method === "string") return input.method
  return "GET"
}

/** 请求 URL：字符串 / URL 对象 / Request 对象 */
function requestUrl(input: any): unknown {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  if (input && typeof input === "object" && typeof input.url === "string") return input.url
  return undefined
}

/** 请求的取消信号：优先取 init.signal，其次取 Request 对象自带的 signal */
function requestSignal(input: any, init: any | undefined): CancelSignal | undefined {
  const signal = init?.signal ?? (input && typeof input === "object" ? input.signal : undefined)
  return signal && typeof signal === "object" ? signal : undefined
}

/** 副本读取的结果 */
interface CopyReadResult {
  /** 读到的完整正文；没有读完（见 reason）时没有 */
  text?: string
  /** 没有读到完整正文的原因 */
  reason?: CopyReadFailure | "timeout" | "overflow"
  /** 调用方取消时为信号的 reason；读取失败（流中断）时为读取错误 */
  error?: unknown
}

/** 属于业务失败的副本读取结果：调用方取消了请求（超时 / 主动取消）或流在读取中断开 */
type CopyReadFailure = "aborted" | "error"

/** 请求体副本：异步读取；超时 / 取消 / 超限时取消副本，释放它缓冲的内容与连接 */
interface InputCopy {
  read: (signal: CancelSignal | undefined) => Promise<CopyReadResult>
}

/** 请求体的采集结果 */
interface CapturedInput {
  /** 直接读到的请求体原文（字符串 / 字节 / URLSearchParams / 表单） */
  text?: string
  /** 需要异步读取的副本（Request 对象 / Blob / 流） */
  copy?: InputCopy
  /** 发给原始 fetch 的 init：流式请求体被换成 tee 出来的一份，其余情况就是调用方传入的对象 */
  init: any | undefined
  /** 有请求体但读不了时的原因（只用于诊断日志） */
  unreadable?: string
}

/** 表单请求体：字段与文本值；文件只记名字与大小，不读内容 */
function formText(form: FormData): string {
  const entries: Record<string, string> = {}
  for (const [name, value] of form.entries()) {
    entries[String(name)] =
      typeof value === "string" ? value : `[file ${String((value as File).name ?? "")} ${Number((value as File).size ?? 0)} bytes]`
  }
  return JSON.stringify(entries)
}

/** 请求体的形态（诊断日志用） */
function describeBody(body: unknown): string {
  const name = (body as { constructor?: { name?: unknown } } | null | undefined)?.constructor?.name
  return typeof name === "string" && name !== "" ? name : typeof body
}

/**
 * 用显式 reader 读取一份流式副本（请求体 tee 出来的一份、Request 的 clone、响应的 clone）。
 *
 * - 读完：返回正文；
 * - 超过 MEMORY_BODY_READ_TIMEOUT_MS、调用方的取消信号触发、或累计读取量超过 MEMORY_BODY_READ_MAX_BYTES：
 *   放弃正文并取消这份副本；
 * - 读取失败（流中断）：返回读取错误——调用方手里的那一份同源，业务侧同样读不到完整正文。
 *
 * 无论哪种结束方式，都在 finally 里通过这个 reader 取消副本并释放锁：流被 reader 锁住时，
 * 直接对流传 cancel 会被拒绝，读操作会一直挂着，连接也释放不了。
 */
async function readStreamCopy(stream: any, signal: CancelSignal | undefined): Promise<CopyReadResult> {
  if (stream === null || stream === undefined) return { text: "" }
  let reader: any
  try {
    reader = stream.getReader()
  } catch (error) {
    return { reason: "error", error }
  }
  const decoder = new TextDecoder()
  const chunks: string[] = []
  let bytes = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  /** 先到者胜：读循环、超时、取消信号三者取最先结束的 */
  let settle: (result: CopyReadResult) => void = () => {}
  const stopped = new Promise<CopyReadResult>((resolve) => {
    settle = resolve
  })
  const readLoop = (async (): Promise<CopyReadResult> => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return { text: chunks.join("") + decoder.decode() }
      const chunk = typeof value === "string" ? value : decoder.decode(value, { stream: true })
      bytes += typeof value === "string" ? Buffer.byteLength(value) : Number(value?.byteLength ?? 0)
      if (bytes > MEMORY_BODY_READ_MAX_BYTES) return { reason: "overflow" }
      chunks.push(chunk)
    }
  })().catch((error: unknown): CopyReadResult => ({ reason: "error", error }))
  timer = setTimeout(() => settle({ reason: "timeout" }), MEMORY_BODY_READ_TIMEOUT_MS)
  // 定时器不能拖住 DSH 进程退出
  timer.unref?.()
  if (signal && typeof signal.addEventListener === "function") {
    if (signal.aborted === true) settle({ reason: "aborted", error: signal.reason })
    else {
      onAbort = () => settle({ reason: "aborted", error: signal.reason })
      signal.addEventListener("abort", onAbort, { once: true })
    }
  }
  const result = await Promise.race([readLoop, stopped])
  if (timer !== undefined) clearTimeout(timer)
  if (onAbort !== undefined) {
    try {
      signal.removeEventListener("abort", onAbort)
    } catch {
      // 信号对象形态异常时忽略
    }
  }
  // 释放连接：通过持有锁的 reader 取消副本（已读完时流已关闭，取消是空操作），再释放锁
  try {
    await reader.cancel()
  } catch {
    // 流已出错或已关闭时取消会拒绝，不影响任何一方
  }
  try {
    reader.releaseLock()
  } catch {
    // 释放失败不影响任何一方
  }
  return result
}

/** Blob 副本：不可变，直接读，只受累计读取上限约束（不涉及连接） */
async function readBlobCopy(blob: Blob): Promise<CopyReadResult> {
  if (blob.size > MEMORY_BODY_READ_MAX_BYTES) return { reason: "overflow" }
  try {
    return { text: await blob.text() }
  } catch (error) {
    return { reason: "error", error }
  }
}

/**
 * 采集请求体，不消费业务请求体。
 *
 * - init.body 是字符串 / 字节 / URLSearchParams / 表单：直接读取；
 * - init.body 是 Blob：Blob 不可变，直接读；
 * - init.body 是流：tee 成两份，一份（内容相同）发给原始 fetch，另一份留给观测；
 * - init.body 为空而第一个参数是 Request 对象（fetch(Request) 写法）：clone 一份留给观测，原始 fetch 消费原对象。
 *
 * 读不了的形态只在 unreadable 里说明原因，观测记录照常产出，只是没有请求体。
 */
function captureRequestInput(input: any, init: any | undefined): CapturedInput {
  const body = init?.body
  if (body === undefined || body === null) {
    // init.body 为空时 fetch 用的是 Request 对象自带的请求体
    if (!(typeof input?.url === "string" && typeof input.clone === "function" && typeof input.text === "function")) {
      return { init }
    }
    if (input.bodyUsed === true) return { init, unreadable: "Request body already consumed" }
    let copy: any
    try {
      copy = input.clone()
    } catch {
      return { init, unreadable: "Request cannot be cloned" }
    }
    if (copy.body === null) return { init }
    return { init, copy: { read: (signal) => readStreamCopy(copy.body, signal) } }
  }
  if (typeof body === "string") return { init, text: body }
  // Buffer 是 Uint8Array 的子类；其他视图（DataView 等）按字节范围读取
  if (body instanceof Uint8Array) return { init, text: Buffer.from(body).toString("utf8") }
  if (body instanceof ArrayBuffer) return { init, text: Buffer.from(new Uint8Array(body)).toString("utf8") }
  if (ArrayBuffer.isView(body)) return { init, text: Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8") }
  if (body instanceof URLSearchParams) return { init, text: body.toString() }
  if (typeof FormData !== "undefined" && body instanceof FormData) return { init, text: formText(body) }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return { init, copy: { read: () => readBlobCopy(body) } }
  }
  if (typeof body.getReader === "function" && typeof body.tee === "function") {
    const [forRequest, forProbe] = body.tee()
    // tee 之后原始流已被锁定：发给原始 fetch 的必须是分出来的那一份
    return { init: { ...init, body: forRequest }, copy: { read: (signal) => readStreamCopy(forProbe, signal) } }
  }
  return { init, unreadable: `unsupported body type: ${describeBody(body)}` }
}

/** 响应体长度：Content-Length 头（没有或非法时返回 undefined） */
function contentLength(response: any): number | undefined {
  try {
    const raw = response?.headers?.get?.("content-length")
    // Number(null) / Number("") 都是 0：没有这个头时必须返回 undefined，而不是记成长度 0
    const value = Number(raw)
    return raw !== null && raw !== undefined && raw !== "" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
  } catch {
    return undefined
  }
}

/**
 * 失败原因：错误名 + 消息，截断到上限。
 * Node 的 fetch 在 URL 非法时抛出「Failed to parse URL from <input>」，会把原始输入带进消息；
 * 输入的查询串（?api_key=...）或 userinfo（user:pass@）可能含凭据，这里都替换为占位符。
 */
function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return text
    .replace(/(https?:\/\/)[^/@\s]*@/gi, "$1***@")
    .replace(/(https?:\/\/[^\s?'"]*)\?[^\s'"]*/gi, "$1?[redacted]")
    .slice(0, ERROR_MESSAGE_MAX_CHARS)
}

/** 响应流中断、又拿不到具体错误时的占位错误（与 fetch 拒绝时的错误形态一致） */
function streamInterruptedError(): Error {
  return new TypeError("response body stream interrupted while reading")
}

/**
 * 读取响应体的副本：先 clone 再读，调用方手里的响应对象不受影响。
 * 读取失败 / 超时 / 取消 / 超限时没有正文（只记录状态码与长度）；clone 本身失败时不读。
 */
function readResponseBody(response: any, signal: CancelSignal | undefined): Promise<CopyReadResult> {
  let clone: any
  try {
    clone = response.clone()
  } catch (error) {
    return Promise.resolve({ reason: "error", error })
  }
  // 真实 fetch 的 clone 一定带 body 流（可能为 null）；退化实现（测试桩）只提供 text()
  if (clone !== null && typeof clone === "object" && !("body" in clone) && typeof clone.text === "function") {
    return clone.text().then(
      (text: string) => ({ text }),
      (error: unknown) => ({ reason: "error", error })
    )
  }
  return readStreamCopy(clone?.body, signal)
}

/** 把原始 fetch 的自有属性（如 undici 的 preconnect）复制到补丁函数上；不可复制的属性跳过 */
function copyOwnProperties(source: AnyFetch, target: AnyFetch) {
  for (const key of [...Object.getOwnPropertyNames(source), ...Object.getOwnPropertySymbols(source)]) {
    try {
      Object.defineProperty(target, key, Object.getOwnPropertyDescriptor(source, key)!)
    } catch {
      // length / name / prototype 等不可重定义的属性保持补丁函数自身的取值
    }
  }
}

/** 是否为业务失败：调用方取消了请求（超时 / 主动取消）或副本在读取中断开 */
function isCallFailure(result: CopyReadResult | undefined): result is CopyReadResult & { reason: CopyReadFailure } {
  return result !== undefined && (result.reason === "aborted" || result.reason === "error")
}

/** 一次 memory 请求的观测：返回与原始调用同生同灭的 Promise */
function observeMemoryCall<T>(
  original: AnyFetch,
  self: unknown,
  input: any,
  init: any | undefined,
  info: MemoryRequestInfo,
  observer: MemoryFetchObserver<T>
): any {
  const startMs = Date.now()
  let ticket: T | undefined
  let capture = false
  /** 发给原始 fetch 的 init：流式请求体被换成 tee 出来的一份，其余情况就是调用方传入的对象 */
  let callInit = init
  /** 需要异步读取的请求体副本（Request 对象 / Blob / 流） */
  let inputCopy: InputCopy | undefined
  /** 请求结束前就能确定的记录字段 */
  const partial: Pick<MemoryCallRecord, "input" | "responseSizeBytes"> = {}
  /** 请求的取消信号：正文读取期间调用方取消（超时 / 主动取消）时据此判定业务失败 */
  const signal = requestSignal(input, init)
  try {
    ticket = observer.onStart?.(info)
    capture = observer.captureContent?.() === true
    if (capture) {
      const captured = captureRequestInput(input, init)
      partial.input = captured.text
      inputCopy = captured.copy
      callInit = captured.init
      if (captured.unreadable !== undefined) {
        observer.debug?.(`memory ${info.spanName}: request body was not captured (${captured.unreadable})`)
      }
    }
  } catch {
    // 观测失败不影响业务请求
  }
  let endMs = startMs
  let finalized = false
  /** 交付观测记录；整个构造与回调都在 try/catch 内，任何异常都不会传回业务请求 */
  const finalize = (outcome: {
    statusCode?: number
    error?: unknown
    input?: string
    output?: string
    responseSizeBytes?: number
  }) => {
    if (finalized) return
    finalized = true
    try {
      const record: MemoryCallRecord = {
        ...info,
        startMs,
        endMs,
        input: outcome.input ?? partial.input,
        responseSizeBytes: outcome.responseSizeBytes ?? partial.responseSizeBytes,
        statusCode: outcome.statusCode,
        errorCode: memoryErrorCode(outcome.error, outcome.statusCode, signal),
        errorMessage: outcome.error === undefined ? undefined : describeError(outcome.error),
        output: outcome.output
      }
      observer.onEnd(ticket as T, record)
    } catch {
      // 观测失败不影响业务请求
    }
  }
  /**
   * 请求结束（收到响应头或失败）：补齐记录并交付观测。
   * 两条分支都保留原始 error：fetch 拒绝（连接中断、超时等）时正文副本还在异步读取，失败原因不能丢。
   */
  const settle = (statusCode: number | undefined, error: unknown, response: any): void => {
    try {
      endMs = Date.now()
      if (response !== undefined) partial.responseSizeBytes = contentLength(response)
      const outputCopy = response === undefined || !capture ? undefined : readResponseBody(response, signal)
      if (inputCopy === undefined && outputCopy === undefined) {
        finalize({ statusCode, error, responseSizeBytes: partial.responseSizeBytes })
        return
      }
      // 内容采集开启：异步读请求体 / 响应体的副本，读完（或超时 / 取消）再交付观测记录；不阻塞调用方拿到响应
      void Promise.all([inputCopy ? inputCopy.read(signal) : Promise.resolve(undefined), outputCopy ?? Promise.resolve(undefined)]).then(
        ([inputResult, outputResult]) => {
          // 响应头已到、但正文阶段调用方取消了请求（如 AbortSignal.timeout）或响应流中断：
          // 业务侧同样没有拿到完整正文，按实际错误记录，不按 2xx 判成功
          const failure = isCallFailure(outputResult) ? outputResult : undefined
          if (failure !== undefined && error === undefined) {
            endMs = Date.now()
            finalize({
              statusCode,
              error: failure.error ?? streamInterruptedError(),
              input: inputResult?.text ?? partial.input,
              responseSizeBytes: partial.responseSizeBytes
            })
            return
          }
          if (outputResult !== undefined && outputResult.text === undefined) {
            observer.debug?.(`memory ${info.spanName}: response body was not captured (${outputResult.reason ?? "unknown"})`)
          }
          finalize({
            statusCode,
            error,
            input: inputResult?.text ?? partial.input,
            output: outputResult?.text,
            responseSizeBytes: outputResult?.text === undefined ? partial.responseSizeBytes : Buffer.byteLength(outputResult.text)
          })
        },
        () => finalize({ statusCode, error, responseSizeBytes: partial.responseSizeBytes })
      )
    } catch {
      finalize({ statusCode, error, responseSizeBytes: partial.responseSizeBytes })
    }
  }
  let promise: Promise<any>
  try {
    promise = original.call(self, input, callInit)
  } catch (error) {
    // fetch 同步抛错（非法 URL、参数类型错误等）：记录后原样抛出
    settle(undefined, error, undefined)
    throw error
  }
  // 原始 fetch 返回的不是 Promise（异常的运行环境）：不做任何包装，只按响应对象记录
  const returned: any = promise
  if (returned === null || typeof returned !== "object" || typeof returned.then !== "function") {
    settle(typeof returned?.status === "number" ? returned.status : undefined, undefined, returned)
    return returned
  }
  // 返回的 Promise 与原始调用同生同灭：同样的响应对象 / 同样的拒绝原因，只多了一个观测分支
  return promise.then(
    (response) => {
      settle(typeof response?.status === "number" ? response.status : undefined, undefined, response)
      return response
    },
    (error: unknown) => {
      settle(undefined, error, undefined)
      throw error
    }
  )
}

/**
 * 安装 fetch 补丁（每个探针实例只调用一次），返回开关与卸载句柄。
 *
 * 同进程只保留一层观测补丁：新探针实例启动时先还原上一个实例遗留的补丁（异常卸载、模块热替换），
 * 否则同一个 memory 请求会被观测两次。运行时没有 fetch 时返回空操作的句柄。
 */
export function installMemoryFetchPatch<T>(observer: MemoryFetchObserver<T>): MemoryFetchPatchHandle {
  const current = globalThis.fetch as PatchedFetch | undefined
  if (typeof current !== "function") {
    return { setEnabled: () => {}, restore: () => false }
  }
  // 当前 fetch 上有遗留的补丁：以它记录的原始 fetch 为基准，先还原再重新包装
  const stale = current[PATCH_KEY]
  const original = stale?.original ?? current
  try {
    stale?.restore()
  } catch {
    // 遗留补丁还原失败不影响本次安装
  }
  let enabled = true
  const patched: PatchedFetch = function memoryObservingFetch(this: unknown, input?: any, init?: any): any {
    if (!enabled) {
      // 已关闭观测：纯透传
      return original.apply(this, arguments as unknown as Parameters<AnyFetch>)
    }
    let info: MemoryRequestInfo | undefined
    try {
      info = identifyMemoryRequest(requestMethod(input, init), requestUrl(input))
    } catch {
      info = undefined
    }
    if (info === undefined) {
      // 非 memory 请求：this、参数与返回值原样透传
      return original.apply(this, arguments as unknown as Parameters<AnyFetch>)
    }
    return observeMemoryCall(original, this, input, init, info, observer)
  }
  copyOwnProperties(original, patched)
  const restore = (): boolean => {
    if (globalThis.fetch === patched) {
      globalThis.fetch = original
      return true
    }
    // 别的包装器叠在本补丁之外：无法安全摘除，改为关闭观测（补丁保持纯透传）
    enabled = false
    return false
  }
  // 登记项不可枚举：补丁函数对外的自有属性与原始 fetch 保持一致
  Object.defineProperty(patched, PATCH_KEY, { value: { original, restore } satisfies MemoryFetchPatch, configurable: true })
  globalThis.fetch = patched
  return { setEnabled: (value) => (enabled = value), restore }
}
