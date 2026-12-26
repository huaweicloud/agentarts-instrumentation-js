// features.memory 配置测试：默认值、字符串布尔归一化、类型校验（配置脚本默认值的同步见 configure-scripts.test.ts）。
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { KNOWN_FEATURES_KEYS, KNOWN_MEMORY_KEYS, loadConfig, readConfigStrict, validateConfig } from "../config.js"

function withConfigFile(body: unknown, fn: (configPath: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentarts-memory-config-"))
  const configPath = path.join(dir, "config.json")
  fs.writeFileSync(configPath, typeof body === "string" ? body : JSON.stringify(body), "utf8")
  try {
    fn(configPath)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** 屏蔽归一化过程中的 console.warn，并收集告警 */
function captureWarnings(fn: () => void): string[] {
  const warnings: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "))
  try {
    fn()
  } finally {
    console.warn = original
  }
  return warnings
}

test("features.memory.enabled 默认开启：未配置时取默认值 true", () => {
  assert.equal(KNOWN_FEATURES_KEYS.includes("memory"), true, "memory 是 features 的已知键")
  assert.deepEqual([...KNOWN_MEMORY_KEYS], ["enabled"])
  withConfigFile({}, (configPath) => {
    const config = loadConfig(configPath)
    assert.deepEqual(config.features.memory, { enabled: true })
  })
  withConfigFile({ features: { memory: {} } }, (configPath) => {
    assert.equal(loadConfig(configPath).features.memory.enabled, true, "缺省 enabled 视为开启")
  })
})

test("features.memory.enabled 显式关闭：false 原样生效（含 JSONC 注释与热重载读取）", () => {
  withConfigFile('// 记忆观测\n{ "features": { "memory": { "enabled": false } } }', (configPath) => {
    assert.equal(loadConfig(configPath).features.memory.enabled, false)
    assert.equal(readConfigStrict(configPath).config!.features.memory.enabled, false)
  })
})

test("features.memory.enabled 写成字符串 \"false\" / \"true\" 也按布尔处理", () => {
  withConfigFile({ features: { memory: { enabled: "false" } } }, (configPath) => {
    assert.equal(loadConfig(configPath).features.memory.enabled, false, "字符串 false 不能被当成真值")
  })
  withConfigFile({ features: { memory: { enabled: "true" } } }, (configPath) => {
    assert.equal(loadConfig(configPath).features.memory.enabled, true)
  })
})

test("features.memory 类型不对时告警并回退默认值", () => {
  withConfigFile({ features: { memory: { enabled: "maybe" } } }, (configPath) => {
    const warnings = captureWarnings(() => {
      const config = loadConfig(configPath)
      assert.equal(config.features.memory.enabled, true, "非法取值回退到默认值 true")
    })
    assert.ok(warnings.some((w) => w.includes("features.memory.enabled expects a boolean")), warnings.join("\n"))
  })
  withConfigFile({ features: { memory: true } }, (configPath) => {
    const warnings = captureWarnings(() => {
      const config = loadConfig(configPath)
      assert.deepEqual(config.features.memory, { enabled: true }, "memory 不是对象时整体回退")
      assert.equal(config.features.captureMessageContent, true, "其余 features 不受影响")
    })
    assert.ok(warnings.some((w) => w.includes("features.memory expects an object")), warnings.join("\n"))
  })
})

test("validateConfig：features.memory 的未知键、类型错误会告警，合法配置不告警", () => {
  const valid: Record<string, any> = {
    features: { memory: { enabled: false } },
    otel: { agentarts_agentops_otel_agent_apm_enable: true, agentarts_agentops_apm_token: "t", agentarts_agentops_apm_exporter_endpoint: "https://apm.example" }
  }
  assert.deepEqual(validateConfig(valid), [])

  const typo: Record<string, any> = { ...valid, features: { memory: { enable: true } } }
  const typoIssues = validateConfig(typo).filter((i) => i.field.startsWith("features.memory"))
  assert.ok(typoIssues.some((i) => i.field === "features.memory.enable" && /did you mean "enabled"/.test(i.message)))

  const wrongType: Record<string, any> = { ...valid, features: { memory: { enabled: "yes" } } }
  assert.ok(
    validateConfig(wrongType).some((i) => i.field === "features.memory.enabled" && /expected boolean/.test(i.message))
  )

  const notObject: Record<string, any> = { ...valid, features: { memory: "off" } }
  assert.ok(validateConfig(notObject).some((i) => i.field === "features.memory" && /expected object/.test(i.message)))
})
