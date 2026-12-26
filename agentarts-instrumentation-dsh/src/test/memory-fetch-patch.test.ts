// globalThis.fetch 补丁测试：非 memory 请求零影响透传、memory 请求的观测记录（状态码 / 错误 / 内容采集）、
// 观测异常不影响业务请求、dispose 后 fetch 还原、遗留补丁不重复观测。
import { test } from "node:test"
import assert from "node:assert/strict"
import { installMemoryFetchPatch } from "../memory/fetch-patch.js"
import type { MemoryCallRecord, MemoryFetchPatchHandle } from "../memory/fetch-patch.js"

const nativeFetch = globalThis.fetch
const SEARCH_URL = "https://memory.example.com/v1/core/spaces/space-1/memories/search"
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 等待观测记录交付（响应体副本是异步读取的） */
async function untilRecords(records: MemoryCallRecord[], count: number) {
  for (let i = 0; i < 100 && records.length < count; i++) await sleep(10)
  assert.equal(records.length, count, "观测记录应恰好交付")
}

/** 只暴露补丁需要的字段的假响应：clone / text 可观测是否被读取 */
function fakeResponse(status: number, body = '{"hits":[]}', headers: Record<string, string> = {}) {
  const calls = { clone: 0, text: 0 }
  const response: any = {
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    clone() {
      calls.clone++
      return { text: async () => (calls.text++, body) }
    }
  }
  return { response, calls }
}

/** 安装补丁并收集观测记录；fetchImpl 为业务侧的原始 fetch */
function setup(fetchImpl: any, captureContent = () => true) {
  const records: MemoryCallRecord[] = []
  const starts: string[] = []
  globalThis.fetch = fetchImpl
  const handle = installMemoryFetchPatch<string>({
    onStart: (info) => {
      starts.push(info.spanName)
      return "ticket-1"
    },
    onEnd: (ticket, record) => {
      assert.equal(ticket, "ticket-1", "结束时回传开始时的挂靠票据")
      records.push(record)
    },
    captureContent
  })
  return { records, starts, handle }
}

test.afterEach(() => {
  globalThis.fetch = nativeFetch
})

test("非 memory 请求零影响：同一个 Promise、this 与参数不变、不触发观测", async () => {
  const seen: { self: unknown; args: unknown[] }[] = []
  const response = { ok: true }
  const original = function (this: unknown, ...args: unknown[]) {
    seen.push({ self: this, args })
    return Promise.resolve(response)
  }
  globalThis.fetch = original as any
  let observed = 0
  installMemoryFetchPatch({ onEnd: () => observed++ })
  const self = { marker: "caller" }
  const init = { method: "POST", body: "hello" }
  const promise = (globalThis.fetch as any).call(self, "https://api.example.com/v1/chat/completions", init)
  assert.equal(await promise, response, "返回值不被包装")
  assert.equal(seen.length, 1)
  assert.equal(seen[0].self, self, "this 原样透传")
  assert.deepEqual(seen[0].args, ["https://api.example.com/v1/chat/completions", init], "参数原样透传")
  assert.equal(observed, 0)
  // 只传一个参数、或使用 URL 对象的非 memory 请求同样透传
  await (globalThis.fetch as any)(new URL("https://cdn.example.com/index.html"))
  await (globalThis.fetch as any)("https://cdn.example.com/a")
  assert.equal(observed, 0)
  assert.equal(seen.length, 3)
})

test("memory 请求成功：记录 operation / 状态码 / 耗时 / 内容，调用方仍能完整读取响应体", async () => {
  const { response, calls } = fakeResponse(200, '{"hits":[{"id":"m1"}]}', { "content-length": "1" })
  const { records, starts } = setup(async () => response)
  const startedAt = Date.now()
  const result = await (globalThis.fetch as any)(SEARCH_URL, { method: "POST", body: JSON.stringify({ query: "q" }) })
  assert.equal(result, response, "响应对象原样交还调用方")
  assert.deepEqual(starts, ["memory.search_memories"], "请求开始时同步通知挂靠")
  await untilRecords(records, 1)
  const [record] = records
  assert.equal(record.spanName, "memory.search_memories")
  assert.equal(record.operation, "search_memories")
  assert.equal(record.memoryType, "long_term")
  assert.equal(record.spaceId, "space-1")
  assert.equal(record.statusCode, 200)
  assert.equal(record.errorCode, undefined)
  assert.equal(record.input, JSON.stringify({ query: "q" }), "字符串请求体直接读取")
  assert.equal(record.output, '{"hits":[{"id":"m1"}]}', "响应体从副本读取")
  assert.equal(record.responseSizeBytes, 22, "响应体长度取实际读取到的长度（优先于 Content-Length）")
  assert.ok(record.startMs >= startedAt && record.endMs >= record.startMs)
  assert.deepEqual(calls, { clone: 1, text: 1 }, "响应体只 clone 一次并读取一次")
})

test("内容采集关闭：不读请求体 / 响应体，只记状态码与长度（Content-Length）", async () => {
  const { response, calls } = fakeResponse(200, '{"hits":[]}', { "content-length": "11" })
  const { records } = setup(async () => response, () => false)
  await (globalThis.fetch as any)(SEARCH_URL, { method: "POST", body: "secret query" })
  await untilRecords(records, 1)
  assert.equal(records[0].input, undefined)
  assert.equal(records[0].output, undefined)
  assert.equal(records[0].responseSizeBytes, 11)
  assert.deepEqual(calls, { clone: 0, text: 0 }, "采集关闭时不 clone、不读响应体")
})

test("HTTP 非 2xx：按状态码归类失败，响应体读取失败时只记状态码与长度", async () => {
  const { response } = fakeResponse(503, "service unavailable", { "content-length": "19" })
  const { records } = setup(async () => response)
  await (globalThis.fetch as any)(SEARCH_URL, { method: "POST", body: "{}" })
  await untilRecords(records, 1)
  assert.equal(records[0].statusCode, 503)
  assert.equal(records[0].errorCode, "HTTP_503")
  assert.equal(records[0].errorMessage, undefined, "HTTP 失败没有异常对象")
  assert.equal(records[0].output, "service unavailable", "错误响应的正文同样采集（便于排障）")

  // 响应体副本读取失败（连接中途断开等）
  const broken = {
    status: 200,
    headers: { get: () => null },
    clone: () => ({ text: async () => { throw new Error("stream error") } })
  }
  const second = setup(async () => broken)
  await (globalThis.fetch as any)(SEARCH_URL, { method: "POST" })
  await untilRecords(second.records, 1)
  assert.equal(second.records[0].statusCode, 200)
  assert.equal(second.records[0].output, undefined)
  assert.equal(second.records[0].responseSizeBytes, undefined, "没有 Content-Length 且读取失败时长度未知")
})

test("网络错误 / 超时 / 取消：拒绝原因原样交给调用方，并分别归类", async () => {
  const cases: Array<[unknown, string | undefined]> = [
    [new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }), "NETWORK_ERROR"],
    [Object.assign(new Error("aborted due to timeout"), { name: "TimeoutError" }), "TIMEOUT"],
    [Object.assign(new Error("aborted"), { name: "AbortError" }), "ABORTED"]
  ]
  for (const [error, expected] of cases) {
    const { records } = setup(async () => {
      throw error
    })
    await assert.rejects((globalThis.fetch as any)(SEARCH_URL, { method: "POST", body: "{}" }), (reason: unknown) => reason === error)
    await untilRecords(records, 1)
    assert.equal(records[0].errorCode, expected)
    assert.equal(records[0].statusCode, undefined)
    assert.ok(records[0].errorMessage!.length > 0, "失败带原因")
  }
})

test("fetch 同步抛错：记录后原样抛出", async () => {
  const error = new TypeError("invalid fetch input")
  const { records } = setup(() => {
    throw error
  })
  assert.throws(() => (globalThis.fetch as any)(SEARCH_URL, { method: "POST" }), (reason: unknown) => reason === error)
  assert.equal(records.length, 1, "同步抛错也立即交付观测记录")
  assert.equal(records[0].errorCode, "NETWORK_ERROR")
})

test("取消与超时以 AbortSignal 为准：自定义 reason 的取消归 ABORTED，AbortSignal.timeout 归 TIMEOUT", async () => {
  const timedOut = new AbortController()
  // 与 AbortSignal.timeout 触发后的形态一致：reason 是名为 TimeoutError 的 DOMException
  timedOut.abort(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }))
  const cases: Array<[AbortSignal, string]> = [
    [AbortSignal.abort(new Error("caller cancelled")), "ABORTED"],
    [timedOut.signal, "TIMEOUT"]
  ]
  for (const [signal, expected] of cases) {
    const { records } = setup(async () => {
      throw new TypeError("fetch failed", { cause: signal.reason })
    })
    await assert.rejects((globalThis.fetch as any)(SEARCH_URL, { method: "POST", signal }))
    await untilRecords(records, 1)
    assert.equal(records[0].errorCode, expected)
  }
  // 没有取消信号时仍按错误形态判断
  const { records } = setup(async () => {
    throw Object.assign(new Error("aborted"), { name: "AbortError" })
  })
  await assert.rejects((globalThis.fetch as any)(SEARCH_URL, { method: "POST" }))
  await untilRecords(records, 1)
  assert.equal(records[0].errorCode, "ABORTED")
})

test("失败原因里的 URL 查询串被脱敏（Node 的 URL 解析错误会带上原始输入）", async () => {
  const { records } = setup(() => {
    throw new TypeError("Failed to parse URL from https://user:pw@memory.example.com/v1/core/spaces/s/memories/search?api_key=very-secret")
  })
  const url = "https://user:pw@memory.example.com/v1/core/spaces/s/memories/search?api_key=very-secret"
  assert.throws(() => (globalThis.fetch as any)(url, { method: "POST" }))
  assert.equal(records.length, 1)
  assert.ok(!records[0].errorMessage!.includes("very-secret"), `查询串不应进入失败原因：${records[0].errorMessage}`)
  assert.ok(!records[0].errorMessage!.includes("user:pw"), `userinfo 不应进入失败原因：${records[0].errorMessage}`)
  assert.ok(records[0].errorMessage!.includes("?[redacted]"))
})

test("原始 fetch 返回的不是 Promise：原样返回，只按响应对象记录", async () => {
  const response = fakeResponse(200).response
  const { records } = setup(() => response)
  const result = (globalThis.fetch as any)(SEARCH_URL, { method: "POST" })
  assert.equal(result, response, "非 Promise 的返回值不被包装")
  await untilRecords(records, 1)
  assert.equal(records[0].statusCode, 200)
})

test("观测回调抛错不影响业务请求", async () => {
  const { response } = fakeResponse(200)
  globalThis.fetch = async () => response
  installMemoryFetchPatch({
    onStart: () => {
      throw new Error("coordinator exploded")
    },
    onEnd: () => {
      throw new Error("coordinator exploded again")
    },
    captureContent: () => {
      throw new Error("config exploded")
    }
  })
  const result = await (globalThis.fetch as any)(SEARCH_URL, { method: "POST", body: "{}" })
  assert.equal(result, response)
  await sleep(30)
})

test("字节请求体按 UTF-8 解码；流 / 表单等请求体不读取", async () => {
  const { records } = setup(async () => fakeResponse(200).response)
  await (globalThis.fetch as any)(SEARCH_URL, { method: "POST", body: new TextEncoder().encode('{"query":"文件"}') })
  await untilRecords(records, 1)
  assert.equal(records[0].input, '{"query":"文件"}')

  const second = setup(async () => fakeResponse(200).response)
  const stream = new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode("data")) })
  await (globalThis.fetch as any)(SEARCH_URL, { method: "POST", body: stream, duplex: "half" })
  await untilRecords(second.records, 1)
  assert.equal(second.records[0].input, undefined, "流式请求体不读取，避免消费业务请求体")
})

test("卸载后还原原始 fetch；重新安装后遗留补丁不会重复观测", async () => {
  const original = async () => fakeResponse(200).response
  globalThis.fetch = original
  const first = setup(globalThis.fetch)
  assert.notEqual(globalThis.fetch, original, "安装后 globalThis.fetch 是补丁函数")
  await (globalThis.fetch as any)(SEARCH_URL, { method: "POST" })
  await untilRecords(first.records, 1)

  assert.equal(first.handle.restore(), true, "卸载时补丁是最外层：已摘除")
  assert.equal(globalThis.fetch, original, "卸载后还原为原始 fetch")
  assert.equal(first.handle.restore(), false, "重复卸载：补丁已不在 fetch 上")
  assert.equal(globalThis.fetch, original, "重复卸载是空操作")

  // 遗留补丁：上一个实例没有卸载（异常退出 / 模块热替换）时，新实例安装前先还原它
  const stale = setup(globalThis.fetch)
  const fresh = setup(globalThis.fetch)
  await (globalThis.fetch as any)(SEARCH_URL, { method: "POST" })
  await untilRecords(fresh.records, 1)
  assert.equal(stale.records.length, 0, "遗留补丁被还原，同一请求只观测一次")
  fresh.handle.restore()
  assert.equal(globalThis.fetch, original)

  // 别的包装器叠在补丁之外：卸载不能安全摘除，改为关闭观测（纯透传），不覆盖别人的包装
  const again = setup(globalThis.fetch)
  const patched = globalThis.fetch
  const later = async (...args: unknown[]) => (patched as any)(...args)
  globalThis.fetch = later
  assert.equal(again.handle.restore(), false, "不是最外层：未摘除")
  assert.equal(globalThis.fetch, later, "不覆盖后装的 fetch")
  await (globalThis.fetch as any)(SEARCH_URL, { method: "POST" })
  await sleep(30)
  assert.equal(again.records.length, 0, "卸载后到达的请求不再被观测")
})

test("开关热切换：关闭时补丁纯透传且不触发观测，重新开启无需重装", async () => {
  const { records, starts, handle } = setup(async () => fakeResponse(200).response)
  const patched = globalThis.fetch
  handle.setEnabled(false)
  assert.equal(globalThis.fetch, patched, "关闭开关不卸载补丁")
  const response = await (globalThis.fetch as any)(SEARCH_URL, { method: "POST", body: "{}" })
  assert.equal(response.status, 200, "关闭时请求照常发出")
  await sleep(30)
  assert.equal(records.length, 0, "关闭时不产生观测记录")
  assert.equal(starts.length, 0)

  handle.setEnabled(true)
  assert.equal(globalThis.fetch, patched, "重新开启不重装补丁")
  await (globalThis.fetch as any)(SEARCH_URL, { method: "POST" })
  await untilRecords(records, 1)
  // 来回切换多次仍只有一层补丁、每条请求只观测一次
  handle.setEnabled(false)
  handle.setEnabled(true)
  handle.setEnabled(false)
  handle.setEnabled(true)
  await (globalThis.fetch as any)(SEARCH_URL, { method: "POST" })
  await untilRecords(records, 2)
})
