// 端到端冒烟的子进程：在隔离的 HOME 下加载真实的构建产物 dist/plugin.mjs，
// 用一个最小的仿 DSH 宿主上下文驱动插件完成一轮对话（LLM 流式调用 + 工具调用），
// 然后触发插件卸载（最终 flush）。上报端点由父进程通过环境变量指向本地的 OTLP gRPC 接收端。
//
// 用法：由 scripts/e2e-smoke.mjs 启动，不单独运行。退出码 0 表示流程完整走完。
import path from "node:path"
import { pathToFileURL } from "node:url"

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

// ── 模拟一轮对话：turn → step → LLM 流式调用 → 工具调用 → 结束 ─────────────
const session = { id: "e2e-session", header: { cwd: "/tmp/e2e" } }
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

// ── 卸载插件：解除监听、收尾 span、最终 flush 并关闭上报管线 ────────────────
if (!disposer) throw new Error("[e2e-harness] the plugin did not register an effect disposer")
await sleep(50)
await disposer()

const leftover = [...listeners.values()].reduce((sum, list) => sum + list.length, 0)
// 卸载后同进程登记项必须清除：否则同进程再次启用插件时会误报「已有另一实例在上报」
const probeRegistryCleared = globalThis.__agentartsDshProbeStop__ === undefined
console.log(
  JSON.stringify({
    ok: true,
    llmChunks: chunks,
    leftoverListeners: leftover,
    probeRegistryCleared,
    warnings: warnings.length
  })
)
process.exit(leftover === 0 ? 0 : 4)
