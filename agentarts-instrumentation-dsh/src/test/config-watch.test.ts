// 配置解析错误的安全描述与配置文件监听（原子保存后重新建立监听、监听器错误不上抛）单元测试。
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describeConfigError, loadConfig, watchConfig } from "../config.js"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(condition: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) return false
    await sleep(50)
  }
  return true
}

test("describeConfigError：解析错误只保留类别与位置，不回显配置原文", () => {
  const secret = "CODE-abcdefghij"
  // 真实 V8 的消息形状：出错的 token 之外，还会带出错位置附近的原文片段。片段的宽度随 V8 版本变化，
  // 所以手工构造一条确定包含完整凭据的消息——不能靠运行时 V8 恰好只显示凭据的前几个字符来通过断言
  const withSnippet = `Unexpected token 'C', ..."ss_code": ${secret}"... is not valid JSON`
  assert.ok(withSnippet.includes(secret), "前置：错误消息本身包含配置原文")
  const described = describeConfigError(new SyntaxError(withSnippet))
  assert.ok(!described.includes(secret), `不应包含配置原文：${described}`)
  assert.equal(described, "SyntaxError: invalid JSON")

  // 同一输入交给运行时的 V8：无论它的片段窗口多宽，结果都是确定的，不含凭据的任何部分
  let runtimeError: unknown
  try {
    JSON.parse(`{"aom_access_code": ${secret}}`)
    assert.fail("凭据未加引号的 JSON 应解析失败")
  } catch (error) {
    runtimeError = error
  }
  assert.ok(runtimeError instanceof SyntaxError)
  const runtimeDescribed = describeConfigError(runtimeError)
  assert.ok(!runtimeDescribed.includes(secret.slice(0, 4)), `不应包含配置原文的任何片段：${runtimeDescribed}`)
  assert.match(runtimeDescribed, /^SyntaxError: invalid JSON( \(at position \d+\))?$/)

  // 确定不含原文的固定措辞原样保留（含位置），便于定位
  assert.equal(describeConfigError(new SyntaxError("Unexpected end of JSON input")), "SyntaxError: Unexpected end of JSON input")
  assert.equal(
    describeConfigError(new SyntaxError("Expected ',' or '}' after property value in JSON at position 44 (line 1 column 45)")),
    "SyntaxError: Expected ',' or '}' after property value in JSON at position 44 (line 1 column 45)"
  )
  // 措辞不在已知范围内的消息只保留位置（如旧版 V8 的 `Unexpected token C in JSON at position 5`）
  assert.equal(describeConfigError(new SyntaxError("Unexpected token C in JSON at position 5")), "SyntaxError: invalid JSON (at position 5)")

  // 非 JSON 解析错误（如文件读取失败）的消息不含配置内容，原样输出
  assert.equal(
    describeConfigError(new Error("ENOENT: no such file or directory, open 'config.json'")),
    "Error: ENOENT: no such file or directory, open 'config.json'"
  )
  assert.equal(describeConfigError("boom"), "string: boom")
  assert.equal(describeConfigError(undefined), "undefined: undefined")
})

test("loadConfig：配置解析失败的告警不回显配置原文", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-config-error-"))
  const file = path.join(dir, "config.json")
  try {
    // 凭据未加引号：V8 的错误消息会带出它开头的若干字符
    const secret = "sk-live-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
    fs.writeFileSync(file, `{"otel":{"agentarts_agentops_apm_token": ${secret}}}`)
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "))
    try {
      loadConfig(file)
    } finally {
      console.warn = originalWarn
    }
    const failure = warnings.find((text) => text.includes("Failed to load config"))
    assert.ok(failure, `应有一条加载失败的告警：${JSON.stringify(warnings)}`)
    for (const text of warnings) {
      assert.ok(!text.includes(secret.slice(0, 4)), `告警不应包含配置原文：${text}`)
    }
    assert.match(failure, /Failed to load config, using defaults: SyntaxError: invalid JSON/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("watchConfig：原子保存（临时文件 rename 覆盖）两次之后仍能跟踪到每次修改", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-config-watch-"))
  const file = path.join(dir, "config.json")
  try {
    fs.writeFileSync(file, JSON.stringify({ agent_name: "a" }))
    const changes: string[] = []
    const parseErrors: unknown[] = []
    const watcherErrors: unknown[] = []
    const stop = watchConfig(
      file,
      (next) => changes.push(String(next.agent_name)),
      (error) => parseErrors.push(error),
      (error) => watcherErrors.push(error)
    )
    await sleep(400)
    const atomicSave = (name: string) => {
      const tmp = path.join(dir, "config.json.tmp")
      fs.writeFileSync(tmp, JSON.stringify({ agent_name: name }))
      fs.renameSync(tmp, file)
    }
    atomicSave("b")
    assert.ok(await waitFor(() => changes.length >= 1), `第一次修改未触发回调：${JSON.stringify(changes)}`)
    // 等过重新监听的最小间隔，第二次原子保存若监听仍绑在旧文件上就会丢失
    await sleep(1_200)
    atomicSave("c")
    assert.ok(await waitFor(() => changes.length >= 2), `第二次修改未触发回调：${JSON.stringify(changes)}`)
    assert.deepEqual(changes, ["b", "c"])
    assert.deepEqual(parseErrors, [])
    assert.deepEqual(watcherErrors, [])
    stop()
    await sleep(500)
    atomicSave("d")
    await sleep(600)
    assert.deepEqual(changes, ["b", "c"], "停止监听后不再回调")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("watchConfig：写入一半的文件只上报解析错误，不回调变更", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-config-watch-"))
  const file = path.join(dir, "config.json")
  try {
    fs.writeFileSync(file, JSON.stringify({ agent_name: "a" }))
    const changes: string[] = []
    const parseErrors: unknown[] = []
    const stop = watchConfig(
      file,
      (next) => changes.push(String(next.agent_name)),
      (error) => parseErrors.push(error)
    )
    await sleep(400)
    fs.writeFileSync(file, '{"agent_name": "b",')
    assert.ok(await waitFor(() => parseErrors.length >= 1), "解析失败应上报 onError")
    await sleep(300)
    assert.deepEqual(changes, [], "解析失败不触发 onChange")
    stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("watchConfig：文件被删除后重新出现时自动恢复监听，并应用期间写入的新内容", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-config-watch-"))
  const file = path.join(dir, "config.json")
  try {
    fs.writeFileSync(file, JSON.stringify({ agent_name: "a" }))
    const changes: string[] = []
    const parseErrors: unknown[] = []
    const watcherErrors: unknown[] = []
    const stop = watchConfig(
      file,
      (next) => changes.push(String(next.agent_name)),
      (error) => parseErrors.push(error),
      (error) => watcherErrors.push(error),
      [200, 200, 400]
    )
    await sleep(400)
    fs.rmSync(file)
    // 超过防抖与首次重试的时间：删除本身不应被当作解析失败或监听失效
    await sleep(700)
    assert.deepEqual(parseErrors, [], "文件暂时不存在不应上报解析错误")
    assert.deepEqual(watcherErrors, [], "文件暂时不存在不应上报监听失效")
    // 「先删旧文件再写新文件」：重新出现的文件带着新内容，期间没有事件可依赖
    const tmp = path.join(dir, "config.json.tmp")
    fs.writeFileSync(tmp, JSON.stringify({ agent_name: "b" }))
    fs.renameSync(tmp, file)
    assert.ok(await waitFor(() => changes.length >= 1), `文件重新出现后应读取到新内容：${JSON.stringify(changes)}`)
    assert.deepEqual(changes, ["b"])
    // 监听恢复后，之后的修改仍能跟踪到
    await sleep(1_200)
    fs.writeFileSync(tmp, JSON.stringify({ agent_name: "c" }))
    fs.renameSync(tmp, file)
    assert.ok(await waitFor(() => changes.length >= 2), `监听恢复后的修改未触发回调：${JSON.stringify(changes)}`)
    assert.deepEqual(changes, ["b", "c"])
    assert.deepEqual(watcherErrors, [])
    stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("watchConfig：文件被删除后不再出现，重试用尽时上报一次监听失效", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-config-watch-"))
  const file = path.join(dir, "config.json")
  try {
    fs.writeFileSync(file, JSON.stringify({ agent_name: "a" }))
    const changes: string[] = []
    const parseErrors: unknown[] = []
    const watcherErrors: unknown[] = []
    const stop = watchConfig(
      file,
      (next) => changes.push(String(next.agent_name)),
      (error) => parseErrors.push(error),
      (error) => watcherErrors.push(error),
      [100, 100, 100]
    )
    await sleep(400)
    fs.rmSync(file)
    assert.ok(await waitFor(() => watcherErrors.length >= 1), "重试用尽后应上报 onWatcherError，而不是静默停止热重载")
    await sleep(500)
    assert.equal(watcherErrors.length, 1, "监听失效只上报一次")
    assert.equal((watcherErrors[0] as NodeJS.ErrnoException).code, "ENOENT")
    assert.deepEqual(parseErrors, [], "删除不当作解析失败")
    assert.deepEqual(changes, [])
    stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
