// 配置解析错误的安全描述与配置文件监听（原子保存后重新建立监听、监听器错误不上抛）单元测试。
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describeConfigError, watchConfig } from "../config.js"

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
  let parseError: unknown
  try {
    // 凭据值未加引号：V8 的错误信息会带出错位置附近的原文
    JSON.parse('{"aom_access_code": CODE-abcdefghij}')
  } catch (error) {
    parseError = error
  }
  const described = describeConfigError(parseError)
  assert.ok(!described.includes("CODE-abcdef"), `不应包含配置原文：${described}`)
  assert.match(described, /^SyntaxError: Unexpected token/)
  assert.equal(describeConfigError(new SyntaxError("Unexpected end of JSON input")), "SyntaxError: Unexpected end of JSON input")
  assert.equal(
    describeConfigError(new SyntaxError("Unexpected token C in JSON at position 5")),
    "SyntaxError: Unexpected token in JSON at position 5"
  )
  assert.equal(describeConfigError("boom"), "string: boom")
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
