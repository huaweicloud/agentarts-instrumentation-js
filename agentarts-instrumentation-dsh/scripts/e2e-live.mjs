#!/usr/bin/env node
// 平台侧回查（live）：用账号 AK/SK 调 AgentArts 观测 OpenAPI，确认探针上报的调用链已经在平台入库，
// 并按 span 属性断言，替代「到 AgentArts 观测页打开 span 详情逐个核对」这一手工步骤。
//
// 两种模式：
//   verify（默认）：不自己发数据，只回查平台上已有的调用链。用于真实 DSH 宿主跑完一轮对话之后的核对：
//                   给出会话 ID（E2E_LIVE_SESSION_ID），脚本找到这次会话的根 span，拉整棵树并断言。
//   harness：       先复用 scripts/e2e-harness.mjs 把一轮模拟对话发到真实网关（需要探针的上报凭证），
//                   再回查。用于验证「探针 → 平台 → 回查」整条闭环。模拟对话产出的 span 是确定的，
//                   所以 harness 模式按完整的类型集合（AGENT / STEP / LLM / TOOL / MEMORY）与父子挂靠关系断言；
//                   verify 模式回查的是真实会话，只要求一轮对话必然有的 AGENT 与 STEP。
//
// 门控：缺少任何凭据或 SDK 时打印 skip 原因并以退出码 0 结束，普通 CI 与 npm test 不受影响。
// 凭据只从环境变量读取，脚本不打印 AK / SK、探针上报凭证与对话内容（input / output / 属性取值）。
// devDependencies 里的 uuid 不是本脚本直接用的：@huaweicloud/huaweicloud-sdk-core 内部 require("uuid")
// 却没有在自己的 dependencies 里声明（见其 http/DefaultUserAgent.js），缺了它 SDK 会以 MODULE_NOT_FOUND 导入失败。
// 不要把它当成未使用的依赖删掉。
//
// 用法（在 agentarts-instrumentation-dsh 目录下）：
//   npm run e2e:live                                  # verify 模式，回查 E2E_LIVE_SESSION_ID 指定的会话
//   npm run e2e:live -- --mode=harness                # harness 模式，自发一轮对话后回查
//   npm run e2e:live -- --session=<id> --timeout=300  # 指定会话与轮询上限（秒）
// 退出码：0 通过或跳过；非 0 表示回查超时或断言失败。
//
// 环境变量：
//   必填（两种模式）
//     HUAWEICLOUD_SDK_AK / HUAWEICLOUD_SDK_SK   账号访问密钥（只用于查询，与探针上报凭证无关）
//   可选
//     HUAWEICLOUD_SDK_PROJECT_ID   IAM 项目 ID（AOM 查询用）；缺省时通过 IAM 自动解析该区域的项目
//     AGENTARTS_REGION             区域，缺省 cn-southwest-2
//     agent_resource_id            智能体 ID（平台按它过滤）；verify 模式缺省时不过滤
//     agentarts_agentops_aom_prometheus_id   AOM 的 Prometheus 实例 ID；缺省时从探针配置读取
//     E2E_LIVE_SESSION_ID          verify 模式要回查的会话 ID（gen_ai.conversation.id）
//     E2E_LIVE_TIMEOUT             轮询上限（秒），缺省 300（调用链索引有分钟级延迟，指标还要等一个导出周期）
//     E2E_LIVE_OUTPUT              结果 JSON 的写入路径，缺省 ./e2e-live-result.json（传 "" 不写文件）
//   harness 模式还需要探针的上报凭证：agentarts_agentops_apm_token、agentarts_agentops_apm_exporter_endpoint，
//   以及 agent_resource_id（既是上报的 resource_id，也是回查的过滤条件）。
//
// 说明：平台对调用链有分钟级索引延迟，脚本按固定间隔轮询直到超时。
// 指标回查（AOM）：同样用 AK/SK 签名调 AOM 的 Prometheus 查询接口（按 AgentArts 的 Prometheus 实例 ID 定位），
// 以会话 ID 过滤 genai_* 指标，断言 span_kind 集合与公共 Label resource_id。
// AOM 以账号在该区域的 IAM 项目为准，脚本通过 IAM 自动解析项目 ID，不依赖探针配置里的 agentarts_project_id。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import https from "node:https"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const HARNESS = path.join(PKG_DIR, "scripts", "e2e-harness.mjs")

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, ...rest] = arg.replace(/^--/, "").split("=")
    return [key, rest.length ? rest.join("=") : "true"]
  })
)
const MODE = args.mode ?? process.env.E2E_LIVE_MODE ?? "verify"
const SESSION_ID = args.session ?? process.env.E2E_LIVE_SESSION_ID ?? ""
const TIMEOUT_MS = Number(args.timeout ?? process.env.E2E_LIVE_TIMEOUT ?? 300) * 1000
const POLL_INTERVAL_MS = 10_000
/** harness 子进程的最长运行时间：要覆盖探针的关闭预算（两通道各 35 s）与导出重试，不能比它短 */
const HARNESS_KILL_MS = 150_000
const OUTPUT = args.output ?? process.env.E2E_LIVE_OUTPUT ?? path.join(PKG_DIR, "e2e-live-result.json")
const REGION = args.region ?? process.env.AGENTARTS_REGION ?? "cn-southwest-2"

const ok = (message) => console.log(`  ok   ${message}`)
const fail = (message) => {
  console.error(`  FAIL ${message}`)
  process.exitCode = 1
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** SDK 的 AK/SK 签名器（loadClient 里动态加载；AOM 的 Prometheus 查询接口 SDK 未收录，需要自己签名） */
let AKSKSigner = null

/** AOM 查询的配置：真实 IAM 项目（loadClient 里解析）、Prometheus 实例 ID、签名后的 GET 函数 */
const aom = {
  host: `aom.${REGION}.myhuaweicloud.com`,
  projectId: process.env.HUAWEICLOUD_SDK_PROJECT_ID || "",
  promId: process.env.agentarts_agentops_aom_prometheus_id || readProbeConfigValue("agentarts_agentops_aom_prometheus_id") || "",
  signedGet: null
}

/** SDK 响应对象的键是 snake_case（subscribe_apm_response / span_list）；同时兼容 camelCase 以防 SDK 升级 */
function pick(object, snakeKey) {
  if (!object) return undefined
  if (snakeKey in object) return object[snakeKey]
  const camelKey = snakeKey.replace(/_([a-z0-9])/g, (_, char) => char.toUpperCase())
  return object[camelKey]
}

/** 按类型计数并按数量降序，例如 "LLM×98 | TOOL×91 | STEP×44 | MEMORY×14 | AGENT×1" */
function summarizeSpanTypes(spans) {
  const counts = {}
  for (const span of spans) {
    const type = pick(span, "span_type") ?? "UNKNOWN"
    counts[type] = (counts[type] ?? 0) + 1
  }
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([type, count]) => `${type}×${count}`)
    .join(" | ")
}

/** 读取探针配置里的非敏感字段（用于补默认值）；不读取、不返回 token / access code */
function readProbeConfigValue(key) {
  try {
    const configPath = path.join(os.homedir(), ".dsh", "plugins", "agentarts-instrumentation-dsh", "config.json")
    if (!fs.existsSync(configPath)) return undefined
    const match = fs.readFileSync(configPath, "utf8").match(new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`))
    return match?.[1] || undefined
  } catch {
    return undefined
  }
}

/** 把错误整理成一行：只保留状态码与错误消息，不输出可能含凭据的请求细节 */
function describeError(error) {
  const status = error?.statusCode ?? error?.response?.status ?? error?.status
  const code = error?.errorCode ?? error?.response?.data?.error_code
  const message = error?.errorMsg ?? error?.response?.data?.error_msg ?? error?.message ?? String(error)
  return [status && `status=${status}`, code && `code=${code}`, `msg=${String(message).split("canonical_request")[0].slice(0, 300)}`]
    .filter(Boolean)
    .join(" ")
}

// ── 1. 门控 ─────────────────────────────────────────────────────────────────
async function loadClient() {
  const missing = ["HUAWEICLOUD_SDK_AK", "HUAWEICLOUD_SDK_SK"].filter((key) => !process.env[key])
  if (missing.length) return { skip: `missing env ${missing.join(", ")}` }
  if (MODE !== "verify" && MODE !== "harness") return { skip: `unknown mode "${MODE}"` }
  if (MODE === "verify" && !SESSION_ID) return { skip: "missing --session=<id> or E2E_LIVE_SESSION_ID (verify mode)" }
  let sdk
  try {
    sdk = await import("@huaweicloud/huaweicloud-sdk-agentarts")
  } catch (error) {
    // SDK 自身缺失与它的依赖缺失（例如上面提到的 uuid）都是 MODULE_NOT_FOUND，指出真正找不到的模块
    const missing = String(error?.message ?? "").match(/Cannot find (?:package|module) '([^']+)'/)?.[1]
    return {
      skip: `@huaweicloud/huaweicloud-sdk-agentarts cannot be loaded (${missing ? `missing module ${missing}` : (error.code ?? "import failed")}); run npm install`
    }
  }
  const { BasicCredentials } = await import("@huaweicloud/huaweicloud-sdk-core/auth/BasicCredentials.js")
  AKSKSigner = (await import("@huaweicloud/huaweicloud-sdk-core/auth/AKSKSigner.js")).AKSKSigner
  const credentials = () =>
    new BasicCredentials()
      .withAk(process.env.HUAWEICLOUD_SDK_AK)
      .withSk(process.env.HUAWEICLOUD_SDK_SK)
      .withProjectId(process.env.HUAWEICLOUD_SDK_PROJECT_ID || undefined)
  const client = sdk.AgentArtsClient.newBuilder()
    .withCredential(credentials())
    .withEndpoint(`https://agentarts.${REGION}.myhuaweicloud.com`)
    .build()
  // AOM 的查询以账号在该区域的 IAM 项目为准：没有显式给出项目 ID 时向 IAM 解析，而不是读探针配置
  // （配置里的 agentarts_project_id 只用于上报时的 projectid 头，可能与账号的真实项目不一致）
  if (!aom.projectId) {
    const projects = await signedGet(`iam.myhuaweicloud.com`, "/v3/auth/projects", {}, credentials())
    const project = JSON.parse(projects.body).projects?.find((entry) => entry.name === REGION)
    if (!project?.id) return { skip: `could not resolve the IAM project for region ${REGION} from IAM` }
    aom.projectId = project.id
  }
  aom.signedGet = (pathAndQuery) =>
    signedGet(aom.host, pathAndQuery.path, pathAndQuery.query, credentials().withProjectId(aom.projectId))
  return { client, sdk }
}

/**
 * 用 AK/SK 签名发一个 GET 请求（SDK-HMAC-SHA256）。query 以对象传入：签名器按 SDK 的规则排序、编码后再签名，
 * 必须与实际发出的 query string 一致，否则网关会报 verify ak sk signature failed。
 * 返回 { status, body }；错误信息里不含凭据。
 */
async function signedGet(host, path, query, credential) {
  const signed = AKSKSigner.sign(
    { method: "GET", endpoint: `https://${host}${path}`, headers: { "Content-Type": "application/json" }, queryParams: query },
    credential
  )
  const queryString = new URLSearchParams(query).toString()
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        hostname: host,
        port: 443,
        path: queryString ? `${path}?${queryString}` : path,
        method: "GET",
        headers: { "Content-Type": "application/json", ...signed }
      },
      (response) => {
        let body = ""
        response.on("data", (chunk) => (body += chunk))
        response.on("end", () => resolve({ status: response.statusCode, body }))
      }
    )
    request.on("error", reject)
    request.end()
  })
}

// ── 2. 回查：session_id 找根 span → trace_id 拉整棵树 ───────────────────────
/**
 * 查询某会话的根 span 列表。平台给每个 span（不只是根）都带 session_id，只按会话查会返回整棵树的全部子 span，
 * 长会话的根 span 会落在第一页之外；因此再按 span_type=AGENT 过滤，结果只剩根 span（多轮对话会有多个，按时间倒序）。
 */
async function listSessionRoots(client, sdk, { sessionId, resourceId, startTime, endTime }) {
  const body = new sdk.ListOpsTraceRequestBody()
    .withStartTime(startTime)
    .withEndTime(endTime)
    .withSessionId(sessionId)
    .withSpanType("AGENT")
    .withPageNo(1)
    .withPageSize(50)
  if (resourceId) body.withResourceId(resourceId)
  const response = await client.listOpsTrace(new sdk.ListOpsTraceRequest().withBody(body))
  return pick(response, "span_list") ?? []
}

/** 轮询直到该会话的根 span 入库，返回最新一轮的 trace_id（根 span 在 turn 结束时才结束，入库可能晚于子 span） */
async function waitForRootTraceId(client, sdk, query) {
  const deadline = Date.now() + TIMEOUT_MS
  let attempt = 0
  while (Date.now() <= deadline) {
    attempt++
    const roots = await listSessionRoots(client, sdk, query)
    const root = roots[0]
    if (root?.trace_id) {
      ok(`第 ${attempt} 次轮询命中根 span${roots.length > 1 ? `（该会话共 ${roots.length} 轮，回查最新一轮）` : ""}：trace_id=${root.trace_id}`)
      return root.trace_id
    }
    console.log(`       等待平台索引（${attempt}）：session ${query.sessionId} 尚无根 span`)
    await sleep(POLL_INTERVAL_MS)
  }
  return undefined
}

/** 解析 metadata：平台把 span 属性放在 metadata.spanAttributes（JSON 字符串）里 */
function spanAttributes(span) {
  try {
    const parsed = JSON.parse(pick(span, "metadata") ?? "{}")
    const attributes = parsed.spanAttributes
    return attributes && typeof attributes === "object" && !Array.isArray(attributes) ? attributes : {}
  } catch {
    return {}
  }
}

// ── 3. 断言 ─────────────────────────────────────────────────────────────────
/**
 * 期望的 span 类型：一轮对话必然有 AGENT 根 span 与 STEP；LLM / TOOL / MEMORY 取决于对话内容，
 * 但 harness 模式的模拟对话（LLM 流式调用 + 工具调用 + 三次 memory 调用）是确定的，必须全部入库
 */
const expectedSpanTypes = () => (MODE === "harness" ? ["AGENT", "STEP", "LLM", "TOOL", "MEMORY"] : ["AGENT", "STEP"])

/** harness 模式的层级契约：子 span 类型 → 允许挂靠的父 span 类型（与 scripts/e2e-smoke.mjs 的断言一致） */
const HARNESS_PARENT_TYPES = { STEP: ["AGENT"], LLM: ["STEP"], TOOL: ["STEP"], MEMORY: ["STEP", "TOOL"] }

function assertTraceTree(spans, sessionId) {
  const types = new Set(spans.map((span) => pick(span, "span_type")))
  for (const type of expectedSpanTypes()) {
    if (types.has(type)) ok(`调用链包含 ${type} 类型的 span`)
    else fail(`调用链缺少 ${type} 类型的 span（实际：${[...types].join(", ") || "无"}）`)
  }
  const root = spans.find((span) => pick(span, "span_type") === "AGENT")
  if (!root) {
    fail("没有 AGENT 根 span")
    return
  }
  if (pick(root, "span_name")?.startsWith("invoke_agent")) ok(`根 span 名称为 invoke_agent（${pick(root, "span_name")}）`)
  else fail(`根 span 名称不是 invoke_agent：${pick(root, "span_name")}`)
  if (pick(root, "session_id") === sessionId) ok(`根 span 的 session_id 与会话 ID 一致`)
  else fail(`根 span 的 session_id 不一致：期望 ${sessionId}，实际 ${pick(root, "session_id")}`)
  const attrs = spanAttributes(root)
  if (attrs["gen_ai.conversation.id"] === sessionId) ok(`根 span 属性 gen_ai.conversation.id 与会话 ID 一致`)
  else fail(`根 span 属性 gen_ai.conversation.id 不一致：期望 ${sessionId}，实际 ${attrs["gen_ai.conversation.id"]}`)
  for (const key of ["gen_ai.span.kind", "gen_ai.operation.name", "gen_ai.resource.id", "probe_version"]) {
    if (attrs[key] !== undefined) ok(`根 span 带属性 ${key}`)
    else fail(`根 span 缺少属性 ${key}`)
  }
  // 每个子 span 都应挂在某个父 span 之下（parent_span_id 非空），根 span 除外
  const children = spans.filter((span) => span !== root)
  const orphan = children.filter((span) => !pick(span, "parent_span_id"))
  if (orphan.length === 0) ok(`${children.length} 个子 span 都有 parent_span_id`)
  else fail(`${orphan.length} 个子 span 没有 parent_span_id`)
  // harness 模式的对话是确定的：再按 span_id 核对父子挂靠关系是否在入库后保持
  if (MODE === "harness") assertHarnessHierarchy(spans, children)
  return { spanTypes: [...types] }
}

/** harness 模式：每个子 span 的 parent_span_id 必须指向本棵树内的 span，且父子类型符合探针的挂靠契约 */
function assertHarnessHierarchy(spans, children) {
  const byId = new Map(spans.map((span) => [pick(span, "span_id"), span]))
  const dangling = children.filter((span) => !byId.has(pick(span, "parent_span_id")))
  if (dangling.length === 0) ok("每个子 span 的 parent_span_id 都指向本棵树内的 span")
  else fail(`${dangling.length} 个子 span 的 parent_span_id 不在本棵树内，例如 ${pick(dangling[0], "span_name")}`)
  const describe = (span) => `${pick(span, "span_name")}（${pick(span, "span_type")}）`
  const misplaced = children.filter((span) => {
    const allowed = HARNESS_PARENT_TYPES[pick(span, "span_type")]
    const parent = byId.get(pick(span, "parent_span_id"))
    return Boolean(allowed && parent && !allowed.includes(pick(parent, "span_type")))
  })
  if (misplaced.length === 0) ok("子 span 的挂靠层级符合契约：STEP → AGENT，LLM / TOOL → STEP，MEMORY → STEP 或 TOOL")
  else {
    const first = misplaced[0]
    fail(`${misplaced.length} 个子 span 的父 span 类型不符，例如 ${describe(first)} 挂在 ${describe(byId.get(pick(first, "parent_span_id")))} 之下`)
  }
}

// ── 3b. 指标回查（AOM）──────────────────────────────────────────────────────
/** 查 AOM 里某个 PromQL 在最近一段时间的区间数据；返回 Prometheus 格式的 result 数组 */
async function queryAom(promql, { lookbackMs, stepSeconds }) {
  const now = Math.floor(Date.now() / 1000)
  const response = await aom.signedGet({
    path: `/v1/${aom.projectId}/${aom.promId}/aom/api/v1/query_range`,
    query: { query: promql, start: String(now - Math.ceil(lookbackMs / 1000)), end: String(now), step: String(stepSeconds) }
  })
  if (response.status !== 200) throw new Error(`AOM query_range HTTP ${response.status}: ${response.body.slice(0, 200)}`)
  const parsed = JSON.parse(response.body)
  if (parsed.status !== "success") throw new Error(`AOM query_range failed: ${JSON.stringify(parsed).slice(0, 200)}`)
  return parsed.data?.result ?? []
}

/**
 * 等待该会话的 genai_call_count 入库并断言。指标按 60 s 周期导出、AOM 还有入库延迟，所以也要轮询。
 * 用 conversation_id 过滤到这次会话；没有 conversation_id 的序列（空闲心跳、AGENT 根 span）不计入。
 */
async function waitForMetrics(sessionId, lookbackMs) {
  const promql = `genai_call_count{conversation_id="${sessionId}"}`
  const deadline = Date.now() + TIMEOUT_MS
  let attempt = 0
  let series = []
  while (Date.now() <= deadline) {
    attempt++
    try {
      series = await queryAom(promql, { lookbackMs, stepSeconds: 60 })
    } catch (error) {
      fail(`AOM 查询失败：${error.message}`)
      return
    }
    if (series.length > 0) break
    console.log(`       等待指标入库（${attempt}）：${promql} 尚无数据`)
    await sleep(POLL_INTERVAL_MS)
  }
  if (series.length === 0) {
    fail(`平台在 ${TIMEOUT_MS / 1000}s 内没有入库会话 ${sessionId} 的 genai_call_count（指标导出周期默认 60 s，可加大 --timeout 重试）`)
    return
  }
  ok(`第 ${attempt} 次轮询命中 ${series.length} 条 genai_call_count 序列：${series.map((s) => s.metric.span_kind).join(" | ")}`)
  const spanKinds = new Set(series.map((s) => s.metric.span_kind))
  // harness 模式的模拟对话必然有工具调用与三次 memory 调用，这两类序列也必须入库
  const requiredKinds = MODE === "harness" ? ["STEP", "LLM", "TOOL", "MEMORY"] : ["STEP", "LLM"]
  for (const kind of requiredKinds) {
    if (spanKinds.has(kind)) ok(`指标包含 span_kind=${kind} 的序列`)
    else fail(`指标缺少 span_kind=${kind} 的序列（实际：${[...spanKinds].join(", ") || "无"}）`)
  }
  // 公共 Label：resource_id 必须出现在每条序列上。IAM 项目 ID 不再作为 Label 上报（一个项目对应一个 Prometheus 实例，
  // 数据按 gRPC projectid 头归属）。harness 模式的数据来自当前构建的 dist/plugin.mjs，仍携带该 Label 即判失败；
  // verify 模式回查的是真实 DSH 宿主里的会话，宿主安装的可能是旧版本探针（≤ 1.1.0-rc.5 仍携带），只提示不判失败
  const missingResource = series.filter((s) => !s.metric.resource_id)
  if (missingResource.length === 0) ok(`每条序列都带 resource_id=${series[0].metric.resource_id?.slice(0, 8)}…`)
  else fail(`${missingResource.length} 条序列缺少 resource_id`)
  const withProjectLabel = series.filter((s) => s.metric.agentarts_project_id).length
  if (withProjectLabel === 0) ok("数据点不携带 agentarts_project_id（IAM 项目 ID 只走 projectid 头，与当前指标口径一致）")
  else if (MODE === "harness") fail(`${withProjectLabel} 条序列仍带 agentarts_project_id：当前构建的探针不应再上报该 Label`)
  else console.log(`       注意：${withProjectLabel} 条序列仍带 agentarts_project_id（真实宿主里安装的可能是旧版本探针，≤ 1.1.0-rc.5 仍携带该 Label）`)
  // model_name 只在 span_kind=LLM 的序列上上报；AGENT / TOOL / STEP / MEMORY 不携带该 Label
  const misplacedModelName = series.filter((s) => ("model_name" in s.metric) !== (s.metric.span_kind === "LLM"))
  if (misplacedModelName.length === 0) ok("model_name 只出现在 span_kind=LLM 的序列上（非 LLM 不携带）")
  else fail(`${misplacedModelName.length} 条序列的 model_name 携带情况不符，例如 span_kind=${misplacedModelName[0].metric.span_kind}`)
  // 每条序列至少有一个值大于 0 的数据点（调用计数）
  const nonZero = series.filter((s) => (s.values ?? []).some(([, value]) => Number(value) > 0))
  if (nonZero.length === series.length) ok(`每条序列都有非零数据点（${series.map((s) => `${s.metric.span_kind}=${s.values.slice(-1)[0]?.[1]}`).join(", ")}）`)
  else fail(`${series.length - nonZero.length} 条序列没有任何非零数据点`)
  // Token 指标：只应出现在 span_kind=LLM 上
  try {
    const tokens = await queryAom(`genai_token_usage_count{conversation_id="${sessionId}"}`, { lookbackMs, stepSeconds: 60 })
    const kinds = new Set(tokens.map((s) => s.metric.span_kind))
    if (tokens.length === 0) ok(`genai_token_usage_count 本会话无数据（对话中可能没有 LLM 调用）`)
    else if (kinds.size === 1 && kinds.has("LLM")) {
      ok(`genai_token_usage_count ${tokens.length} 条序列，只在 span_kind=LLM 上`)
      // usage_type 为受控的 4 类取值。harness 的模拟用量是 inputTokens 12 + cacheReadTokens 3 + outputTokens 7、没有缓存写入，
      // 所以平台上必须是 input 15 / output 7 / cache_read 3，且不应出现 cache_creation 数据点（与 e2e-smoke 的本地断言一致）
      const USAGE_TYPES = ["input", "output", "cache_read", "cache_creation"]
      const usageTypes = [...new Set(tokens.map((s) => s.metric.usage_type))].sort()
      const unknown = usageTypes.filter((type) => !USAGE_TYPES.includes(type))
      if (unknown.length > 0) fail(`genai_token_usage_count 出现约定外的 usage_type：${unknown.join(", ")}`)
      else ok(`usage_type 取值限于 ${USAGE_TYPES.join(" / ")}（本会话：${usageTypes.join(", ") || "无"}）`)
      if (MODE === "harness") {
        // 取区间内各步的最大值：探针退出后序列不再有新样本，最后一步可能已超出 staleness 窗口
        const peakOf = (s) => Math.max(0, ...(s.values ?? []).map(([, value]) => Number(value)).filter(Number.isFinite))
        const usage = Object.fromEntries(tokens.map((s) => [s.metric.usage_type, peakOf(s)]))
        if (usage.input === 15 && usage.output === 7 && usage.cache_read === 3 && usage.cache_creation === undefined)
          ok("genai_token_usage_count{span_kind=LLM}：input 15（含缓存读 3）、output 7、cache_read 3，无 cache_creation（与 harness 模拟用量一致）")
        else fail(`genai_token_usage_count{span_kind=LLM} 与 harness 模拟用量不符：${JSON.stringify(usage)}`)
      }
    }
    else fail(`genai_token_usage_count 出现在非 LLM 的 span_kind 上：${[...kinds].join(", ")}`)
  } catch (error) {
    fail(`AOM 查询 genai_token_usage_count 失败：${error.message}`)
  }
}

// ── 4. harness 模式：先把一轮对话发到真实网关 ───────────────────────────────
function runHarness(sessionId) {
  const apmToken = process.env.agentarts_agentops_apm_token
  const apmEndpoint = process.env.agentarts_agentops_apm_exporter_endpoint
  const resourceId = process.env.agent_resource_id
  if (!apmToken || !apmEndpoint || !resourceId) {
    return { skip: "harness mode needs agentarts_agentops_apm_token, agentarts_agentops_apm_exporter_endpoint and agent_resource_id" }
  }
  // 指标通道（AOM）：三项上报凭证齐全时才开启；缺任一项只回查调用链
  const aomReady = ["agentarts_agentops_aom_access_code", "agentarts_agentops_aom_exporter_endpoint", "agentarts_agentops_aom_prometheus_id", "agentarts_project_id"].every(
    (key) => process.env[key]
  )
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-e2e-live-home-"))
  // 与 e2e-smoke.mjs 一致：隔离 HOME，让插件的配置目录与日志落在临时目录；凭据只经环境变量传给子进程
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    agentarts_agentops_otel_agent_apm_enable: "true",
    agentarts_agentops_otel_agent_aom_enable: aomReady ? "true" : "false",
    agentarts_agentops_apm_token: apmToken,
    agentarts_agentops_apm_exporter_endpoint: apmEndpoint,
    agent_resource_id: resourceId,
    agent_name: `e2e-live-${sessionId}`,
    // 指标按固定周期导出；harness 只跑一轮对话，用最小周期让最终导出尽快发生
    exportIntervalSeconds: "10"
  }
  for (const key of Object.keys(env)) {
    // 回查用的账号 AK/SK 与沙箱项目变量都不传给探针子进程：探针用不到，也不该出现在它的进程环境里
    if (key.startsWith("AGENTARTS_") || key.startsWith("HUAWEICLOUD_SDK_") || key === "AGENT_VERSION") delete env[key]
  }
  return new Promise((resolve) => {
    // harness 的会话 ID 固定为 e2e-session；这里通过 E2E_LIVE_SESSION_ID 让它带上唯一后缀，便于在平台上精确定位
    const child = spawn(process.execPath, [HARNESS], {
      cwd: PKG_DIR,
      env: { ...env, E2E_LIVE_SESSION_ID: sessionId },
      stdio: ["ignore", "pipe", "pipe"]
    })
    let stderr = ""
    child.stdout.on("data", () => {})
    child.stderr.on("data", (chunk) => (stderr += chunk))
    // 探针卸载时的关闭预算是两条通道各 35 s，导出重试总时长为 3 × 30 s + 10 s 退避；APM 接入网关从部分网络发起的
    // 新连接会间歇性超时，一次导出失败再重试就可能用掉 20 s 以上。定时器必须覆盖这段预算，否则子进程会在
    // 最终导出完成前被 kill，数据根本没发出去（表现为回查一直超时）。
    const timer = setTimeout(() => child.kill(), HARNESS_KILL_MS)
    child.on("exit", (code, signal) => {
      clearTimeout(timer)
      fs.rmSync(home, { recursive: true, force: true })
      resolve({ code, signal, killed: Boolean(signal), stderr, aomReady })
    })
  })
}

// ── 5. 主流程 ───────────────────────────────────────────────────────────────
async function main() {
  console.log(`== DSH 探针平台侧回查（${MODE} 模式）==`)
  const loaded = await loadClient()
  if (loaded.skip) {
    console.log(`  skip ${loaded.skip}`)
    return
  }
  const { client, sdk } = loaded
  const resourceId = process.env.agent_resource_id ?? ""
  const now = Date.now()
  // 回查窗口：verify 模式回查历史会话，放宽到 24 h；harness 模式是刚发出的数据
  const lookbackMs = MODE === "harness" ? 3600_000 : 24 * 3600_000
  let sessionId = SESSION_ID
  let metricsSent = true

  if (MODE === "harness") {
    sessionId = `e2e-live-${now}`
    const harness = await runHarness(sessionId)
    if (harness.skip) {
      console.log(`  skip ${harness.skip}`)
      return
    }
    if (harness.killed) {
      fail(`harness 子进程在 ${HARNESS_KILL_MS / 1000}s 内没有退出，已被终止：探针的最终导出可能卡在接入网关（网络抖动），这次的数据没有发出`)
      return
    }
    if (harness.code !== 0) {
      fail(`harness 子进程退出码 ${harness.code}：${harness.stderr.trim().split("\n").slice(-3).join(" | ")}`)
      return
    }
    metricsSent = harness.aomReady
    ok(`已通过 harness 发出一轮模拟对话（会话 ${sessionId}，指标通道${metricsSent ? "已开启" : "未开启：缺少 AOM 上报凭证"}）`)
  }

  console.log(`  回查会话 ${sessionId}（region=${REGION}${resourceId ? `，resource=${resourceId.slice(0, 8)}…` : ""}），轮询上限 ${TIMEOUT_MS / 1000}s`)
  const query = { sessionId, resourceId, startTime: now - lookbackMs, endTime: now + 60_000 }
  let traceId
  try {
    traceId = await waitForRootTraceId(client, sdk, query)
  } catch (error) {
    fail(`ListOpsTrace 调用失败：${describeError(error)}`)
    return
  }
  if (!traceId) {
    fail(`平台在 ${TIMEOUT_MS / 1000}s 内没有索引到会话 ${sessionId} 的调用链（导出周期与索引延迟都可能导致，可加大 --timeout 重试）`)
    return
  }

  let spans
  try {
    const detail = await client.showOpsTrace(new sdk.ShowOpsTraceRequest().withTraceId(traceId))
    spans = pick(detail, "span_list") ?? []
  } catch (error) {
    fail(`ShowOpsTrace 调用失败：${describeError(error)}`)
    return
  }
  ok(`ShowOpsTrace 返回 ${spans.length} 个 span：${summarizeSpanTypes(spans)}`)
  const trace = assertTraceTree(spans, sessionId)

  // 调用链入库后再查指标：指标按周期导出，入库晚于调用链
  if (!aom.promId) {
    console.log("  skip 指标回查：没有 AOM Prometheus 实例 ID（设置 agentarts_agentops_aom_prometheus_id 后可回查指标）")
  } else if (!metricsSent) {
    console.log("  skip 指标回查：本次 harness 未开启指标通道")
  } else {
    console.log(`  回查指标（AOM 实例 ${aom.promId.slice(0, 8)}…，项目 ${aom.projectId.slice(0, 8)}…）`)
    await waitForMetrics(sessionId, lookbackMs)
  }

  if (OUTPUT) {
    // 结果文件只放结构信息：span 类型 / 名称 / 耗时 / 属性键，不放 input / output 与属性取值
    const summary = {
      mode: MODE,
      region: REGION,
      sessionId,
      traceId,
      generatedAt: new Date(now).toISOString(),
      spans: spans.map((span) => ({
        type: pick(span, "span_type"),
        name: pick(span, "span_name"),
        durationMs: span.duration,
        attributeKeys: Object.keys(spanAttributes(span)).sort()
      })),
      metrics: { aomPrometheusInstance: aom.promId || null, iamProject: aom.projectId, checked: Boolean(aom.promId && metricsSent) }
    }
    fs.writeFileSync(OUTPUT, JSON.stringify(summary, null, 2))
    ok(`结果已写入 ${path.relative(process.cwd(), OUTPUT) || OUTPUT}`)
  }
  console.log(process.exitCode ? "  结果：FAIL" : "  结果：PASS")
}

main().catch((error) => {
  fail(`执行异常：${describeError(error)}`)
})
