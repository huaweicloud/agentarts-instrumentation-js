// 项目维度 span 属性测试：沙箱环境变量 → agentarts.* 属性，且每一个上报 span
//（提前创建的 root span、react step、chat、execute_tool 及任意子 span）都要携带。
import { test } from "node:test"
import assert from "node:assert/strict"
import { context, trace } from "@opentelemetry/api"
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base"
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base"
import type { ExportResult } from "@opentelemetry/core"
import {
  PROJECT_ATTRIBUTE_ENV_KEYS,
  resolveProjectSpanAttributes,
  StaticAttributesSpanProcessor
} from "../project-attributes.js"
import { beginRootSpan, initOtel, reportEvents, shutdownOtel } from "../otel-reporter.js"
import type { TurnEventRecord } from "../coordinator.js"

/** 平台注入运行沙箱的 5 个环境变量（测试样例值） */
const SANDBOX_ENV = {
  AGENT_VERSION: "1.4.0",
  AGENTARTS_PROJECT_ID: "project-1",
  AGENTARTS_WORKSPACE_ID: "workspace-1",
  AGENTARTS_USER_ID: "user-1",
  AGENTARTS_CHANNEL_ID: "channel-1"
} as const

/** 与 SANDBOX_ENV 对应的 span 属性 */
const EXPECTED_ATTRIBUTES = {
  "agentarts.agent.version": "1.4.0",
  "agentarts.project.id": "project-1",
  "agentarts.workspace.id": "workspace-1",
  "agentarts.user.id": "user-1",
  "agentarts.channel.id": "channel-1"
} as const

const ENV_NAMES = Object.keys(SANDBOX_ENV)

/** 清空 5 个环境变量用的覆盖表 */
const CLEAR_SANDBOX_ENV: Record<string, undefined> = Object.fromEntries(ENV_NAMES.map((name) => [name, undefined]))

/** 临时设置/清除环境变量，fn 结束后恢复原值 */
async function withEnv(values: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key]
    if (values[key] === undefined) delete process.env[key]
    else process.env[key] = values[key]
  }
  try {
    await fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function agentartsKeys(span: ReadableSpan) {
  return Object.keys(span.attributes).filter((key) => key.startsWith("agentarts."))
}

function assertProjectAttributes(span: ReadableSpan) {
  for (const [key, value] of Object.entries(EXPECTED_ATTRIBUTES)) {
    assert.equal(span.attributes[key], value, `span "${span.name}" 缺少项目维度属性 ${key}`)
  }
}

/** 构造一条 turn 事件记录（coordinator 产出的最小字段集） */
function ev(ms: number, fields: Record<string, unknown>): TurnEventRecord {
  return {
    time_unix_nano: String(ms * 1e6),
    "gen_ai.turn.id": "s1:1",
    "gen_ai.session.id": "s1",
    "user.id": "u1",
    ...fields
  } as unknown as TurnEventRecord
}

/** 一个完整 turn：LLM 调用 + 工具调用，用于驱动 reportEvents 生成各级 span */
const TURN_EVENTS: TurnEventRecord[] = [
  ev(1_000, { "event.name": "other" }),
  ev(1_100, {
    "event.name": "llm.request",
    "gen_ai.step.id": "step-1",
    "gen_ai.request.model": "gpt-x",
    "gen_ai.provider.name": "openai"
  }),
  ev(1_200, {
    "event.name": "llm.response",
    "gen_ai.step.id": "step-1",
    "gen_ai.response.model": "gpt-x",
    "gen_ai.usage.input_tokens": 10,
    "gen_ai.usage.output_tokens": 5,
    "gen_ai.usage.total_tokens": 15
  }),
  ev(1_250, {
    "event.name": "tool.call",
    "gen_ai.step.id": "step-1",
    "gen_ai.tool.call.id": "c1",
    "gen_ai.tool.name": "bash"
  }),
  ev(1_350, {
    "event.name": "tool.result",
    "gen_ai.step.id": "step-1",
    "gen_ai.tool.call.id": "c1",
    "gen_ai.tool.name": "bash",
    "gen_ai.tool.call.result": "ok"
  })
]

const APM_CONFIG = {
  agentarts_agentops_otel_agent_apm_enable: true,
  agentarts_agentops_otel_agent_aom_enable: false,
  agentarts_agentops_apm_token: "t",
  agentarts_agentops_apm_exporter_endpoint: "http://127.0.0.1:14317"
}

/**
 * 在 export 时留存导出 span 的内存导出器。
 * 基类的 shutdown() 会清空内置列表，而 provider 关停时会调用导出器的 shutdown()，
 * 因此不能在关停后用 getFinishedSpans() 取数。
 */
class CapturingSpanExporter extends InMemorySpanExporter {
  readonly exported: ReadableSpan[] = []

  override export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.exported.push(...spans)
    super.export(spans, resultCallback)
  }
}

/** 用内存导出器 + SimpleSpanProcessor 组装一个带属性注入的 provider */
function memoryProvider(attributes: Readonly<Record<string, string>>) {
  const exporter = new CapturingSpanExporter()
  const provider = new BasicTracerProvider({
    spanProcessors: [new StaticAttributesSpanProcessor(new SimpleSpanProcessor(exporter), attributes)]
  })
  return { exporter, provider, tracer: provider.getTracer("project-attributes-test") }
}

// ── 映射契约 ──

test("环境变量与 span attribute key 的映射符合平台约定", () => {
  assert.deepEqual(PROJECT_ATTRIBUTE_ENV_KEYS, {
    AGENT_VERSION: "agentarts.agent.version",
    AGENTARTS_PROJECT_ID: "agentarts.project.id",
    AGENTARTS_WORKSPACE_ID: "agentarts.workspace.id",
    AGENTARTS_USER_ID: "agentarts.user.id",
    AGENTARTS_CHANNEL_ID: "agentarts.channel.id"
  })
})

// ── 环境变量解析 ──

test("resolveProjectSpanAttributes：5 个环境变量全部写入对应属性，值去除首尾空白", () => {
  const { attributes, missingEnv } = resolveProjectSpanAttributes({ ...SANDBOX_ENV, AGENT_VERSION: " 1.4.0 \n" })
  assert.deepEqual(attributes, { ...EXPECTED_ATTRIBUTES, "agentarts.agent.version": "1.4.0" })
  assert.deepEqual(missingEnv, [])
})

test("resolveProjectSpanAttributes：未设置或空白的环境变量不写空属性，并列入 missingEnv", () => {
  const { attributes, missingEnv } = resolveProjectSpanAttributes({
    AGENT_VERSION: "1.4.0",
    AGENTARTS_PROJECT_ID: "",
    AGENTARTS_WORKSPACE_ID: "   "
    // AGENTARTS_USER_ID / AGENTARTS_CHANNEL_ID 未设置
  })
  assert.deepEqual(attributes, { "agentarts.agent.version": "1.4.0" })
  assert.deepEqual(missingEnv, [
    "AGENTARTS_PROJECT_ID",
    "AGENTARTS_WORKSPACE_ID",
    "AGENTARTS_USER_ID",
    "AGENTARTS_CHANNEL_ID"
  ])
})

test("resolveProjectSpanAttributes：缺省读取 process.env", async () => {
  await withEnv({ ...CLEAR_SANDBOX_ENV, AGENTARTS_CHANNEL_ID: "ch-9" }, () => {
    const { attributes, missingEnv } = resolveProjectSpanAttributes()
    assert.deepEqual(attributes, { "agentarts.channel.id": "ch-9" })
    assert.equal(missingEnv.length, ENV_NAMES.length - 1)
    assert.equal(missingEnv.includes("AGENTARTS_CHANNEL_ID"), false)
  })
})

// ── 处理器：对每一个 span 注入 ──

test("StaticAttributesSpanProcessor：root、各级子 span 与任意命名的 span 都带属性，原有属性保留", async () => {
  const { exporter, provider, tracer } = memoryProvider(EXPECTED_ATTRIBUTES)
  const root = tracer.startSpan("invoke_agent agent-a", { attributes: { "gen_ai.span.kind": "AGENT" } })
  context.with(trace.setSpan(context.active(), root), () => {
    const step = tracer.startSpan("react step")
    context.with(trace.setSpan(context.active(), step), () => {
      tracer.startSpan("chat gpt-x").end()
    })
    tracer.startSpan("execute_tool bash", { attributes: { "gen_ai.tool.name": "bash" } }).end()
    step.end()
  })
  // 非 HTTP、非 gen_ai 命名的任意 span 同样要覆盖
  tracer.startSpan("some.internal.work").end()
  root.end()
  await provider.shutdown()

  const spans = exporter.exported
  assert.deepEqual(
    spans.map((span) => span.name).sort(),
    ["chat gpt-x", "execute_tool bash", "invoke_agent agent-a", "react step", "some.internal.work"]
  )
  for (const span of spans) assertProjectAttributes(span)

  // 注入不覆盖 span 自己的属性
  const byName = new Map(spans.map((span) => [span.name, span]))
  assert.equal(byName.get("invoke_agent agent-a")!.attributes["gen_ai.span.kind"], "AGENT")
  assert.equal(byName.get("execute_tool bash")!.attributes["gen_ai.tool.name"], "bash")
})

test("StaticAttributesSpanProcessor：没有可用属性时不写入任何 agentarts.* 键", async () => {
  const { exporter, provider, tracer } = memoryProvider({})
  tracer.startSpan("invoke_agent agent-a").end()
  await provider.shutdown()

  const spans = exporter.exported
  assert.equal(spans.length, 1)
  assert.deepEqual(agentartsKeys(spans[0]), [])
})

// ── 真实上报链路（initOtel → span 创建 → 导出） ──

test("initOtel 上报链路：提前创建的 root span 与事件聚合产生的各级 span 全部带项目维度属性", async () => {
  const exporter = new CapturingSpanExporter()
  await withEnv(SANDBOX_ENV, () => {
    initOtel(APM_CONFIG, { traceExporter: exporter })
    // 路径一：turn 开始时提前创建的 root span（beginRootSpan，不经过 buildCommonSpanAttrs）
    const preRoot = beginRootSpan(Date.now() - 5_000, undefined, "agent-a")
    assert.ok(preRoot, "应创建 root span")
    preRoot!.span.end(Date.now() - 4_000)
    // 路径二：turn 结束后由事件聚合生成 invoke_agent → react step → chat / execute_tool
    reportEvents(TURN_EVENTS, undefined)
  })
  await shutdownOtel()

  const spans = exporter.exported
  assert.deepEqual(
    spans.map((span) => span.name).sort(),
    ["chat gpt-x", "execute_tool bash", "invoke_agent agent-a", "invoke_agent dsh_agent", "react step"]
  )
  for (const span of spans) assertProjectAttributes(span)
})

test("initOtel 上报链路：环境变量未设置时 span 上不出现 agentarts.* 属性", async () => {
  const exporter = new CapturingSpanExporter()
  await withEnv(CLEAR_SANDBOX_ENV, () => {
    initOtel(APM_CONFIG, { traceExporter: exporter })
    const root = beginRootSpan(Date.now(), undefined, "agent-a")
    assert.ok(root, "应创建 root span")
    root!.span.end()
  })
  await shutdownOtel()

  const spans = exporter.exported
  assert.equal(spans.length, 1)
  assert.equal(spans[0].name, "invoke_agent agent-a")
  assert.deepEqual(agentartsKeys(spans[0]), [])
})
