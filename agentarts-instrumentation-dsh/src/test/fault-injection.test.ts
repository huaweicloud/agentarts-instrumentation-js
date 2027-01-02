// 故障注入测试：导出器同步抛错、永不回调、延迟失败（模拟导出超时）、关闭超时 / 抛异常，
// 以及宿主关闭信号下的缩短预算与重试策略。
import { test } from "node:test"
import assert from "node:assert/strict"
import net from "node:net"
import {
  HOST_SHUTDOWN_FLUSH_MS,
  SHUTDOWN_TIMEOUT_MS,
  beginRootSpan,
  createBufferedTraceExport,
  exportWithRetry,
  getHealth,
  initOtel,
  isHostShutdown,
  markHostShutdown,
  resolveShutdownBudgetMs,
  shutdownOtel,
  shutdownWithTimeout
} from "../otel-reporter.js"
import { resetHealth } from "../health.js"
import { ExportResendBuffer } from "../export-resend.js"

const SUCCESS = { code: 0 }
const FAILURE = { code: 1, error: new Error("14 UNAVAILABLE: connect ETIMEDOUT") }

/** 两个通道都关闭的配置：initOtel 只重置健康计数与宿主关闭标记，不创建任何导出器 */
function resetPipeline() {
  initOtel({
    agentarts_agentops_otel_agent_apm_enable: false,
    agentarts_agentops_otel_agent_aom_enable: false
  })
  resetHealth("test")
}

test("故障注入：导出器同步抛错按一次失败处理——照常重试，耗尽后回调失败并计入健康计数", async () => {
  resetPipeline()
  let calls = 0
  const throwing = () => {
    calls += 1
    throw new Error("bad endpoint: invalid URL")
  }
  const result = await new Promise<any>((resolve) => {
    exportWithRetry(throwing, ["span"], resolve, "TEST", () => ({}), undefined, "trace", [1, 1])
  })
  assert.equal(result.code, 1, "重试耗尽后应回调失败")
  assert.equal(result.error.message, "bad endpoint: invalid URL", "保留原始错误信息")
  assert.equal(calls, 3, "同步抛错不应绕过重试")
  const trace = getHealth().channels.trace
  // 最终失败由导出包装层在回调里记账（见 createBufferedTraceExport 的用例）；这里只验证重试与错误信息
  assert.equal(trace.retries, 2)
  assert.equal(trace.exportOk, 0)
  assert.match(trace.lastError ?? "", /invalid URL/, "同步抛出的错误进入健康快照")
})

test("故障注入：导出器先同步抛错、随后成功", async () => {
  resetPipeline()
  let calls = 0
  const flaky = (_payload: unknown, callback: (result: any) => void) => {
    calls += 1
    if (calls === 1) throw new Error("channel closed")
    callback(SUCCESS)
  }
  const result = await new Promise<any>((resolve) => {
    exportWithRetry(flaky, ["span"], resolve, "TEST", () => ({}), undefined, "trace", [1])
  })
  assert.equal(result.code, 0)
  assert.equal(calls, 2)
  assert.equal(getHealth().channels.trace.retries, 1)
  assert.equal(getHealth().channels.trace.exportFail, 0, "最终成功不计失败")
})

test("故障注入：导出器永不回调——不安排重试、不回调，调用方只调用了一次导出器", async () => {
  resetPipeline()
  let calls = 0
  let callbacks = 0
  const never = () => {
    calls += 1
  }
  exportWithRetry(never, ["span"], () => (callbacks += 1), "TEST", () => ({}), undefined, "trace", [1, 1])
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(calls, 1, "没有收到结果就不会重试")
  assert.equal(callbacks, 0)
})

test("故障注入：导出器延迟报告失败（模拟导出超时）后重试成功", async () => {
  resetPipeline()
  let calls = 0
  const slow = (_payload: unknown, callback: (result: any) => void) => {
    calls += 1
    setTimeout(() => callback(calls === 1 ? FAILURE : SUCCESS), 20)
  }
  const started = Date.now()
  const result = await new Promise<any>((resolve) => {
    exportWithRetry(slow, ["span"], resolve, "TEST", () => ({}), undefined, "metrics", [5])
  })
  assert.equal(result.code, 0)
  assert.equal(calls, 2)
  assert.ok(Date.now() - started >= 40, "至少经历了一次 20ms 的慢失败与 5ms 退避")
  assert.equal(getHealth().channels.metrics.retries, 1)
})

test("故障注入：shutdownWithTimeout 对永不结束的关闭按预算超时，对抛错的关闭保留原始错误", async () => {
  const timedOut = shutdownWithTimeout(() => new Promise<void>(() => {}), 20, "TEST (never)")
  await assert.rejects(timedOut, /TEST \(never\) shutdown timed out after 20ms/)

  const rejected = shutdownWithTimeout(async () => {
    throw new Error("exporter shutdown failed")
  }, 1_000, "TEST (reject)")
  await assert.rejects(rejected, /exporter shutdown failed/)

  await shutdownWithTimeout(async () => {}, 1_000, "TEST (resolve)")
})

test("故障注入：分块导出的导出器同步抛错——回调失败且未发送的 span 进入补报缓冲", async () => {
  resetPipeline()
  const buffered: unknown[][] = []
  const resend = new ExportResendBuffer(
    (_spans, done) => done({ code: 1, error: new Error("still down") }),
    (spans) => spans.length,
    { maxSpans: 100, maxBytes: 1_000_000, maxAgeMs: 60_000, retryMinMs: 60_000, retryMaxMs: 60_000 },
    undefined
  )
  const originalPush = resend.push.bind(resend)
  resend.push = (spans) => {
    buffered.push(spans)
    return originalPush(spans)
  }
  const exportFn = createBufferedTraceExport(
    () => {
      throw new Error("invalid URL")
    },
    1024,
    resend,
    { describe: () => ({}), onSettled: () => {} },
    [1, 1]
  )
  const spans = [{ name: "a" }, { name: "b" }] as any[]
  const result = await new Promise<any>((resolve) => exportFn(spans, resolve))
  assert.equal(result.code, 1)
  // 1024 字节的批预算放不下两个 span（每个有 512 字节固定开销）：分成两块，各自失败后都进入缓冲
  assert.equal(buffered.length, 2, "每个失败的分块各进入缓冲一次")
  assert.equal(buffered.reduce((sum, chunk) => sum + chunk.length, 0), 2, "两个 span 都被缓冲，没有丢失")
  resend.close("test")
})

test("宿主关闭预算：收到宿主关闭信号后预算从 35s 缩短到宿主 5s 上限以内", () => {
  resetPipeline()
  assert.equal(isHostShutdown(), false)
  assert.equal(resolveShutdownBudgetMs(), SHUTDOWN_TIMEOUT_MS, "普通卸载使用完整预算")
  markHostShutdown()
  assert.equal(isHostShutdown(), true)
  assert.equal(resolveShutdownBudgetMs(), HOST_SHUTDOWN_FLUSH_MS)
  assert.ok(HOST_SHUTDOWN_FLUSH_MS < 5_000, "必须小于 DSH 强制退出进程的 5 秒上限")
  markHostShutdown()
  assert.equal(resolveShutdownBudgetMs(), HOST_SHUTDOWN_FLUSH_MS, "重复标记无副作用")
})

test("宿主关闭预算：信号之后的导出重试最多 2 次、退避缩短，整体远快于普通策略", async () => {
  resetPipeline()
  markHostShutdown()
  let calls = 0
  const started = Date.now()
  const result = await new Promise<any>((resolve) => {
    exportWithRetry(
      (_payload, callback) => {
        calls += 1
        callback(FAILURE)
      },
      ["span"],
      resolve,
      "TEST",
      () => ({}),
      undefined,
      "trace"
    )
  })
  const elapsed = Date.now() - started
  assert.equal(result.code, 1)
  assert.equal(calls, 2, "宿主关闭路径上最多 2 次尝试")
  assert.ok(elapsed < 2_000, `退避应缩短到 500ms，实际耗时 ${elapsed}ms`)
  assert.ok(elapsed >= 400)
})

/**
 * 黑洞端点：接受 TCP 连接但永不应答。导出请求会一直挂到单次导出超时（30s），
 * 用来验证关闭流程只会等待预算那么久。
 */
function blackHoleServer() {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.on("error", () => {})
  })
  return {
    listen: () =>
      new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port))),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      })
  }
}

test("宿主关闭预算：黑洞端点下关闭流程只等待缩短后的预算，不会等满 35 秒", async () => {
  const server = blackHoleServer()
  const port = await server.listen()
  try {
    initOtel({
      agentarts_agentops_otel_agent_apm_enable: true,
      agentarts_agentops_otel_agent_aom_enable: false,
      agentarts_agentops_apm_token: "black-hole-token",
      agentarts_agentops_apm_exporter_endpoint: `http://127.0.0.1:${port}`,
      agent_resource_id: "r"
    })
    markHostShutdown()
    const root = beginRootSpan(Date.now(), undefined, "agent")
    root?.span.end()
    // 等待导出开始（span 进入队列后会立刻触发一次导出）
    await new Promise((resolve) => setTimeout(resolve, 300))
    const started = Date.now()
    await shutdownOtel()
    const elapsed = Date.now() - started
    assert.ok(elapsed >= HOST_SHUTDOWN_FLUSH_MS - 200, `应等待满预算，实际 ${elapsed}ms`)
    assert.ok(elapsed < HOST_SHUTDOWN_FLUSH_MS + 2_500, `不应等满普通预算 35s，实际 ${elapsed}ms`)
    assert.equal(getHealth().channels.trace.exported, 0, "黑洞端点下没有 span 被成功导出")
  } finally {
    await server.close()
  }
})
