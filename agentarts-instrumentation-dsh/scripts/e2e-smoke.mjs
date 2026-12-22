#!/usr/bin/env node
// 端到端冒烟：在纯净的临时进程里验证「安装产物 → 双通道配置 → 模拟对话 → 真实 gRPC 导出 → 卸载 flush」
// 整条链路。用一个本地的 OTLP gRPC 接收端代替 AgentArts 平台，不需要任何凭据，也不会访问真实网络。
//
// 流程：
//   1. 启动本地 OTLP gRPC 接收端（TraceService / MetricsService），记录收到的请求与 metadata；
//   2. 在隔离的 HOME（临时目录）下启动子进程 scripts/e2e-harness.mjs：加载 dist/plugin.mjs，
//      用环境变量配置 APM / AOM 两路通道指向本地接收端，模拟一轮对话后卸载插件；
//   3. 解码收到的 OTLP protobuf：断言调用链层级（invoke_agent → react step → chat / execute_tool）、
//      关键 span 属性、指标名与取值、鉴权 metadata，以及 health.json 的计数。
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
function runHarness(port, home) {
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
    agent_resource_id: "agent-e2e",
    exportIntervalSeconds: "10"
  }
  // 父进程里可能设置了同名变量，显式删掉避免干扰
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENTARTS_") || key === "OTEL_BSP_MAX_EXPORT_BATCH_SIZE") delete env[key]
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
function main() {
  console.log("== DSH 探针端到端冒烟 ==")
  if (!fs.existsSync(BUNDLE)) {
    fail(`未找到 ${BUNDLE}，请先执行 npm run build`)
    return
  }

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-e2e-home-"))
  let receiver
  run()
    .then(() => receiver.stop())
    .then(() => fs.rmSync(home, { recursive: true, force: true }))
    .catch((error) => {
      fail(`执行异常：${error && error.stack ? error.stack : error}`)
      if (receiver) receiver.stop()
      fs.rmSync(home, { recursive: true, force: true })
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
    if (root && root.traceId && spans.every((span) => span.traceId === root.traceId)) ok("整轮对话在同一个 trace 内")
    else fail("存在不属于本轮对话 trace 的 span")
    if (root && root.resource["service.name"] === "AgentArts.agent-e2e.default") ok("service.name 由资源 ID 生成")
    else fail(`service.name 不符：${root && root.resource["service.name"]}`)
    if (root && root.statusCode === 1) ok("根 span 状态为 OK")
    else fail(`根 span 状态应为 OK，实际 ${root && root.statusCode}`)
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

    // 指标
    const points = metricRequests.flatMap((request) => decodeMetrics(request.bytes))
    const metricNames = [...new Set(points.map((point) => point.name))].sort()
    ok(`收到 ${metricRequests.length} 次指标导出，共 ${points.length} 个数据点：${metricNames.join(", ")}`)
    const expectedMetrics = [
      "genai_call_count",
      "genai_call_errors_count",
      "genai_call_duration_seconds_bucket",
      "genai_call_duration_seconds_sum",
      "genai_time_to_first_token_seconds_bucket",
      "genai_time_to_first_token_seconds_sum",
      "genai_token_usage_count",
      "agent_active_sessions",
      "agent_instances"
    ]
    for (const name of expectedMetrics) {
      if (metricNames.includes(name)) ok(`指标 ${name}`)
      else fail(`缺少指标 ${name}`)
    }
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
    const tokens = points.filter((point) => point.name === "genai_token_usage_count" && point.attributes.conversation_id === "e2e-session")
    const tokenTotal = Object.fromEntries(tokens.map((point) => [point.attributes.usage_type, point.value]))
    if (tokenTotal.input === 15 && tokenTotal.output === 7) ok("genai_token_usage_count：input 15、output 7")
    else fail(`genai_token_usage_count 不符：${JSON.stringify(tokenTotal)}`)
    const metricMeta = metricRequests[metricRequests.length - 1]?.metadata
    if (
      metricMeta &&
      metricMeta.authorization?.[0] === "Bearer e2e-aom-access-code" &&
      metricMeta.projectid?.[0] === "project-e2e" &&
      metricMeta.promid?.[0] === "prom-e2e"
    )
      ok("指标请求携带 authorization / projectid / promid metadata")
    else fail(`指标请求的 metadata 不符：${JSON.stringify(metricMeta)}`)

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

    const logDir = path.join(home, ".dsh", "plugins", "agentarts-instrumentation-dsh", "data", "logs")
    const logs = fs.existsSync(logDir) ? fs.readdirSync(logDir).flatMap((file) => fs.readFileSync(path.join(logDir, file), "utf8")) : ""
    if (!logs.includes("e2e-apm-token-000000") && !logs.includes("e2e-aom-access-code")) ok("插件日志中没有出现凭据")
    else fail("插件日志中出现了凭据明文")
  }
}

main()
