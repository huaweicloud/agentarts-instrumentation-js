// 配置加载：~/.dsh/plugins/agentarts-instrumentation-dsh/config.json
// 支持 // 与 /* */ 注释（JSONC）。
// 启动时经 validateConfig 校验并输出告警；运行期 watchConfig 监听变更，
// 轻量字段（features/agent_name 等）热生效，otel/enabled 变更提示需重启。
import * as os from "node:os"
import * as path from "node:path"
import * as fs from "node:fs"

const PLUGIN_HOME = path.join(
  os.homedir(),
  ".dsh",
  "plugins",
  "agentarts-instrumentation-dsh"
)
export const CONFIG_PATH = path.join(PLUGIN_HOME, "config.json")

const DEFAULT_CONFIG = {
  // 基础配置
  version: "1.1.0-rc.3",
  enabled: true,
  agent_name: "",
  outputDir: path.join(PLUGIN_HOME, "data"),
  // 功能开关
  features: {
    debug: false, // debug 日志开关（默认关闭）
    captureMessageContent: true, // 采集 trace 输入/输出消息内容（默认开启；false 时不上报内容属性）
    linkSubagentTrace: true, // 串联子 agent trace 到父 trace（默认开启；false 时子独立上报）
    logRetentionDays: 14, // 日志保留天数：自动删除更早的 plugin-YYYY-MM-DD.log（0 关闭清理）
    maxContentChars: 200_000, // 每个内容属性（消息、工具参数与结果）的字符预算，超出的部分截断或省略（0 表示不限制）
    memory: {
      enabled: true // 记忆观测：识别记忆插件发往 AgentArts memory 数据面的调用，上报 memory.* 子 span 与 MEMORY 指标（默认开启）
    }
  },
  // OpenTelemetry 上报配置（默认不启用，需要用户配置）
  otel: undefined,
  // 指标（AOM）配置：周期增量 Gauge 的上报周期、基数上限与开关
  metrics: {
    exportIntervalSeconds: 60, // 上报周期（秒），规范建议 30 或 60
    maxConversationCardinality: 10_000, // conversation_id 基数上限，超限归并为 other（0 表示不限制）
    maxUserCardinality: 100, // user_id 基数上限，同上
    maxSeriesPerWindow: 2000, // 单个上报周期内的序列总数上限，超限的新序列折叠到 other（0 表示不限制）
    legacyMetrics: false // 过渡期双发旧的累计型指标（gen_ai.* / gen_ai_*）
  }
}

// ── 已知字段表（校验用；新增字段时同步 config.example.json 与安装脚本） ──
export const KNOWN_ROOT_KEYS = [
  "version",
  "enabled",
  "agent_name",
  "outputDir",
  "user.id",
  "features",
  "metrics",
  "otel"
] as const

export const KNOWN_FEATURES_KEYS = [
  "debug",
  "captureMessageContent",
  "linkSubagentTrace",
  "logRetentionDays",
  "maxContentChars",
  "memory"
] as const

/** features.memory 段的已知键 */
export const KNOWN_MEMORY_KEYS = ["enabled"] as const

export const KNOWN_METRICS_KEYS = [
  "exportIntervalSeconds",
  "maxConversationCardinality",
  "maxUserCardinality",
  "maxSeriesPerWindow",
  "legacyMetrics"
] as const

/**
 * 已废弃的 metrics 键：探针不再上报 CPU / 内存使用率（与 openjiuwen 保持一致），
 * 这两个键只为兼容旧配置而保留识别，出现时给出可删除的提示
 */
export const DEPRECATED_METRICS_KEYS = ["stateMetrics", "stateScope"] as const

/** metrics 段的布尔键 */
export const METRICS_BOOLEAN_KEYS = ["legacyMetrics"] as const
/** metrics 段的整数键及其取值范围 */
export const METRICS_INTEGER_RANGES: Readonly<Record<string, { min: number; max: number }>> = {
  exportIntervalSeconds: { min: 10, max: 3600 },
  maxConversationCardinality: { min: 0, max: 100_000 },
  maxUserCardinality: { min: 0, max: 100_000 },
  maxSeriesPerWindow: { min: 0, max: 200_000 }
}

export const KNOWN_OTEL_KEYS = [
  "agentarts_agentops_otel_agent_apm_enable",
  "agentarts_agentops_otel_agent_aom_enable",
  "agent_domain_id",
  // IAM 项目 ID：AOM 的 gRPC projectid 头、指标公共 Label agentarts_project_id、span 属性 gen_ai.project.id
  "agentarts_project_id",
  // 智能体项目 ID：指标公共 Label agentarts_agent_project_id、span 属性 agentarts.project.id
  //（沙箱环境变量 AGENTARTS_AGENT_PROJECT_ID 优先，见 resolveAgentProjectId）
  "agentarts_agent_project_id",
  "agent_resource_id",
  "resource_type",
  // 已废弃：资源版本改由运行中的 DSH 版本提供，此键仅为兼容旧配置而保留识别
  "resource_version",
  "agentarts_agentops_apm_token",
  "agentarts_agentops_apm_exporter_endpoint",
  "agentarts_agentops_aom_access_code",
  "agentarts_agentops_aom_exporter_endpoint",
  "agentarts_agentops_aom_prometheus_id"
] as const

/** 已废弃的配置键：识别但忽略，出现时给出可删除的提示 */
const DEPRECATED_OTEL_KEYS = ["resource_version"] as const

const OTel_BOOLEAN_KEYS = [
  "agentarts_agentops_otel_agent_apm_enable",
  "agentarts_agentops_otel_agent_aom_enable"
] as const

/** 会写进 gRPC metadata 的配置键：值里不允许出现控制字符（CR / LF 会破坏 header 边界） */
export const HEADER_VALUE_KEYS = [
  "agentarts_agentops_apm_token",
  "agentarts_agentops_aom_access_code",
  "agentarts_agentops_aom_prometheus_id",
  "agentarts_project_id"
] as const

/** 去掉 header 值中的控制字符（保留首尾空白以外的可见字符），用于写入 gRPC metadata 之前 */
export function sanitizeHeaderValue(value: unknown): string {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "")
}

/**
 * 平台注入运行沙箱的智能体项目 ID 环境变量。
 * 它与配置键 agentarts_agent_project_id 只差大小写：Windows 的环境块不区分大小写，
 * 因此一律经 readEnvExact 按大小写精确匹配读取，不会与同名环境变量覆盖混淆。
 */
export const AGENT_PROJECT_ID_SANDBOX_ENV = "AGENTARTS_AGENT_PROJECT_ID"

/** 智能体项目 ID 的取值来源 */
export type AgentProjectIdSource = "sandbox" | "config"

export interface AgentProjectIdResolution {
  /** 去除首尾空白后的取值；两个来源都没有时为空串 */
  value: string
  /** 取值来源；没有取值时为 null */
  source: AgentProjectIdSource | null
}

/**
 * 解析智能体项目 ID：指标公共 Label agentarts_agent_project_id 与 span 属性 agentarts.project.id 的取值。
 *
 * 按以下顺序取第一个非空值：
 *   1. 平台注入运行沙箱的环境变量 AGENTARTS_AGENT_PROJECT_ID；
 *   2. 配置项 otel.agentarts_agent_project_id（配置加载时已被同名环境变量覆盖后的值）。
 *
 * 沙箱里运行的智能体以平台注入的值为准：它标识这次运行所属的智能体项目，也是 span 属性
 * agentarts.project.id 的来源，两者取同一个值才能让指标与调用链按智能体项目互相关联；
 * 沙箱之外（本地安装）没有该变量，由配置项提供。非字符串的配置值按缺失处理。
 */
export function resolveAgentProjectId(
  otel: { agentarts_agent_project_id?: unknown } | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env
): AgentProjectIdResolution {
  const sandbox = readEnvExact(AGENT_PROJECT_ID_SANDBOX_ENV, env)
  const sandboxValue = typeof sandbox === "string" ? sandbox.trim() : ""
  if (sandboxValue) return { value: sandboxValue, source: "sandbox" }
  const configured = otel?.agentarts_agent_project_id
  const configValue = typeof configured === "string" ? configured.trim() : ""
  if (configValue) return { value: configValue, source: "config" }
  return { value: "", source: null }
}

// 资源类型默认 agent（平台通用取值），可在配置中通过 otel.resource_type 覆盖；
// 需要标识新产品时填 deepseekharness —— 便于新旧版本共存。
export const DEFAULT_RESOURCE_TYPE = "agent"
/** 平台已知的资源类型取值（其余取值会给出告警，但不阻止运行） */
export const KNOWN_RESOURCE_TYPES = ["agent", "deepseekharness", "multiagents", "workflow"] as const

/**
 * 探测运行中的 DSH 版本，用于 resource_version。
 *
 * DSH 没有对外暴露版本服务，DSH_INSTALL_DIR 也只注入给 shell 子进程，
 * 因此按以下顺序尝试，全部失败时回退 "unknown"：
 *   1. 环境变量 DSH_INSTALL_DIR 指向的包目录（部分启动方式会注入）
 *   2. CLI 入口 node <dsh>/lib/bin.js
 *   3. Electron 桌面的 resources 路径（app.asar 或 asar 解包目录）
 */
let cachedDshVersion: string | null = null

export function detectDshVersion(): string {
  if (cachedDshVersion !== null) return cachedDshVersion

  const candidates: string[] = []
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir) candidates.push(path.join(installDir, "package.json"))

  const entry = process.argv[1]
  if (entry) {
    candidates.push(path.join(path.dirname(path.dirname(entry)), "package.json"))
  }

  const resourcesPath = (process as any).resourcesPath
  if (typeof resourcesPath === "string" && resourcesPath) {
    for (const appDir of ["app.asar", "app"]) {
      candidates.push(
        path.join(resourcesPath, appDir, "dsh", "node_modules", "@deepseek-ai", "dsh", "package.json")
      )
    }
  }

  for (const candidate of candidates) {
    try {
      const manifest = JSON.parse(fs.readFileSync(candidate, "utf-8"))
      if (manifest?.name === "@deepseek-ai/dsh" && typeof manifest.version === "string") {
        cachedDshVersion = manifest.version
        return cachedDshVersion
      }
    } catch {
      // 该来源不可用，继续下一个
    }
  }
  cachedDshVersion = "unknown"
  return cachedDshVersion
}

/** 配置问题（仅告警级；不阻止插件运行） */
export interface ConfigIssue {
  field: string
  message: string
}

function stripJsonComments(json: string): string {
  let result = ""
  let inString = false
  let inLineComment = false
  let inBlockComment = false
  let i = 0
  while (i < json.length) {
    const ch = json[i]
    const next = json[i + 1]
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false
        result += ch
      }
      i++
      continue
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false
        result += "  "
        i += 2
      } else {
        result += " "
        i++
      }
      continue
    }
    if (inString) {
      result += ch
      if (ch === "\\") {
        result += next ?? ""
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      result += ch
      i++
      continue
    }
    if (ch === "/" && next === "/") {
      inLineComment = true
      i += 2
      continue
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true
      i += 2
      continue
    }
    result += ch
    i++
  }
  return result
}

/** 合并用户配置与默认值（features 浅合并，features.memory 再合并一层；其余键整体覆盖） */
function mergeConfig(userConfig: Record<string, any>) {
  const merged = { ...DEFAULT_CONFIG, ...userConfig }
  if (userConfig.features) {
    merged.features = { ...DEFAULT_CONFIG.features, ...userConfig.features }
    const memory = userConfig.features.memory
    // memory 是对象时与默认值合并（只写 {} 或只写其他键时 enabled 仍取默认值）；
    // 类型不对时保留原值，交给 normalizeMemoryConfig 告警并回退
    if (memory !== null && typeof memory === "object" && !Array.isArray(memory)) {
      merged.features.memory = { ...DEFAULT_CONFIG.features.memory, ...memory }
    }
  }
  if (userConfig.metrics) {
    merged.metrics = { ...DEFAULT_CONFIG.metrics, ...userConfig.metrics }
  }
  return merged
}

const ENV_PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/**
 * 展开字符串值中的 ${VAR}。
 *
 * 未定义的变量**保留原样**并记录，避免静默变成空值导致上报悄悄失效。
 */
export function expandEnvPlaceholders(value: any, missing: Set<string> = new Set()): any {
  if (typeof value === "string") {
    return value.replace(ENV_PLACEHOLDER, (whole, name: string) => {
      const env = process.env[name]
      if (env === undefined) {
        missing.add(name)
        return whole
      }
      return env
    })
  }
  if (Array.isArray(value)) return value.map((entry) => expandEnvPlaceholders(entry, missing))
  if (value !== null && typeof value === "object") {
    const out: Record<string, any> = {}
    for (const [key, entry] of Object.entries(value)) out[key] = expandEnvPlaceholders(entry, missing)
    return out
  }
  return value
}

/**
 * 按大小写精确匹配读取环境变量。
 *
 * Windows 上 process.env 的属性访问不区分大小写：读取 agentarts_project_id 也能读到
 * Agentarts_Project_Id 这类仅大小写不同的变量。配置键的"同名环境变量覆盖配置项"只应命中
 * 大小写完全一致的变量（例如 agentarts_project_id 是 AOM projectid 的配置键），否则各平台
 * 行为不一致。Object.keys 保留环境块里的原始大小写，据此做精确匹配，使 Windows 与 Linux 一致。
 * 沙箱环境变量（如 AGENTARTS_AGENT_PROJECT_ID）按同样的规则读取。
 */
export function readEnvExact(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): string | undefined {
  for (const key of Object.keys(env)) {
    if (key === name) return env[key]
  }
  return undefined
}

/** 支持用配置键名直接覆盖的环境变量（otel 段，键名与环境变量名完全一致） */
export const DIRECT_ENV_OTEL_KEYS = KNOWN_OTEL_KEYS.filter(
  (key) => !(DEPRECATED_OTEL_KEYS as readonly string[]).includes(key)
) as readonly string[]

/** 支持用同名环境变量覆盖的 features 布尔项（含输入输出采集开关） */
export const DIRECT_ENV_FEATURE_KEYS = ["debug", "captureMessageContent", "linkSubagentTrace"] as const

/** 支持用同名环境变量覆盖的 features 整数项及其取值范围 */
export const DIRECT_ENV_FEATURE_INTEGER_KEYS: Readonly<Record<string, { min: number; max: number }>> = {
  maxContentChars: { min: 0, max: 10_000_000 }
}

/** 支持用配置键名直接覆盖的 metrics 段环境变量 */
export const DIRECT_ENV_METRICS_KEYS: readonly string[] = KNOWN_METRICS_KEYS

/** 布尔型环境变量解析：true/false/1/0/yes/no（大小写不敏感），无法识别返回 undefined */
function parseEnvBoolean(raw: string): boolean | undefined {
  switch (raw.trim().toLowerCase()) {
    case "true":
    case "1":
    case "yes":
    case "on":
      return true
    case "false":
    case "0":
    case "no":
    case "off":
      return false
    default:
      return undefined
  }
}

/**
 * 按「配置键名即环境变量名」覆盖 otel 段（变量名区分大小写，见 readEnvExact）。
 *
 * 例：export agentarts_agentops_otel_agent_apm_enable=true
 *     export agentarts_agentops_apm_token=xxx
 * 布尔键做类型转换；无法识别的值告警并忽略该键，避免静默写错。
 */
export function applyDirectEnvOverrides(
  config: Record<string, any>,
  env: Readonly<Record<string, string | undefined>> = process.env
): Record<string, any> {
  const otel = { ...(config.otel ?? {}) }
  const features = { ...(config.features ?? {}) }
  const metrics = { ...(config.metrics ?? {}) }
  let otelChanged = false
  let featuresChanged = false
  let metricsChanged = false

  for (const key of DIRECT_ENV_OTEL_KEYS) {
    const raw = readEnvExact(key, env)
    if (raw === undefined || raw === "") continue
    if (key.endsWith("_enable")) {
      const parsed = parseEnvBoolean(raw)
      if (parsed === undefined) {
        console.warn(`[agentarts-dsh] env ${key} expects true/false, got "${raw}"; ignored`)
        continue
      }
      otel[key] = parsed
    } else {
      otel[key] = raw
    }
    otelChanged = true
  }

  for (const key of DIRECT_ENV_FEATURE_KEYS) {
    const raw = readEnvExact(key, env)
    if (raw === undefined || raw === "") continue
    const parsed = parseEnvBoolean(raw)
    if (parsed === undefined) {
      console.warn(`[agentarts-dsh] env ${key} expects true/false, got "${raw}"; ignored`)
      continue
    }
    features[key] = parsed
    featuresChanged = true
  }

  for (const [key, range] of Object.entries(DIRECT_ENV_FEATURE_INTEGER_KEYS)) {
    const raw = readEnvExact(key, env)
    if (raw === undefined || raw === "") continue
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < range.min || parsed > range.max) {
      console.warn(
        `[agentarts-dsh] env ${key} expects an integer in [${range.min}, ${range.max}], got "${raw}"; ignored`
      )
      continue
    }
    features[key] = parsed
    featuresChanged = true
  }

  for (const key of DIRECT_ENV_METRICS_KEYS) {
    const raw = readEnvExact(key, env)
    if (raw === undefined || raw === "") continue
    if ((METRICS_BOOLEAN_KEYS as readonly string[]).includes(key)) {
      const parsed = parseEnvBoolean(raw)
      if (parsed === undefined) {
        console.warn(`[agentarts-dsh] env ${key} expects true/false, got "${raw}"; ignored`)
        continue
      }
      metrics[key] = parsed
    } else if (key in METRICS_INTEGER_RANGES) {
      const range = METRICS_INTEGER_RANGES[key]
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || parsed < range.min || parsed > range.max) {
        console.warn(
          `[agentarts-dsh] env ${key} expects an integer in [${range.min}, ${range.max}], got "${raw}"; ignored`
        )
        continue
      }
      metrics[key] = parsed
    } else {
      metrics[key] = raw
    }
    metricsChanged = true
  }

  if (!otelChanged && !featuresChanged && !metricsChanged) return config
  const next: Record<string, any> = { ...config }
  if (otelChanged) next.otel = otel
  if (featuresChanged) next.features = features
  if (metricsChanged) next.metrics = metrics
  return next
}

/** 配置中布尔语义的字段路径（文件或 JSON 里可能被写成字符串） */
const BOOLEAN_CONFIG_PATHS: ReadonlyArray<readonly [string, string]> = [
  ["otel", "agentarts_agentops_otel_agent_apm_enable"],
  ["otel", "agentarts_agentops_otel_agent_aom_enable"],
  ["features", "debug"],
  ["features", "captureMessageContent"],
  ["features", "linkSubagentTrace"],
  ["metrics", "legacyMetrics"]
]

/**
 * 归一化布尔字段。
 *
 * - 字符串 "true"/"false"/"1"/"0"/"yes"/"no"/"on"/"off"（大小写不敏感）转成 boolean
 * - 无法识别的值告警并删除该键（回退到默认值），避免 "false" 被当作真值
 *   导致内容采集或上报开关行为与预期相反
 */
export function normalizeBooleanConfig<T extends Record<string, any>>(config: T): T {
  const out: Record<string, any> = { ...config }
  for (const [section, key] of BOOLEAN_CONFIG_PATHS) {
    const source = out[section]
    if (source === null || typeof source !== "object" || Array.isArray(source)) continue
    const target: Record<string, any> = { ...source }
    if (!(key in target)) continue
    const value = target[key]
    if (typeof value === "boolean") continue
    if (typeof value === "string") {
      const parsed = parseEnvBoolean(value)
      if (parsed !== undefined) {
        target[key] = parsed
        out[section] = target
        continue
      }
    }
    const fallback = (DEFAULT_CONFIG as Record<string, any>)[section]?.[key]
    console.warn(
      `[agentarts-dsh] ${section}.${key} expects a boolean, got ${JSON.stringify(value)}; using ${JSON.stringify(fallback)}`
    )
    if (typeof fallback === "boolean") target[key] = fallback
    else delete target[key]
    out[section] = target
  }
  return out as T
}

/**
 * 归一化 features.memory（记忆观测开关）。
 *
 * memory 必须是对象、enabled 必须是布尔（文件里写成字符串 "true" / "false" 也接受）；
 * 类型不对时告警并回退默认值，避免 "false" 被当成真值让记忆观测在用户以为已关闭时继续上报。
 */
export function normalizeMemoryConfig<T extends Record<string, any>>(config: T): T {
  const features = config.features
  if (features === null || typeof features !== "object" || Array.isArray(features)) return config
  if (!("memory" in features)) return config
  const value = features.memory
  const fallback = DEFAULT_CONFIG.features.memory
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (value.enabled === undefined || typeof value.enabled === "boolean") return config
    if (typeof value.enabled === "string") {
      const parsed = parseEnvBoolean(value.enabled)
      if (parsed !== undefined) {
        return { ...config, features: { ...features, memory: { ...value, enabled: parsed } } }
      }
    }
    console.warn(
      `[agentarts-dsh] features.memory.enabled expects a boolean, got ${JSON.stringify(value.enabled)}; using ${fallback.enabled}`
    )
    return { ...config, features: { ...features, memory: { ...value, enabled: fallback.enabled } } }
  }
  console.warn(`[agentarts-dsh] features.memory expects an object, got ${JSON.stringify(value)}; using the default`)
  return { ...config, features: { ...features, memory: { ...fallback } } }
}

/** 应用环境变量层：单键环境变量（同名配置项）→ 占位符展开 → 布尔归一化 */
function applyEnvLayer<T extends Record<string, any>>(config: T): T {
  const withDirect = applyDirectEnvOverrides(config) as T
  const missing = new Set<string>()
  const expanded = expandEnvPlaceholders(withDirect, missing) as T
  if (missing.size > 0) {
    console.warn(`[agentarts-dsh] undefined env placeholder(s) kept as-is: ${[...missing].join(", ")}`)
  }
  // 占位符可能展开成 "true"/"false" 字符串，展开后再归一化
  return normalizeMemoryConfig(normalizeBooleanConfig(expanded as Record<string, any>)) as T
}

/** 上报能力判定结果 */
export interface ReportingState {
  /** APM（trace）是否具备完整配置 */
  apmEnabled: boolean
  /** AOM（metric）是否具备完整配置 */
  aomEnabled: boolean
  /** 是否应该真正启用采集（enabled 且至少一路可用） */
  ready: boolean
  /** 声明启用但缺少必填项的描述，用于日志 */
  missing: string[]
}

/**
 * 判断当前配置是否真的能上报。
 *
 * `_enable` 为 true 但缺少必填项（端点/凭证）时不视为可用——
 * 否则插件会注册一堆钩子却永远发不出去，白白增加运行时开销。
 */
export function resolveReportingState(
  config: Record<string, any> | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env
): ReportingState {
  const otel = (config?.otel ?? {}) as Record<string, any>
  const missing: string[] = []

  const apmWanted = otel.agentarts_agentops_otel_agent_apm_enable === true
  const apmEnabled =
    apmWanted &&
    typeof otel.agentarts_agentops_apm_exporter_endpoint === "string" &&
    otel.agentarts_agentops_apm_exporter_endpoint !== "" &&
    typeof otel.agentarts_agentops_apm_token === "string" &&
    otel.agentarts_agentops_apm_token !== ""
  if (apmWanted && !apmEnabled) missing.push("APM (endpoint + token)")

  const aomWanted = otel.agentarts_agentops_otel_agent_aom_enable === true
  // 开启 AOM 时，除端点与凭证外还有三项必填：
  // - agentarts_project_id 既是 AOM 的 gRPC projectid 头，也是指标的必填公共 Label
  //   （agentarts_project_id），缺失时数据无法归属项目；
  // - agentarts_agent_project_id 是指标的必填公共 Label（智能体项目 ID），取自沙箱环境变量
  //   AGENTARTS_AGENT_PROJECT_ID 或配置项，缺失时数据无法归属到智能体项目；
  // - agent_resource_id 是指标的必填公共 Label resource_id，缺失时数据无法按智能体资源聚合。
  const aomEnabled =
    aomWanted &&
    typeof otel.agentarts_agentops_aom_exporter_endpoint === "string" &&
    otel.agentarts_agentops_aom_exporter_endpoint !== "" &&
    typeof otel.agentarts_agentops_aom_access_code === "string" &&
    otel.agentarts_agentops_aom_access_code !== "" &&
    typeof otel.agentarts_agentops_aom_prometheus_id === "string" &&
    otel.agentarts_agentops_aom_prometheus_id !== "" &&
    typeof otel.agentarts_project_id === "string" &&
    otel.agentarts_project_id !== "" &&
    resolveAgentProjectId(otel, env).value !== "" &&
    typeof otel.agent_resource_id === "string" &&
    otel.agent_resource_id !== ""
  if (aomWanted && !aomEnabled) {
    missing.push("AOM (endpoint + access code + prometheus id + project id + agent project id + resource id)")
  }

  const enabled = config?.enabled !== false
  return { apmEnabled, aomEnabled, ready: enabled && (apmEnabled || aomEnabled), missing }
}

/** 指标上报设置（归一化后的运行时视图，供 otel-reporter 使用） */
export interface MetricsSettings {
  exportIntervalSeconds: number
  maxConversationCardinality: number
  maxUserCardinality: number
  maxSeriesPerWindow: number
  legacyMetrics: boolean
}

/**
 * 把配置里的 metrics 段归一化为运行时设置：
 * 非法取值一律回退默认值（validateConfig 已在启动时给出告警），保证上报层拿到的总是合法值。
 */
export function resolveMetricsSettings(config: Record<string, any> | undefined): MetricsSettings {
  const raw = (config?.metrics ?? {}) as Record<string, any>
  const defaults = DEFAULT_CONFIG.metrics
  const integer = (key: string) => {
    const value = raw[key]
    const range = METRICS_INTEGER_RANGES[key]
    return typeof value === "number" && Number.isInteger(value) && value >= range.min && value <= range.max
      ? value
      : defaults[key as keyof typeof defaults] as number
  }
  const bool = (key: string) => {
    const value = raw[key]
    return typeof value === "boolean" ? value : (defaults[key as keyof typeof defaults] as boolean)
  }
  return {
    exportIntervalSeconds: integer("exportIntervalSeconds"),
    maxConversationCardinality: integer("maxConversationCardinality"),
    maxUserCardinality: integer("maxUserCardinality"),
    maxSeriesPerWindow: integer("maxSeriesPerWindow"),
    legacyMetrics: bool("legacyMetrics")
  }
}

/**
 * 去掉 UTF-8 BOM（\uFEFF）。
 *
 * Windows 记事本等编辑器保存 UTF-8 时会写入 BOM，而 JSON.parse 不接受它；
 * 若不处理，整份配置会被当作解析失败并回退默认值，表现为"配置被清空"。
 */
function stripBom(text: string) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * V8 对 JSON 语法错误给出的、确定不含配置原文的消息：`at position` 之前的文字全部是 V8 的固定措辞。
 * 不在此列的消息（带原文片段的 `Unexpected token 'x', ..."原文片段"... is not valid JSON`，
 * 以及将来 V8 新增的措辞）在 describeConfigError 里只保留位置。
 */
const CONTENT_FREE_JSON_ERROR =
  /^(?:Unexpected end of JSON input|(?:Expected (?:',' or '}' after property value|double-quoted property name|property name or '}'|':' after property name)|Unexpected non-whitespace character after JSON) in JSON at position \d+(?: \(line \d+ column \d+\))?)$/

/**
 * 配置解析错误的安全描述：只保留错误类别与位置，不回显配置原文。
 *
 * V8 的部分 JSON 解析错误会在消息里带出错位置附近的原文片段（`Unexpected token 'x', ..."原文片段"... is not valid JSON`），
 * 配置里有未加引号的凭据时，片段会随错误信息进入 DSH 主日志（该通道不经凭据脱敏）。
 * 片段的宽度随 V8 版本变化，也无法靠匹配引号把它剥掉（JSON 片段本身几乎必然含引号），
 * 因此对 SyntaxError 不信任消息正文：只有上表中确定不含原文的固定措辞原样保留，其余一律只取位置。
 * 其他错误（如文件读取失败）的消息不含配置内容，原样输出。
 */
export function describeConfigError(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error
  const raw = error instanceof Error ? error.message : String(error)
  if (name !== "SyntaxError") return `${name}: ${raw}`
  if (CONTENT_FREE_JSON_ERROR.test(raw)) return `${name}: ${raw}`
  const position = raw.match(/at position \d+(?: \(line \d+ column \d+\))?/)?.[0]
  return position ? `${name}: invalid JSON (${position})` : `${name}: invalid JSON`
}

/**
 * 启动加载：解析失败或文件缺失时回退默认配置（保持原有行为）。
 */
export function loadConfig(configPath = CONFIG_PATH) {
  try {
    if (fs.existsSync(configPath)) {
      const content = stripBom(fs.readFileSync(configPath, "utf-8"))
      const userConfig = JSON.parse(stripJsonComments(content))
      return applyEnvLayer(mergeConfig(userConfig))
    }
  } catch (error) {
    console.warn("[agentarts-dsh] Failed to load config, using defaults:", describeConfigError(error))
  }
  // 文件不存在时仍允许完全由环境变量提供配置
  return applyEnvLayer(DEFAULT_CONFIG)
}

/**
 * 严格读取（热重载用）：解析失败返回 error 而不落回默认配置，
 * 避免写入一半的文件被误当成「配置被清空」。
 */
export function readConfigStrict(configPath = CONFIG_PATH): { config?: Record<string, any>; error?: unknown } {
  let content: string
  try {
    content = stripBom(fs.readFileSync(configPath, "utf-8"))
  } catch (error) {
    return { error }
  }
  try {
    return { config: applyEnvLayer(mergeConfig(JSON.parse(stripJsonComments(content)))) }
  } catch (error) {
    return { error }
  }
}

// ── 拼写建议：Levenshtein 编辑距离 ─────────────────────────────────────
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return Infinity
  const prev = new Array<number>(b.length + 1)
  const curr = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]
  }
  return prev[b.length]
}

/** 在候选键中找最近的已知键（长键容忍距离 2，短键 1；找不到返回 undefined） */
export function nearestKey(candidate: string, keys: readonly string[]): string | undefined {
  let best: string | undefined
  let bestDistance = Infinity
  for (const key of keys) {
    const distance = editDistance(candidate, key)
    if (distance < bestDistance) {
      bestDistance = distance
      best = key
    }
  }
  if (best === undefined) return undefined
  const threshold = best.length >= 12 ? 2 : 1
  return bestDistance <= threshold ? best : undefined
}

function unknownKeyIssues(section: string, obj: Record<string, any>, knownKeys: readonly string[]): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  for (const key of Object.keys(obj)) {
    if (knownKeys.includes(key)) continue
    const suggestion = nearestKey(key, knownKeys)
    issues.push({
      field: `${section}.${key}`,
      message: suggestion
        ? `unknown config key (ignored); did you mean "${suggestion}"?`
        : `unknown config key (ignored)`
    })
  }
  return issues
}

/**
 * 校验配置（纯函数，无副作用）。返回告警列表；空数组表示配置有效。
 * 所有问题均为告警级：拼错字段静默失效是当前排障的最大痛点，这里集中提示。
 */
export function validateConfig(
  config: Record<string, any>,
  env: Readonly<Record<string, string | undefined>> = process.env
): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  issues.push(...unknownKeyIssues("config", config, KNOWN_ROOT_KEYS))

  // ── 类型与取值检查（根字段） ──
  if (config.enabled !== undefined && typeof config.enabled !== "boolean") {
    issues.push({ field: "enabled", message: `expected boolean, got ${typeof config.enabled}` })
  }
  if (config.agent_name !== undefined && typeof config.agent_name !== "string") {
    issues.push({ field: "agent_name", message: `expected string, got ${typeof config.agent_name}` })
  }
  if (config.outputDir !== undefined && typeof config.outputDir !== "string") {
    issues.push({ field: "outputDir", message: `expected string, got ${typeof config.outputDir}` })
  }

  // ── features ──
  if (config.features !== undefined) {
    if (typeof config.features !== "object" || config.features === null) {
      issues.push({ field: "features", message: `expected object, got ${typeof config.features}` })
    } else {
      issues.push(...unknownKeyIssues("features", config.features, KNOWN_FEATURES_KEYS))
      for (const key of ["debug", "captureMessageContent", "linkSubagentTrace"]) {
        const value = config.features[key]
        if (value !== undefined && typeof value !== "boolean") {
          issues.push({ field: `features.${key}`, message: `expected boolean, got ${typeof value}` })
        }
      }
      const retention = config.features.logRetentionDays
      if (
        retention !== undefined &&
        (typeof retention !== "number" || !Number.isInteger(retention) || retention < 0)
      ) {
        issues.push({
          field: "features.logRetentionDays",
          message: `expected a non-negative integer, got ${JSON.stringify(retention)}`
        })
      }
      const maxContentChars = config.features.maxContentChars
      if (
        maxContentChars !== undefined &&
        (typeof maxContentChars !== "number" || !Number.isInteger(maxContentChars) || maxContentChars < 0)
      ) {
        issues.push({
          field: "features.maxContentChars",
          message: `expected a non-negative integer (0 disables the limit), got ${JSON.stringify(maxContentChars)}`
        })
      }
      // 记忆观测开关：features.memory 必须是对象，enabled 必须是布尔
      const memory = config.features.memory
      if (memory !== undefined) {
        if (typeof memory !== "object" || memory === null || Array.isArray(memory)) {
          issues.push({ field: "features.memory", message: `expected object, got ${typeof memory}` })
        } else {
          issues.push(...unknownKeyIssues("features.memory", memory, KNOWN_MEMORY_KEYS))
          if (memory.enabled !== undefined && typeof memory.enabled !== "boolean") {
            issues.push({ field: "features.memory.enabled", message: `expected boolean, got ${typeof memory.enabled}` })
          }
        }
      }
    }
  }

  // ── 采集未开启时，otel 问题无运行意义 ──
  if (config.enabled === false) return issues

  // ── metrics ──
  if (config.metrics !== undefined) {
    if (typeof config.metrics !== "object" || config.metrics === null || Array.isArray(config.metrics)) {
      issues.push({ field: "metrics", message: `expected object, got ${typeof config.metrics}` })
    } else {
      // 已废弃的键仍按已知键识别（不报 unknown），下面单独给出可删除的提示
      issues.push(
        ...unknownKeyIssues("metrics", config.metrics, [...KNOWN_METRICS_KEYS, ...DEPRECATED_METRICS_KEYS])
      )
      for (const key of METRICS_BOOLEAN_KEYS) {
        const value = config.metrics[key]
        if (value !== undefined && typeof value !== "boolean") {
          issues.push({ field: `metrics.${key}`, message: `expected boolean, got ${typeof value}` })
        }
      }
      for (const [key, range] of Object.entries(METRICS_INTEGER_RANGES)) {
        const value = config.metrics[key]
        if (value === undefined) continue
        if (typeof value !== "number" || !Number.isInteger(value) || value < range.min || value > range.max) {
          issues.push({
            field: `metrics.${key}`,
            message: `expected an integer in [${range.min}, ${range.max}], got ${JSON.stringify(value)}; using the default`
          })
        }
      }
      // 已废弃的键：探针不再上报 CPU / 内存使用率，配置里写了也不会生效，提示用户删除
      for (const key of DEPRECATED_METRICS_KEYS) {
        if (config.metrics[key] !== undefined) {
          issues.push({
            field: `metrics.${key}`,
            message: "ignored: the probe no longer reports CPU / memory utilization; you can remove this key"
          })
        }
      }
    }
  }

  // ── otel ──
  const otel = config.otel
  if (otel === undefined || otel === null) {
    issues.push({ field: "otel", message: "missing: no traces or metrics will be reported" })
    return issues
  }
  if (typeof otel !== "object") {
    issues.push({ field: "otel", message: `expected object, got ${typeof otel}` })
    return issues
  }
  issues.push(...unknownKeyIssues("otel", otel, KNOWN_OTEL_KEYS))

  for (const key of OTel_BOOLEAN_KEYS) {
    const value = otel[key]
    if (value !== undefined && typeof value !== "boolean") {
      issues.push({ field: `otel.${key}`, message: `expected boolean, got ${typeof value}` })
    }
  }
  for (const key of KNOWN_OTEL_KEYS) {
    if ((OTel_BOOLEAN_KEYS as readonly string[]).includes(key)) continue
    const value = otel[key]
    if (value !== undefined && value !== null && typeof value !== "string") {
      issues.push({ field: `otel.${key}`, message: `expected string, got ${typeof value}` })
    }
  }

  // 写入 gRPC metadata 的值不能含控制字符：CR / LF 会破坏 header 边界（请求注入）。
  // 告警里不回显取值，避免凭据进入日志。
  for (const key of HEADER_VALUE_KEYS) {
    const value = otel[key]
    if (typeof value === "string" && /[\u0000-\u001f\u007f]/.test(value)) {
      issues.push({
        field: `otel.${key}`,
        message: "contains control characters (CR/LF); they will be stripped from the request header"
      })
    }
  }

  // 上报地址不做校验：域名、IP、域名:端口、IP:端口、带 http/https 协议都可接受，
  // 由 otel-reporter 的 toGrpcUrl 统一归一化。强制某种格式只会挡住合法部署形态。

  const apmEnabled = otel.agentarts_agentops_otel_agent_apm_enable === true
  const aomEnabled = otel.agentarts_agentops_otel_agent_aom_enable === true
  if (!apmEnabled && !aomEnabled) {
    issues.push({
      field: "otel",
      message: "both agentarts_agentops_otel_agent_apm_enable and agentarts_agentops_otel_agent_aom_enable are off; nothing will be reported"
    })
  }
  if (apmEnabled) {
    const missing: string[] = []
    if (!otel.agentarts_agentops_apm_token) missing.push("agentarts_agentops_apm_token")
    if (!otel.agentarts_agentops_apm_exporter_endpoint) missing.push("agentarts_agentops_apm_exporter_endpoint")
    if (missing.length > 0) {
      issues.push({
        field: "otel",
        message: `APM (traces) is enabled but missing: ${missing.join(", ")}`
      })
    }
  }
  if (aomEnabled) {
    const missing: string[] = []
    if (!otel.agentarts_agentops_aom_access_code) missing.push("agentarts_agentops_aom_access_code")
    if (!otel.agentarts_agentops_aom_exporter_endpoint) missing.push("agentarts_agentops_aom_exporter_endpoint")
    if (!otel.agentarts_agentops_aom_prometheus_id) missing.push("agentarts_agentops_aom_prometheus_id")
    if (!otel.agentarts_project_id) missing.push("agentarts_project_id")
    // 智能体项目 ID 是指标的必填公共 Label：沙箱环境变量 AGENTARTS_AGENT_PROJECT_ID 与配置项
    // 任一提供即可（沙箱变量优先），都没有时指标通道不会启用
    if (!resolveAgentProjectId(otel, env).value) missing.push("agentarts_agent_project_id")
    // resource_id 是指标的必填公共 Label：开启 AOM 时必填，未配置时指标通道不会启用
    if (!otel.agent_resource_id) missing.push("agent_resource_id")
    if (missing.length > 0) {
      issues.push({
        field: "otel",
        message: `AOM (metrics) is enabled but missing: ${missing.join(", ")}`
      })
    }
  }
  // 已废弃的键：资源类型改由配置提供、资源版本取运行中的 DSH 版本，
  // 配置里写了也不会生效，提示用户删除
  for (const key of DEPRECATED_OTEL_KEYS) {
    if (otel[key] !== undefined) {
      issues.push({
        field: `otel.${key}`,
        message: "ignored: resource version uses the running DSH version; you can remove this key"
      })
    }
  }
  // 资源类型：可配置（新旧平台取值不同），只对未知取值告警
  if (typeof otel.resource_type === "string" && otel.resource_type !== "") {
    if (!(KNOWN_RESOURCE_TYPES as readonly string[]).includes(otel.resource_type)) {
      issues.push({
        field: "otel.resource_type",
        message: `unknown resource type "${otel.resource_type}"; known: ${KNOWN_RESOURCE_TYPES.join(" | ")}`
      })
    }
  } else if (otel.resource_type !== undefined) {
    issues.push({ field: "otel.resource_type", message: "empty: falling back to the default resource type" })
  }
  for (const key of ["agent_resource_id"]) {
    if (otel[key] !== undefined && !otel[key]) {
      issues.push({ field: `otel.${key}`, message: "empty: the corresponding reported attribute will be blank" })
    }
  }
  return issues
}

/**
 * 监听配置文件变更（300ms 防抖）。仅在内容真正变化且解析成功时回调 onChange；
 * 解析失败回调 onError（保持当前配置不动）。返回停止函数。
 *
 * - 监听器异步出错（inotify 队列溢出、文件所在目录被删除等）时经 onWatcherError 上报并停止监听，
 *   不会成为宿主进程的未捕获异常。
 * - 收到 rename 事件后重新建立监听：编辑器「写临时文件 + rename 覆盖」的原子保存会让监听
 *   仍绑在旧文件上，Linux / macOS 上之后的热重载会静默失效。
 * - 文件被删除后重新建立监听会失败：按 rearmRetryDelaysMs 间隔重试（覆盖「先删旧文件再写新文件」
 *   的保存方式），期间文件重新出现则恢复监听并读取一次当前内容；重试用尽仍失败时经 onWatcherError
 *   上报，热重载失效不会被静默吞掉。文件暂时不存在不视为解析错误。
 */
/** 重新建立监听失败后的重试间隔 */
const REARM_RETRY_DELAYS_MS = [1_000, 2_000, 5_000]

function isMissingFileError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT"
}

export function watchConfig(
  configPath: string,
  onChange: (nextConfig: Record<string, any>) => void,
  onError?: (error: unknown) => void,
  onWatcherError?: (error: unknown) => void,
  rearmRetryDelaysMs: readonly number[] = REARM_RETRY_DELAYS_MS
): () => void {
  let last = JSON.stringify(readConfigStrict(configPath).config ?? loadConfig(configPath))
  let timer: NodeJS.Timeout | null = null
  let watcher: fs.FSWatcher | null = null
  let stopped = false
  /** 收到过 rename 但尚未重新监听 */
  let rearmWanted = false
  /** 上次重新监听时刻：限制频率，避免个别平台在建立监听时立刻上报 rename 造成循环 */
  let lastRearmAt = 0
  const REARM_MIN_INTERVAL_MS = 1000
  /** 重新建立监听失败后的剩余重试次数 */
  let rearmRetriesLeft = rearmRetryDelaysMs.length
  let rearmTimer: NodeJS.Timeout | null = null
  /**
   * 监听曾因文件不存在而中断：中断期间没有事件，恢复后要主动读一次文件，
   * 否则「删除后重建」写入的新配置要等到下一次修改才生效
   */
  let missedWhileMissing = false
  /** 监听失效只上报一次 */
  let failureReported = false

  /** 建立监听；失败时返回错误（通常是文件不存在） */
  const arm = (): unknown => {
    try {
      const created = fs.watch(configPath, (eventType) => {
        if (stopped) return
        if (eventType === "rename") rearmWanted = true
        schedule()
      })
      created.on("error", (error) => {
        if (watcher === created) watcher = null
        try {
          created.close()
        } catch {
          // 已关闭
        }
        if (!stopped) onWatcherError?.(error)
      })
      watcher = created
      return null
    } catch (error) {
      watcher = null
      return error
    }
  }

  const clearRearmTimer = () => {
    if (rearmTimer) clearTimeout(rearmTimer)
    rearmTimer = null
  }

  /** 关闭当前监听并重新建立，以跟踪被替换后的新文件 */
  const rearm = (): void => {
    lastRearmAt = Date.now()
    rearmWanted = false
    const previous = watcher
    watcher = null
    try {
      previous?.close()
    } catch {
      // 已关闭
    }
    const error = arm()
    if (error === null) {
      rearmRetriesLeft = rearmRetryDelaysMs.length
      if (missedWhileMissing) {
        missedWhileMissing = false
        schedule()
      }
      return
    }
    // 文件不存在（被删除）等原因无法重建监听：稍后重试，覆盖「先删旧文件再写新文件」的保存方式
    missedWhileMissing = true
    // 已有重试在等待时不再重复安排，避免重试次数被重复扣减
    if (rearmTimer) return
    if (rearmRetriesLeft > 0) {
      const delay = rearmRetryDelaysMs[rearmRetryDelaysMs.length - rearmRetriesLeft]
      rearmRetriesLeft -= 1
      rearmTimer = setTimeout(() => {
        rearmTimer = null
        if (!stopped) rearm()
      }, delay)
      rearmTimer.unref?.()
      return
    }
    if (!failureReported) {
      failureReported = true
      onWatcherError?.(error)
    }
  }

  const schedule = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(
      () => {
        timer = null
        if (stopped) return
        const { config, error } = readConfigStrict(configPath)
        if (error) {
          // 文件暂时不存在不算解析失败：等它重新出现后由重建的监听读取
          if (!isMissingFileError(error)) onError?.(error)
        } else {
          const serialized = JSON.stringify(config)
          if (serialized !== last) {
            last = serialized
            onChange(config!)
          }
        }
        // 文件被替换后重新监听；rename 时新文件可能尚未就位，这里再试一次
        if (rearmWanted || !watcher) {
          const wait = Math.max(0, REARM_MIN_INTERVAL_MS - (Date.now() - lastRearmAt))
          if (wait === 0) rearm()
          else {
            const late = setTimeout(() => {
              if (!stopped && (rearmWanted || !watcher)) rearm()
            }, wait + 50)
            late.unref?.()
          }
        }
      },
      300
    )
  }

  if (arm() !== null) {
    // 文件不存在或平台不支持：不监听
    return () => {}
  }
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    clearRearmTimer()
    const current = watcher
    watcher = null
    try {
      current?.close()
    } catch {
      // 已关闭
    }
  }
}

export function resolveOutputDir(config: { outputDir: string }) {
  let outputDir = config.outputDir
  if (outputDir.startsWith("~")) {
    outputDir = path.join(os.homedir(), outputDir.slice(1))
  }
  if (process.platform === "win32") {
    const msysMatch = outputDir.match(/^\/+([a-zA-Z])\/(.*)$/)
    if (msysMatch) {
      outputDir = path.join(`${msysMatch[1].toUpperCase()}:\\`, msysMatch[2])
    } else {
      const driveMatch = outputDir.match(/^([a-zA-Z]):\/(.*)$/)
      if (driveMatch) {
        outputDir = path.join(`${driveMatch[1].toUpperCase()}:\\`, driveMatch[2])
      }
    }
  }
  return outputDir
}
