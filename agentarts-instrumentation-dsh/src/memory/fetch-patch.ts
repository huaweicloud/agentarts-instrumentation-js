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
//   开启时请求体取自字符串 body，响应体必须先 clone 再读，读取有超时，失败只记状态码与长度。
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
  /** 请求体原文：仅内容采集开启且 body 为字符串 / 字节时 */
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

/** 请求体：只读字符串与字节，不碰流（消费请求体会破坏业务请求） */
function readRequestBody(init: any | undefined): string | undefined {
  const body = init?.body
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8")
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body)).toString("utf8")
  return undefined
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
 * 读取响应体的副本：先 clone 再读，调用方手里的响应对象不受影响。
 * 读取失败或超时返回 undefined（此时只记录状态码与长度）；clone 本身失败时不读。
 * 超时后取消这份副本：调用方稍后才读响应时，被放弃的副本不必把整段响应体缓存在内存里。
 */
function readResponseBody(response: any): Promise<string | undefined> {
  let clone: any
  try {
    clone = response.clone()
  } catch {
    return Promise.resolve(undefined)
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        void clone.body?.cancel?.()?.catch?.(() => {})
      } catch {
        // 取消失败不影响任何一方
      }
      resolve(undefined)
    }, MEMORY_BODY_READ_TIMEOUT_MS)
    // 定时器不能拖住 DSH 进程退出
    timer.unref?.()
    clone
      .text()
      .then(
        (text: unknown) => {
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
  /** 请求结束前就能确定的记录字段 */
  const partial: Pick<MemoryCallRecord, "input" | "responseSizeBytes"> = {}
  try {
    ticket = observer.onStart?.(info)
    capture = observer.captureContent?.() === true
    if (capture) partial.input = readRequestBody(init)
  } catch {
    // 观测失败不影响业务请求
  }
  let endMs = startMs
  let finalized = false
  /** 交付观测记录；整个构造与回调都在 try/catch 内，任何异常都不会传回业务请求 */
  const finalize = (outcome: { statusCode?: number; error?: unknown; output?: string; responseSizeBytes?: number }) => {
    if (finalized) return
    finalized = true
    try {
      const record: MemoryCallRecord = {
        ...info,
        startMs,
        endMs,
        input: partial.input,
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
      if (response === undefined || !capture) {
        finalize({ statusCode, error, responseSizeBytes: partial.responseSizeBytes })
        return
      }
      // 内容采集开启：异步读响应体副本，读完（或超时）再交付观测记录；不阻塞调用方拿到响应
      void readResponseBody(response).then(
        (text) =>
          finalize({
            statusCode,
            output: text === undefined ? undefined : text,
            responseSizeBytes: text === undefined ? undefined : Buffer.byteLength(text)
          }),
        () => finalize({ statusCode, responseSizeBytes: partial.responseSizeBytes })
      )
    } catch {
      finalize({ statusCode, error, responseSizeBytes: partial.responseSizeBytes })
    }
  }
  let promise: Promise<any>
  try {
    promise = original.call(self, input, init)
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
