// service.name 生成规则测试。
import { test } from "node:test"
import assert from "node:assert/strict"
import { buildServiceName, SERVICE_NAME_PREFIX } from "../otel-reporter.js"

test("buildServiceName：使用资源 ID 作为中间段", () => {
  assert.equal(buildServiceName("c7e5e96f23ad48d987fa1d621ad28609"), "AgentArts.c7e5e96f23ad48d987fa1d621ad28609.default")
})

test("buildServiceName：前缀常量", () => {
  assert.equal(SERVICE_NAME_PREFIX, "AgentArts")
  assert.ok(buildServiceName("x").startsWith(`${SERVICE_NAME_PREFIX}.`))
})

test("buildServiceName：资源 ID 为空时回退默认值", () => {
  assert.equal(buildServiceName(undefined), "AgentArts.default.default")
  assert.equal(buildServiceName(null), "AgentArts.default.default")
  assert.equal(buildServiceName(""), "AgentArts.default.default")
  assert.equal(buildServiceName("   "), "AgentArts.default.default")
})

test("buildServiceName：去除首尾空白", () => {
  assert.equal(buildServiceName("  abc  "), "AgentArts.abc.default")
})

test("buildServiceName：三段结构固定", () => {
  for (const id of ["a", "res-1", "x.y"]) {
    const parts = buildServiceName(id).split(".")
    assert.equal(parts[0], "AgentArts")
    assert.equal(parts[parts.length - 1], "default")
    assert.ok(parts.length >= 3)
  }
})
