// 配置脚本内嵌的配置合并逻辑测试。
//
// configure/dsh-agentarts-plugin.ps1 与 .sh 各自内嵌同一份 node 合并脚本（首次生成 config.json 时写入默认值，
// 之后合并更新）。这里把两份脚本原文取出来执行，防止两个问题再次出现：
// - 默认值与插件自身的默认值不一致（例如某个键在脚本里与插件默认值不同步，或插件已下线而脚本仍写入）；
// - 两份脚本修改后不同步。
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const packageRoot = new URL("../../", import.meta.url)
const ps1 = fs.readFileSync(new URL("configure/dsh-agentarts-plugin.ps1", packageRoot), "utf8")
const sh = fs.readFileSync(new URL("configure/dsh-agentarts-plugin.sh", packageRoot), "utf8")

/** 取出 here-document 之间的脚本正文（按行匹配起止标记），行尾统一为 LF */
function between(source: string, startMarker: string, endMarker: string): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n")
  const start = lines.findIndex((line) => line.includes(startMarker))
  assert.ok(start >= 0, `找不到起始标记 ${startMarker}`)
  const end = lines.findIndex((line, index) => index > start && line.trim() === endMarker)
  assert.ok(end > start, `找不到结束标记 ${endMarker}`)
  return lines.slice(start + 1, end).join("\n") + "\n"
}

/** ps1 用单引号 here-string（@' ... '@），sh 用 here-document（<<'NODE_MERGE' ... NODE_MERGE） */
const mergeScriptFromPs1 = between(ps1, "$script:NodeMergeConfig = @'", "'@")
const mergeScriptFromSh = between(sh, "<<'NODE_MERGE'", "NODE_MERGE")

function withTempDir<T>(run: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentarts-config-test-"))
  try {
    return run(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** 执行合并脚本（config.json 不存在时的首次生成；updates 为空表示不带任何命令行参数） */
function generate(script: string, dir: string, updates: Record<string, unknown> = {}) {
  const scriptPath = path.join(dir, "merge.cjs")
  const configPath = path.join(dir, "config.json")
  const updatesPath = path.join(dir, "updates.json")
  fs.writeFileSync(scriptPath, script)
  fs.writeFileSync(updatesPath, JSON.stringify(updates))
  const result = spawnSync(process.execPath, [scriptPath, configPath, updatesPath], { encoding: "utf8" })
  assert.equal(result.status, 0, `合并脚本执行失败：${result.stderr}`)
  return JSON.parse(fs.readFileSync(configPath, "utf8"))
}

test("配置脚本：ps1 与 sh 内嵌的合并脚本保持一致", () => {
  assert.equal(mergeScriptFromSh, mergeScriptFromPs1, "两个脚本的合并逻辑必须同步修改")
})

test("配置脚本：首次生成 config.json 时 metrics 默认值与插件的默认值一致，且不含已下线的状态类指标开关", () => {
  const script = mergeScriptFromPs1
  withTempDir((dir) => {
    const config = generate(script, dir)
    assert.deepEqual(
      config.metrics,
      { exportIntervalSeconds: 60, maxConversationCardinality: 10000, maxUserCardinality: 100, legacyMetrics: false },
      "与插件 DEFAULT_CONFIG.metrics 一致；探针不再上报 CPU / 内存使用率，不写入 stateMetrics / stateScope"
    )
    assert.equal(config.otel.agentarts_agentops_otel_agent_aom_enable, false, "指标上报默认关闭")
    // 不带参数时提示词 / 脚本不会凭空写入凭据或资源 ID
    assert.equal(config.otel.agentarts_agentops_apm_token, "")
    assert.equal(config.otel.agent_resource_id, "")
    assert.equal(config.otel.agentarts_agent_project_id, "", "首次生成的配置包含智能体项目 ID 键（默认留空）")
  })
})

test("配置脚本：合并模式保留已有的 metrics 取值，不用默认值覆盖用户的选择", () => {
  withTempDir((dir) => {
    const configPath = path.join(dir, "config.json")
    fs.writeFileSync(configPath, JSON.stringify({ metrics: { legacyMetrics: true, exportIntervalSeconds: 30 } }))
    const config = generate(mergeScriptFromPs1, dir, { otel: { agent_resource_id: "agent-1" } })
    assert.equal(config.metrics.legacyMetrics, true, "已有的取值保持不变")
    assert.equal(config.metrics.exportIntervalSeconds, 30)
    assert.equal(config.otel.agent_resource_id, "agent-1", "命令行参数合并进已有配置")
    // 合并前的备份已生成
    const backups = fs.readdirSync(dir).filter((name) => name.startsWith("config.json.bak."))
    assert.equal(backups.length, 1, "合并前先备份原配置")
  })
})

test("配置脚本：首次生成 config.json 时 features.memory.enabled 默认开启，与插件的默认值一致", () => {
  withTempDir((dir) => {
    const config = generate(mergeScriptFromPs1, dir)
    assert.deepEqual(config.features.memory, { enabled: true }, "记忆观测默认开启")
  })
})

test("配置脚本：两个脚本都提供记忆观测开关（-MemoryEnabled / --memory-enabled），写入 features.memory.enabled", () => {
  assert.match(ps1, /\[string\]\$MemoryEnabled/)
  assert.match(ps1, /\$features\["memory"\] = @\{ enabled = \$memoryValue \}/)
  assert.match(sh, /--memory-enabled\)\s+MEMORY_ENABLED=/)
  assert.match(sh, /features\.memory = \{ enabled: process\.env\.MEMORY_ENABLED === 'true' \}/)
})

/** 执行 sh 脚本里由环境变量生成 updates.json 的内嵌 node 脚本（heredoc `<<'EOF'`），返回生成的 updates */
function shUpdates(env: Record<string, string>): Record<string, unknown> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentarts-config-updates-"))
  try {
    const updatesPath = path.join(dir, "updates.json")
    // 注意：usage() 的帮助文本也用 `<<'EOF'` 起止，这里按 node 命令行定位生成 updates 的那一段
    const lines = sh.replace(/\r\n/g, "\n").split("\n")
    const start = lines.findIndex((line) => line.includes('node --input-type=commonjs - "$updates_file" <<\'EOF\''))
    assert.ok(start >= 0, "找不到生成 updates 的内嵌脚本")
    const end = lines.findIndex((line, index) => index > start && line.trim() === "EOF")
    assert.ok(end > start, "找不到内嵌脚本的结束标记")
    const result = spawnSync(process.execPath, ["--input-type=commonjs", "-", updatesPath], {
      input: lines.slice(start + 1, end).join("\n") + "\n",
      encoding: "utf8",
      env: { ...process.env, ...env }
    })
    assert.equal(result.status, 0, `updates 脚本执行失败：${result.stderr}`)
    return JSON.parse(fs.readFileSync(updatesPath, "utf8"))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test("配置脚本：--memory-enabled false 经内嵌脚本写成布尔 false，再由合并脚本写入 config.json", () => {
  const updates = shUpdates({ MEMORY_ENABLED: "false" })
  assert.deepEqual(updates.features, { memory: { enabled: false } }, "写成布尔的 features.memory.enabled")
  assert.deepEqual(shUpdates({}).features, undefined, "不传参数时不产生 features 更新（保持现状）")
  withTempDir((dir) => {
    const config = generate(mergeScriptFromSh, dir, updates)
    assert.deepEqual(config.features.memory, { enabled: false })
  })
})

test("配置脚本：合并模式下 memory.enabled 不传则保留、传了则覆盖", () => {
  withTempDir((dir) => {
    const configPath = path.join(dir, "config.json")
    fs.writeFileSync(configPath, JSON.stringify({ features: { memory: { enabled: false } } }))
    const kept = generate(mergeScriptFromPs1, dir, { otel: { agent_resource_id: "agent-1" } })
    assert.equal(kept.features.memory.enabled, false, "不带 memory 更新时保留已有的 false")
    const overridden = generate(mergeScriptFromPs1, dir, shUpdates({ MEMORY_ENABLED: "true" }))
    assert.equal(overridden.features.memory.enabled, true, "传入 true 时覆盖为 true")
    // deepMerge 只合并对象：features 下的其他键不受影响
    assert.equal(overridden.features.captureMessageContent, undefined, "合并不凭空补写其他 features 键")
  })
})

test("配置脚本：开启 AOM 但必填项缺失时输出告警", () => {
  withTempDir((dir) => {
    const scriptPath = path.join(dir, "merge.cjs")
    const configPath = path.join(dir, "config.json")
    const updatesPath = path.join(dir, "updates.json")
    fs.writeFileSync(scriptPath, mergeScriptFromSh)
    fs.writeFileSync(
      updatesPath,
      JSON.stringify({ otel: { agentarts_agentops_otel_agent_aom_enable: true } })
    )
    const result = spawnSync(process.execPath, [scriptPath, configPath, updatesPath], { encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /WARN: AOM \(metrics\) is enabled but missing: .*agent_resource_id/)
  })
})

test("配置脚本：智能体项目 ID 是选填项，缺少时 AOM 必填项告警不包含它", () => {
  withTempDir((dir) => {
    const scriptPath = path.join(dir, "merge.cjs")
    const configPath = path.join(dir, "config.json")
    const updatesPath = path.join(dir, "updates.json")
    const run = (env: NodeJS.ProcessEnv) => {
      const result = spawnSync(process.execPath, [scriptPath, configPath, updatesPath], {
        encoding: "utf8",
        env: { ...process.env, ...env }
      })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    }
    for (const [name, script] of [
      ["ps1", mergeScriptFromPs1],
      ["sh", mergeScriptFromSh]
    ] as const) {
      fs.writeFileSync(scriptPath, script)
      fs.writeFileSync(
        updatesPath,
        JSON.stringify({
          otel: {
            agentarts_agentops_otel_agent_aom_enable: true,
            agentarts_agentops_aom_exporter_endpoint: "https://aom.example",
            agentarts_agentops_aom_access_code: "c",
            agentarts_agentops_aom_prometheus_id: "prom-1",
            agentarts_project_id: "iam-project",
            agent_resource_id: "agent-1"
          }
        })
      )
      // 必填项齐全、只缺选填的智能体项目 ID：不应有任何告警（沙箱变量是否注入都不影响）
      const missing = run({ AGENTARTS_AGENT_PROJECT_ID: undefined })
      assert.equal(missing.includes("WARN:"), false, `${name}：缺少选填的智能体项目 ID 时不告警：${missing}`)
      const fromSandbox = run({ AGENTARTS_AGENT_PROJECT_ID: "sandbox-agent-project" })
      assert.equal(fromSandbox.includes("WARN:"), false, `${name}：沙箱注入智能体项目 ID 时同样不告警：${fromSandbox}`)
    }
  })
})

test("配置脚本：两个脚本都提供智能体项目 ID 参数（-AgentProjectId / --agent-project-id），写入 otel.agentarts_agent_project_id", () => {
  assert.match(ps1, /\[string\]\$AgentProjectId/)
  assert.match(ps1, /@\{ p = "AgentProjectId"; k = "agentarts_agent_project_id" \}/)
  assert.match(sh, /--agent-project-id\)\s+AGENT_PROJECT_ID=/)
  const updates = shUpdates({ AGENT_PROJECT_ID: "agent-project-1" })
  assert.equal(updates.otel && (updates.otel as Record<string, unknown>).agentarts_agent_project_id, "agent-project-1")
  assert.deepEqual(shUpdates({}).otel, undefined, "不传参数时不产生 otel 更新（保持现状）")
  withTempDir((dir) => {
    const config = generate(mergeScriptFromPs1, dir, updates)
    assert.equal(config.otel.agentarts_agent_project_id, "agent-project-1")
  })
})

test("配置脚本：-EnableAom / --enable-aom 首次生成配置时不要求智能体项目 ID（选填），仍要求 IAM 项目 ID", () => {
  // 静态检查：两份脚本的 -EnableAom 必填检查都不再包含智能体项目 ID
  assert.doesNotMatch(ps1, /missing \+= "AgentProjectId"/)
  assert.doesNotMatch(sh, /missing\+=\(--agent-project-id\)/)
  // IAM 项目 ID 仍是必填项
  assert.match(ps1, /"AomEndpoint", "AomAccessCode", "AomPrometheusId", "ProjectId"/)
  assert.match(sh, /\[ -n "\$PROJECT_ID" \] \|\| missing\+=\(--project-id\)/)
})

test("配置脚本：status 子命令分别显示 IAM 项目 ID 与智能体项目 ID", () => {
  const statusScript = between(sh, "<<'NODE_STATUS'", "NODE_STATUS")
  withTempDir((dir) => {
    const scriptPath = path.join(dir, "status.cjs")
    const configPath = path.join(dir, "config.json")
    fs.writeFileSync(scriptPath, statusScript)
    const show = (otel: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) => {
      fs.writeFileSync(configPath, JSON.stringify({ otel: { agentarts_agentops_otel_agent_aom_enable: true, ...otel } }))
      const result = spawnSync(process.execPath, [scriptPath, configPath, dir], {
        encoding: "utf8",
        env: { ...process.env, AGENTARTS_AGENT_PROJECT_ID: undefined, ...env }
      })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    }
    const configured = show({ agentarts_project_id: "iam-project", agentarts_agent_project_id: "agent-project" })
    assert.match(configured, /iam project id\s+: \(set, 11 chars\)/)
    assert.match(configured, /agent project id\s+: \(set, 13 chars\)/)
    const unset = show({ agentarts_project_id: "iam-project" })
    assert.match(unset, /agent project id\s+: \(not set\)/)
    const fromSandbox = show({ agentarts_project_id: "iam-project" }, { AGENTARTS_AGENT_PROJECT_ID: "sandbox-agent-project" })
    assert.match(fromSandbox, /agent project id\s+: \(from env AGENTARTS_AGENT_PROJECT_ID\)/)
    // ps1 的 status 也输出这两行
    assert.match(ps1, /iam project id\s+: \{0\}/)
    assert.match(ps1, /agent project id : \{0\}/)
  })
})

test("配置脚本：sh 的 status 子命令按插件默认值显示未配置的 metrics 项，已配置时原样显示", () => {
  // status 子命令是一段独立的内嵌 node 脚本（参数：config.json 路径、插件目录）
  const statusScript = between(sh, "<<'NODE_STATUS'", "NODE_STATUS")
  withTempDir((dir) => {
    const scriptPath = path.join(dir, "status.cjs")
    const configPath = path.join(dir, "config.json")
    fs.writeFileSync(scriptPath, statusScript)
    const show = (metrics: Record<string, unknown>) => {
      fs.writeFileSync(
        configPath,
        JSON.stringify({ otel: { agentarts_agentops_otel_agent_aom_enable: true }, metrics })
      )
      const result = spawnSync(process.execPath, [scriptPath, configPath, dir], { encoding: "utf8" })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    }
    assert.match(show({ exportIntervalSeconds: 30 }), /interval=30s legacy=off\r?\n/, "未配置时按插件默认值显示")
    assert.match(show({ legacyMetrics: true }), /interval=60s legacy=on\r?\n/, "已配置时显示配置的取值")
  })
})

test("配置脚本：两个脚本的源码里不再出现已下线的 stateMetrics / stateScope", () => {
  // 只做静态检查：探针不再上报 CPU / 内存使用率，脚本不应再写入或显示这两个键
  for (const [name, source] of [
    ["dsh-agentarts-plugin.ps1", ps1],
    ["dsh-agentarts-plugin.sh", sh]
  ] as const) {
    assert.equal(/stateMetrics|stateScope/.test(source), false, `${name} 不应再引用 stateMetrics / stateScope`)
  }
})
