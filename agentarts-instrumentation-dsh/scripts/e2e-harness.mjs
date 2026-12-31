// 端到端冒烟的子进程：在隔离的 HOME 下加载真实的构建产物 dist/plugin.mjs，
// 用一个最小的仿 DSH 宿主上下文驱动插件完成一轮对话（LLM 流式调用 + 工具调用），
// 期间向本地的「记忆数据面」发起三次 memory 调用（工具执行中 / 步骤内 / 会话销毁后），
// 然后触发插件卸载（最终 flush）。上报端点由父进程通过环境变量指向本地的 OTLP gRPC 接收端。
//
// 用法：由 scripts/e2e-smoke.mjs 启动，不单独运行。退出码 0 表示流程完整走完。
import http from "node:http"
import path from "node:path"
import { pathToFileURL } from "node:url"

/** 加载插件之前的原始 fetch：卸载后必须还原成它 */
const originalFetch = globalThis.fetch
const bundlePath = pathToFileURL(path.resolve("dist/plugin.mjs")).href
const mod = await import(bundlePath)
const PluginClass = mod.default
if (typeof PluginClass !== "function") {
  console.error("[e2e-harness] dist/plugin.mjs does not default-export a plugin class")
  process.exit(2)
}

// ── 最小的仿 DSH 宿主上下文 ────────────────────────────────────────────────
const listeners = new Map()
const warnings = []
let disposer = null
const ctx = {
  logger: {
    info: (message) => console.log(`[dsh-logger:info] ${message}`),
    warn: (message) => {
      warnings.push(String(message))
      console.log(`[dsh-logger:warn] ${message}`)
    },
    debug: () => {}
  },
  sessions: { list: () => [] },
  on(type, handler) {
    if (!listeners.has(type)) listeners.set(type, [])
    listeners.get(type).push(handler)
    return () => {
      const list = listeners.get(type)
      const index = list ? list.indexOf(handler) : -1
      if (index >= 0) list.splice(index, 1)
    }
  },
  effect(factory, label) {
    if (disposer) throw new Error(`[e2e-harness] the plugin registered a second effect: ${label}`)
    disposer = factory()
  }
}

const emit = (type, ...args) => {
  for (const handler of listeners.get(type) ?? []) handler(...args)
}

const plugin = new PluginClass(ctx, { enabled: true })
if (!plugin.coordinator) {
  // 插件保持惰性：说明配置没有生效（环境变量缺失或插件初始化失败）
  console.error("[e2e-harness] plugin stayed idle; reporting was not initialized")
  console.error(warnings.join("\n"))
  process.exit(3)
}

// ── 本地「记忆数据面」：仿记忆插件调用的 AgentArts memory REST 端点 ─────────────
const memoryServer = http.createServer((req, res) => {
  let body = ""
  req.on("data", (chunk) => (body += chunk))
  req.on("end", () => {
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify({ ok: true, method: req.method, path: req.url, received: body.length }))
  })
})
await new Promise((resolve) => memoryServer.listen(0, "127.0.0.1", resolve))
const memoryBase = `http://127.0.0.1:${memoryServer.address().port}/v1/core/spaces/space-e2e`
const memoryStatus = {}
const memoryHeaders = { authorization: "Bearer e2e-memory-key", "content-type": "application/json" }
/** 发起一次 memory 调用（仿记忆插件的 MemoryGateway：裸 fetch + Bearer 鉴权） */
const memoryCall = async (label, urlPath, init) => {
  const response = await fetch(`${memoryBase}${urlPath}`, {
    ...init,
    headers: memoryHeaders
  })
  memoryStatus[label] = response.status
  await response.text()
}
/** 以 fetch(Request) 写法发起一次 memory 调用：请求体在 Request 对象上，不在 init 里 */
const memoryCallViaRequest = async (label, urlPath, init) => {
  const response = await fetch(new Request(`${memoryBase}${urlPath}`, { ...init, headers: memoryHeaders }))
  memoryStatus[label] = response.status
  await response.text()
}

// ── 模拟一轮对话：turn → step → LLM 流式调用 → 工具调用 → 结束 ─────────────
// 会话 ID 默认 e2e-session；e2e-live.mjs 通过 E2E_LIVE_SESSION_ID 传入带时间戳的唯一值，便于在平台上精确定位这次调用
const session = { id: process.env.E2E_LIVE_SESSION_ID || "e2e-session", header: { cwd: "/tmp/e2e" } }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const now = () => Date.now()

emit("session/created", session)
emit("session/event", session, { type: "turn/start", time: now(), data: { turn: 1 } })
emit("session/event", session, {
  type: "user/message",
  time: now(),
  data: { source: { kind: "user" }, role: "user", content: [{ type: "text", text: "list the files" }] }
})
emit("session/event", session, { type: "step/start", time: now(), data: { turn: 1, step: 1 } })
// recall：步骤开始后、LLM 调用前读取会话消息（挂在 react step 之下）
await memoryCall("recall", "/sessions/sess-e2e/messages", { method: "GET" })

const llmHandlers = listeners.get("llm/stream") ?? []
if (llmHandlers.length !== 1) throw new Error(`[e2e-harness] expected one llm/stream handler, got ${llmHandlers.length}`)
const controller = new AbortController()
async function* fakeStream() {
  await sleep(20)
  yield { type: "text-delta", text: "I will " }
  await sleep(10)
  yield { type: "text-delta", text: "list the files." }
  yield {
    type: "tool-call",
    id: "c1",
    name: "e2e-tool",
    arguments: JSON.stringify({ path: "." })
  }
  yield { type: "block-end", block: { type: "text", text: "I will list the files." } }
  yield { type: "usage", usage: { inputTokens: 12, outputTokens: 7, cacheReadTokens: 3 } }
  yield { type: "finish", reason: { kind: "tool-calls" } }
}
const stream = llmHandlers[0](
  {
    sessionId: session.id,
    provider: "e2e-provider",
    model: "e2e-model",
    system: "You are an end-to-end test.",
    tools: [{ name: "e2e-tool", description: "E2E tool", parameters: { type: "object" } }],
    signal: controller.signal
  },
  () => fakeStream()
)
let chunks = 0
for await (const _chunk of stream) chunks++

emit("session/event", session, {
  type: "tool/call",
  time: now(),
  data: { turn: 1, step: 1, name: "e2e-tool", callId: "c1", arguments: JSON.stringify({ path: "." }) }
})
// 记忆工具执行过程中发起语义检索（挂在 execute_tool 之下）
await memoryCall("search", "/memories/search", { method: "POST", body: JSON.stringify({ query: "files", top_k: 3 }) })
await sleep(15)
emit("session/event", session, {
  type: "tool/result",
  time: now(),
  data: {
    turn: 1,
    step: 1,
    message: {
      source: { kind: "tool", callId: "c1" },
      content: [{ type: "tool-result", toolCallId: "c1", content: [{ type: "text", text: "a.txt\nb.txt" }] }]
    }
  }
})
emit("session/event", session, { type: "step/end", time: now(), data: { turn: 1, step: 1 } })
emit("session/event", session, { type: "turn/end", time: now(), data: { turn: 1, reason: { kind: "stop" } } })
// capture：会话销毁后才推送会话消息（此时 turn 级根 span 已结束 → 独立根 span）；
// 用 fetch(Request) 写法发出，验证探针能从 Request 的副本读到请求体
emit("session/disposed", session)
await memoryCallViaRequest("capture", "/sessions/sess-e2e/messages", { method: "POST", body: JSON.stringify({ messages: [] }) })
await sleep(50)

// ── 卸载插件：解除监听、收尾 span、最终 flush 并关闭上报管线 ────────────────
if (!disposer) throw new Error("[e2e-harness] the plugin did not register an effect disposer")
await sleep(50)
await disposer()
memoryServer.close()

const leftover = [...listeners.values()].reduce((sum, list) => sum + list.length, 0)
// 卸载后同进程登记项必须清除：否则同进程再次启用插件时会误报「已有另一实例在上报」
const probeRegistryCleared = globalThis.__agentartsDshProbeStop__ === undefined
// 卸载后 globalThis.fetch 必须还原为加载插件之前的函数
const fetchRestored = globalThis.fetch === originalFetch
console.log(
  JSON.stringify({
    ok: true,
    llmChunks: chunks,
    leftoverListeners: leftover,
    probeRegistryCleared,
    fetchRestored,
    memoryStatus,
    warnings: warnings.length
  })
)
process.exit(leftover === 0 && fetchRestored ? 0 : 4)
