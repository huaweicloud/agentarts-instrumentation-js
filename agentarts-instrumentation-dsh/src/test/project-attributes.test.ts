// 项目维度 span 属性测试：沙箱环境变量 → agentarts.* 属性，且每一个上报 span
//（提前创建的 root span、react step、chat、execute_tool 及任意子 span）都要携带。
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { context, trace } from "@opentelemetry/api"
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base"
import type { Context } from "@opentelemetry/api"
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base"
import type { ExportResult } from "@opentelemetry/core"
import {
  PROJECT_ATTRIBUTE_ENV_KEYS,
  PROCESS_SCOPED_ENV_NAMES,
  emptyProjectSpanAttributes,
  resolveProjectSpanAttributes,
  resolveProjectSpanAttributesSafely,
  resolveRequestScopedSpanAttributes,
  resolveRequestScopedSpanAttributesSafely,
  REQUEST_SCOPED_ENV_NAMES,
  StaticAttributesSpanProcessor
} from "../project-attributes.js"
import { beginRootSpan, initOtel, reportEvents, reportMemoryEvent, shutdownOtel } from "../otel-reporter.js"
import { initLogger } from "../logger.js"
import { DshTraceCoordinator } from "../coordinator.js"
import type { TurnEventRecord } from "../coordinator.js"

/** 平台注入运行沙箱的 5 个环境变量（测试样例值） */
const SANDBOX_ENV = {
  AGENT_VERSION: "1.4.0",
  AGENTARTS_AGENT_PROJECT_ID: "project-1",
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
    AGENTARTS_AGENT_PROJECT_ID: "agentarts.project.id",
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
    AGENTARTS_AGENT_PROJECT_ID: "",
    AGENTARTS_WORKSPACE_ID: "   "
    // AGENTARTS_USER_ID / AGENTARTS_CHANNEL_ID 未设置
  })
  assert.deepEqual(attributes, { "agentarts.agent.version": "1.4.0" })
  assert.deepEqual(missingEnv, [
    "AGENTARTS_AGENT_PROJECT_ID",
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

test("resolveProjectSpanAttributes：非字符串的取值按缺失处理，不抛异常", () => {
  const { attributes, missingEnv } = resolveProjectSpanAttributes({
    AGENT_VERSION: "1.4.0",
    AGENTARTS_AGENT_PROJECT_ID: 123 as unknown as string,
    AGENTARTS_USER_ID: null as unknown as string
  })
  assert.deepEqual(attributes, { "agentarts.agent.version": "1.4.0" })
  assert.deepEqual(missingEnv, ["AGENTARTS_AGENT_PROJECT_ID", "AGENTARTS_WORKSPACE_ID", "AGENTARTS_USER_ID", "AGENTARTS_CHANNEL_ID"])
})

test("resolveProjectSpanAttributes：配置项 agentarts_project_id 不会被当作沙箱变量 AGENTARTS_AGENT_PROJECT_ID", () => {
  // 模拟 Windows 的 process.env：属性访问不区分大小写，但变量名保留原始大小写。
  // 沙箱变量与配置键名字不同，在这样不区分大小写的环境里也不会混淆
  const windowsLikeEnv = new Proxy<Record<string, string>>(
    { agentarts_project_id: "config-project" },
    {
      get(target, prop) {
        if (typeof prop !== "string") return undefined
        const key = Object.keys(target).find((name) => name.toLowerCase() === prop.toLowerCase())
        return key === undefined ? undefined : target[key]
      }
    }
  )
  const { attributes, missingEnv } = resolveProjectSpanAttributes(windowsLikeEnv)
  assert.deepEqual(attributes, {})
  assert.equal(missingEnv.includes("AGENTARTS_AGENT_PROJECT_ID"), true, "沙箱变量未注入时应记为缺失")
})

test("resolveProjectSpanAttributes：旧变量名 AGENTARTS_PROJECT_ID 不再读取（已改名为 AGENTARTS_AGENT_PROJECT_ID）", () => {
  const { attributes, missingEnv } = resolveProjectSpanAttributes({ AGENTARTS_PROJECT_ID: "old-name" })
  assert.deepEqual(attributes, {}, "旧变量名不应写入 agentarts.project.id")
  assert.equal(missingEnv.includes("AGENTARTS_AGENT_PROJECT_ID"), true, "新变量名未注入时应记为缺失")
})

test("resolveProjectSpanAttributesSafely：解析抛异常时退化为不注入任何属性，并通过 onError 上报", () => {
  // 读取任一变量即抛错的环境
  const throwingEnv = new Proxy<Record<string, string>>(
    { ...SANDBOX_ENV },
    {
      get() {
        throw new Error("env exploded")
      }
    }
  )
  const reported: unknown[] = []
  const result = resolveProjectSpanAttributesSafely(throwingEnv, (error) => reported.push(error))

  assert.deepEqual(result, emptyProjectSpanAttributes())
  assert.deepEqual(result.missingEnv, ENV_NAMES)
  assert.equal(reported.length, 1)
  assert.match(String((reported[0] as Error).message), /env exploded/)
})

test("resolveProjectSpanAttributesSafely：解析正常时结果与直接解析一致，不触发 onError", () => {
  const reported: unknown[] = []
  const result = resolveProjectSpanAttributesSafely(SANDBOX_ENV, (error) => reported.push(error))
  assert.deepEqual(result, { attributes: EXPECTED_ATTRIBUTES, missingEnv: [] })
  assert.deepEqual(reported, [])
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

test("StaticAttributesSpanProcessor：注入抛异常时不打断 span 创建，下游处理器照常收到 onStart", () => {
  const onStartCalls: Context[] = []
  const delegate: SpanProcessor = {
    onStart: (_span, parentContext) => {
      onStartCalls.push(parentContext)
    },
    onEnd: () => {},
    forceFlush: async () => {},
    shutdown: async () => {}
  }
  const processor = new StaticAttributesSpanProcessor(delegate, EXPECTED_ATTRIBUTES)
  // 模拟 setAttributes 会抛异常的 span（例如其他 tracer 实现返回的非标准 span）
  const throwingSpan = {
    setAttributes() {
      throw new Error("setAttributes exploded")
    }
  } as unknown as Span
  const parentContext = context.active()

  // 第一次失败后仍会对后续 span 重试注入，且每一次都不影响下游处理器
  assert.doesNotThrow(() => processor.onStart(throwingSpan, parentContext))
  assert.doesNotThrow(() => processor.onStart(throwingSpan, parentContext))
  assert.equal(onStartCalls.length, 2)
  assert.equal(onStartCalls[0], parentContext)
  assert.equal(onStartCalls[1], parentContext)
})

// ── 真实上报链路（initOtel → span 创建 → 导出） ──

test("resolveRequestScopedSpanAttributes：只解析逐轮变化的 4 个变量，不读 AGENT_VERSION；缺失的变量不写属性", () => {
  const { attributes, missingEnv } = resolveRequestScopedSpanAttributes({
    ...SANDBOX_ENV,
    AGENTARTS_CHANNEL_ID: undefined
  })
  assert.deepEqual(attributes, {
    "agentarts.project.id": "project-1",
    "agentarts.workspace.id": "workspace-1",
    "agentarts.user.id": "user-1"
  })
  assert.deepEqual(missingEnv, ["AGENTARTS_CHANNEL_ID"])
  assert.deepEqual(resolveProjectSpanAttributes(SANDBOX_ENV, PROCESS_SCOPED_ENV_NAMES).attributes, { "agentarts.agent.version": "1.4.0" })
})

test("resolveRequestScopedSpanAttributesSafely：解析抛异常时退化为不注入，并通过 onError 上报", () => {
  const reported: unknown[] = []
  // 读取任一变量即抛错的环境
  const throwingEnv = new Proxy<Record<string, string>>(
    { ...SANDBOX_ENV },
    {
      get() {
        throw new Error("env exploded")
      }
    }
  )
  const result = resolveRequestScopedSpanAttributesSafely(throwingEnv, (error) => reported.push(error))
  assert.deepEqual(result.attributes, {})
  assert.deepEqual(reported.length, 1)
})

/** 协调器在每轮开始时做的事：从环境变量读取请求级属性（这里直接调用解析函数模拟） */
function requestAttributesFromEnv() {
  return resolveRequestScopedSpanAttributes().attributes
}
function stamped(events: TurnEventRecord[], requestAttributes: Readonly<Record<string, string>>) {
  return events.map((event) => ({ ...event, ...requestAttributes }))
}

test("initOtel 上报链路：静态处理器只注入进程级常量，请求级属性由每轮的快照带到根 span 与各级子 span", async () => {
  const exporter = new CapturingSpanExporter()
  await withEnv(SANDBOX_ENV, () => {
    initOtel(APM_CONFIG, { traceExporter: exporter })
    const requestAttributes = requestAttributesFromEnv()
    assert.deepEqual(
      Object.keys(requestAttributes).sort(),
      ["agentarts.channel.id", "agentarts.project.id", "agentarts.user.id", "agentarts.workspace.id"],
      "请求级属性在轮次开始时从环境变量读取"
    )
    // 路径一：turn 开始时提前创建的 root span（beginRootSpan，带上本轮的请求级属性）
    const preRoot = beginRootSpan(Date.now() - 5_000, undefined, "agent-a", false, requestAttributes)
    assert.ok(preRoot, "应创建 root span")
    preRoot!.span.end(Date.now() - 4_000)
    // 路径二：turn 结束后由（盖了请求级属性的）事件聚合生成 invoke_agent → react step → chat / execute_tool
    reportEvents(stamped(TURN_EVENTS, requestAttributes), undefined)
  })
  await shutdownOtel()

  const spans = exporter.exported
  assert.deepEqual(
    spans.map((span) => span.name).sort(),
    ["chat gpt-x", "execute_tool bash", "invoke_agent agent-a", "invoke_agent dsh_agent", "react step"]
  )
  for (const span of spans) assertProjectAttributes(span)
})

test("initOtel 上报链路：只靠静态处理器时 span 上只有进程级常量，不带初始化时环境里的用户 / 渠道", async () => {
  const exporter = new CapturingSpanExporter()
  await withEnv(SANDBOX_ENV, () => {
    initOtel(APM_CONFIG, { traceExporter: exporter })
    // 不带本轮快照的 span（如无法归属到任何轮次的调用）：只有静态处理器注入的进程级常量
    const root = beginRootSpan(Date.now(), undefined, "agent-a")
    assert.ok(root, "应创建 root span")
    root!.span.end()
    reportEvents(TURN_EVENTS, undefined)
  })
  await shutdownOtel()

  assert.ok(exporter.exported.length > 1)
  for (const span of exporter.exported) {
    assert.equal(span.attributes["agentarts.agent.version"], "1.4.0", `"${span.name}" 带进程级常量`)
    assert.equal(span.attributes["agentarts.user.id"], undefined, `"${span.name}" 不沿用初始化时的用户`)
    assert.equal(span.attributes["agentarts.channel.id"], undefined, `"${span.name}" 不沿用初始化时的渠道`)
  }
})

test("协调器逐轮读取请求级属性：同进程切换用户 / 渠道后，后续轮次的根 span 与子 span 带新值，缺失字段不沿用", async () => {
  const exporter = new CapturingSpanExporter()
  const silentLogger = { info: () => {}, warn: () => {}, debug: () => {} }
  const session = { id: "s1", header: {} }
  const standalone: TurnEventRecord[] = []
  const memoryInfo = {
    method: "POST",
    spanName: "memory.add_messages",
    operation: "add_messages",
    memoryType: "short_term" as const,
    endpoint: "https://memory.example.com/v1/core/spaces/space-1/sessions/x/messages",
    spaceId: "space-1"
  }
  await withEnv(CLEAR_SANDBOX_ENV, async () => {
    // 进程级常量在初始化时读取一次
    process.env.AGENT_VERSION = "1.4.0"
    initOtel({ ...APM_CONFIG, agentarts_agent_project_id: "project-from-config" }, { traceExporter: exporter })
    const coordinator = new DshTraceCoordinator(
      { agent_name: "a", features: { debug: false, captureMessageContent: false, linkSubagentTrace: true }, otel: {} },
      "u1",
      silentLogger
    )
    coordinator.onTurnStart = (startTime, parentContext, subagentName, isSubagent, requestAttributes) =>
      beginRootSpan(startTime, parentContext, subagentName, isSubagent, requestAttributes)
    coordinator.onTurnComplete = (events, handle) => reportEvents(events, handle)
    coordinator.onMemoryStandalone = (event) => {
      standalone.push(event)
      reportMemoryEvent(event)
    }
    coordinator.adoptSession(session)
    // 第一轮：用户 A、渠道 A、沙箱注入的项目 ID（优先于配置项）
    process.env.AGENTARTS_USER_ID = "user-A"
    process.env.AGENTARTS_CHANNEL_ID = "channel-A"
    process.env.AGENTARTS_AGENT_PROJECT_ID = "project-A"
    coordinator.onSessionEvent(session, { type: "turn/start", time: Date.now(), data: { turn: 1 } })
    // 托管运行时在第二轮开始前切换环境：用户 B、渠道未提供（删除）、项目 ID 未提供
    process.env.AGENTARTS_USER_ID = "user-B"
    delete process.env.AGENTARTS_CHANNEL_ID
    delete process.env.AGENTARTS_AGENT_PROJECT_ID
    coordinator.onSessionEvent(session, { type: "turn/start", time: Date.now() + 5, data: { turn: 2 } })
    coordinator.onSessionEvent(session, { type: "turn/end", time: Date.now() + 10, data: { turn: 2, reason: { kind: "stop" } } })
    coordinator.disposeSession(session)
    // 会话销毁后的独立 memory 调用：带该会话最近一轮（第二轮）的快照
    const ticket = coordinator.beginMemoryCall(memoryInfo)
    coordinator.endMemoryCall(ticket, { ...memoryInfo, startMs: Date.now(), endMs: Date.now() + 1, statusCode: 200 })
  })
  await shutdownOtel()

  const byName = (name: string) => exporter.exported.filter((span) => span.name === name)
  // 顶层会话的根 span 名取 initOtel 配置的智能体名（未配置时为 dsh_agent）
  const roots = byName("invoke_agent dsh_agent")
  assert.equal(roots.length, 2, "两轮各一个根 span")
  assert.equal(roots[0].attributes["agentarts.user.id"], "user-A", "第一轮根 span 带用户 A")
  assert.equal(roots[0].attributes["agentarts.channel.id"], "channel-A")
  assert.equal(roots[0].attributes["agentarts.project.id"], "project-A", "沙箱注入的项目 ID 优先于配置项")
  assert.equal(roots[1].attributes["agentarts.user.id"], "user-B", "第二轮根 span 带用户 B，不再是首个用户")
  assert.equal(roots[1].attributes["agentarts.channel.id"], undefined, "第二轮没有渠道：不沿用第一轮的渠道")
  assert.equal(roots[1].attributes["agentarts.project.id"], "project-from-config", "第二轮沙箱未注入项目 ID：回退到配置项")
  for (const span of exporter.exported) {
    assert.equal(span.attributes["agentarts.agent.version"], "1.4.0", `"${span.name}" 带进程级常量`)
  }
  const memory = byName("memory.add_messages")
  assert.equal(memory.length, 1, "会话销毁后的 memory 调用是独立根 span")
  assert.equal(memory[0].attributes["agentarts.user.id"], "user-B", "独立 memory span 带该会话最近一轮的用户")
  assert.equal(memory[0].attributes["agentarts.channel.id"], undefined, "最近一轮没有渠道，不沿用更早轮次的值")
  assert.equal(standalone[0]["agentarts.user.id"], "user-B", "独立事件携带会话最近一轮的请求级属性")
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

/** 配置了智能体项目 ID、但没有沙箱环境变量时的 APM 配置 */
const APM_CONFIG_WITH_AGENT_PROJECT = { ...APM_CONFIG, agentarts_agent_project_id: "agent-project-from-config" }

test("initOtel 上报链路：沙箱未注入 AGENTARTS_AGENT_PROJECT_ID 时，agentarts.project.id 回退到配置项，其余 agentarts.* 仍不出现", async () => {
  const exporter = new CapturingSpanExporter()
  await withEnv(CLEAR_SANDBOX_ENV, () => {
    initOtel(APM_CONFIG_WITH_AGENT_PROJECT, { traceExporter: exporter })
    const root = beginRootSpan(Date.now(), undefined, "agent-a")
    assert.ok(root, "应创建 root span")
    root!.span.end()
  })
  await shutdownOtel()

  const spans = exporter.exported
  assert.equal(spans.length, 1)
  assert.equal(spans[0].attributes["agentarts.project.id"], "agent-project-from-config", "智能体项目 ID 来自配置项")
  assert.deepEqual(agentartsKeys(spans[0]), ["agentarts.project.id"], "只有智能体项目 ID 可由配置回填，其余属性仍只来自沙箱变量")
})

test("initOtel 上报链路：沙箱注入了 AGENTARTS_AGENT_PROJECT_ID 时优先于配置项，日志只记录来源与键名", async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-project-attr-fallback-"))
  const exporter = new CapturingSpanExporter()
  try {
    initLogger(logsDir, 0)
    // 沙箱变量与配置项取值不同：span 上应是沙箱变量的值
    await withEnv(SANDBOX_ENV, () => {
      initOtel(APM_CONFIG_WITH_AGENT_PROJECT, { traceExporter: exporter })
      // 协调器在每轮开始时读取请求级属性并传给根 span
      const root = beginRootSpan(Date.now(), undefined, "agent-a", false, requestAttributesFromEnv())
      assert.ok(root, "应创建 root span")
      root!.span.end()
    })
    await shutdownOtel()
    // 日志经 fs.promises.appendFile 异步落盘
    await new Promise((resolve) => setTimeout(resolve, 200))

    const root = exporter.exported.find((span) => span.name === "invoke_agent agent-a")
    assert.ok(root, "应导出 root span")
    assert.equal(root!.attributes["agentarts.project.id"], SANDBOX_ENV.AGENTARTS_AGENT_PROJECT_ID)

    const logText = fs.readFileSync(path.join(logsDir, todayLogName()), "utf8")
    const line = logText.split("\n").find((text) => text.includes("project span attributes:"))
    assert.ok(line, "日志中应有 project span attributes 一行")
    assert.ok(line!.includes('"configFallback":[]'), `沙箱已注入时不应有配置回填：${line}`)
    assert.ok(logText.includes('"agentProjectIdSource":"sandbox"'), "初始化日志记录智能体项目 ID 的来源为沙箱变量")
    // 智能体项目 ID 的取值（无论来自沙箱变量还是配置项）不写入日志
    assert.equal(logText.includes(APM_CONFIG_WITH_AGENT_PROJECT.agentarts_agent_project_id), false, "日志不应包含配置项的取值")
    for (const value of Object.values(SANDBOX_ENV)) {
      assert.equal(logText.includes(value), false, `日志不应包含环境变量的值 ${value}`)
    }
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true })
  }
})

test("initOtel 上报链路：由配置项回填 agentarts.project.id 时，日志标记 configFallback 且不记录取值", async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-project-attr-fallback-"))
  try {
    initLogger(logsDir, 0)
    await withEnv(CLEAR_SANDBOX_ENV, () => {
      initOtel(APM_CONFIG_WITH_AGENT_PROJECT, { traceExporter: new CapturingSpanExporter() })
      const root = beginRootSpan(Date.now(), undefined, "agent-a")
      assert.ok(root, "应创建 root span")
      root!.span.end()
    })
    await shutdownOtel()
    await new Promise((resolve) => setTimeout(resolve, 200))

    const logText = fs.readFileSync(path.join(logsDir, todayLogName()), "utf8")
    const line = logText.split("\n").find((text) => text.includes("project span attributes:"))
    assert.ok(line, "日志中应有 project span attributes 一行")
    assert.ok(line!.includes('"configFallback":["agentarts.project.id"]'), `应标记由配置回填的属性键：${line}`)
    assert.ok(line!.includes('"requestScopedEnv":["AGENTARTS_AGENT_PROJECT_ID"'), `请求级变量不在初始化时读取，只列出变量名：${line}`)
    assert.equal(line!.includes('"missingEnv":["AGENTARTS_AGENT_PROJECT_ID"'), false, "请求级变量不列入初始化时的 missingEnv")
    assert.ok(logText.includes('"agentProjectIdSource":"config"'), "初始化日志记录智能体项目 ID 的来源为配置项")
    assert.equal(logText.includes(APM_CONFIG_WITH_AGENT_PROJECT.agentarts_agent_project_id), false, "日志不应包含配置项的取值")
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true })
  }
})

// ── 初始化日志不落变量值 ──

function todayLogName() {
  const now = new Date()
  const mo = String(now.getMonth() + 1).padStart(2, "0")
  const d = String(now.getDate()).padStart(2, "0")
  return `plugin-${now.getFullYear()}-${mo}-${d}.log`
}

test("initOtel 初始化日志只记录属性键名与缺失变量名，不写入环境变量的值", async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-project-attr-log-"))
  // 取值足够独特，避免与日志中的其他内容（版本号、端点等）偶然重合
  const markerEnv = {
    AGENT_VERSION: "LOGVALUE-VERSION-5d1e7b",
    AGENTARTS_AGENT_PROJECT_ID: "LOGVALUE-PROJECT-9f3c1a",
    AGENTARTS_WORKSPACE_ID: "LOGVALUE-WORKSPACE-c4a82d",
    AGENTARTS_USER_ID: "LOGVALUE-USER-e7b60f",
    AGENTARTS_CHANNEL_ID: "LOGVALUE-CHANNEL-2a9d53"
  }
  const exporter = new CapturingSpanExporter()
  try {
    initLogger(logsDir, 0)
    await withEnv(markerEnv, () => {
      initOtel(APM_CONFIG, { traceExporter: exporter })
      const root = beginRootSpan(Date.now(), undefined, "agent-a", false, requestAttributesFromEnv())
      assert.ok(root, "应创建 root span")
      root!.span.end()
    })
    await shutdownOtel()
    // 日志经 fs.promises.appendFile 异步落盘
    await new Promise((resolve) => setTimeout(resolve, 200))

    const logText = fs.readFileSync(path.join(logsDir, todayLogName()), "utf8")
    const line = logText.split("\n").find((text) => text.includes("project span attributes:"))
    assert.ok(line, "日志中应有 project span attributes 一行")
    // 进程级常量在初始化时读取：列出属性键名；请求级变量逐轮读取，初始化时只列出变量名
    assert.ok(line!.includes(`"present":["${PROJECT_ATTRIBUTE_ENV_KEYS.AGENT_VERSION}"]`), `日志应包含进程级属性的键名：${line}`)
    assert.deepEqual(
      PROCESS_SCOPED_ENV_NAMES,
      ["AGENT_VERSION"],
      "只有 Agent 版本是进程级常量"
    )
    assert.deepEqual(
      [...REQUEST_SCOPED_ENV_NAMES].sort(),
      ["AGENTARTS_AGENT_PROJECT_ID", "AGENTARTS_CHANNEL_ID", "AGENTARTS_USER_ID", "AGENTARTS_WORKSPACE_ID"].sort(),
      "请求级变量与 adapter turn-control 逐轮切换的 4 个变量一致"
    )
    for (const name of REQUEST_SCOPED_ENV_NAMES) {
      assert.ok(line!.includes(`"${name}"`), `日志应列出请求级变量名 ${name}`)
    }
    assert.ok(line!.includes('"missingEnv":[]'), `日志应列出缺失的变量名：${line}`)
    for (const value of Object.values(markerEnv)) {
      assert.equal(logText.includes(value), false, `日志不应包含环境变量的值 ${value}`)
    }
    // 不落日志只针对日志：变量值仍应完整写入 span
    const root = exporter.exported.find((span) => span.name === "invoke_agent agent-a")
    assert.ok(root, "应导出 root span")
    assert.equal(root!.attributes["agentarts.project.id"], markerEnv.AGENTARTS_AGENT_PROJECT_ID)
    assert.equal(root!.attributes["agentarts.user.id"], markerEnv.AGENTARTS_USER_ID)
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true })
  }
})
