// span 内容属性长度上限测试：limitContent 的预算分配（保留最新内容、保护结构字段、结果仍为合法 JSON），
// 配置项 features.maxContentChars 的校验与环境变量，以及写入 span 时的截断计数。
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_MAX_CONTENT_CHARS,
  OMITTED_TEXT,
  PROTECTED_MAX_CHARS,
  TRUNCATED_MARKER,
  limitContent
} from "../content-limit.js"
import { loadConfig, validateConfig } from "../config.js"
import { beginRootSpan, getHealth, initOtel, reportEvents, setContentCharsLimit, shutdownOtel } from "../otel-reporter.js"

test("limitContent：字符串不超过预算时原样返回；超限时截断并标注剩余字符数", () => {
  assert.deepEqual(limitContent("abc", 10), { value: "abc", truncated: 0, omitted: 0 })
  const long = "x".repeat(1500)
  const result = limitContent(long, 1000)
  assert.equal(result.truncated, 1)
  assert.equal(result.omitted, 0)
  assert.ok(result.value.startsWith("x".repeat(1000)))
  assert.ok(result.value.includes(`${TRUNCATED_MARKER} 500 more characters]`))
  assert.deepEqual(limitContent(long, 0), { value: long, truncated: 0, omitted: 0 }, "0 表示不限制")
})

test("limitContent：预算从最新的内容开始分配，较早的内容被截断或省略，结构字段不受影响", () => {
  const old = "o".repeat(3000)
  const newer = "n".repeat(3000)
  const newest = "w".repeat(3000)
  const messages = [
    { role: "user", parts: [{ type: "text", content: old }] },
    { role: "assistant", parts: [{ type: "text", content: newer }] },
    { role: "tool", parts: [{ type: "tool_call_response", id: "c1", response: newest }] }
  ]
  const result = limitContent(messages, 4500)
  assert.equal(result.truncated, 1)
  assert.equal(result.omitted, 1)
  const parts = (result.value as any[]).map((m: any) => m.parts[0])
  assert.equal(parts[2].response, newest, "最新的内容完整保留")
  assert.ok(parts[1].content.startsWith("n".repeat(1500)), "次新的内容用完剩余预算后被截断")
  assert.ok(parts[1].content.includes(`${TRUNCATED_MARKER} 1500 more characters]`))
  assert.equal(parts[0].content, OMITTED_TEXT, "预算耗尽后更早的内容整体省略")
  // 结构字段原样保留，结果仍是合法 JSON
  assert.deepEqual(
    (result.value as any[]).map((m) => m.role),
    ["user", "assistant", "tool"]
  )
  assert.deepEqual(
    (result.value as any[]).map((m) => m.parts[0].type),
    ["text", "text", "tool_call_response"]
  )
  assert.equal(typeof JSON.stringify(result.value), "string")
  // 入参不被修改
  assert.equal((messages[0].parts[0] as any).content, old)
})

test("limitContent：不超过 PROTECTED_MAX_CHARS 的字符串不占预算，也不会被省略", () => {
  const value = {
    role: "user",
    parts: [{ type: "text", content: "s".repeat(PROTECTED_MAX_CHARS) }, { type: "text", content: "L".repeat(2000) }]
  }
  const result = limitContent(value, 2500)
  const parts = (result.value as any).parts
  assert.equal(parts[0].content, "s".repeat(PROTECTED_MAX_CHARS), "短字符串原样保留")
  assert.equal(parts[1].content, "L".repeat(2000), "长字符串未超预算时完整保留")
  const tighter = limitContent(value, 1500)
  assert.equal((tighter.value as any).parts[0].content, "s".repeat(PROTECTED_MAX_CHARS), "短字符串始终不参与预算")
  assert.ok((tighter.value as any).parts[1].content.startsWith("L".repeat(1500)))
  assert.ok((tighter.value as any).parts[1].content.includes(`${TRUNCATED_MARKER} 500 more characters]`))
})

test("limitContent：非对象、非字符串的值直接返回；嵌套数组与对象都能处理", () => {
  for (const value of [null, undefined, 42, true]) {
    assert.deepEqual(limitContent(value, 10), { value, truncated: 0, omitted: 0 })
  }
  const nested = { a: [{ b: ["x".repeat(5000)] }], c: { d: "y".repeat(5000) } }
  const result = limitContent(nested, 6000)
  assert.equal(result.truncated, 1)
  assert.equal((result.value as any).c.d.startsWith("y".repeat(5000)), true)
  assert.ok((result.value as any).a[0].b[0].includes(TRUNCATED_MARKER))
})

test("配置：features.maxContentChars 校验为非负整数，可用同名环境变量覆盖", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-content-limit-"))
  const configPath = path.join(dir, "config.json")
  try {
    fs.writeFileSync(configPath, JSON.stringify({ features: { maxContentChars: 1234 } }))
    assert.equal(loadConfig(configPath).features.maxContentChars, 1234)
    fs.writeFileSync(configPath, JSON.stringify({ features: { maxContentChars: 5000 } }))
    process.env.maxContentChars = "4321"
    try {
      assert.equal(loadConfig(configPath).features.maxContentChars, 4321, "环境变量优先于配置文件")
      process.env.maxContentChars = "-1"
      assert.equal(loadConfig(configPath).features.maxContentChars, 5000, "非法值被忽略")
    } finally {
      delete process.env.maxContentChars
    }
    const bad = validateConfig({ features: { maxContentChars: -5 } })
    assert.ok(bad.some((issue) => issue.field === "features.maxContentChars" && /non-negative integer/.test(issue.message)))
    assert.equal(
      validateConfig({ features: { maxContentChars: 0 } }).some((issue) => issue.field === "features.maxContentChars"),
      false,
      "0（不限制）是合法取值"
    )
    assert.equal(DEFAULT_MAX_CONTENT_CHARS, 200_000)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("写入 span：超过预算的工具结果被截断并计入健康快照；内容采集关闭时不涉及", async () => {
  // 端点不可达即可：span 只进入导出队列，不关心是否发送成功
  initOtel({
    agentarts_agentops_otel_agent_apm_enable: true,
    agentarts_agentops_otel_agent_aom_enable: false,
    agentarts_agentops_apm_token: "content-limit-token",
    agentarts_agentops_apm_exporter_endpoint: "http://127.0.0.1:14317",
    agent_resource_id: "r"
  })
  try {
    setContentCharsLimit(1000)
    const base = {
      "gen_ai.session.id": "s1",
      "gen_ai.turn.id": "s1:1",
      "gen_ai.step.id": "s1:1:1",
      "dsh.step": 1,
      "user.id": "u1",
      "gen_ai.resource.id": "r",
      "gen_ai.resource.type": "agent",
      "resource_version": "test",
      "gen_ai.call.status": true
    }
    // 工具事件归属于 step：需要同一 step 的 LLM 请求 / 响应事件才会被处理
    const llm = [
      { ...base, time_unix_nano: "500000000", "event.name": "llm.request", "gen_ai.provider.name": "p", "gen_ai.request.model": "m" },
      { ...base, time_unix_nano: "4500000000", "event.name": "llm.response", "gen_ai.response.finish_reasons": ["tool_calls"] }
    ]
    const events = [
      ...llm,
      { ...base, time_unix_nano: "1000000000", "event.name": "tool.call", "gen_ai.tool.call.id": "c1", "gen_ai.tool.name": "bash", "gen_ai.tool.call.arguments": "{}" },
      { ...base, time_unix_nano: "2000000000", "event.name": "tool.result", "gen_ai.tool.call.id": "c1", "gen_ai.tool.name": "bash", "gen_ai.tool.call.result": "R".repeat(5000) }
    ]
    reportEvents(events as any, undefined)
    const content = getHealth().content
    assert.ok(content.truncated >= 1, `超长工具结果应被截断，实际 ${JSON.stringify(content)}`)
    assert.equal(content.omitted, 0)
    setContentCharsLimit(0)
    reportEvents(
      [
        ...llm,
        { ...base, time_unix_nano: "3000000000", "event.name": "tool.call", "gen_ai.tool.call.id": "c2", "gen_ai.tool.name": "bash" },
        { ...base, time_unix_nano: "4000000000", "event.name": "tool.result", "gen_ai.tool.call.id": "c2", "gen_ai.tool.name": "bash", "gen_ai.tool.call.result": "Q".repeat(5000) }
      ] as any,
      undefined
    )
    assert.equal(getHealth().content.truncated, content.truncated, "上限为 0 时不再截断")
  } finally {
    setContentCharsLimit(DEFAULT_MAX_CONTENT_CHARS)
    await shutdownOtel()
  }
})

test("beginRootSpan 在预算测试后仍可创建（管线已关闭时返回 undefined）", () => {
  assert.equal(beginRootSpan(Date.now(), undefined, "agent"), undefined)
})
