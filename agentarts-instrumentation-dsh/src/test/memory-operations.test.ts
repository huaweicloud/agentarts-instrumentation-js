// memory 数据面请求识别测试：REST 路径 → operation 映射逐行、非 memory URL 不识别、兜底与错误分类。
import { test } from "node:test"
import assert from "node:assert/strict"
import { identifyMemoryRequest, memoryErrorCode, mayBeMemoryUrl } from "../memory/operations.js"

const BASE = "https://memory.example.com"

test("映射表逐行：已知 REST 操作映射为与 Python 记忆探针一致的 span 名与记忆类型", () => {
  const rows: Array<[string, string, string, string, "short_term" | "long_term", string | undefined]> = [
    ["POST", "/v1/core/spaces/space-1/memories/search", "memory.search_memories", "search_memories", "long_term", undefined],
    ["DELETE", "/v1/core/spaces/space-1/memories/mem-9", "memory.delete_memory", "delete_memory", "long_term", undefined],
    ["POST", "/v1/core/spaces/space-1/sessions", "memory.create_memory_session", "create_memory_session", "short_term", undefined],
    ["GET", "/v1/core/spaces/space-1/sessions", "memory.list_sessions", "list_sessions", "short_term", undefined],
    ["POST", "/v1/core/spaces/space-1/sessions/sess-7/messages", "memory.add_messages", "add_messages", "short_term", "sess-7"],
    ["GET", "/v1/core/spaces/space-1/sessions/sess-7/messages", "memory.list_messages", "list_messages", "short_term", "sess-7"]
  ]
  for (const [method, path, spanName, operation, memoryType, sessionId] of rows) {
    const info = identifyMemoryRequest(method, `${BASE}${path}`)
    assert.ok(info, `${method} ${path} 应被识别为 memory 调用`)
    assert.equal(info.spanName, spanName)
    assert.equal(info.operation, operation)
    assert.equal(info.memoryType, memoryType)
    assert.equal(info.method, method)
    assert.equal(info.spaceId, "space-1", "space id 从 URL 路径提取")
    assert.equal(info.memorySessionId, sessionId, "memory 会话 id 只在会话级端点上出现")
    assert.equal(info.endpoint, `${BASE}${path}`, "endpoint 为实际 URL")
  }
})

test("映射表：方法小写不敏感；已知路径上的其他方法与未知路径走 memory.http 兜底", () => {
  const lower = identifyMemoryRequest("post", `${BASE}/v1/core/spaces/s/memories/search`)
  assert.equal(lower?.spanName, "memory.search_memories")
  assert.equal(lower?.method, "POST")

  const put = identifyMemoryRequest("PUT", `${BASE}/v1/core/spaces/s/sessions/sess-7/messages`)
  assert.equal(put?.spanName, "memory.http", "PUT 不是已知操作，走兜底")
  assert.equal(put?.operation, "PUT /v1/core/spaces/s/sessions/sess-7/messages", "兜底的 operation 为 <METHOD> <path>")
  assert.equal(put?.memoryType, "short_term", "兜底时按路径推断记忆类型")
  assert.equal(put?.memorySessionId, "sess-7")

  const getSearch = identifyMemoryRequest("GET", `${BASE}/v1/core/spaces/s/memories/search`)
  assert.equal(getSearch?.spanName, "memory.http", "GET memories/search 不属于已知操作")
  assert.equal(getSearch?.memoryType, "long_term")

  const unknown = identifyMemoryRequest("POST", `${BASE}/v1/core/spaces/s/health`)
  assert.equal(unknown?.spanName, "memory.http")
  assert.equal(unknown?.memoryType, undefined, "推断不出记忆类型时不写")
  assert.equal(identifyMemoryRequest("DELETE", `${BASE}/v1/core/spaces/s/memories/search`)?.spanName, "memory.http")
})

test("endpoint：去掉查询串与片段（查询串可能携带凭据），保留 origin 与路径", () => {
  const info = identifyMemoryRequest("POST", `${BASE}/v1/core/spaces/s/sessions/sess-7/messages?api_key=secret&limit=50#frag`)
  assert.equal(info?.endpoint, `${BASE}/v1/core/spaces/s/sessions/sess-7/messages`)
})

test("URL 解析：支持 URL 对象与 Request 对象、尾部斜杠、百分号编码的 ID", () => {
  const fromUrl = identifyMemoryRequest("POST", new URL(`${BASE}/v1/core/spaces/space%2F1/sessions/`))
  assert.equal(fromUrl?.spanName, "memory.create_memory_session")
  assert.equal(fromUrl?.spaceId, "space/1", "路径段按百分号解码")

  const request = { url: `${BASE}/v1/core/spaces/s/memories/search`, method: "POST" }
  assert.equal(identifyMemoryRequest(undefined, request)?.spanName, "memory.search_memories")

  // 数据面端点带部署前缀时（AGENTARTS_MEMORY_DATA_ENDPOINT 不以 /v1/core/spaces/ 开头），按路径中段识别
  const prefixed = identifyMemoryRequest("POST", "https://gateway.example.com/agentarts/v1/core/spaces/space-1/memories/search")
  assert.equal(prefixed?.spanName, "memory.search_memories", "路径前缀不影响识别")
  assert.equal(prefixed?.spaceId, "space-1")
  assert.equal(prefixed?.endpoint, "https://gateway.example.com/agentarts/v1/core/spaces/space-1/memories/search")
})

test("非 memory 请求不识别：路径不在 /v1/core/spaces/ 下、相对路径或畸形 URL", () => {
  for (const url of [
    "https://api.example.com/v1/chat/completions",
    "https://memory.example.com/v1/core/spaces",
    "https://memory.example.com/v1/core/spaces/",
    "https://memory.example.com/health",
    "/v1/core/spaces/s/sessions",
    "not a url",
    ""
  ]) {
    assert.equal(identifyMemoryRequest("POST", url), undefined, `${url} 不应被识别`)
  }
  // 快速判定只是廉价的前置过滤：通过它的请求还要经过 URL 解析与路径段检查
  assert.equal(mayBeMemoryUrl("/v1/core/spaces/s/sessions"), true, "相对路径能通过快速判定")
  assert.equal(mayBeMemoryUrl("https://memory.example.com/v1/core/spaces"), false, "缺少结尾斜杠的前缀通不过快速判定")
  assert.equal(mayBeMemoryUrl("https://memory.example.com/v1/chat/completions"), false)
  assert.equal(identifyMemoryRequest("POST", 42), undefined, "非字符串 / 非 URL 输入")
})

test("错误分类：超时 / 取消 / 网络错误 / HTTP 状态码", () => {
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })
  const aborted = Object.assign(new Error("This operation was aborted"), { name: "AbortError" })
  const connectTimeout = new TypeError("fetch failed", { cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }) })
  const refused = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) })

  assert.equal(memoryErrorCode(timeout), "TIMEOUT")
  assert.equal(memoryErrorCode(connectTimeout), "TIMEOUT", "undici 的连接超时同样归为超时")
  assert.equal(memoryErrorCode(aborted), "ABORTED", "调用方主动取消")
  assert.equal(memoryErrorCode(refused), "NETWORK_ERROR")
  assert.equal(memoryErrorCode(new Error("boom")), "NETWORK_ERROR")
  assert.equal(memoryErrorCode(undefined, 200), undefined, "2xx 不算失败")
  assert.equal(memoryErrorCode(undefined, 204), undefined)
  assert.equal(memoryErrorCode(undefined, 404), "HTTP_404")
  assert.equal(memoryErrorCode(undefined, 503), "HTTP_503")
  assert.equal(memoryErrorCode(undefined, 302), "HTTP_302", "非 2xx 的重定向同样按状态码记录")
  assert.equal(memoryErrorCode(undefined, undefined), undefined, "没有状态码也没有错误：不算失败")
  assert.equal(memoryErrorCode(timeout, 200), "TIMEOUT", "响应头已到 2xx、但正文阶段调用方超时：按实际错误归类，不按 2xx 判成功")
  assert.equal(memoryErrorCode(aborted, 200), "ABORTED", "正文阶段调用方主动取消：归 ABORTED（不计入错误）")
  assert.equal(memoryErrorCode(refused, 200), "NETWORK_ERROR", "响应头已到但响应流中断：归网络错误")
  assert.equal(memoryErrorCode(timeout, 503), "HTTP_503", "非 2xx 时仍以状态码为准")
  assert.equal(memoryErrorCode(undefined, NaN), "HTTP_ERROR")

  // 请求被取消时以 AbortSignal 为准（调用方可以自定义 abort 的 reason）
  assert.equal(memoryErrorCode(new TypeError("fetch failed"), undefined, AbortSignal.abort(new Error("caller cancelled"))), "ABORTED")
  const timedOut = new AbortController()
  timedOut.abort(Object.assign(new Error("aborted due to timeout"), { name: "TimeoutError" }))
  assert.equal(memoryErrorCode(new TypeError("fetch failed"), undefined, timedOut.signal), "TIMEOUT", "AbortSignal.timeout 触发后的形态")
  const notAborted = new AbortController().signal
  assert.equal(memoryErrorCode(aborted, undefined, notAborted), "ABORTED", "信号未触发时按错误形态判断")
  assert.equal(memoryErrorCode(undefined, undefined, AbortSignal.abort()), "ABORTED", "信号已取消即按取消归类，即使运行时没有给出错误对象")
  assert.equal(memoryErrorCode(undefined, 200, AbortSignal.abort()), undefined, "请求成功拿到 2xx 时以状态码为准，信号状态不参与")
})
