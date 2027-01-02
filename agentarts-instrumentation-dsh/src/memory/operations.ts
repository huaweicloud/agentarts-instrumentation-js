// 记忆数据面（AgentArts memory）REST 调用的识别与 operation 映射。
//
// 记忆插件（dsh-agentarts-memory）自带 MemoryGateway，用裸 fetch（Bearer 鉴权）调用数据面的
// REST 端点；宿主事件目录里没有任何 memory 事件，因此探针在进程内按 URL 模式识别这些调用。
// 识别规则只看请求行（方法 + URL 路径），不读取鉴权头，也不需要任何数据面配置。
//
// 数据面的 REST 端点都在 /v1/core/spaces/ 下：
//   POST   /v1/core/spaces/{space}/memories/search              语义检索（长期记忆）
//   DELETE /v1/core/spaces/{space}/memories/{memory}            删除长期记忆
//   POST   /v1/core/spaces/{space}/sessions                     建立记忆会话
//   GET    /v1/core/spaces/{space}/sessions                     列出记忆会话
//   POST   /v1/core/spaces/{space}/sessions/{session}/messages  写入会话消息
//   GET    /v1/core/spaces/{space}/sessions/{session}/messages  读取会话消息
// 其余落在 /v1/core/spaces/ 下的请求走 memory.http 兜底。

/** 记忆类型：short_term（会话消息）/ long_term（长期记忆） */
export type MemoryType = "short_term" | "long_term"

/** 一次 memory 数据面请求的静态信息（方法与 URL 可确定的部分） */
export interface MemoryRequestInfo {
  /** HTTP 方法（大写） */
  method: string
  /** span 名，如 memory.search_memories */
  spanName: string
  /** gen_ai.memory.operation：与 Python 记忆探针一致的 operation 名；兜底时为 "<METHOD> <path>" */
  operation: string
  /** gen_ai.memory.type */
  memoryType?: MemoryType
  /** gen_ai.memory.endpoint：实际请求的 URL（去掉查询串与片段） */
  endpoint: string
  /** gen_ai.memory.space.id：URL 路径里的 space ID */
  spaceId?: string
  /** gen_ai.memory.session.id：URL 路径里的 memory 会话 ID */
  memorySessionId?: string
}

/** 数据面 REST 路径的固定前缀：只有落在这个前缀下的请求才会被观测 */
export const MEMORY_PATH_PREFIX = "/v1/core/spaces/"

/** 路径前缀的快速判定：不做 URL 解析，先排除绝大多数无关请求 */
export function mayBeMemoryUrl(rawUrl: string): boolean {
  return rawUrl.includes(MEMORY_PATH_PREFIX)
}

/** 路径段解码：space / session / memory 的 ID 在 URL 里可能是百分号编码的 */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** 已知的 REST 操作（方法 + 路径段 → span 名与记忆类型） */
function knownOperation(
  method: string,
  rest: string[]
): { spanName: string; operation: string; memoryType: MemoryType } | undefined {
  if (method === "POST" && rest.length === 2 && rest[0] === "memories" && rest[1] === "search") {
    return { spanName: "memory.search_memories", operation: "search_memories", memoryType: "long_term" }
  }
  if (method === "DELETE" && rest.length === 2 && rest[0] === "memories" && rest[1] !== "search") {
    return { spanName: "memory.delete_memory", operation: "delete_memory", memoryType: "long_term" }
  }
  if (rest.length === 1 && rest[0] === "sessions") {
    if (method === "POST") {
      return { spanName: "memory.create_memory_session", operation: "create_memory_session", memoryType: "short_term" }
    }
    if (method === "GET") {
      return { spanName: "memory.list_sessions", operation: "list_sessions", memoryType: "short_term" }
    }
  }
  if (rest.length === 3 && rest[0] === "sessions" && rest[2] === "messages") {
    if (method === "POST") {
      return { spanName: "memory.add_messages", operation: "add_messages", memoryType: "short_term" }
    }
    if (method === "GET") {
      return { spanName: "memory.list_messages", operation: "list_messages", memoryType: "short_term" }
    }
  }
  return undefined
}

/** 兜底操作的记忆类型：按路径推断（会话消息为短期记忆，memories 为长期记忆），推断不出则不写 */
function fallbackMemoryType(rest: string[]): MemoryType | undefined {
  if (rest[0] === "sessions") return "short_term"
  if (rest[0] === "memories") return "long_term"
  return undefined
}

/**
 * 识别一次 memory 数据面请求。
 *
 * 只有路径落在 /v1/core/spaces/ 下的请求才算 memory 调用，其余返回 undefined（调用方原样透传）。
 * 无法解析的 URL（相对路径等）同样返回 undefined：数据面端点总是绝对地址。
 */
export function identifyMemoryRequest(method: unknown, url: unknown): MemoryRequestInfo | undefined {
  // URL 的三种形态：字符串 / URL 对象 / Request 对象（取其 url 属性）
  const rawUrl =
    typeof url === "string"
      ? url
      : url instanceof URL
        ? url.href
        : url !== null && typeof url === "object" && typeof (url as { url?: unknown }).url === "string"
          ? (url as { url: string }).url
          : undefined
  if (rawUrl === undefined || !mayBeMemoryUrl(rawUrl)) return undefined
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return undefined
  }
  // 去掉尾部斜杠后按 "/" 切分，在路径里定位 v1/core/spaces 段：数据面端点可能带部署前缀
  //（如 https://host/memory/v1/core/spaces/{space}/...），与快速判定「URL 含 /v1/core/spaces/」保持一致
  const segments = parsed.pathname.replace(/\/+$/, "").split("/")
  let base = -1
  for (let i = 0; i + 3 < segments.length; i++) {
    if (segments[i] === "v1" && segments[i + 1] === "core" && segments[i + 2] === "spaces" && segments[i + 3] !== "") {
      base = i
      break
    }
  }
  if (base < 0) return undefined
  // 方法缺省时取 Request 对象自带的 method，再退回 GET
  const rawMethod =
    typeof method === "string" && method !== ""
      ? method
      : typeof (url as { method?: unknown } | null)?.method === "string"
        ? ((url as { method: string }).method)
        : "GET"
  const httpMethod = rawMethod.toUpperCase()
  const spaceId = decodeSegment(segments[base + 3])
  const rest = segments.slice(base + 4).map(decodeSegment)
  const known = knownOperation(httpMethod, rest)
  // 查询串可能携带凭据（?api_key=...），endpoint 只保留 origin + 路径
  const endpoint = `${parsed.origin}${parsed.pathname}`
  if (known) {
    return {
      method: httpMethod,
      spanName: known.spanName,
      operation: known.operation,
      memoryType: known.memoryType,
      endpoint,
      spaceId,
      memorySessionId: rest[0] === "sessions" && rest.length >= 2 ? rest[1] : undefined
    }
  }
  return {
    method: httpMethod,
    spanName: "memory.http",
    operation: `${httpMethod} ${parsed.pathname}`,
    memoryType: fallbackMemoryType(rest),
    endpoint,
    spaceId,
    memorySessionId: rest[0] === "sessions" && rest.length >= 2 ? rest[1] : undefined
  }
}

/** 失败分类码（写入 gen_ai.memory.error.type）：超时 / 用户取消 / 网络错误 / HTTP 状态码 */
export type MemoryErrorCode = "TIMEOUT" | "ABORTED" | "NETWORK_ERROR" | `HTTP_${number}` | "HTTP_ERROR"

/**
 * 把 fetch 的失败归入分类码。
 *
 * - 响应头已到（2xx）但正文阶段失败（调用方取消了请求、响应流中断）：fetch 补丁会同时给出状态码与
 *   error，业务侧同样没有拿到完整正文，按失败归类（见下两条），不按 2xx 判成功
 * - HTTP 非 2xx 状态 → HTTP_<status>
 * - 请求被 AbortSignal 取消时以信号为准：AbortSignal.timeout()（reason 为 TimeoutError）→ TIMEOUT；
 *   其余取消（含调用方自定义 reason）→ ABORTED（不计入错误，与 LLM 一致）
 * - 没有信号时按错误形态判断：TimeoutError → TIMEOUT；AbortError → ABORTED
 * - 其余拒绝（连接失败、DNS 解析失败、TLS 错误、响应流中断等）→ NETWORK_ERROR
 */
export function memoryErrorCode(
  error: unknown,
  statusCode?: number,
  signal?: { aborted?: boolean; reason?: unknown } | null
): MemoryErrorCode | undefined {
  if (statusCode !== undefined) {
    const bodyPhaseFailure = error !== undefined && error !== null && statusCode >= 200 && statusCode < 300
    if (!bodyPhaseFailure) {
      if (statusCode >= 200 && statusCode < 300) return undefined
      return Number.isInteger(statusCode) ? `HTTP_${statusCode}` : "HTTP_ERROR"
    }
  }
  if (signal?.aborted === true) {
    return (signal.reason as { name?: unknown } | null | undefined)?.name === "TimeoutError" ? "TIMEOUT" : "ABORTED"
  }
  if (error === undefined || error === null) return undefined
  const name = (error as { name?: unknown }).name
  const causeCode = (error as { cause?: { code?: unknown } })?.cause?.code
  // Node 的 fetch 在 signal 超时与主动取消时分别抛出 TimeoutError / AbortError（DOMException）；
  // undici 的连接超时（UND_ERR_CONNECT_TIMEOUT）同样归为超时
  if (name === "TimeoutError" || causeCode === "UND_ERR_CONNECT_TIMEOUT") return "TIMEOUT"
  if (name === "AbortError" || causeCode === "ABORT_ERR") return "ABORTED"
  return "NETWORK_ERROR"
}
