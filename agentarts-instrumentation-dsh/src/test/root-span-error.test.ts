// 根 span 失败原因测试：整轮因某次 LLM 调用失败被判失败时，根 span 自身要带上原因
//（error.type / error.message），平台列表与详情页不必下钻到子 span 才能知道为什么失败。
import { test } from "node:test"
import assert from "node:assert/strict"
import { SpanStatusCode } from "@opentelemetry/api"
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base"
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base"
import type { ExportResult } from "@opentelemetry/core"
import { applyRootFailureAttributes, beginRootSpan, initOtel, reportEvents, shutdownOtel } from "../otel-reporter.js"
import type { TurnEventRecord } from "../coordinator.js"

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

const APM_CONFIG = {
  agentarts_agentops_otel_agent_apm_enable: true,
  agentarts_agentops_otel_agent_aom_enable: false,
  agentarts_agentops_apm_token: "t",
  agentarts_agentops_apm_exporter_endpoint: "http://127.0.0.1:14317"
}

/** 在 export 时留存导出 span（基类 shutdown() 会清空内置列表，关停后取不到数据） */
class CapturingSpanExporter extends InMemorySpanExporter {
  readonly exported: ReadableSpan[] = []

  override export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.exported.push(...spans)
    super.export(spans, resultCallback)
  }
}

/** 一个 turn 的事件：两次 LLM 调用 + 一次工具调用；最后一次 LLM 响应的字段由用例指定 */
function turnEvents(lastResponse: Record<string, unknown>): TurnEventRecord[] {
  const base = Date.now() - 10_000
  return [
    ev(base + 0, { "event.name": "other" }),
    ev(base + 100, { "event.name": "llm.request", "gen_ai.step.id": "step-1", "gen_ai.request.model": "gpt-x" }),
    ev(base + 200, {
      "event.name": "llm.response",
      "gen_ai.step.id": "step-1",
      "gen_ai.usage.input_tokens": 10,
      "gen_ai.usage.output_tokens": 5,
      "gen_ai.usage.total_tokens": 15
    }),
    ev(base + 250, {
      "event.name": "tool.call",
      "gen_ai.step.id": "step-1",
      "gen_ai.tool.call.id": "c1",
      "gen_ai.tool.name": "bash"
    }),
    ev(base + 350, {
      "event.name": "tool.result",
      "gen_ai.step.id": "step-1",
      "gen_ai.tool.call.id": "c1",
      "gen_ai.tool.name": "bash",
      "gen_ai.tool.call.result": "ok"
    }),
    ev(base + 400, { "event.name": "llm.request", "gen_ai.step.id": "step-2", "gen_ai.request.model": "gpt-x" }),
    ev(base + 500, {
      "event.name": "llm.response",
      "gen_ai.step.id": "step-2",
      "gen_ai.usage.input_tokens": 20,
      "gen_ai.usage.output_tokens": 4,
      "gen_ai.usage.total_tokens": 24,
      ...lastResponse
    })
  ]
}

/** 走真实上报链路（initOtel → 提前创建根 span → reportEvents → 关停导出），返回导出的根 span */
async function reportRootSpan(lastResponse: Record<string, unknown>): Promise<ReadableSpan> {
  const exporter = new CapturingSpanExporter()
  initOtel(APM_CONFIG, { traceExporter: exporter })
  try {
    const root = beginRootSpan(Date.now() - 10_000, undefined, "agent-a")
    assert.ok(root, "应创建根 span")
    reportEvents(turnEvents(lastResponse), root)
  } finally {
    await shutdownOtel()
  }
  const rootSpan = exporter.exported.find((span) => span.name === "invoke_agent agent-a")
  assert.ok(rootSpan, "应导出根 span")
  return rootSpan
}

test("根 span 判失败时带 error.type / error.message，状态为 ERROR", async () => {
  const root = await reportRootSpan({
    "error.type": "PLUGIN_UNLOADED",
    "error.message": "plugin unloaded",
    "gen_ai.call.status": false
  })
  assert.equal(root.attributes["gen_ai.call.status"], false)
  assert.equal(root.attributes["error.type"], "PLUGIN_UNLOADED")
  assert.equal(root.attributes["error.message"], "plugin unloaded")
  assert.equal(root.status.code, SpanStatusCode.ERROR)
  assert.equal(root.status.message, "plugin unloaded")
})

test("成功轮次的根 span 不带 error.* 属性，状态为 OK", async () => {
  const root = await reportRootSpan({})
  assert.equal("error.type" in root.attributes, false)
  assert.equal("error.message" in root.attributes, false)
  assert.equal(root.status.code, SpanStatusCode.OK)
})

test("LLM 限流后重试成功：失败的 chat span 为 ERROR，react step 与根 span 为 OK", async () => {
  const exporter = new CapturingSpanExporter()
  initOtel(APM_CONFIG, { traceExporter: exporter })
  try {
    const base = Date.now() - 10_000
    const root = beginRootSpan(base, undefined, "agent-a")
    assert.ok(root, "应创建根 span")
    reportEvents(
      [
        ev(base + 0, { "event.name": "other" }),
        ev(base + 100, {
          "event.name": "llm.request",
          "gen_ai.step.id": "step-1",
          "gen_ai.request.model": "gpt-x",
          "dsh.llm.attempt": 1
        }),
        ev(base + 150, {
          "event.name": "llm.response",
          "gen_ai.step.id": "step-1",
          "gen_ai.request.model": "gpt-x",
          "dsh.llm.attempt": 1,
          "error.type": "RATE_LIMITED",
          "error.message": "slow down",
          // 协调器在重试成功时打的标记
          "dsh.llm.retry_recovered": true
        }),
        ev(base + 200, {
          "event.name": "llm.request",
          "gen_ai.step.id": "step-1",
          "gen_ai.request.model": "gpt-x",
          "dsh.llm.attempt": 2
        }),
        ev(base + 400, {
          "event.name": "llm.response",
          "gen_ai.step.id": "step-1",
          "gen_ai.request.model": "gpt-x",
          "dsh.llm.attempt": 2,
          "gen_ai.usage.input_tokens": 5,
          "gen_ai.usage.output_tokens": 1,
          "gen_ai.usage.total_tokens": 6
        })
      ],
      root
    )
  } finally {
    await shutdownOtel()
  }
  const chatStatuses = exporter.exported.filter((span) => span.name === "chat gpt-x").map((span) => span.status.code)
  // sort() 按字符串排序：OK(1) 在前、ERROR(2) 在后
  assert.deepEqual(chatStatuses.sort(), [SpanStatusCode.OK, SpanStatusCode.ERROR], "失败的 attempt 自身仍为 ERROR")
  const step = exporter.exported.find((span) => span.name === "react step")
  assert.ok(step, "应有 react step span")
  assert.equal(step.status.code, SpanStatusCode.OK, "重试成功的步骤不算失败")
  const rootSpan = exporter.exported.find((span) => span.name === "invoke_agent agent-a")
  assert.ok(rootSpan, "应导出根 span")
  assert.equal(rootSpan.status.code, SpanStatusCode.OK, "根 span 与 AGENT 指标口径一致：最终成功")
  assert.equal("error.type" in rootSpan.attributes, false)
})

/** 只记录 setAttribute 调用的假 span */
function fakeSpan() {
  const attrs: Record<string, unknown> = {}
  return {
    attrs,
    setAttribute(key: string, value: unknown) {
      attrs[key] = value
    }
  } as any
}

test("applyRootFailureAttributes：error.message 超长时截断到 500 字符", () => {
  const span = fakeSpan()
  applyRootFailureAttributes(span, ev(0, { "error.type": "LLM_ERROR", "error.message": "y".repeat(800) }))
  assert.equal(span.attrs["error.type"], "LLM_ERROR")
  assert.equal(span.attrs["error.message"].length, 500)
})

test("applyRootFailureAttributes：没有 error.message 时只写 error.type", () => {
  for (const message of [undefined, null, ""]) {
    const span = fakeSpan()
    applyRootFailureAttributes(span, ev(0, { "error.type": "ABORTED", "error.message": message }))
    assert.equal(span.attrs["error.type"], "ABORTED")
    assert.equal("error.message" in span.attrs, false, `message=${String(message)} 时不应写 error.message`)
  }
})
