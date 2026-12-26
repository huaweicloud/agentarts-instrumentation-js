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
//   副本读），响应体必须先 clone 再读，读取有超时，失败只记状态码与长度。
// - 每个探针实例只安装一层补丁，开关经 setEnabled 热切换（关闭时补丁是纯透传），不反复装卸。
import { identifyMemoryRequest, memoryErrorCode } from "./operations.js"
import type { MemoryErrorCode, MemoryRequestInfo } from "./operations.js"

/** 一次 memory 数据面调用的观测记录（请求结束时交给 onEnd） */
export interface MemoryCallRecord extends MemoryRequestInfo {
  /** 发出请求的时刻 */
  startMs: number
  /** 收到响应头或请求失败的时刻（与内容采集无关，latency_ms 由此计算） */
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
  /** 请求结束后调用，每次请求恰好一次（内容采集开启时会等响应体读完或超时） */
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

/** 响应体副本的读取超时：调用方消费响应体很慢或不消费时，观测记录至多延迟这么久 */
export const MEMORY_BODY_READ_TIMEOUT_MS = 5_000

/** 错误信息的长度上限（与 span 的 status message 一致） */
const ERROR_MESSAGE_MAX_CHARS = 500

/** 补丁登记：标记在补丁函数上，供同进程的新探针实例识别并还原遗留补丁 */
const PATCH_KEY = "__agentartsDshMemoryFetchPatch__"

type AnyFetch = (this: unknown, input?: any, init?: any) => any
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
function requestSignal(input: any, init: any | undefined): { aborted?: boolean; reason?: unknown } | undefined {
  const signal = init?.signal ?? (input && typeof input === "object" ? input.signal : undefined)
  return signal && typeof signal === "object" ? signal : undefined
}

/** 请求体副本：异步读取；超时后取消，释放它缓冲的内容 */
interface InputCopy {
  read: () => Promise<string>
  cancel: () => void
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

/** 取消一份副本；取消失败不影响任何一方 */
function cancelCopy(stream: any): () => void {
  return () => {
    try {
      void stream?.cancel?.()?.catch?.(() => {})
    } catch {
      // 取消失败不影响任何一方
    }
  }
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

/** 把流读成文本：字节块按 UTF-8 解码（跨块的多字节字符不中断），字符串块原样拼接 */
async function streamToText(stream: any): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    text += typeof value === "string" ? value : decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

/** 请求体的形态（诊断日志用） */
function describeBody(body: unknown): string {
  const name = (body as { constructor?: { name?: unknown } } | null | undefined)?.constructor?.name
  return typeof name === "string" && name !== "" ? name : typeof body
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
    return { init, copy: { read: () => copy.text(), cancel: cancelCopy(copy.body) } }
  }
  if (typeof body === "string") return { init, text: body }
  // Buffer 是 Uint8Array 的子类；其他视图（DataView 等）按字节范围读取
  if (body instanceof Uint8Array) return { init, text: Buffer.from(body).toString("utf8") }
  if (body instanceof ArrayBuffer) return { init, text: Buffer.from(new Uint8Array(body)).toString("utf8") }
  if (ArrayBuffer.isView(body)) return { init, text: Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8") }
  if (body instanceof URLSearchParams) return { init, text: body.toString() }
  if (typeof FormData !== "undefined" && body instanceof FormData) return { init, text: formText(body) }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return { init, copy: { read: () => body.text(), cancel: () => {} } }
  }
  if (typeof body.getReader === "function" && typeof body.tee === "function") {
    const [forRequest, forProbe] = body.tee()
    // tee 之后原始流已被锁定：发给原始 fetch 的必须是分出来的那一份
    return { init: { ...init, body: forRequest }, copy: { read: () => streamToText(forProbe), cancel: cancelCopy(forProbe) } }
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

/**
 * 读取一份副本（请求体或响应体）：读取失败或超时都返回 undefined。
 * 超时后取消这份副本：调用方手里的那一份不受影响，被放弃的副本也不必把整段内容缓存在内存里。
 */
function readCopy(read: () => Promise<string>, cancel: () => void): Promise<string | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cancel()
      resolve(undefined)
    }, MEMORY_BODY_READ_TIMEOUT_MS)
    // 定时器不能拖住 DSH 进程退出
    timer.unref?.()
    read().then(
      (text) => {
        clearTimeout(timer)
        resolve(typeof text === "string" ? text : undefined)
      },
      () => {
        clearTimeout(timer)
        resolve(undefined)
      }
    )
  })
}

/**
 * 读取响应体的副本：先 clone 再读，调用方手里的响应对象不受影响。
 * 读取失败或超时返回 undefined（此时只记录状态码与长度）；clone 本身失败时不读。
 */
function readResponseBody(response: any): Promise<string | undefined> {
  let clone: any
  try {
    clone = response.clone()
  } catch {
    return Promise.resolve(undefined)
  }
  return readCopy(() => clone.text(), cancelCopy(clone.body))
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
        errorCode: memoryErrorCode(outcome.error, outcome.statusCode, requestSignal(input, init)),
        errorMessage: outcome.error === undefined ? undefined : describeError(outcome.error),
        output: outcome.output
      }
      observer.onEnd(ticket as T, record)
    } catch {
      // 观测失败不影响业务请求
    }
  }
  /** 请求结束（收到响应头或失败）：补齐记录并交付观测 */
  const settle = (statusCode: number | undefined, error: unknown, response: any): void => {
    try {
      endMs = Date.now()
      if (response !== undefined) partial.responseSizeBytes = contentLength(response)
      const outputCopy = response === undefined || !capture ? undefined : readResponseBody(response)
      if (inputCopy === undefined && outputCopy === undefined) {
        finalize({ statusCode, error, responseSizeBytes: partial.responseSizeBytes })
        return
      }
      // 内容采集开启：异步读请求体 / 响应体的副本，读完（或超时）再交付观测记录；不阻塞调用方拿到响应
      void Promise.all([inputCopy ? readCopy(inputCopy.read, inputCopy.cancel) : Promise.resolve(undefined), outputCopy ?? Promise.resolve(undefined)]).then(
        ([input, output]) =>
          finalize({
            statusCode,
            input,
            output,
            responseSizeBytes: output === undefined ? undefined : Buffer.byteLength(output)
          }),
        () => finalize({ statusCode, responseSizeBytes: partial.responseSizeBytes })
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
