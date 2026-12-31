#!/usr/bin/env node
// 端到端冒烟：在纯净的临时进程里验证「安装产物 → 双通道配置 → 模拟对话 → 真实 gRPC 导出 → 卸载 flush」
// 整条链路。用一个本地的 OTLP gRPC 接收端代替 AgentArts 平台，不需要任何凭据，也不会访问真实网络。
//
// 流程：
//   1. 启动本地 OTLP gRPC 接收端（TraceService / MetricsService），记录收到的请求与 metadata；
//   2. 在隔离的 HOME（临时目录）下启动子进程 scripts/e2e-harness.mjs：加载 dist/plugin.mjs，
//      用环境变量配置 APM / AOM 两路通道指向本地接收端，模拟一轮对话后卸载插件；
//   3. 解码收到的 OTLP protobuf：断言调用链层级（invoke_agent → react step → chat / execute_tool）、
//      关键 span 属性、指标名与取值、鉴权 metadata，以及 health.json 的计数；记忆观测断言
//      memory.* 子 span 的挂靠层级（execute_tool / react step / 独立根 span）、属性与 MEMORY 指标。
//   4. 再跑一遍「沙箱环境变量」场景：按 AgentArts 平台注入运行沙箱的方式设置 5 个项目维度
//      环境变量（AGENT_VERSION、AGENTARTS_*），断言每一个导出的 span 都带 agentarts.* 属性、
//      取值与环境变量一致、日志不记录变量值；第一轮不注入这些变量，断言 span 上只出现由配置项
//      回填的 agentarts.project.id（智能体项目 ID），其余 agentarts.* 属性不出现。
//      两轮都断言每个指标数据点都带公共 Label agentarts_agent_project_id（智能体项目 ID：沙箱变量优先，其次配置项），
//      且不携带 agentarts_project_id（IAM 项目 ID 只走 AOM 的 projectid 头，不作为 Label 上报）；
//      同时断言 model_name 只出现在 span_kind=LLM 的数据点上、usage_type 的取值与缓存 token 拆分符合指标契约。
//      这是「沙箱环境变量 → 项目维度属性」在构建产物级（真实 gRPC 导出）上的验证；
//      对真实沙箱与平台入库的验证仍需按接入指导手工完成一次。
//
// 用法（在 agentarts-instrumentation-dsh 目录下）：
//   npm run build && npm run e2e          # 或 node scripts/e2e-smoke.mjs
// 退出码：0 通过；非 0 表示有一步失败。
// 说明：这里验证的是「探针确实按 OTLP 协议把结构正确的数据发了出去」；平台侧是否入库
// 仍需按接入指导做一次手工验证（需要真实凭据）。
import * as grpc from "@grpc/grpc-js"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const HARNESS = path.join(PKG_DIR, "scripts", "e2e-harness.mjs")
const BUNDLE = path.join(PKG_DIR, "dist", "plugin.mjs")

const ok = (message) => console.log(`  ok   ${message}`)
const fail = (message) => {
  console.error(`  FAIL ${message}`)
  process.exitCode = 1
}

/**
 * 模拟 AgentArts 平台注入运行沙箱的项目维度环境变量。
 * 变量名与 span attribute key 的对应关系是与平台约定的契约（src/project-attributes.ts），
 * 这里独立再写一份，契约被误改时冒烟会失败。
 */
const SANDBOX_PROJECT_ENV = {
  AGENT_VERSION: "e2e-agent-1.2.3",
  AGENTARTS_AGENT_PROJECT_ID: "e2e-sandbox-project",
  AGENTARTS_WORKSPACE_ID: "e2e-sandbox-workspace",
  AGENTARTS_USER_ID: "e2e-sandbox-user",
  AGENTARTS_CHANNEL_ID: "e2e-sandbox-channel"
}
const SANDBOX_ENV_TO_ATTRIBUTE = {
  AGENT_VERSION: "agentarts.agent.version",
  AGENTARTS_AGENT_PROJECT_ID: "agentarts.project.id",
  AGENTARTS_WORKSPACE_ID: "agentarts.workspace.id",
  AGENTARTS_USER_ID: "agentarts.user.id",
  AGENTARTS_CHANNEL_ID: "agentarts.channel.id"
}

// ── 1. 本地 OTLP gRPC 接收端 ───────────────────────────────────────────────
const TRACE_PATH = "/opentelemetry.proto.collector.trace.v1.TraceService/Export"
const METRICS_PATH = "/opentelemetry.proto.collector.metrics.v1.MetricsService/Export"
const identity = (value) => value
const unary = (method, requestPath) => ({
  [method]: {
    path: requestPath,
    requestStream: false,
    responseStream: false,
    requestSerialize: identity,
    requestDeserialize: identity,
    responseSerialize: identity,
    responseDeserialize: identity
  }
})

const traceRequests = []
const metricRequests = []

/** 记录一次导出：原始 protobuf 字节 + metadata + 收到的时间 */
function record(target, call) {
  target.push({
    bytes: Buffer.from(call.request),
    metadata: Object.fromEntries(
      ["authentication", "authorization", "projectid", "promid"].map((key) => [key, call.metadata.get(key)])
    ),
    receivedAt: Date.now()
  })
}

async function startReceiver() {
  const server = new grpc.Server()
  server.addService(unary("Export", TRACE_PATH), {
    Export: (call, callback) => {
      record(traceRequests, call)
      // ExportTraceServiceResponse 是空消息
      callback(null, Buffer.alloc(0))
    }
  })
  server.addService(unary("Export", METRICS_PATH), {
    Export: (call, callback) => {
      record(metricRequests, call)
      callback(null, Buffer.alloc(0))
    }
  })
  const port = await new Promise((resolve, reject) => {
    server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, bound) =>
      error ? reject(error) : resolve(bound)
    )
  })
  return {
    port,
    stop: () =>
      new Promise((resolve) => {
        server.tryShutdown(() => resolve())
      })
  }
}

// ── 2. 子进程：隔离 HOME + 环境变量配置 ────────────────────────────────────
/**
 * projectEnv：模拟沙箱注入的项目维度环境变量；不传则不注入（沙箱未设置这些变量的情况）。
 * configJson：写入隔离 HOME 的 config.json（合并到环境变量配置之上）。
 */
function runHarness(port, home, { projectEnv = {}, configJson } = {}) {
  const endpoint = `http://127.0.0.1:${port}`
  const env = {
    ...process.env,
    // 让插件把配置目录、日志与 health.json 都写在临时目录里，不碰真实的 ~/.dsh
    HOME: home,
    USERPROFILE: home,
    agentarts_agentops_otel_agent_apm_enable: "true",
    agentarts_agentops_apm_token: "e2e-apm-token-000000",
    agentarts_agentops_apm_exporter_endpoint: endpoint,
    agentarts_agentops_otel_agent_aom_enable: "true",
    agentarts_agentops_aom_exporter_endpoint: endpoint,
    agentarts_agentops_aom_access_code: "e2e-aom-access-code",
    agentarts_agentops_aom_prometheus_id: "prom-e2e",
    agentarts_project_id: "project-e2e",
    agentarts_agent_project_id: "agent-project-e2e",
    agent_resource_id: "agent-e2e",
    exportIntervalSeconds: "10"
  }
  // 父进程里可能设置了同名变量（包括开发机上模拟的沙箱变量），显式删掉避免干扰
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENTARTS_") || key === "AGENT_VERSION" || key === "OTEL_BSP_MAX_EXPORT_BATCH_SIZE")
      delete env[key]
  }
  Object.assign(env, projectEnv)
  if (configJson) {
    const configDir = path.join(home, ".dsh", "plugins", "agentarts-instrumentation-dsh")
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(configJson, null, 2))
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HARNESS], { cwd: PKG_DIR, env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    const timer = setTimeout(() => {
      console.error("  FAIL harness did not exit within 30s; killing it")
      child.kill()
    }, 30_000)
    child.on("exit", (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

// ── 3. 最小 protobuf 解码（只取断言需要的字段）────────────────────────────────
/** 解析一层消息的全部字段：[字段号, 导线类型, 值]。长度 delimited 的值为 Buffer */
function decodeFields(buffer) {
  const fields = []
  let pos = 0
  const varint = () => {
    let result = 0
    let shift = 0
    while (true) {
      if (pos >= buffer.length) throw new Error("truncated varint")
      const byte = buffer[pos++]
      result += (byte & 0x7f) * 2 ** shift
      if ((byte & 0x80) === 0) return result
      shift += 7
    }
  }
  while (pos < buffer.length) {
    const tag = varint()
    const fieldNo = Math.floor(tag / 8)
    const wireType = tag % 8
    if (wireType === 0) fields.push([fieldNo, 0, varint()])
    else if (wireType === 1) {
      fields.push([fieldNo, 1, buffer.subarray(pos, pos + 8)])
      pos += 8
    } else if (wireType === 2) {
      const length = varint()
      fields.push([fieldNo, 2, buffer.subarray(pos, pos + length)])
      pos += length
    } else if (wireType === 5) {
      fields.push([fieldNo, 5, buffer.subarray(pos, pos + 4)])
      pos += 4
    } else throw new Error(`unsupported wire type ${wireType} for field ${fieldNo}`)
  }
  return fields
}

const of = (fields, fieldNo) => fields.filter(([no, , value]) => no === fieldNo && Buffer.isBuffer(value)).map(([, , value]) => value)
const first = (fields, fieldNo) => of(fields, fieldNo)[0]
const text = (buffer) => (buffer ? buffer.toString("utf8") : undefined)

/** KeyValue 列表 → 对象（string / bool / int / double 四种取值） */
function attributes(buffers) {
  const out = {}
  for (const buffer of buffers) {
    const kv = decodeFields(buffer)
    const key = text(first(kv, 1))
    const valueBuffer = first(kv, 2)
    if (key === undefined || !valueBuffer) continue
    const value = decodeFields(valueBuffer)[0]
    if (!value) continue
    const [, wireType, raw] = value
    if (value[0] === 1) out[key] = text(raw)
    else if (value[0] === 2) out[key] = raw === 1
    else if (value[0] === 3) out[key] = raw
    else if (value[0] === 4) out[key] = raw.readDoubleLE(0)
    else if (value[0] === 6) out[key] = raw.readBigInt64LE(0)
    else out[key] = `<<wire ${wireType}>>`
  }
  return out
}

/** ExportTraceServiceRequest → 扁平的 span 列表 */
function decodeSpans(buffer) {
  const spans = []
  for (const resourceSpans of of(decodeFields(buffer), 1)) {
    const resource = decodeFields(first(decodeFields(resourceSpans), 1) ?? Buffer.alloc(0))
    const resourceAttrs = attributes(of(resource, 1))
    for (const scopeSpans of of(decodeFields(resourceSpans), 2)) {
      for (const spanBuffer of of(decodeFields(scopeSpans), 2)) {
        const span = decodeFields(spanBuffer)
        const statusBuffer = first(span, 15)
        const status = statusBuffer ? decodeFields(statusBuffer) : []
        spans.push({
          name: text(first(span, 5)),
          kind: (span.find(([no, type]) => no === 6 && type === 0) ?? [])[2],
          traceId: (first(span, 1) ?? Buffer.alloc(0)).toString("hex"),
          spanId: (first(span, 2) ?? Buffer.alloc(0)).toString("hex"),
          parentSpanId: (first(span, 4) ?? Buffer.alloc(0)).toString("hex"),
          attributes: attributes(of(span, 9)),
          statusCode: (status.find(([no, type]) => no === 3 && type === 0) ?? [])[2],
          resource: resourceAttrs
        })
      }
    }
  }
  return spans
}

/** ExportMetricsServiceRequest → 扁平的数据点列表 */
function decodeMetrics(buffer) {
  const points = []
  for (const resourceMetrics of of(decodeFields(buffer), 1)) {
    for (const scopeMetrics of of(decodeFields(resourceMetrics), 2)) {
      for (const metricBuffer of of(decodeFields(scopeMetrics), 2)) {
        const metric = decodeFields(metricBuffer)
        const name = text(first(metric, 1))
        // gauge = 5、sum = 7、histogram = 9；三者的数据点都是各自消息里的字段 1
        const container = first(metric, 5) ?? first(metric, 7) ?? first(metric, 9)
        if (!container) {
          points.push({ name, attributes: {}, value: null })
          continue
        }
        for (const dataPoint of of(decodeFields(container), 1)) {
          const dp = decodeFields(dataPoint)
          const asDouble = dp.find(([no, type]) => no === 4 && type === 1)
          const asInt = dp.find(([no, type]) => no === 6 && type === 1)
          points.push({
            name,
            attributes: attributes(of(dp, 7)),
            value: asDouble ? asDouble[2].readDoubleLE(0) : asInt ? Number(asInt[2].readBigInt64LE(0)) : null
          })
        }
      }
    }
  }
  return points
}

// ── 断言 ───────────────────────────────────────────────────────────────────
/** 读取隔离 HOME 下插件日志目录的全部文本 */
function readPluginLogs(home) {
  const logDir = path.join(home, ".dsh", "plugins", "agentarts-instrumentation-dsh", "data", "logs")
  if (!fs.existsSync(logDir)) return ""
  return fs
    .readdirSync(logDir)
    .flatMap((file) => fs.readFileSync(path.join(logDir, file), "utf8"))
    .join("\n")
}

/** span 上的项目维度属性键（agentarts.*） */
const projectAttributeKeys = (span) => Object.keys(span.attributes).filter((key) => key.startsWith("agentarts."))

function main() {
  console.log("== DSH 探针端到端冒烟 ==")
  if (!fs.existsSync(BUNDLE)) {
    fail(`未找到 ${BUNDLE}，请先执行 npm run build`)
    return
  }

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-e2e-home-"))
  const homes = [home]
  let receiver
  run()
    .then(() => receiver.stop())
    .then(() => homes.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })))
    .catch((error) => {
      fail(`执行异常：${error && error.stack ? error.stack : error}`)
      if (receiver) receiver.stop()
      homes.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
    })

  async function run() {
    receiver = await startReceiver()
    ok(`本地 OTLP 接收端已启动：127.0.0.1:${receiver.port}`)

    const child = await runHarness(receiver.port, home)
    if (child.stdout.trim()) console.log(child.stdout.trim().split("\n").map((line) => `       ${line}`).join("\n"))
    if (child.code !== 0) {
      fail(`子进程退出码 ${child.code}${child.signal ? `（信号 ${child.signal}）` : ""}`)
      if (child.stderr.trim()) console.error(child.stderr.trim())
      return
    }
    const summary = JSON.parse(child.stdout.split("\n").find((line) => line.startsWith("{")) ?? "{}")
    ok(`子进程完成一轮对话：LLM 分片 ${summary.llmChunks} 个，卸载后残留监听 ${summary.leftoverListeners} 个`)
    if (summary.probeRegistryCleared === true) ok("卸载后同进程探针登记项已清除")
    else fail("卸载后同进程探针登记项未被清除")
    if (summary.fetchRestored === true) ok("卸载后 globalThis.fetch 已还原为加载插件之前的函数")
    else fail("卸载后 globalThis.fetch 没有还原")
    if (summary.memoryStatus && summary.memoryStatus.search === 200 && summary.memoryStatus.recall === 200 && summary.memoryStatus.capture === 200)
      ok(`三次 memory 调用均得到响应：${JSON.stringify(summary.memoryStatus)}`)
    else fail(`memory 调用的响应状态不符：${JSON.stringify(summary.memoryStatus)}`)

    // 调用链
    const spans = traceRequests.flatMap((request) => decodeSpans(request.bytes))
    const names = spans.map((span) => span.name)
    ok(`收到 ${traceRequests.length} 次调用链导出，共 ${spans.length} 个 span：${names.join(" | ")}`)
    const root = spans.find((span) => span.name === "invoke_agent dsh_agent")
    const step = spans.find((span) => span.name === "react step")
    const chat = spans.find((span) => span.name === "chat e2e-model")
    const tool = spans.find((span) => span.name === "execute_tool e2e-tool")
    if (!root) fail("缺少根 span invoke_agent dsh_agent")
    if (!step) fail("缺少步骤 span react step")
    if (!chat) fail("缺少 LLM span chat e2e-model")
    if (!tool) fail("缺少工具 span execute_tool e2e-tool")
    if (root && step && step.parentSpanId === root.spanId) ok("react step 的父 span 是 invoke_agent")
    else fail("react step 没有挂在 invoke_agent 之下")
    // 层级：invoke_agent → react step → chat / execute_tool
    if (step && chat && chat.parentSpanId === step.spanId) ok("chat 的父 span 是 react step")
    else fail("chat 没有挂在 react step 之下")
    if (step && tool && tool.parentSpanId === step.spanId) ok("execute_tool 的父 span 是 react step")
    else fail("execute_tool 没有挂在 react step 之下")
    // 会话销毁后的 memory 调用是独立根 span（另起 trace），其余 span 都应在本轮对话的 trace 内
    const inTurn = spans.filter((span) => !(span.name.startsWith("memory.") && span.parentSpanId === ""))
    if (root && root.traceId && inTurn.every((span) => span.traceId === root.traceId)) ok("整轮对话（含挂靠的 memory.* 子 span）在同一个 trace 内")
    else fail("存在不属于本轮对话 trace 的 span")
    if (root && root.resource["service.name"] === "AgentArts.agent-e2e.default") ok("service.name 由资源 ID 生成")
    else fail(`service.name 不符：${root && root.resource["service.name"]}`)
    if (root && root.statusCode === 1) ok("根 span 状态为 OK")
    else fail(`根 span 状态应为 OK，实际 ${root && root.statusCode}`)

    // 记忆观测：memory.* 子 span 的挂靠层级与属性
    const memorySearch = spans.find((span) => span.name === "memory.search_memories")
    const memoryList = spans.find((span) => span.name === "memory.list_messages")
    const memoryCapture = spans.find((span) => span.name === "memory.add_messages")
    const memoryNames = spans.map((span) => span.name).filter((name) => name.startsWith("memory."))
    if (memorySearch && memoryList && memoryCapture) ok(`收到 3 个 memory.* span：${memoryNames.join(" | ")}`)
    else fail(`memory.* span 不齐全：${memoryNames.join(" | ") || "(没有收到)"}`)
    if (tool && memorySearch && memorySearch.parentSpanId === tool.spanId) ok("memory.search_memories 挂在 execute_tool 之下（工具执行过程中发起）")
    else fail("memory.search_memories 没有挂在 execute_tool 之下")
    if (step && memoryList && memoryList.parentSpanId === step.spanId) ok("memory.list_messages 挂在 react step 之下（步骤内、工具之外发起）")
    else fail("memory.list_messages 没有挂在 react step 之下")
    if (
      memoryCapture &&
      memoryCapture.parentSpanId === "" &&
      root &&
      memoryCapture.traceId !== root.traceId &&
      memoryCapture.attributes["gen_ai.conversation.id"] === "e2e-session"
    )
      ok("会话销毁后的 memory.add_messages 是独立根 span，靠 gen_ai.conversation.id 关联到同一会话")
    else fail(`会话销毁后的 memory 调用应为带会话 ID 的独立根 span：${JSON.stringify({
      parent: memoryCapture && memoryCapture.parentSpanId,
      conversation: memoryCapture && memoryCapture.attributes["gen_ai.conversation.id"]
    })}`)
    const memoryAttrs = memorySearch?.attributes ?? {}
    const searchInput = JSON.stringify({ query: "files", top_k: 3 })
    if (
      memoryAttrs["gen_ai.span.kind"] === "MEMORY" &&
      memoryAttrs["traceloop.span.type"] === "MEMORY" &&
      memoryAttrs["gen_ai.call.type"] === "SDK" &&
      memoryAttrs["gen_ai.operation.name"] === "memory.search_memories" &&
      memoryAttrs["gen_ai.memory.operation"] === "search_memories" &&
      memoryAttrs["gen_ai.memory.type"] === "long_term" &&
      memoryAttrs["gen_ai.memory.space.id"] === "space-e2e" &&
      memoryAttrs["http.status_code"] === 200 &&
      typeof memoryAttrs["gen_ai.memory.operation.latency_ms"] === "number" &&
      memoryAttrs["gen_ai.call.status"] === true &&
      memorySearch.statusCode === 1
    )
      ok("memory span 属性齐全：span.kind / traceloop.span.type / call.type / operation.name / memory.* / http.status_code / latency_ms，状态 OK")
    else fail(`memory span 属性不符：${JSON.stringify(memoryAttrs)}`)
    if (
      memoryAttrs["gen_ai.memory.input.messages"] === searchInput &&
      String(memoryAttrs["gen_ai.memory.output.messages"] ?? "").includes('"path":"/v1/core/spaces/space-e2e/memories/search"') &&
      typeof memoryAttrs["gen_ai.memory.response.size_bytes"] === "number" &&
      // gen_ai.input.messages / gen_ai.output.messages 是 LLM / 根 span 的命名，memory span 不使用
      !("gen_ai.input.messages" in memoryAttrs) &&
      !("gen_ai.output.messages" in memoryAttrs)
    )
      ok("内容采集开启时 memory span 带 gen_ai.memory.input/output.messages（请求体 / 响应体）与响应长度")
    else
      fail(`memory span 的请求 / 响应体不符：${JSON.stringify({
        input: memoryAttrs["gen_ai.memory.input.messages"],
        output: memoryAttrs["gen_ai.memory.output.messages"]
      })}`)
    const captureInput = memoryCapture?.attributes["gen_ai.memory.input.messages"]
    if (captureInput === JSON.stringify({ messages: [] }))
      ok("以 fetch(Request) 发出的 memory.add_messages 也带 gen_ai.memory.input.messages（请求体取自 Request 的副本）")
    else fail(`以 fetch(Request) 发出的 memory span 缺少请求体：${JSON.stringify(captureInput)}`)
    if (
      memoryList &&
      memoryList.attributes["gen_ai.memory.session.id"] === "sess-e2e" &&
      memoryList.attributes["gen_ai.memory.type"] === "short_term" &&
      memoryList.attributes["gen_ai.memory.endpoint"].endsWith("/sessions/sess-e2e/messages")
    )
      ok("会话级端点的 memory span 带 gen_ai.memory.session.id，记忆类型为 short_term")
    else fail(`会话级 memory span 属性不符：${JSON.stringify(memoryList && memoryList.attributes)}`)
    if (chat && chat.attributes["gen_ai.usage.input_tokens"] === 15) ok("LLM span 的 input_tokens 含缓存读 token（12 + 3）")
    else fail(`LLM span 的 token 属性不符：${JSON.stringify(chat && chat.attributes["gen_ai.usage.input_tokens"])}`)
    if (tool && tool.attributes["gen_ai.tool.call.result"] === "a.txt\nb.txt") ok("工具 span 携带工具结果原文")
    else fail("工具 span 没有携带工具结果原文")
    if (chat && chat.attributes["gen_ai.input.messages"]) ok("LLM span 携带输入消息（内容采集默认开启）")
    else fail("LLM span 没有携带输入消息")
    const traceAuth = traceRequests.map((request) => request.metadata.authentication)
    if (traceAuth.length > 0 && traceAuth.every((value) => value && value[0] === "e2e-apm-token-000000"))
      ok("调用链请求携带 authentication metadata")
    else fail(`调用链请求的 authentication metadata 不符：${JSON.stringify(traceAuth)}`)
    // 沙箱没有注入项目维度环境变量时：不写空属性，agentarts.* 里只有由配置项回填的
    // agentarts.project.id（智能体项目 ID），其余属性不出现
    const withProjectAttrs = spans.filter((span) => projectAttributeKeys(span).length > 0)
    const onlyAgentProjectFromConfig =
      spans.length > 0 &&
      spans.every(
        (span) =>
          projectAttributeKeys(span).join(",") === "agentarts.project.id" &&
          span.attributes["agentarts.project.id"] === "agent-project-e2e"
      )
    if (onlyAgentProjectFromConfig)
      ok("未注入沙箱环境变量时，span 上只有由配置项回填的 agentarts.project.id，其余 agentarts.* 属性不出现")
    else
      fail(
        `未注入沙箱环境变量时 agentarts.* 属性不符：${withProjectAttrs
          .slice(0, 3)
          .map((span) => `${span.name}=${JSON.stringify(span.attributes["agentarts.project.id"])}/${projectAttributeKeys(span).join(",")}`)
          .join(" | ")}`
      )

    // 指标
    const points = metricRequests.flatMap((request) => decodeMetrics(request.bytes))
    const metricNames = [...new Set(points.map((point) => point.name))].sort()
    ok(`收到 ${metricRequests.length} 次指标导出，共 ${points.length} 个数据点：${metricNames.join(", ")}`)
    const expectedMetrics = [
      "genai_call_count",
      "genai_call_duration_seconds_bucket",
      "genai_call_duration_seconds_sum",
      "genai_time_to_first_token_seconds_bucket",
      "genai_time_to_first_token_seconds_sum",
      "genai_token_usage_count"
    ]
    for (const name of expectedMetrics) {
      if (metricNames.includes(name)) ok(`指标 ${name}`)
      else fail(`缺少指标 ${name}`)
    }
    // 已移除的指标不再上报：CPU / 内存使用率为与 openjiuwen 保持一致而去掉；
    // 探针自监控指标随 2026-12-28 的指标定义下线（只保留 7 个 genai_* 指标）
    const removedStateMetrics = [
      "agent_active_sessions",
      "agent_instances",
      "agent_network_io_bytes_interval",
      "agent_cpu_utilization_ratio",
      "agent_memory_utilization_ratio",
      "agentarts_probe_export_count",
      "agentarts_probe_export_failure_count"
    ]
    const leaked = points.filter((point) => removedStateMetrics.includes(point.name))
    if (leaked.length === 0) ok(`已移除的状态指标与探针自监控指标不再上报（${removedStateMetrics.join(", ")}）`)
    else fail(`仍在上报已移除的指标：${leaked.map((point) => point.name).join(", ")}`)
    // 本轮对话没有失败调用：genai_call_errors_count 只在有失败时上报，空闲心跳也不为它补 0
    const errorPoints = points.filter((point) => point.name === "genai_call_errors_count")
    if (errorPoints.length === 0) ok("没有失败调用时不产出 genai_call_errors_count（心跳不补 0）")
    else fail(`没有失败调用却产出了 ${errorPoints.length} 个 genai_call_errors_count 数据点`)
    const callCount = (spanKind) =>
      points.filter((point) => point.name === "genai_call_count" && point.attributes.span_kind === spanKind)
    for (const [spanKind, expected] of [
      ["AGENT", 1],
      ["STEP", 1],
      ["LLM", 1],
      ["TOOL", 1]
    ]) {
      const active = callCount(spanKind).filter((point) => point.attributes.conversation_id === "e2e-session")
      const total = active.reduce((sum, point) => sum + (point.value ?? 0), 0)
      if (active.length === 1 && total === expected) ok(`genai_call_count{span_kind=${spanKind}} = ${expected}`)
      else fail(`genai_call_count{span_kind=${spanKind}} 应为 ${expected}，实际 ${total}（${active.length} 个数据点）`)
    }
    const heartbeat = callCount("AGENT").filter((point) => point.attributes.conversation_id === "")
    if (heartbeat.length === 1 && heartbeat[0].value === 0) ok("空闲心跳序列 conversation_id 为空、值为 0")
    else fail("缺少空闲心跳序列")
    // 记忆观测：三次 memory 调用计入 MEMORY 序列；MEMORY 也有空闲心跳
    const memoryActive = callCount("MEMORY").filter((point) => point.attributes.conversation_id === "e2e-session")
    const memoryTotal = memoryActive.reduce((sum, point) => sum + (point.value ?? 0), 0)
    if (memoryActive.length === 1 && memoryTotal === 3) ok("genai_call_count{span_kind=MEMORY} = 3")
    else fail(`genai_call_count{span_kind=MEMORY} 应为 3，实际 ${memoryTotal}（${memoryActive.length} 个数据点）`)
    const memoryHeartbeat = callCount("MEMORY").filter((point) => point.attributes.conversation_id === "")
    if (memoryHeartbeat.length === 1 && memoryHeartbeat[0].value === 0) ok("MEMORY 的空闲心跳序列已登记（conversation_id 为空、值为 0）")
    else fail("缺少 MEMORY 的空闲心跳序列")
    const memoryDuration = points.filter(
      (point) => point.name === "genai_call_duration_seconds_sum" && point.attributes.span_kind === "MEMORY" && point.attributes.conversation_id === "e2e-session"
    )
    if (memoryDuration.length === 1 && memoryDuration[0].value > 0) ok("genai_call_duration_seconds_sum{span_kind=MEMORY} 记录了三次调用的耗时")
    else fail(`MEMORY 的耗时指标不符：${JSON.stringify(memoryDuration)}`)
    // 心跳只上报 genai_call_count：conversation_id 为空的 genai_* 数据点不应出现在其他指标上
    //（此前心跳会为错误数、耗时、TTFT、Token 一并补 0，平台上 Token 看起来恒为 0）
    const paddedGenai = points.filter(
      (point) =>
        point.name.startsWith("genai_") &&
        point.name !== "genai_call_count" &&
        point.attributes.conversation_id === ""
    )
    if (paddedGenai.length === 0) ok("心跳只为 genai_call_count 补 0（错误数 / 耗时 / TTFT / Token 不补 0）")
    else
      fail(
        `心跳不应为其他指标补 0，实际出现 ${paddedGenai.length} 个 conversation_id 为空的数据点：${[
          ...new Set(paddedGenai.map((point) => point.name))
        ].join(", ")}`
      )
    // Token：只对 LLM 上报本次调用的用量；经确认 AGENT 不上报回合累计 Token（避免与 LLM 重复计算）
    const tokenPoints = (spanKind) =>
      points.filter(
        (point) =>
          point.name === "genai_token_usage_count" &&
          point.attributes.conversation_id === "e2e-session" &&
          point.attributes.span_kind === spanKind
      )
    const tokensBy = (spanKind) => Object.fromEntries(tokenPoints(spanKind).map((point) => [point.attributes.usage_type, point.value]))
    const llmTokens = tokensBy("LLM")
    // input 仍含缓存读 token（12 + 3）；cache_read 是其中缓存读取部分的拆分，没有缓存写入所以没有 cache_creation 数据点
    if (llmTokens.input === 15 && llmTokens.output === 7 && llmTokens.cache_read === 3 && llmTokens.cache_creation === undefined)
      ok("genai_token_usage_count{span_kind=LLM}：input 15（含缓存读 3）、output 7、cache_read 3，无 cache_creation")
    else fail(`genai_token_usage_count{span_kind=LLM} 不符：${JSON.stringify(llmTokens)}`)
    if (tokenPoints("AGENT").length === 0) ok("AGENT 不上报 Token（genai_token_usage_count 只有 span_kind=LLM）")
    else fail(`AGENT 不应产出 Token 数据点，实际有 ${tokenPoints("AGENT").length} 个`)
    // model_name 只在 LLM 调用的数据点上上报；AGENT / TOOL / STEP / MEMORY（含心跳）不携带该 Label
    const misplacedModelName = points.filter(
      (point) => ("model_name" in point.attributes) !== (point.attributes.span_kind === "LLM")
    )
    if (misplacedModelName.length === 0) ok("model_name 只出现在 span_kind=LLM 的数据点上（非 LLM 与心跳不携带）")
    else
      fail(
        `${misplacedModelName.length} 个数据点的 model_name 携带情况不符，例如 ${JSON.stringify(
          misplacedModelName[0].attributes
        )}`
      )
    // usage_type 只出现在 genai_token_usage_count 上，且为受控的 4 类取值
    const USAGE_TYPES = ["input", "output", "cache_read", "cache_creation"]
    const badUsageType = points.filter((point) =>
      point.name === "genai_token_usage_count"
        ? !USAGE_TYPES.includes(point.attributes.usage_type)
        : "usage_type" in point.attributes
    )
    if (badUsageType.length === 0)
      ok("usage_type 只出现在 genai_token_usage_count 上，取值限于 input / output / cache_read / cache_creation")
    else fail(`usage_type 不符，例如 ${JSON.stringify(badUsageType[0].attributes)}`)
    // 按指标定义 AGENT 不产出 TTFT
    const agentTtft = points.filter(
      (point) => point.name.startsWith("genai_time_to_first_token") && point.attributes.span_kind === "AGENT"
    )
    if (agentTtft.length === 0) ok("AGENT 不产出 TTFT 指标")
    else fail(`AGENT 不应产出 TTFT 指标，实际有 ${agentTtft.length} 个数据点`)
    const metricMeta = metricRequests[metricRequests.length - 1]?.metadata
    if (
      metricMeta &&
      metricMeta.authorization?.[0] === "Bearer e2e-aom-access-code" &&
      metricMeta.projectid?.[0] === "project-e2e" &&
      metricMeta.promid?.[0] === "prom-e2e"
    )
      ok("指标请求携带 authorization / projectid / promid metadata")
    else fail(`指标请求的 metadata 不符：${JSON.stringify(metricMeta)}`)
    // 智能体项目 ID（选填，此处由配置项提供）是公共 Label，每一个数据点都要携带；
    // IAM 项目 ID 只走 AOM 的 projectid 头（上面已断言），不作为 Label 上报
    assertProjectIdLabels(points, "project-e2e", "agent-project-e2e", "配置项提供")

    // health.json
    const healthPath = path.join(home, ".dsh", "plugins", "agentarts-instrumentation-dsh", "data", "health.json")
    if (fs.existsSync(healthPath)) {
      const health = JSON.parse(fs.readFileSync(healthPath, "utf8"))
      if (health.channels.trace.exported >= spans.length && health.channels.trace.exportFail === 0)
        ok(`health.json：调用链已导出 ${health.channels.trace.exported} 个 span，无失败`)
      else fail(`health.json 的调用链计数不符：${JSON.stringify(health.channels.trace)}`)
      if (health.channels.metrics.exportOk >= 1 && health.channels.metrics.exportFail === 0)
        ok(`health.json：指标导出成功 ${health.channels.metrics.exportOk} 次，无失败`)
      else fail(`health.json 的指标计数不符：${JSON.stringify(health.channels.metrics)}`)
    } else fail(`未生成 ${healthPath}`)

    const logs = readPluginLogs(home)
    if (!logs.includes("e2e-apm-token-000000") && !logs.includes("e2e-aom-access-code")) ok("插件日志中没有出现凭据")
    else fail("插件日志中出现了凭据明文")
    if (!logs.includes("e2e-memory-key")) ok("插件日志中没有出现 memory 数据面的鉴权头")
    else fail("插件日志中出现了 memory 数据面的鉴权头")
    // 智能体项目 ID 的取值不写入日志，只记录来源
    if (!logs.includes("agent-project-e2e") && logs.includes('"agentProjectIdSource":"config"'))
      ok("插件日志只记录智能体项目 ID 的来源（config），不记录取值")
    else fail("插件日志应记录 agentProjectIdSource=config，且不出现智能体项目 ID 的取值")

    // ── 沙箱环境变量 → 项目维度属性（第二轮，隔离 HOME，注入 5 个变量） ──────────
    const traceMark = traceRequests.length
    const metricMark = metricRequests.length
    const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-e2e-sandbox-"))
    homes.push(sandboxHome)
    // 配置项 agentarts_project_id 写在隔离 HOME 的 config.json 里，而不是同名环境变量；
    // 沙箱注入的 AGENTARTS_AGENT_PROJECT_ID 走环境变量，两者分开提供，下面分别断言各自生效。
    // 配置项里也写一个不同的智能体项目 ID：断言沙箱变量优先于配置项
    const sandboxChild = await runHarness(receiver.port, sandboxHome, {
      projectEnv: SANDBOX_PROJECT_ENV,
      configJson: {
        otel: { agentarts_project_id: "project-e2e", agentarts_agent_project_id: "agent-project-from-config" }
      }
    })
    if (sandboxChild.code !== 0) {
      fail(`沙箱场景子进程退出码 ${sandboxChild.code}${sandboxChild.signal ? `（信号 ${sandboxChild.signal}）` : ""}`)
      if (sandboxChild.stderr.trim()) console.error(sandboxChild.stderr.trim())
      return
    }
    const sandboxSpans = traceRequests.slice(traceMark).flatMap((request) => decodeSpans(request.bytes))
    const sandboxRoot = sandboxSpans.find((span) => span.name === "invoke_agent dsh_agent")
    const sandboxStep = sandboxSpans.find((span) => span.name === "react step")
    const sandboxChat = sandboxSpans.find((span) => span.name === "chat e2e-model")
    const sandboxTool = sandboxSpans.find((span) => span.name === "execute_tool e2e-tool")
    if (sandboxRoot && sandboxStep && sandboxChat && sandboxTool)
      ok(`沙箱场景：收到 ${sandboxSpans.length} 个 span（invoke_agent / react step / chat / execute_tool 齐全）`)
    else {
      fail(`沙箱场景的调用链层级不完整：${sandboxSpans.map((span) => span.name).join(" | ") || "(没有收到 span)"}`)
      return
    }
    // 根 span、各级子 span 必须全部携带 5 个属性，取值与注入的环境变量一致
    for (const [envName, attributeKey] of Object.entries(SANDBOX_ENV_TO_ATTRIBUTE)) {
      const mismatched = sandboxSpans.filter((span) => span.attributes[attributeKey] !== SANDBOX_PROJECT_ENV[envName])
      if (mismatched.length === 0) ok(`每个 span 都带 ${attributeKey}`)
      else
        fail(
          `${attributeKey} 在 ${mismatched.length}/${sandboxSpans.length} 个 span 上缺失或取值不符（期望 ${SANDBOX_PROJECT_ENV[envName]}）`
        )
    }
    // agentarts.project.id（沙箱环境变量）与 gen_ai.project.id（配置项）是两个独立属性
    if (
      sandboxRoot.attributes["agentarts.project.id"] === SANDBOX_PROJECT_ENV.AGENTARTS_AGENT_PROJECT_ID &&
      sandboxRoot.attributes["gen_ai.project.id"] === "project-e2e"
    )
      ok("agentarts.project.id（沙箱环境变量）与 gen_ai.project.id（配置项）各自上报、互不覆盖")
    else
      fail(
        `项目 ID 属性不符：agentarts.project.id=${JSON.stringify(
          sandboxRoot.attributes["agentarts.project.id"]
        )} gen_ai.project.id=${JSON.stringify(sandboxRoot.attributes["gen_ai.project.id"])}`
      )
    // 沙箱注入的 AGENTARTS_AGENT_PROJECT_ID 不会被当成本插件的配置项 agentarts_project_id：
    // AOM 请求的 projectid 头仍然取自配置项
    const sandboxMetricMeta = metricRequests.slice(metricMark).at(-1)?.metadata
    if (sandboxMetricMeta && sandboxMetricMeta.projectid?.[0] === "project-e2e")
      ok("沙箱场景：AOM 请求的 projectid 取自配置项 agentarts_project_id，而不是沙箱环境变量")
    else fail(`沙箱场景的 AOM metadata 不符：${JSON.stringify(sandboxMetricMeta)}`)
    assertProjectIdLabels(
      metricRequests.slice(metricMark).flatMap((request) => decodeMetrics(request.bytes)),
      "project-e2e",
      SANDBOX_PROJECT_ENV.AGENTARTS_AGENT_PROJECT_ID,
      "沙箱变量优先于配置项"
    )
    // 日志只记录已读到的属性键名与缺失的变量名，不记录环境变量的值
    const sandboxLogs = readPluginLogs(sandboxHome)
    const attributeLine = sandboxLogs.split("\n").findLast((line) => line.includes("project span attributes:"))
    // 初始化时只读取进程级常量（AGENT_VERSION）；项目 / 工作空间 / 用户 / 渠道是请求级变量，
    // 由协调器在每轮开始时读取，初始化日志只列出变量名（requestScopedEnv）
    const requestScopedEnv = Object.keys(SANDBOX_ENV_TO_ATTRIBUTE).filter((name) => name !== "AGENT_VERSION")
    if (
      attributeLine &&
      attributeLine.includes(`"present":["${SANDBOX_ENV_TO_ATTRIBUTE.AGENT_VERSION}"]`) &&
      requestScopedEnv.every((name) => attributeLine.includes(`"${name}"`)) &&
      attributeLine.includes('"requestScopedEnv":[') &&
      attributeLine.includes('"missingEnv":[]')
    )
      ok("插件日志的 project span attributes 行：进程级常量已读到、4 个请求级变量逐轮读取（只列变量名）、没有缺失的变量")
    else fail(`插件日志的 project span attributes 行不符：${attributeLine ?? "(没有这一行)"}`)
    const leakedValues = Object.values(SANDBOX_PROJECT_ENV).filter((value) => sandboxLogs.includes(value))
    if (leakedValues.length === 0) ok("插件日志没有出现沙箱环境变量的值")
    else fail(`插件日志中出现了沙箱环境变量的值：${leakedValues.join(", ")}`)
    if (
      attributeLine &&
      attributeLine.includes('"configFallback":[]') &&
      sandboxLogs.includes('"agentProjectIdSource":"sandbox"')
    )
      ok("沙箱场景：智能体项目 ID 的来源为沙箱变量，没有配置回填")
    else fail(`沙箱场景的智能体项目 ID 来源不符：${attributeLine ?? "(没有 project span attributes 行)"}`)
  }

  /**
   * 断言每个指标数据点都带公共 Label agentarts_agent_project_id（智能体项目 ID），
   * 且不携带 agentarts_project_id：IAM 项目 ID 只走 AOM 的 gRPC projectid 头（一个项目对应一个 Prometheus 实例）。
   */
  function assertProjectIdLabels(points, iamProjectId, agentProjectId, scenario) {
    const wrong = points.filter(
      (point) =>
        "agentarts_project_id" in point.attributes ||
        point.attributes.agentarts_agent_project_id !== agentProjectId
    )
    if (points.length > 0 && wrong.length === 0)
      ok(
        `${scenario}：每个指标数据点都带 agentarts_agent_project_id=${agentProjectId}，且不携带 agentarts_project_id（IAM 项目 ID ${iamProjectId} 只走 projectid 头）`
      )
    else
      fail(
        `${scenario}：${wrong.length}/${points.length} 个数据点的项目 ID Label 不符，例如 ${JSON.stringify(
          wrong[0]?.attributes
        )}`
      )
  }
}

main()
