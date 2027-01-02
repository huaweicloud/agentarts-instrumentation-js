// logger 单元测试（node --test，构建后运行）
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  LOG_RATE_WINDOW_MS,
  REDACTED_PLACEHOLDER,
  initLogger,
  isDebugEnabled,
  log,
  logDebug,
  logError,
  logErrorLimited,
  redactEndpoint,
  redactText,
  resetRateLimits,
  setDebugEnabled,
  setRedactedValues,
  suppressedLogCount,
  takeLogSlot
} from "../logger.js"

function todayLogName() {
  const now = new Date()
  const mo = String(now.getMonth() + 1).padStart(2, "0")
  const d = String(now.getDate()).padStart(2, "0")
  return `plugin-${now.getFullYear()}-${mo}-${d}.log`
}

/** 读取当前日志内容（日志是异步追加的，先等一小会儿） */
async function readLog(dir: string) {
  await new Promise((resolve) => setTimeout(resolve, 150))
  return fs.readFileSync(path.join(dir, todayLogName()), "utf8")
}

test("isDebugEnabled 反映 setDebugEnabled", () => {
  setDebugEnabled(true)
  assert.equal(isDebugEnabled(), true)
  setDebugEnabled(false)
  assert.equal(isDebugEnabled(), false)
})

test("initLogger 按保留天数删除过期日志", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-logger-retention-"))
  const expired = path.join(dir, "plugin-2020-01-02.log")
  fs.writeFileSync(expired, "old")
  const fresh = path.join(dir, todayLogName())
  fs.writeFileSync(fresh, "new")
  const unrelated = path.join(dir, "other-2020-01-02.log")
  fs.writeFileSync(unrelated, "keep")
  initLogger(dir, 14)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(fs.existsSync(expired), false, "过期日志应被删除")
  assert.equal(fs.existsSync(fresh), true, "当日日志应保留")
  assert.equal(fs.existsSync(unrelated), true, "非 plugin-*.log 命名文件不动")
  fs.rmSync(dir, { recursive: true, force: true })
})

test("retentionDays=0 关闭清理", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-logger-keep-"))
  const expired = path.join(dir, "plugin-2020-01-02.log")
  fs.writeFileSync(expired, "old")
  initLogger(dir, 0)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(fs.existsSync(expired), true, "0 应关闭自动清理")
  fs.rmSync(dir, { recursive: true, force: true })
})

test("凭据脱敏：注册过的敏感值不会出现在日志文件里（字符串、对象、Error 堆栈）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-logger-redact-"))
  initLogger(dir, 0)
  const token = "apm-token-0123456789abcdef"
  const accessCode = "aom-code-9876543210"
  setRedactedValues([token, accessCode, undefined, null, "ab"])
  try {
    log("[agentarts-dsh] init", { endpoint: "https://apm.example", token })
    logError("[agentarts-dsh] export failed for", token, "code", accessCode)
    logError("[agentarts-dsh] wrapped:", new Error(`request rejected: ${token}`))
    logDebug("[agentarts-dsh] debug line with", token)
    log("[agentarts-dsh] short value ab stays readable")
    const content = await readLog(dir)
    assert.equal(content.includes(token), false, "token 不得出现在日志中")
    assert.equal(content.includes(accessCode), false, "access code 不得出现在日志中")
    assert.ok(content.includes(REDACTED_PLACEHOLDER), "敏感值应被替换为占位符")
    assert.ok(content.includes("ab stays readable"), "过短的值不参与脱敏，避免日志被刷成占位符")
    assert.ok(content.includes('"endpoint":"https://apm.example"'), "非敏感字段原样保留")
  } finally {
    setRedactedValues([])
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("redactText：按最后一次注册的值脱敏；未注册时原样返回", () => {
  setRedactedValues(["secret-value-1"])
  assert.equal(redactText("a secret-value-1 b secret-value-1"), `a ${REDACTED_PLACEHOLDER} b ${REDACTED_PLACEHOLDER}`)
  setRedactedValues(["other-value-2"])
  assert.equal(redactText("secret-value-1"), "secret-value-1")
  assert.equal(redactText("other-value-2"), REDACTED_PLACEHOLDER)
  setRedactedValues([])
  assert.equal(redactText("other-value-2"), "other-value-2")
})

test("redactEndpoint：去掉地址中的 userinfo，其余写法原样保留", () => {
  assert.equal(redactEndpoint("https://user:pass@apm.example.com:443"), `https://${REDACTED_PLACEHOLDER}@apm.example.com:443`)
  assert.equal(redactEndpoint("http://ak:sk@10.0.0.1:4317"), `http://${REDACTED_PLACEHOLDER}@10.0.0.1:4317`)
  assert.equal(redactEndpoint("https://apm-access.cn-southwest-2.myhuaweicloud.com"), "https://apm-access.cn-southwest-2.myhuaweicloud.com")
  assert.equal(redactEndpoint("10.0.0.1:4317"), "10.0.0.1:4317")
  // 不带协议头的 userinfo 写法同样脱敏；路径 / 查询串里的 @ 不受影响
  assert.equal(redactEndpoint("user:pass@apm.example.com:443"), `${REDACTED_PLACEHOLDER}@apm.example.com:443`)
  assert.equal(redactEndpoint("grpc://ak:sk@10.0.0.1:4317"), `grpc://${REDACTED_PLACEHOLDER}@10.0.0.1:4317`)
  assert.equal(redactEndpoint("https://apm.example.com/cb?x=a@b"), "https://apm.example.com/cb?x=a@b")
  assert.equal(redactEndpoint(undefined), "")
  assert.equal(redactEndpoint(null), "")
})

test("告警限频：同一 key 每个窗口只输出一条，窗口结束后的第一条附带抑制计数", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-logger-rate-"))
  initLogger(dir, 0)
  resetRateLimits()
  try {
    for (let i = 0; i < 50; i++) logErrorLimited("export-fail", "[agentarts-dsh] export failed", i)
    const first = await readLog(dir)
    assert.equal(first.split("\n").filter((line) => line.includes("export failed")).length, 1, "窗口内只应写出第一条")
    assert.equal(suppressedLogCount(), 49)
    assert.equal(first.includes("suppressed"), false, "第一条不附带抑制计数")

    // 进入下一个窗口：再写一条，并带上上一窗口抑制的条数
    let now = Date.now()
    const slot = takeLogSlot("another-key", now)
    assert.equal(slot.allowed, true)
    const nextWindow = now + LOG_RATE_WINDOW_MS + 1
    assert.deepEqual(takeLogSlot("export-fail", nextWindow), { allowed: true, suppressedSinceLast: 49 })
    const again = takeLogSlot("export-fail", nextWindow + 1)
    assert.equal(again.allowed, false, "新窗口内第二条再次被抑制")

    resetRateLimits()
    assert.equal(suppressedLogCount(), 0)
  } finally {
    resetRateLimits()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
