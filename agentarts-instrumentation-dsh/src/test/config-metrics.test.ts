// metrics 配置段测试：校验告警、默认值合并、环境变量覆盖、运行时设置归一化。
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  KNOWN_METRICS_KEYS,
  KNOWN_ROOT_KEYS,
  loadConfig,
  resolveMetricsSettings,
  sanitizeHeaderValue,
  validateConfig
} from "../config.js"

function withEnv(values: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key]
    if (values[key] === undefined) delete process.env[key]
    else process.env[key] = values[key]
  }
  try {
    fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function withConfigFile(body: unknown, fn: (configPath: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentarts-metrics-"))
  const configPath = path.join(dir, "config.json")
  fs.writeFileSync(configPath, JSON.stringify(body), "utf8")
  try {
    fn(configPath)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const aomConfig = (): Record<string, any> => ({
  enabled: true,
  otel: {
    agentarts_agentops_otel_agent_apm_enable: false,
    agentarts_agentops_otel_agent_aom_enable: true,
    agentarts_project_id: "p1",
    agentarts_agent_project_id: "ap1",
    agent_resource_id: "r1",
    agentarts_agentops_aom_exporter_endpoint: "https://aom.example",
    agentarts_agentops_aom_access_code: "c",
    agentarts_agentops_aom_prometheus_id: "prom1"
  }
})

test("validateConfig：默认与合法的 metrics 段都不告警", () => {
  assert.equal(KNOWN_ROOT_KEYS.includes("metrics"), true, "metrics 是已知根键")
  assert.deepEqual(validateConfig(aomConfig()).filter((i) => i.field.startsWith("metrics")), [])
  const config = aomConfig()
  config.metrics = {
    exportIntervalSeconds: 30,
    maxConversationCardinality: 0,
    maxUserCardinality: 5000,
    maxSeriesPerWindow: 0,
    legacyMetrics: true
  }
  assert.deepEqual(validateConfig(config), [])
})

test("validateConfig：已废弃的 stateMetrics / stateScope 不按未知键告警，而是提示可删除", () => {
  const config = aomConfig()
  config.metrics = { legacyMetrics: false, stateMetrics: true, stateScope: "process" }
  const issues = validateConfig(config).filter((i) => i.field.startsWith("metrics"))
  assert.deepEqual(
    issues.map((i) => i.field).sort(),
    ["metrics.stateMetrics", "metrics.stateScope"],
    "其余合法键不告警"
  )
  for (const issue of issues) {
    assert.match(issue.message, /ignored: the probe no longer reports CPU \/ memory utilization; you can remove this key/)
    assert.equal(/unknown config key/.test(issue.message), false, "已废弃键仍按已知键识别")
  }
  for (const key of ["stateMetrics", "stateScope"]) {
    assert.equal((KNOWN_METRICS_KEYS as readonly string[]).includes(key), false, `${key} 已不是有效的 metrics 键`)
  }
})

test("validateConfig：metrics 段的未知键、类型错误与越界取值都会告警", () => {
  const config = aomConfig()
  config.metrics = {
    exportIntervalSecond: 60,
    exportIntervalSeconds: 5,
    maxConversationCardinality: -1,
    maxSeriesPerWindow: -1,
    legacyMetrics: "yes"
  }
  const issues = validateConfig(config).filter((i) => i.field.startsWith("metrics"))
  const fields = issues.map((i) => i.field)
  assert.ok(fields.includes("metrics.exportIntervalSecond"), "未知键应告警")
  assert.match(
    issues.find((i) => i.field === "metrics.exportIntervalSecond")!.message,
    /did you mean "exportIntervalSeconds"/
  )
  assert.ok(fields.includes("metrics.exportIntervalSeconds"), "低于下限应告警")
  assert.ok(fields.includes("metrics.maxConversationCardinality"), "负数应告警")
  assert.ok(fields.includes("metrics.maxSeriesPerWindow"), "序列上限为负应告警")
  assert.ok(fields.includes("metrics.legacyMetrics"), "非布尔应告警")
  for (const key of KNOWN_METRICS_KEYS) {
    assert.equal(
      issues.some((i) => i.field === `metrics.${key}` && /unknown config key/.test(i.message)),
      false,
      `${key} 是已知键`
    )
  }
})

test("validateConfig：metrics 不是对象时告警", () => {
  const config = aomConfig()
  ;(config as any).metrics = "fast"
  const issue = validateConfig(config).find((i) => i.field === "metrics")
  assert.ok(issue)
  assert.match(issue.message, /expected object/)
})

test("validateConfig：AOM 开启但缺少 agent_resource_id 时告警（resource_id 是必填 Label）", () => {
  const config = aomConfig()
  delete config.otel.agent_resource_id
  const issues = validateConfig(config)
  const issue = issues.find((i) => i.field === "otel" && /AOM \(metrics\) is enabled but missing/.test(i.message))
  assert.ok(issue, "应给出 AOM 缺失项告警")
  assert.match(issue.message, /agent_resource_id/)
})

test("loadConfig：metrics 段与默认值浅合并", () => {
  withConfigFile({ metrics: { exportIntervalSeconds: 30 } }, (configPath) => {
    const config = loadConfig(configPath)
    assert.equal(config.metrics.exportIntervalSeconds, 30)
    assert.equal(config.metrics.maxConversationCardinality, 10_000, "未覆盖项取默认值")
    assert.equal(config.metrics.legacyMetrics, false)
  })
})

test("resolveMetricsSettings：缺省与非法取值回退默认值", () => {
  assert.deepEqual(resolveMetricsSettings(undefined), {
    exportIntervalSeconds: 60,
    maxConversationCardinality: 10_000,
    maxUserCardinality: 100,
    maxSeriesPerWindow: 2000,
    legacyMetrics: false
  })
  assert.deepEqual(
    resolveMetricsSettings({
      metrics: {
        exportIntervalSeconds: "30",
        maxConversationCardinality: 1.5,
        maxUserCardinality: -3,
        maxSeriesPerWindow: 2.5,
        legacyMetrics: "true"
      }
    }),
    resolveMetricsSettings(undefined)
  )
  // 0 表示不限制，是合法取值
  assert.equal(resolveMetricsSettings({ metrics: { maxSeriesPerWindow: 0 } }).maxSeriesPerWindow, 0)
})

test("键名环境变量：metrics 段可用同名环境变量覆盖", () => {
  withConfigFile(
    { metrics: { exportIntervalSeconds: 60, legacyMetrics: false } },
    (configPath) => {
      withEnv(
        {
          exportIntervalSeconds: "30",
          maxConversationCardinality: "0",
          maxSeriesPerWindow: "500",
          legacyMetrics: "true"
        },
        () => {
          const settings = resolveMetricsSettings(loadConfig(configPath))
          assert.equal(settings.exportIntervalSeconds, 30)
          assert.equal(settings.maxConversationCardinality, 0)
          assert.equal(settings.maxSeriesPerWindow, 500)
          assert.equal(settings.legacyMetrics, true)
        }
      )
      assert.equal(resolveMetricsSettings(loadConfig(configPath)).exportIntervalSeconds, 60, "环境变量优先级高于配置文件")
    }
  )
})

test("键名环境变量：metrics 段非法值被忽略并保留原配置", () => {
  withConfigFile(
    { metrics: { exportIntervalSeconds: 45, legacyMetrics: true } },
    (configPath) => {
      withEnv({ exportIntervalSeconds: "5", legacyMetrics: "maybe" }, () => {
        const settings = resolveMetricsSettings(loadConfig(configPath))
        assert.equal(settings.exportIntervalSeconds, 45, "越界值不应覆盖")
        assert.equal(settings.legacyMetrics, true, "非法布尔不应覆盖")
      })
    }
  )
})

test("布尔归一化：metrics 段写成字符串 \"true\" 也按 true 处理", () => {
  withConfigFile({ metrics: { legacyMetrics: "true" } }, (configPath) => {
    const config = loadConfig(configPath)
    assert.equal(config.metrics.legacyMetrics, true)
  })
})

test("输入校验：写入 gRPC header 的凭据含控制字符时告警，且告警不回显凭据", () => {
  const config = aomConfig()
  const secret = `tok-en-12345\r\nx-injected: 1`
  config.otel.agentarts_agentops_apm_token = secret
  config.otel.agentarts_agentops_aom_access_code = "code\u0007"
  const issues = validateConfig(config).filter((i) => /control characters/.test(i.message))
  assert.deepEqual(
    issues.map((i) => i.field).sort(),
    ["otel.agentarts_agentops_aom_access_code", "otel.agentarts_agentops_apm_token"]
  )
  for (const issue of issues) {
    assert.equal(issue.message.includes("x-injected"), false, "告警信息不能回显凭据内容")
    assert.equal(issue.message.includes("tok-en"), false)
  }
  // 不含控制字符的凭据不告警
  const clean = aomConfig()
  clean.otel.agentarts_agentops_apm_token = "abc-DEF_123"
  assert.equal(validateConfig(clean).some((i) => /control characters/.test(i.message)), false)
})

test("sanitizeHeaderValue：去掉 CR / LF 与其他控制字符，保留可见字符", () => {
  assert.equal(sanitizeHeaderValue("tok\r\nx-injected: 1"), "tokx-injected: 1")
  assert.equal(sanitizeHeaderValue("code\u0007\u001f"), "code")
  assert.equal(sanitizeHeaderValue("abc-DEF_123"), "abc-DEF_123")
  assert.equal(sanitizeHeaderValue(undefined), "")
  assert.equal(sanitizeHeaderValue(null), "")
})
