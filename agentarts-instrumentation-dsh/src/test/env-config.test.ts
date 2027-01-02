// 环境变量配置测试：键名环境变量覆盖、${VAR} 占位符展开与布尔归一化。
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  AGENT_PROJECT_ID_SANDBOX_ENV,
  applyDirectEnvOverrides,
  loadConfig,
  readEnvExact,
  resolveAgentProjectId
} from "../config.js"

/**
 * 模拟 Windows 的 process.env：属性访问不区分大小写，但 Object.keys 保留变量名的原始大小写。
 * 用于在各平台上都能复现"大小写不同的两个变量名被当成同一个"的问题。
 */
function windowsLikeEnv(entries: Record<string, string>): Record<string, string> {
  return new Proxy(entries, {
    get(target, prop) {
      if (typeof prop !== "string") return undefined
      const key = Object.keys(target).find((name) => name.toLowerCase() === prop.toLowerCase())
      return key === undefined ? undefined : target[key]
    }
  })
}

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentarts-env-"))
  const configPath = path.join(dir, "config.json")
  fs.writeFileSync(configPath, JSON.stringify(body), "utf8")
  try {
    fn(configPath)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}


test("配置文件不存在时，otel 仍可由键名环境变量提供", () => {
  const missing = path.join(os.tmpdir(), "agentarts-not-exist", "config.json")
  withEnv(
    {
      agentarts_agentops_otel_agent_apm_enable: "true",
      agentarts_agentops_apm_exporter_endpoint: "https://env.example",
      agentarts_agentops_apm_token: "env-token"
    },
    () => {
      const config = loadConfig(missing)
      assert.equal(config.otel.agentarts_agentops_otel_agent_apm_enable, true)
      assert.equal(config.otel.agentarts_agentops_apm_exporter_endpoint, "https://env.example")
      assert.equal(config.otel.agentarts_agentops_apm_token, "env-token")
    }
  )
})

test("占位符 \${VAR}：已定义变量被展开", () => {
  withConfigFile(
    { otel: { agentarts_agentops_apm_token: "\${MY_TOKEN}", agentarts_agentops_apm_exporter_endpoint: "https://\${MY_HOST}/apm" } },
    (configPath) => {
      withEnv({ MY_TOKEN: "secret-value", MY_HOST: "apm.example" }, () => {
        const config = loadConfig(configPath)
        assert.equal(config.otel.agentarts_agentops_apm_token, "secret-value")
        assert.equal(config.otel.agentarts_agentops_apm_exporter_endpoint, "https://apm.example/apm")
      })
    }
  )
})

test("占位符 \${VAR}：未定义变量保留原样，不静默变空", () => {
  withConfigFile({ otel: { agentarts_agentops_apm_token: "\${UNDEFINED_TOKEN_XYZ}" } }, (configPath) => {
    withEnv({ UNDEFINED_TOKEN_XYZ: undefined }, () => {
      const config = loadConfig(configPath)
      assert.equal(config.otel.agentarts_agentops_apm_token, "\${UNDEFINED_TOKEN_XYZ}")
    })
  })
})


test("键名环境变量：直接覆盖 otel 字段", () => {
  withConfigFile(
    { otel: { agentarts_agentops_otel_agent_apm_enable: false, agentarts_agentops_apm_exporter_endpoint: "https://file.example" } },
    (configPath) => {
      withEnv(
        {
          agentarts_agentops_otel_agent_apm_enable: "true",
          agentarts_agentops_apm_exporter_endpoint: "https://env.example",
          agentarts_agentops_apm_token: "env-token"
        },
        () => {
          const config = loadConfig(configPath)
          assert.equal(config.otel.agentarts_agentops_otel_agent_apm_enable, true)
          assert.equal(config.otel.agentarts_agentops_apm_exporter_endpoint, "https://env.example")
          assert.equal(config.otel.agentarts_agentops_apm_token, "env-token")
        }
      )
    }
  )
})

test("键名环境变量：变量名按大小写精确匹配，大小写不同的变量不会覆盖配置项 agentarts_project_id", () => {
  // 模拟 Windows 的环境块：属性访问不区分大小写，Agentarts_Project_Id 这类只差大小写的变量
  // 不应被当作配置键 agentarts_project_id；沙箱变量 AGENTARTS_AGENT_PROJECT_ID 与配置键名字不同，
  // 在同样的环境里也不会被混淆
  const env = windowsLikeEnv({ Agentarts_Project_Id: "wrong-case", AGENTARTS_AGENT_PROJECT_ID: "sandbox-project" })
  assert.equal(readEnvExact("agentarts_project_id", env), undefined)
  assert.equal(readEnvExact("AGENTARTS_AGENT_PROJECT_ID", env), "sandbox-project")

  const config = { otel: { agentarts_project_id: "config-project" } }
  const unchanged = applyDirectEnvOverrides(config, env)
  assert.equal(unchanged.otel.agentarts_project_id, "config-project", "大小写不同的变量不应覆盖配置项")
  assert.equal(unchanged, config, "没有命中任何配置键时应原样返回配置对象")

  // 大小写完全一致时仍然正常覆盖
  const overridden = applyDirectEnvOverrides(config, { agentarts_project_id: "env-project" })
  assert.equal(overridden.otel.agentarts_project_id, "env-project")
})

test("键名环境变量：真实 process.env 下，沙箱变量 AGENTARTS_AGENT_PROJECT_ID 与旧变量名 AGENTARTS_PROJECT_ID 都不会被当作配置项 agentarts_project_id", () => {
  const missing = path.join(os.tmpdir(), "agentarts-not-exist", "config.json")
  // 旧变量名 AGENTARTS_PROJECT_ID 与配置键只差大小写：Windows 的环境块不区分大小写，直接按属性名
  // 读取会把它当成 agentarts_project_id（此前因此覆盖过配置）；精确匹配后不会发生
  withEnv({ AGENTARTS_AGENT_PROJECT_ID: "sandbox-project", AGENTARTS_PROJECT_ID: "old-name" }, () => {
    const config = loadConfig(missing)
    // 没有配置文件也没有命中任何配置键时 otel 段保持未定义（即没有被覆盖出一个 project id）
    assert.equal(config.otel?.agentarts_project_id, undefined)
  })
})

test("键名环境变量：agentarts_agent_project_id（智能体项目 ID）可由同名环境变量提供与覆盖", () => {
  withConfigFile({ otel: { agentarts_agent_project_id: "from-file" } }, (configPath) => {
    // 同名环境变量未设置时保留文件里的值；沙箱变量在此场景没有注入
    withEnv({ AGENTARTS_AGENT_PROJECT_ID: undefined }, () => {
      assert.equal(loadConfig(configPath).otel.agentarts_agent_project_id, "from-file")
    })
    withEnv({ agentarts_agent_project_id: "from-env" }, () => {
      assert.equal(loadConfig(configPath).otel.agentarts_agent_project_id, "from-env", "同名环境变量覆盖配置项")
    })
  })
})

test("resolveAgentProjectId：沙箱变量 AGENTARTS_AGENT_PROJECT_ID 优先，其次配置项；都没有时为空", () => {
  assert.equal(AGENT_PROJECT_ID_SANDBOX_ENV, "AGENTARTS_AGENT_PROJECT_ID")
  // 沙箱变量与配置项同时存在：以平台注入的沙箱值为准（与 span 属性 agentarts.project.id 的来源一致）
  assert.deepEqual(resolveAgentProjectId({ agentarts_agent_project_id: "from-config" }, { AGENTARTS_AGENT_PROJECT_ID: " from-sandbox " }), {
    value: "from-sandbox",
    source: "sandbox"
  })
  // 沙箱变量缺失或只有空白：回退到配置项
  assert.deepEqual(resolveAgentProjectId({ agentarts_agent_project_id: " from-config " }, {}), {
    value: "from-config",
    source: "config"
  })
  assert.deepEqual(resolveAgentProjectId({ agentarts_agent_project_id: "from-config" }, { AGENTARTS_AGENT_PROJECT_ID: "   " }), {
    value: "from-config",
    source: "config"
  })
  // 都没有：空串，来源为 null（非字符串的配置值按缺失处理）
  assert.deepEqual(resolveAgentProjectId({}, {}), { value: "", source: null })
  assert.deepEqual(resolveAgentProjectId(undefined, {}), { value: "", source: null })
  assert.deepEqual(resolveAgentProjectId({ agentarts_agent_project_id: 123 as unknown as string }, {}), {
    value: "",
    source: null
  })
})

test("resolveAgentProjectId：Windows 式不区分大小写的环境里，沙箱变量不会被当作配置键 agentarts_agent_project_id 的同名覆盖", () => {
  // 沙箱变量 AGENTARTS_AGENT_PROJECT_ID 与配置键 agentarts_agent_project_id 只差大小写：
  // 同名环境变量覆盖按大小写精确匹配，不会把它写进配置；智能体项目 ID 由 resolveAgentProjectId 单独读取
  const env = windowsLikeEnv({ AGENTARTS_AGENT_PROJECT_ID: "sandbox-agent-project" })
  const config = { otel: { agentarts_agent_project_id: "from-config" } }
  const unchanged = applyDirectEnvOverrides(config, env)
  assert.equal(unchanged, config, "沙箱变量不应命中配置键 agentarts_agent_project_id")
  assert.equal(unchanged.otel.agentarts_agent_project_id, "from-config")
  assert.deepEqual(resolveAgentProjectId(unchanged.otel, env), { value: "sandbox-agent-project", source: "sandbox" })
})

test("键名环境变量：布尔值支持 true/false/1/0/yes/no", () => {
  for (const [raw, expected] of [
    ["true", true],
    ["FALSE", false],
    ["1", true],
    ["0", false],
    ["yes", true],
    ["no", false]
  ] as const) {
    withConfigFile({ otel: {} }, (configPath) => {
      withEnv({ agentarts_agentops_otel_agent_aom_enable: raw }, () => {
        const config = loadConfig(configPath)
        assert.equal(
          config.otel.agentarts_agentops_otel_agent_aom_enable,
          expected,
          `${raw} 应解析为 ${expected}`
        )
      })
    })
  }
})

test("键名环境变量：非法布尔值被忽略，保留原配置", () => {
  withConfigFile({ otel: { agentarts_agentops_otel_agent_apm_enable: true } }, (configPath) => {
    withEnv({ agentarts_agentops_otel_agent_apm_enable: "maybe" }, () => {
      const config = loadConfig(configPath)
      assert.equal(config.otel.agentarts_agentops_otel_agent_apm_enable, true, "非法值不应覆盖")
    })
  })
})


test("键名环境变量：AOM 相关四个字段均可覆盖", () => {
  withConfigFile({}, (configPath) => {
    withEnv(
      {
        agentarts_agentops_otel_agent_aom_enable: "true",
        agentarts_agentops_aom_exporter_endpoint: "https://aom.example",
        agentarts_agentops_aom_access_code: "aom-code",
        agentarts_agentops_aom_prometheus_id: "prom-1"
      },
      () => {
        const config = loadConfig(configPath)
        assert.equal(config.otel.agentarts_agentops_otel_agent_aom_enable, true)
        assert.equal(config.otel.agentarts_agentops_aom_exporter_endpoint, "https://aom.example")
        assert.equal(config.otel.agentarts_agentops_aom_access_code, "aom-code")
        assert.equal(config.otel.agentarts_agentops_aom_prometheus_id, "prom-1")
      }
    )
  })
})

test("布尔归一化：配置里写成字符串 \"true\" 也按 true 处理", () => {
  withConfigFile({ otel: { agentarts_agentops_otel_agent_apm_enable: "true" } }, (configPath) => {
    withEnv({}, () => {
      const config = loadConfig(configPath)
      assert.equal(config.otel.agentarts_agentops_otel_agent_apm_enable, true, "字符串 true 应转为布尔 true")
    })
  })
})

test("布尔归一化：文件里 features 写成字符串 \"false\" 不会被视为真值（隐私）", () => {
  withConfigFile({ features: { captureMessageContent: "false" }, otel: {} }, (configPath) => {
    withEnv({ }, () => {
      const config = loadConfig(configPath)
      assert.equal(config.features.captureMessageContent, false, "字符串 false 必须转成布尔 false")
    })
  })
})

test("布尔归一化：占位符展开成 \"false\" 后仍然生效", () => {
  withConfigFile({ features: { debug: "\${FLAG_DEBUG}" }, otel: {} }, (configPath) => {
    withEnv({ FLAG_DEBUG: "false" }, () => {
      const config = loadConfig(configPath)
      assert.equal(config.features.debug, false)
    })
  })
})

test("布尔归一化：非法值回退默认值并告警", () => {
  withConfigFile({ features: { captureMessageContent: "maybe" }, otel: {} }, (configPath) => {
    withEnv({ }, () => {
      const config = loadConfig(configPath)
      assert.equal(config.features.captureMessageContent, true, "回退到默认值 true")
    })
  })
})

test("键名环境变量：captureMessageContent 可关闭输入输出采集", () => {
  withConfigFile({ features: { captureMessageContent: true }, otel: {} }, (configPath) => {
    withEnv({ captureMessageContent: "false" }, () => {
      const config = loadConfig(configPath)
      assert.equal(config.features.captureMessageContent, false, "环境变量应能关闭采集")
    })
  })
})

test("键名环境变量：debug 与 linkSubagentTrace 同样可覆盖", () => {
  withConfigFile({ features: { debug: false, linkSubagentTrace: true }, otel: {} }, (configPath) => {
    withEnv({ debug: "true", linkSubagentTrace: "0" }, () => {
      const config = loadConfig(configPath)
      assert.equal(config.features.debug, true)
      assert.equal(config.features.linkSubagentTrace, false)
    })
  })
})

test("键名环境变量：features 非法布尔值被忽略并保留原配置", () => {
  withConfigFile({ features: { captureMessageContent: false }, otel: {} }, (configPath) => {
    withEnv({ captureMessageContent: "maybe" }, () => {
      const config = loadConfig(configPath)
      assert.equal(config.features.captureMessageContent, false, "非法值不应覆盖")
    })
  })
})
