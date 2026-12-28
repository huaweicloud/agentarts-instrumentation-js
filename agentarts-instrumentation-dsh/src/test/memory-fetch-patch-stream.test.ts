// fetch 补丁的流式副本读取测试（真实本地 HTTP 服务）：正文阶段失败原因不丢、调用方取消 / 超时按实际错误记录、
// 副本超时或取消后释放连接、累计读取量有上限。对应 agentarts-adapter-js PR #80 的检视意见 4 / 5。
import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import type { Server, IncomingMessage, ServerResponse } from "node:http"
import { installMemoryFetchPatch } from "../memory/fetch-patch.js"
import type { MemoryCallRecord } from "../memory/fetch-patch.js"

const nativeFetch = globalThis.fetch
const SEARCH_PATH = "/v1/core/spaces/space-1/memories/search"
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 起一个本地服务；handler 决定每个请求的响应方式 */
async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; url: string }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("no address")
  return { server, url: `http://127.0.0.1:${address.port}` }
}

async function close(server: Server) {
  server.closeAllConnections?.()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

/** 安装补丁并收集观测记录（始终采集内容） */
function setup() {
  const records: MemoryCallRecord[] = []
  const debugs: string[] = []
  globalThis.fetch = nativeFetch
  installMemoryFetchPatch({
    onStart: () => "ticket",
    onEnd: (_ticket, record) => {
      records.push(record)
    },
    captureContent: () => true,
    debug: (message) => debugs.push(message)
  })
  return { records, debugs }
}

async function untilRecords(records: MemoryCallRecord[], count: number) {
  for (let i = 0; i < 600 && records.length < count; i++) await sleep(10)
  assert.equal(records.length, count, "观测记录应恰好交付")
}

test.afterEach(() => {
  globalThis.fetch = nativeFetch
})

test("带正文的 Request 在连接中断时：fetch 拒绝原因不丢，记录为 NETWORK_ERROR", async () => {
  // 服务端收到请求后直接断开连接：fetch 以 TypeError（fetch failed）拒绝
  const { server, url } = await listen((req) => req.socket.destroy())
  try {
    const { records } = setup()
    const request = new Request(`${url}${SEARCH_PATH}`, { method: "POST", body: JSON.stringify({ query: "q" }) })
    await assert.rejects(fetch(request))
    await untilRecords(records, 1)
    assert.equal(records[0].statusCode, undefined)
    assert.equal(records[0].errorCode, "NETWORK_ERROR", "请求体副本还在异步读取，失败原因仍要保留")
    assert.ok(records[0].errorMessage?.includes("fetch failed"), `失败原因：${records[0].errorMessage}`)
  } finally {
    await close(server)
  }
})

test("响应头 200 之后正文迟迟不结束、调用方超时：按 TIMEOUT 记录，不按 2xx 判成功", async () => {
  // 服务端先回 200 与一小段正文，然后每隔一段时间发一个字节、永不结束
  const { server, url } = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.write('{"hits":[')
    const timer = setInterval(() => res.write(" "), 50)
    res.on("close", () => clearInterval(timer))
    req.on("close", () => clearInterval(timer))
  })
  try {
    const { records } = setup()
    // 与记忆插件的写法一致：超时信号直接传给 fetch，正文读取也受同一个信号约束
    const signal = AbortSignal.timeout(300)
    const response = await fetch(`${url}${SEARCH_PATH}`, { method: "POST", body: "{}", signal })
    assert.equal(response.status, 200)
    await assert.rejects(response.text(), (error: Error) => error.name === "TimeoutError")
    await untilRecords(records, 1)
    assert.equal(records[0].statusCode, 200, "状态码照常记录")
    assert.equal(records[0].errorCode, "TIMEOUT", "业务侧没有拿到完整正文：按超时记录")
    assert.equal(records[0].output, undefined)
    assert.equal(records[0].errorMessage?.startsWith("TimeoutError"), true, `失败原因：${records[0].errorMessage}`)
  } finally {
    await close(server)
  }
})

test("服务持续分块发送、调用方主动取消：探针随即取消副本，连接及时释放，记录为 ABORTED", async () => {
  let closed = false
  const { server, url } = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.write('{"hits":[')
    const timer = setInterval(() => res.write("x"), 20)
    res.on("close", () => {
      closed = true
      clearInterval(timer)
    })
  })
  try {
    const { records } = setup()
    const controller = new AbortController()
    const response = await fetch(`${url}${SEARCH_PATH}`, { method: "POST", body: "{}", signal: controller.signal })
    const reader = response.body!.getReader()
    await reader.read()
    controller.abort(new Error("caller cancelled"))
    await untilRecords(records, 1)
    assert.equal(records[0].errorCode, "ABORTED", "调用方主动取消不计入错误")
    // 调用方的取消信号触发后，探针应立即取消自己持有的副本（不必等到 5 秒读取超时）
    for (let i = 0; i < 100 && !closed; i++) await sleep(20)
    assert.equal(closed, true, "两份副本都已取消，底层连接随之关闭")
  } finally {
    await close(server)
  }
})

test("服务持续分块发送、调用方只取消自己的响应体：探针在读取超时后释放副本，连接在预算内关闭", async () => {
  let closed = false
  const { server, url } = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.write('{"hits":[')
    const timer = setInterval(() => res.write("x"), 20)
    res.on("close", () => {
      closed = true
      clearInterval(timer)
    })
  })
  try {
    const { records, debugs } = setup()
    const startedAt = Date.now()
    const response = await fetch(`${url}${SEARCH_PATH}`, { method: "POST", body: "{}" })
    // 调用方不读了，直接取消自己手里的那份响应体；tee 的两份副本都取消后连接才会关闭
    const cancelled = response.body!.cancel()
    await untilRecords(records, 1)
    const elapsed = Date.now() - startedAt
    assert.equal(records[0].statusCode, 200, "探针自身放弃读取不算业务失败")
    assert.equal(records[0].errorCode, undefined)
    assert.equal(records[0].output, undefined)
    assert.ok(debugs.some((message) => message.includes("response body was not captured (timeout)")), "诊断日志说明放弃原因")
    await cancelled
    for (let i = 0; i < 100 && !closed; i++) await sleep(20)
    assert.equal(closed, true, "探针释放副本后连接关闭，服务端不必等到响应结束")
    assert.ok(elapsed >= 4_500 && elapsed < 8_000, `读取超时按预算（约 5 秒）触发：${elapsed}ms`)
  } finally {
    await close(server)
  }
})

test("响应体超过累计读取上限：放弃采集正文（只记 Content-Length）并释放副本", async () => {
  const big = "x".repeat(2 * 1024 * 1024 + 64 * 1024)
  const { server, url } = await listen((req, res) => {
    res.writeHead(200, { "content-length": String(Buffer.byteLength(big)) })
    res.end(big)
  })
  try {
    const { records, debugs } = setup()
    const response = await fetch(`${url}${SEARCH_PATH}`, { method: "POST", body: "{}" })
    assert.equal((await response.text()).length, big.length, "调用方仍能拿到完整响应")
    await untilRecords(records, 1)
    assert.equal(records[0].errorCode, undefined)
    assert.equal(records[0].output, undefined, "超过上限的正文不缓存进内存")
    assert.equal(records[0].responseSizeBytes, Buffer.byteLength(big), "长度取 Content-Length")
    assert.ok(debugs.some((message) => message.includes("response body was not captured (overflow)")))
  } finally {
    await close(server)
  }
})

test("正常响应：副本读取完成后锁已释放，调用方读取不受影响", async () => {
  const { server, url } = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end('{"hits":[{"id":"m1"}]}')
  })
  try {
    const { records } = setup()
    const response = await fetch(`${url}${SEARCH_PATH}`, { method: "POST", body: '{"query":"q"}' })
    assert.deepEqual(await response.json(), { hits: [{ id: "m1" }] })
    await untilRecords(records, 1)
    assert.equal(records[0].input, '{"query":"q"}')
    assert.equal(records[0].output, '{"hits":[{"id":"m1"}]}')
    assert.equal(records[0].responseSizeBytes, Buffer.byteLength('{"hits":[{"id":"m1"}]}'))
  } finally {
    await close(server)
  }
})
