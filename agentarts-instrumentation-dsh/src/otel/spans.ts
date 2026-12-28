// span 层级构建：把 coordinator 聚合的 EventRecord 转成 AgentArts 规范的调用链——
// invoke_agent（根）→ react step → chat <model> / execute_tool <tool>，
// 包括 span 属性、内容属性的长度预算、成功 / 失败状态与 token 用量汇总。
// 调用链通道的初始化、导出与补报见 trace.ts；旧指标在相同的事件位置由 metrics.ts 记录。
// 记忆数据面调用（memory.* 子 span，见 src/memory/）按发生位置挂在工具调用 / 步骤 / 根 span 之下。
import { context, trace, SpanStatusCode, TraceFlags } from "@opentelemetry/api"
import type { AttributeValue, Span, SpanContext } from "@opentelemetry/api"
import { logDebug } from "../logger.js"
import { recordContentLimited } from "../health.js"
import { PROBE_VERSION } from "../probe-version.generated.js"
import type { RootSpanContext, RootSpanHandle, TurnEventRecord } from "../coordinator.js"
import { DEFAULT_MAX_CONTENT_CHARS, limitContent } from "../content-limit.js"
import { nanoToMs, pipelineState, reportObserverError } from "./pipeline.js"
import {
  recordLegacyIntentSkillMetrics,
  recordLegacyLlmMetrics,
  recordLegacySessionCount,
  recordLegacyToolMetrics,
  recordLegacyTurnMetrics
} from "./metrics.js"

/** 一个 react step 内的事件：LLM 请求 / 响应与归属到该 step 的工具调用 */
interface StepUnit {
  stepId: string
  startNano: number
  llmEvents: TurnEventRecord[]
  toolEvents: TurnEventRecord[]
  /** 发生在本步骤内的 memory 数据面调用（含工具调用过程中发起的） */
  memoryEvents: TurnEventRecord[]
}

/** 设置配置里的 agent 名称（根 span 命名用；热重载时更新） */
export function setAgentName(name: string) {
  pipelineState.agentName = name && name.length > 0 ? name : null
}

function rootSpanName() {
  return `invoke_agent ${pipelineState.agentName ?? "dsh_agent"}`
}

/** 是否采集消息内容（features.captureMessageContent；热重载时更新） */
export function setCaptureContentEnabled(enabled: boolean) {
  pipelineState.captureContentEnabled = enabled
}

function captureContent() {
  return pipelineState.captureContentEnabled
}

/**
 * 根 span 的命名规则。
 *
 * 子 agent 若拿不到自己的名称（未收到 subagent/catalog），不能回退成配置里的
 * agent 名——那会和父 span 同名，在 APM 列表里无法区分。因此子 agent 统一
 * 兜底为 `invoke_agent subagent`；顶层会话仍用配置名（缺省 dsh_agent）。
 */
export function resolveRootSpanName(explicitAgentName: string | undefined, isSubagent: boolean) {
  if (explicitAgentName && explicitAgentName.length > 0) return `invoke_agent ${explicitAgentName}`
  if (isSubagent) return "invoke_agent subagent"
  return rootSpanName()
}

export function beginRootSpan(
  startTime: number,
  parentContext: RootSpanContext | undefined,
  agentName: string | undefined,
  isSubagent = false,
  requestAttributes: Readonly<Record<string, string>> = {}
) {
  const tracer = pipelineState.tracer
  if (!tracer) return undefined
  try {
    let spanCtx = context.active()
    if (parentContext) {
      const parentSpanContext: SpanContext = {
        traceId: parentContext.traceId,
        spanId: parentContext.spanId,
        traceFlags: TraceFlags.SAMPLED, // 1 = sampled
        isRemote: false
      }
      // 官方 API 把父 SpanContext 包装为只读 Span 作为 parent
      //（等价于此前 duck-typed 的 { spanContext: () => parentSpanContext }）
      spanCtx = trace.setSpan(spanCtx, trace.wrapSpanContext(parentSpanContext))
    }
    const spanName = resolveRootSpanName(agentName, isSubagent || !!parentContext)
    const span = tracer.startSpan(spanName, { startTime }, spanCtx)
    span.setAttribute("gen_ai.operation.name", "invoke_agent")
    span.setAttribute("gen_ai.span.kind", "AGENT")
    if (parentContext) span.setAttribute("dsh.subagent", true)
    // 请求级项目维度属性（本轮开始时从环境变量读取的快照）：根 span 一创建就带上，
    // 不依赖 turn 结束时再补（进程级常量由静态处理器注入）
    applyRequestAttributes(span, requestAttributes)
    const sc = span.spanContext()
    logDebug("[agentarts-dsh] OTel root span begun:", {
      name: spanName,
      traceId: sc.traceId,
      spanId: sc.spanId,
      linked: !!parentContext
    })
    return { span, context: { traceId: sc.traceId, spanId: sc.spanId } }
  } catch (error) {
    reportObserverError("begin-root-span", "OTel beginRootSpan failed:", error)
    return undefined
  }
}

export function reportEvents(events: TurnEventRecord[], handle: RootSpanHandle | undefined) {
  if (!pipelineState.tracer && !pipelineState.legacyInstruments) return undefined
  if (events.length === 0) return undefined
  try {
    const typeCounts: Record<string, number> = {}
    for (const e of events) {
      const name = e["event.name"] || "unknown"
      typeCounts[name] = (typeCounts[name] || 0) + 1
    }
    logDebug("[agentarts-dsh] OTel reportEvents start:", { total: events.length, types: typeCounts })
    const turns = new Map<string, TurnEventRecord[]>()
    for (const event of events) {
      const turnId = event["gen_ai.turn.id"] || event.trace_id || "unknown"
      if (!turns.has(turnId)) turns.set(turnId, [])
      turns.get(turnId)!.push(event)
    }
    logDebug("[agentarts-dsh] OTel processing", turns.size, "turn(s)")
    let rootSpanContext
    for (const [turnId, turnEvents] of turns) {
      const ctx = processTurn(turnId, turnEvents, handle)
      if (ctx) rootSpanContext = ctx
    }
    logDebug("[agentarts-dsh] OTel reportEvents done")
    return rootSpanContext
  } catch (error) {
    reportObserverError("report-events", "OTel reportEvents failed:", error)
    return undefined
  }
}

function processTurn(turnId: string, events: TurnEventRecord[], handle: RootSpanHandle | undefined) {
  const tracer = pipelineState.tracer
  events.sort((a, b) => {
    const ta = a.time_unix_nano ? Number(a.time_unix_nano) : 0
    const tb = b.time_unix_nano ? Number(b.time_unix_nano) : 0
    return ta - tb
  })
  logDebug("[agentarts-dsh] OTel processTurn:", turnId, "events:", events.length)
  const otherEvent = events.find((e) => e["event.name"] === "other")
  const firstRequest = events.find((e) => e["event.name"] === "llm.request" && e["gen_ai.input.messages"])
  const lastResponse = [...events].reverse().find((e) => e["event.name"] === "llm.response" && e["gen_ai.output.messages"])
  const steps = new Map<string, TurnEventRecord[]>()
  const toolGroups = new Map<string, TurnEventRecord[]>()
  for (const event of events) {
    const eventName = event["event.name"]
    if (eventName === "llm.request" || eventName === "llm.response") {
      const stepId = event["gen_ai.step.id"]
      if (stepId) {
        if (!steps.has(stepId)) steps.set(stepId, [])
        steps.get(stepId)!.push(event)
      }
    } else if (eventName === "tool.call" || eventName === "tool.result") {
      const callId = event["gen_ai.tool.call.id"]
      if (callId) {
        if (!toolGroups.has(callId)) toolGroups.set(callId, [])
        toolGroups.get(callId)!.push(event)
      }
    }
  }
  // memory 数据面调用：按发起时所在的步骤归组。步骤是否建成 react step 取决于它有没有 LLM 事件
  //（recall 挂在 agent/pre-step，可能早于该步骤的 llm.request，所以要在步骤归组完成之后再判断）；
  // 所在步骤不会建成、或发生在步骤之间的调用挂到根 span 之下
  const memoryByStep = new Map<string, TurnEventRecord[]>()
  const rootMemoryEvents: TurnEventRecord[] = []
  for (const event of events) {
    if (event["event.name"] !== "memory.call") continue
    const stepId = event["gen_ai.step.id"]
    if (stepId && steps.has(stepId)) {
      if (!memoryByStep.has(stepId)) memoryByStep.set(stepId, [])
      memoryByStep.get(stepId)!.push(event)
    } else {
      rootMemoryEvents.push(event)
    }
  }
  logDebug("[agentarts-dsh] OTel turn", turnId, "- LLM steps:", steps.size, "tool calls:", toolGroups.size)
  let rootSpan: Span | null = handle?.span ?? null
  let rootSpanCtx = handle?.context
  if (tracer && otherEvent) {
    try {
      if (!rootSpan) {
        const startTime = nanoToMs(otherEvent.time_unix_nano)
        let spanCtx = context.active()
        rootSpan = tracer.startSpan(
          rootSpanName(),
          {
            startTime,
            attributes: buildCommonSpanAttrs(otherEvent)
          },
          spanCtx
        )
      } else {
        const commonAttrs = buildCommonSpanAttrs(otherEvent)
        for (const [key, value] of Object.entries(commonAttrs)) {
          rootSpan.setAttribute(key, value)
        }
      }
      rootSpan.setAttribute("gen_ai.operation.name", "invoke_agent")
      rootSpan.setAttribute("gen_ai.span.kind", "AGENT")
      if (captureContent()) {
        const inputMessages =
          (otherEvent && otherEvent["gen_ai.input.messages"]) ||
          (firstRequest && messagesWithRole(firstRequest, "gen_ai.input.messages", "user")) ||
          (lastResponse && messagesWithRole(lastResponse, "gen_ai.input.messages", "user"))
        const outputMessages =
          (otherEvent && otherEvent["gen_ai.output.messages"]) ||
          (lastResponse && messagesWithRole(lastResponse, "gen_ai.output.messages", "assistant")) ||
          (firstRequest && messagesWithRole(firstRequest, "gen_ai.output.messages", "assistant"))
        if (inputMessages) {
          setAttr(rootSpan, "gen_ai.input.messages", contentAttribute(inputMessages))
        }
        if (outputMessages) {
          setAttr(rootSpan, "gen_ai.output.messages", contentAttribute(outputMessages))
        }
      }
      logDebug("[agentarts-dsh] OTel root agent span created:", turnId)
    } catch (error) {
      reportObserverError("root-span", "OTel root agent span creation failed:", { turnId, error })
    }
  }
  // 旧指标（仅 metrics.legacyMetrics=true 时有动作）：usage status、agent 请求数与整轮耗时
  if (otherEvent) recordLegacyTurnMetrics(otherEvent, events, turnId)
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalTokens = 0
  let totalCacheReadTokens = 0
  let totalCacheWriteTokens = 0
  const stepUnits = new Map<string, StepUnit>()
  for (const [stepId, stepEvents] of steps) {
    const req = stepEvents.find((e) => e["event.name"] === "llm.request")
    const resp = stepEvents.find((e) => e["event.name"] === "llm.response")
    let startNano = Number(req?.time_unix_nano || resp?.time_unix_nano || 0)
    for (const ev of stepEvents) {
      const n = Number(ev.time_unix_nano || 0)
      if (n > 0 && (startNano === 0 || n < startNano)) startNano = n
    }
    stepUnits.set(stepId, { stepId, startNano, llmEvents: stepEvents, toolEvents: [], memoryEvents: [] })
  }
  for (const [, toolEvents] of toolGroups) {
    const call = toolEvents.find((e) => e["event.name"] === "tool.call")
    const toolStepId = call?.["gen_ai.step.id"] || toolEvents[0]?.["gen_ai.step.id"]
    if (toolStepId && stepUnits.has(toolStepId)) {
      stepUnits.get(toolStepId)!.toolEvents.push(...toolEvents)
    } else {
      const orphanNano = Number(call?.time_unix_nano || toolEvents[0]?.time_unix_nano || 0)
      let bestStep: StepUnit | undefined
      for (const unit of stepUnits.values()) {
        if (orphanNano >= unit.startNano) {
          if (!bestStep || unit.startNano > bestStep.startNano) bestStep = unit
        }
      }
      if (bestStep) {
        bestStep.toolEvents.push(...toolEvents)
      }
    }
  }
  for (const unit of stepUnits.values()) {
    unit.memoryEvents = memoryByStep.get(unit.stepId) ?? []
    for (const ev of unit.toolEvents) {
      const n = Number(ev.time_unix_nano || 0)
      if (n > 0 && (unit.startNano === 0 || n < unit.startNano)) unit.startNano = n
    }
    for (const ev of unit.memoryEvents) {
      const n = Number(ev.time_unix_nano || 0)
      if (n > 0 && (unit.startNano === 0 || n < unit.startNano)) unit.startNano = n
    }
  }
  const orderedStepUnits = [...stepUnits.values()].sort((a, b) => a.startNano - b.startNano)
  const intentSkillName = otherEvent && otherEvent["gen_ai.intent.skill"] ? String(otherEvent["gen_ai.intent.skill"]) : undefined
  const processAll = () => {
    for (const unit of orderedStepUnits) {
      let lastNano = unit.startNano
      for (const ev of unit.llmEvents) {
        const n = Number(ev.time_unix_nano || 0)
        if (n > lastNano) lastNano = n
      }
      for (const ev of unit.toolEvents) {
        const n = Number(ev.time_unix_nano || 0)
        if (n > lastNano) lastNano = n
      }
      // 步骤 span 的时间范围要盖住其中的 memory 调用（按结束时刻）
      for (const ev of unit.memoryEvents) {
        const n = Number(ev["dsh.memory.end_time_unix_nano"] || ev.time_unix_nano || 0)
        if (n > lastNano) lastNano = n
      }
      const llmReqEvent = unit.llmEvents.find((e) => e["event.name"] === "llm.request")
      const stepStartMs = nanoToMs(String(unit.startNano)) || undefined
      const stepSpan = tracer && rootSpan ? tracer.startSpan("react step", {
        startTime: stepStartMs,
        attributes: buildCommonSpanAttrs(otherEvent || events[0])
      }) : null
      logDebug("[agentarts-dsh] OTel react step created:", {
        stepId: unit.stepId,
        llmRequestTimeRaw: llmReqEvent?.time_unix_nano ?? "(missing)",
        startNano: unit.startNano,
        stepStartMs,
        llmEvents: unit.llmEvents.length,
        toolEvents: unit.toolEvents.length
      })
      if (stepSpan) {
        stepSpan.setAttribute("gen_ai.span.kind", "STEP")
        stepSpan.setAttribute("gen_ai.operation.name", "react_step")
        const lastRespEvent = sortByTime(unit.llmEvents).filter((e) => e["event.name"] === "llm.response").pop()
        const stepFinishReasons = lastRespEvent?.["gen_ai.response.finish_reasons"]
        const stepFinishReason = Array.isArray(stepFinishReasons) ? stepFinishReasons[0] : stepFinishReasons
        if (stepFinishReason) {
          stepSpan.setAttribute("gen_ai.react.finish_reason", String(stepFinishReason))
        }
        const roundNo = llmReqEvent?.["dsh.step"] ?? lastRespEvent?.["dsh.step"]
        if (typeof roundNo === "number") {
          stepSpan.setAttribute("gen_ai.react.round", roundNo)
        }
      }
      const stepCtx = stepSpan ? trace.setSpan(context.active(), stepSpan) : context.active()
      context.with(stepCtx, () => {
        // per-step 全量时间戳明细，仅 debug 记录（信息量大、无日常排障价值）
        logDebug("[agentarts-dsh] Step event timestamps:", {
          stepId: unit.stepId,
          llmEvents: unit.llmEvents.map((e) => ({
            name: e["event.name"],
            time_unix_nano: e.time_unix_nano,
            time_ms: nanoToMs(e.time_unix_nano)
          })),
          toolEvents: unit.toolEvents.map((e) => ({
            name: e["event.name"],
            tool_name: e["gen_ai.tool.name"],
            time_unix_nano: e.time_unix_nano,
            time_ms: nanoToMs(e.time_unix_nano)
          }))
        })
        const llmCalls = splitLlmCalls(unit.llmEvents)
        llmCalls.forEach((callEvents) => {
          const callResp = processLlmSpan(callEvents)
          if (callResp) {
            totalInputTokens += callResp.inputTokens || 0
            totalOutputTokens += callResp.outputTokens || 0
            totalTokens += callResp.totalTokens || 0
            totalCacheReadTokens += callResp.cacheReadTokens || 0
            totalCacheWriteTokens += callResp.cacheWriteTokens || 0
          }
        })
        const toolSubGroups = new Map<string, TurnEventRecord[]>()
        for (const ev of unit.toolEvents) {
          const cid = ev["gen_ai.tool.call.id"] || "orphan"
          if (!toolSubGroups.has(cid)) toolSubGroups.set(cid, [])
          toolSubGroups.get(cid)!.push(ev)
        }
        for (const [, subEvents] of toolSubGroups) {
          const callId = subEvents.find((e) => e["event.name"] === "tool.call")?.["gen_ai.tool.call.id"] ?? subEvents[0]?.["gen_ai.tool.call.id"]
          // 工具执行过程中发起的 memory 调用挂在 execute_tool 之下
          const toolMemoryEvents = unit.memoryEvents.filter((e) => callId !== undefined && e["gen_ai.tool.call.id"] === callId)
          processToolSpan(subEvents, !!intentSkillName, toolMemoryEvents)
        }
        // 不在工具调用过程中的 memory 调用（如 recall 检索）直接挂在 react step 之下
        const stepMemoryEvents = unit.memoryEvents.filter((e) => !toolSubGroups.has(e["gen_ai.tool.call.id"] ?? ""))
        for (const ev of stepMemoryEvents) processMemorySpan(ev)
      })
      if (stepSpan) {
        try {
          // 该 step 内任一 LLM 调用或工具调用失败，step 整体记为 ERROR
          const stepEvents = [...unit.llmEvents, ...unit.toolEvents]
          applySpanStatus(stepSpan, !eventsHaveFailure(stepEvents), firstErrorMessage(stepEvents))
          stepSpan.end(nanoToMs(String(lastNano)))
          logDebug("[agentarts-dsh] OTel react step closed:", {
            stepId: unit.stepId,
            startNano: unit.startNano,
            lastNano,
            durationS: lastNano > unit.startNano ? (lastNano - unit.startNano) / 1e9 : 0,
            llmEvents: unit.llmEvents.length,
            toolEvents: unit.toolEvents.length
          })
        } catch (error) {
          reportObserverError("step-end", "OTel react step end failed:", { error })
        }
      }
    }
    // 发生在步骤之间（如 recall 挂在 agent/pre-step、当时还没有步骤）或所在步骤未建成的 memory 调用挂在根 span 之下
    for (const ev of rootMemoryEvents) processMemorySpan(ev)
  }
  if (rootSpan) {
    context.with(trace.setSpan(context.active(), rootSpan), processAll)
  } else {
    processAll()
  }
  // 旧指标：intent 指定的技能调用次数与整轮耗时（仅 metrics.legacyMetrics=true 时有动作）
  if (otherEvent && intentSkillName) recordLegacyIntentSkillMetrics(otherEvent, events, turnId, intentSkillName)
  if (rootSpan) {
    try {
      const usageAttrs = rootUsageAttributes({
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        totalTokens,
        cacheReadTokens: totalCacheReadTokens,
        cacheWriteTokens: totalCacheWriteTokens
      })
      for (const [key, value] of Object.entries(usageAttrs)) {
        rootSpan.setAttribute(key, value)
      }
      const failedResponse = [...events]
        .reverse()
        .find((e) => e["event.name"] === "llm.response" && e["error.type"] && !isRetryRecovered(e))
      if (failedResponse) {
        const errMsg = String(failedResponse["error.message"] || failedResponse["error.type"]).slice(
          0,
          ERROR_MESSAGE_MAX_CHARS
        )
        rootSpan.setAttribute("gen_ai.call.status", false)
        // 失败原因同步到根 span：此前只置 call.status=false，属性里没有原因，平台列表上只能看到"失败"
        applyRootFailureAttributes(rootSpan, failedResponse)
        applySpanStatus(rootSpan, false, errMsg)
        logDebug("[agentarts-dsh] OTel root agent span marked ERROR:", { turnId, errorMessage: errMsg })
      } else {
        // 成功路径显式置 OK（默认 UNSET 会让平台无法判定成功）
        applySpanStatus(rootSpan, true)
      }
      // 根 span 的时间范围要盖住本轮全部事件与 memory 调用（后者按结束时刻，含挂在步骤 / 工具下的）
      let lastNano = 0
      for (const e of events) {
        lastNano = Math.max(lastNano, e["event.name"] === "memory.call" ? memoryEndNano(e) : Number(e.time_unix_nano || 0))
      }
      rootSpan.end(nanoToMs(String(lastNano)))
      const sc = rootSpan.spanContext()
      rootSpanCtx = { traceId: sc.traceId, spanId: sc.spanId }
      logDebug("[agentarts-dsh] OTel root agent span ended:", turnId, {
        totalInputTokens,
        totalOutputTokens,
        totalTokens,
        totalCacheReadTokens,
        totalCacheWriteTokens
      })
    } catch (error) {
      reportObserverError("root-span-end", "OTel root agent span end failed:", { turnId, error })
    }
  }
  return rootSpanCtx
}

/**
 * 从一次 LLM 调用的事件中提取 token 用量。
 *
 * 单次 LLM span 与根 span 的累计值都走这里，保证两处口径一致——
 * 尤其是缓存读写 token：它们只出现在 llm.response 事件上，
 * 早期实现漏掉了它们，导致根节点没有累计值。
 */
export function llmUsageFromEvents(events: TurnEventRecord[]) {
  const responseEvent = events.find((e) => e["event.name"] === "llm.response")
  if (!responseEvent) return null
  const num = (value: unknown) => (typeof value === "number" ? value : 0)
  return {
    inputTokens: num(responseEvent["gen_ai.usage.input_tokens"]),
    outputTokens: num(responseEvent["gen_ai.usage.output_tokens"]),
    totalTokens: num(responseEvent["gen_ai.usage.total_tokens"]),
    cacheReadTokens: num(responseEvent["gen_ai.usage.cache_read.input_tokens"]),
    cacheWriteTokens: num(responseEvent["gen_ai.usage.cache_write.input_tokens"])
  }
}

/**
 * 根 span 的 token 用量属性。
 *
 * 缓存读写 token 与 input/output 同一口径在根节点汇总；为 0 时不写属性，
 * 避免为未启用缓存的调用产出无意义的 0。
 */
export function rootUsageAttributes(totals: {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}) {
  const attrs: Record<string, number> = {
    "gen_ai.usage.input_tokens": totals.inputTokens,
    "gen_ai.usage.output_tokens": totals.outputTokens,
    "gen_ai.usage.total_tokens": totals.totalTokens
  }
  if (totals.cacheReadTokens > 0) {
    attrs["gen_ai.usage.cache_read.input_tokens"] = totals.cacheReadTokens
  }
  if (totals.cacheWriteTokens > 0) {
    attrs["gen_ai.usage.cache_write.input_tokens"] = totals.cacheWriteTokens
    // 与单次 LLM span 保持一致：cache_creation 是 cache_write 的别名
    attrs["gen_ai.usage.cache_creation.input_tokens"] = totals.cacheWriteTokens
  }
  return attrs
}

function processLlmSpan(events: TurnEventRecord[]) {
  const requestEvent = events.find((e) => e["event.name"] === "llm.request")
  const responseEvent = events.find((e) => e["event.name"] === "llm.response")
  const tracer = pipelineState.tracer
  if (!tracer && !pipelineState.legacyInstruments) return null
  if (!requestEvent && !responseEvent) return null
  const startTime = requestEvent
    ? nanoToMs(requestEvent.time_unix_nano)
    : responseEvent
      ? nanoToMs(responseEvent.time_unix_nano)
      : Date.now()
  const endTime = responseEvent ? nanoToMs(responseEvent.time_unix_nano) : startTime
  const spanEndTime = endTime
  const stepId = requestEvent?.["gen_ai.step.id"] || responseEvent?.["gen_ai.step.id"]
  const model = responseEvent?.["gen_ai.response.model"] || requestEvent?.["gen_ai.request.model"]
  const provider = requestEvent?.["gen_ai.provider.name"] || responseEvent?.["gen_ai.provider.name"]
  logDebug("[agentarts-dsh] OTel LLM span:", { stepId, model, provider, hasRequest: !!requestEvent, hasResponse: !!responseEvent })
  if (tracer) {
    try {
      const llmSpanName = model ? `chat ${model}` : "chat"
      const span = tracer.startSpan(llmSpanName, {
        startTime,
        attributes: buildCommonSpanAttrs(requestEvent || responseEvent!)
      })
      span.setAttribute("gen_ai.operation.name", "chat")
      span.setAttribute("gen_ai.span.kind", "LLM")
      if (requestEvent) {
        setAttr(span, "gen_ai.provider.name", requestEvent["gen_ai.provider.name"])
        setAttr(span, "gen_ai.request.model", requestEvent["gen_ai.request.model"])
        setAttr(span, "gen_ai.model.id", requestEvent["gen_ai.model.id"])
        setAttr(span, "dsh.message.id", requestEvent["dsh.message.id"])
        setAttr(span, "gen_ai.request.temperature", requestEvent["gen_ai.request.temperature"])
        setAttr(span, "gen_ai.request.stop_sequences", requestEvent["gen_ai.request.stop_sequences"])
        setAttr(span, "gen_ai.request.max_tokens", requestEvent["gen_ai.request.max_tokens"])
        setAttr(span, "gen_ai.request.is_stream", requestEvent["gen_ai.request.is_stream"])
        if (captureContent()) {
          if (requestEvent["gen_ai.input.messages"]) {
            setAttr(span, "gen_ai.input.messages", contentAttribute(requestEvent["gen_ai.input.messages"]))
          }
        }
      }
      if (responseEvent) {
        setAttr(span, "gen_ai.provider.name", responseEvent["gen_ai.provider.name"])
        setAttr(span, "gen_ai.request.model", responseEvent["gen_ai.request.model"])
        setAttr(span, "gen_ai.response.model", responseEvent["gen_ai.response.model"])
        setAttr(span, "gen_ai.model.id", responseEvent["gen_ai.model.id"])
        setAttr(span, "gen_ai.response.id", responseEvent["gen_ai.response.id"])
        const finishReasons = responseEvent["gen_ai.response.finish_reasons"]
        if (finishReasons !== undefined && finishReasons !== null) {
          setAttr(span, "gen_ai.response.finish_reasons", JSON.stringify(finishReasons))
        }
        setAttr(span, "gen_ai.usage.input_tokens", responseEvent["gen_ai.usage.input_tokens"])
        setAttr(span, "gen_ai.usage.output_tokens", responseEvent["gen_ai.usage.output_tokens"])
        setAttr(span, "gen_ai.usage.total_tokens", responseEvent["gen_ai.usage.total_tokens"])
        setAttr(span, "gen_ai.usage.cache_read.input_tokens", responseEvent["gen_ai.usage.cache_read.input_tokens"])
        setAttr(span, "gen_ai.usage.cache_write.input_tokens", responseEvent["gen_ai.usage.cache_write.input_tokens"])
        const cacheWriteTokens = responseEvent["gen_ai.usage.cache_write.input_tokens"]
        const cacheCreationTokens = responseEvent["gen_ai.usage.cache_creation.input_tokens"] ?? cacheWriteTokens
        setAttr(span, "gen_ai.usage.cache_creation.input_tokens", cacheCreationTokens)
        setAttr(span, "gen_ai.usage.reasoning_tokens", responseEvent["gen_ai.usage.reasoning_tokens"])
        const ttftSec = responseEvent["gen_ai.response.ttft"]
        if (typeof ttftSec === "number" && ttftSec > 0) {
          const ttftMs = Math.round(ttftSec * 1e3)
          setAttr(span, "gen_ai.response.time_to_first_token", ttftMs)
        }
        setAttr(span, "cost_usd", responseEvent["cost_usd"])
        if (captureContent()) {
          if (responseEvent["gen_ai.input.messages"]) {
            setAttr(span, "gen_ai.input.messages", contentAttribute(responseEvent["gen_ai.input.messages"]))
          }
          if (responseEvent["gen_ai.output.messages"]) {
            setAttr(span, "gen_ai.output.messages", contentAttribute(responseEvent["gen_ai.output.messages"]))
          }
        }
        if (responseEvent["error.type"]) {
          setAttr(span, "error.type", responseEvent["error.type"])
          setAttr(span, "error.message", responseEvent["error.message"])
          span.setAttribute("gen_ai.call.status", false)
          applySpanStatus(span, false, responseEvent["error.message"] || responseEvent["error.type"])
        } else {
          // 成功路径必须显式置 OK，否则会停留在 UNSET
          applySpanStatus(span, true)
        }
      }
      span.end(spanEndTime)
      logDebug("[agentarts-dsh] OTel LLM span created:", stepId)
    } catch (error) {
      reportObserverError("llm-span", "OTel LLM span creation failed:", { stepId, error })
    }
  }
  // 旧指标（仅 metrics.legacyMetrics=true 时有动作）：token 用量、请求数、耗时、TTFT / TBT 与会话数
  if (responseEvent) recordLegacyLlmMetrics(responseEvent, startTime, endTime, stepId, model)
  if (requestEvent) recordLegacySessionCount(requestEvent, stepId)
  if (responseEvent) {
    return llmUsageFromEvents(events)
  }
  return null
}

function processToolSpan(events: TurnEventRecord[], skipSkillMetrics = false, memoryEvents: TurnEventRecord[] = []) {
  const callEvent = events.find((e) => e["event.name"] === "tool.call")
  const resultEvent = events.find((e) => e["event.name"] === "tool.result")
  const tracer = pipelineState.tracer
  if (!tracer && !pipelineState.legacyInstruments) return
  if (!callEvent && !resultEvent) return
  const startTime = callEvent ? nanoToMs(callEvent.time_unix_nano) : resultEvent ? nanoToMs(resultEvent.time_unix_nano) : Date.now()
  // 工具 span 的时间范围要盖住其中发起的 memory 调用（按结束时刻）
  const endTime = Math.max(
    resultEvent ? nanoToMs(resultEvent.time_unix_nano) : startTime,
    ...memoryEvents.map(memoryEndTimeMs)
  )
  const toolName = callEvent?.["gen_ai.tool.name"] || resultEvent?.["gen_ai.tool.name"]
  const callId = callEvent?.["gen_ai.tool.call.id"] || resultEvent?.["gen_ai.tool.call.id"]
  logDebug("[agentarts-dsh] OTel tool span:", { toolName, callId, hasCall: !!callEvent, hasResult: !!resultEvent })
  const skillName = parseSkillNameFromTool(callEvent, resultEvent)
  if (tracer) {
    try {
      const toolSpanName = skillName ? `execute_tool ${skillName}` : toolName ? `execute_tool ${toolName}` : "execute_tool unknown"
      const span = tracer.startSpan(toolSpanName, {
        startTime,
        attributes: buildCommonSpanAttrs(callEvent || resultEvent!)
      })
      span.setAttribute("gen_ai.operation.name", "execute_tool")
      span.setAttribute("gen_ai.span.kind", "TOOL")
      span.setAttribute("gen_ai.tool.type", "function")
      // 工具描述：来自 LLM 请求携带的工具定义（tool/call 事件本身不含描述）
      setAttr(span, "gen_ai.tool.description", callEvent?.["gen_ai.tool.description"] ?? resultEvent?.["gen_ai.tool.description"])
      if (skillName) {
        setAttr(span, "gen_ai.skill.name", skillName)
      }
      if (callEvent) {
        setAttr(span, "gen_ai.tool.name", callEvent["gen_ai.tool.name"])
        setAttr(span, "gen_ai.tool.call.id", callEvent["gen_ai.tool.call.id"])
        if (captureContent()) {
          setAttr(span, "gen_ai.tool.call.arguments", contentAttribute(callEvent["gen_ai.tool.call.arguments"]))
        }
      }
      if (resultEvent) {
        setAttr(span, "gen_ai.tool.name", resultEvent["gen_ai.tool.name"])
        setAttr(span, "gen_ai.tool.call.id", resultEvent["gen_ai.tool.call.id"])
        if (captureContent()) {
          setAttr(span, "gen_ai.tool.call.result", contentAttribute(resultEvent["gen_ai.tool.call.result"]))
        }
      }
      const toolCallStatus = resultEvent
        ? resultEvent["gen_ai.call.status"] !== false && resultEvent["gen_ai.call.status"] !== "false"
        : true
      setAttr(span, "gen_ai.call.status", toolCallStatus)
      // 工具失败（含 step 结束前没有结果、结果里带 error.type）一律置 ERROR
      if (!toolCallSucceeded(resultEvent)) {
        applySpanStatus(
          span,
          false,
          resultEvent?.["error.message"] || resultEvent?.["error.type"] || `tool ${String(toolName || "unknown")} failed`
        )
      } else {
        applySpanStatus(span, true)
      }

      // 工具执行过程中发起的 memory 数据面调用：execute_tool 之下的 memory.* 子 span
      if (memoryEvents.length > 0) {
        context.with(trace.setSpan(context.active(), span), () => {
          for (const ev of memoryEvents) processMemorySpan(ev)
        })
      }
      span.end(endTime)
      logDebug("[agentarts-dsh] OTel tool span created:", toolName, callId)
    } catch (error) {
      reportObserverError("tool-span", "OTel tool span creation failed:", { toolName, callId, error })
    }
  }
  // 旧指标（仅 metrics.legacyMetrics=true 时有动作）：工具调用次数、耗时、估算 token 与技能指标
  recordLegacyToolMetrics(callEvent, resultEvent, toolName, skillName, skipSkillMetrics)
}

/** memory 调用的结束时刻（纳秒）：没有记录结束时刻时取开始时刻 */
function memoryEndNano(event: TurnEventRecord): number {
  return Number(event["dsh.memory.end_time_unix_nano"] || event.time_unix_nano || 0)
}

/** memory 调用的结束时刻（毫秒）：没有记录结束时刻时取开始时刻 */
function memoryEndTimeMs(event: TurnEventRecord): number {
  return nanoToMs(String(memoryEndNano(event)))
}

/**
 * memory 数据面调用 span（memory.<operation>，gen_ai.span.kind=MEMORY）。
 *
 * 挂在工具 / 步骤 / 根 span 下时，必须在期望的父 span 的上下文内调用：父 span 取自当前活动上下文；
 * root 为真时建成独立根 span（忽略当前活动上下文里的任何 span）。
 * 属性与 APM 实测基线逐项对齐；请求 / 响应体只在内容采集开启时写入，并按字符预算限长。
 * 请求 / 响应体使用记忆类 span 的 gen_ai.memory.input.messages / gen_ai.memory.output.messages，
 * 不复用 LLM / 根 span 的 gen_ai.input.messages / gen_ai.output.messages。
 * memory 调用的失败只标记本 span：不改变所在工具 / 步骤 / 根 span 的状态（记忆数据面是辅助依赖，
 * 工具与整轮的成败以 DSH 自己的事件为准）。
 */
function processMemorySpan(event: TurnEventRecord, root = false) {
  const tracer = pipelineState.tracer
  if (!tracer) return
  try {
    const spanName = String(event["dsh.memory.span_name"] || "memory.http")
    const startTime = nanoToMs(event.time_unix_nano)
    const failed = event["gen_ai.call.status"] === false
    const span = tracer.startSpan(spanName, {
      startTime,
      root,
      attributes: buildCommonSpanAttrs(event)
    })
    span.setAttribute("gen_ai.span.kind", "MEMORY")
    span.setAttribute("traceloop.span.type", "MEMORY")
    span.setAttribute("gen_ai.call.type", "SDK")
    span.setAttribute("gen_ai.operation.name", spanName)
    setAttr(span, "gen_ai.memory.operation", event["gen_ai.memory.operation"])
    setAttr(span, "gen_ai.memory.type", event["gen_ai.memory.type"])
    setAttr(span, "gen_ai.memory.space.id", event["gen_ai.memory.space.id"])
    setAttr(span, "gen_ai.memory.session.id", event["gen_ai.memory.session.id"])
    setAttr(span, "gen_ai.memory.endpoint", event["gen_ai.memory.endpoint"])
    setAttr(span, "gen_ai.memory.operation.latency_ms", event["gen_ai.memory.operation.latency_ms"])
    setAttr(span, "http.status_code", event["http.status_code"])
    setAttr(span, "gen_ai.memory.response.size_bytes", event["gen_ai.memory.response.size_bytes"])
    if (captureContent()) {
      setAttr(span, "gen_ai.memory.input.messages", contentAttribute(event["gen_ai.memory.input.messages"]))
      setAttr(span, "gen_ai.memory.output.messages", contentAttribute(event["gen_ai.memory.output.messages"]))
    }
    span.setAttribute("gen_ai.call.status", !failed)
    if (failed) {
      const errorType = event["gen_ai.memory.error.type"]
      setAttr(span, "gen_ai.memory.error.type", errorType)
      // 与其他 span 一致：失败时同时带 error.type / error.message，便于在平台上按失败原因筛选
      setAttr(span, "error.type", errorType)
      setAttr(span, "error.message", event["error.message"])
      applySpanStatus(span, false, event["error.message"] || errorType)
    } else {
      applySpanStatus(span, true)
    }
    span.end(memoryEndTimeMs(event))
    logDebug("[agentarts-dsh] OTel memory span created:", {
      name: spanName,
      stepId: event["gen_ai.step.id"],
      toolCallId: event["gen_ai.tool.call.id"],
      status: event["http.status_code"],
      failed
    })
  } catch (error) {
    reportObserverError("memory-span", "OTel memory span creation failed:", { error })
  }
}

/**
 * 独立的 memory 调用 span：请求发出时没有活动 turn（或请求结束前所属 turn 已结束，如 capture 在
 * 会话销毁后推送）。此时 turn 级根 span 已结束，不能再向它添加子 span，因此把 memory 调用本身
 * 建成独立根 span，靠 gen_ai.conversation.id 关联到同一会话。
 */
export function reportMemoryEvent(event: TurnEventRecord) {
  if (!pipelineState.tracer) return
  // 独立根 span：从 fetch 的 Promise 回调里调用，当前活动上下文里可能有别的 span，显式建成根 span
  processMemorySpan(event, true)
}

// 子 agent 归属信息：这些字段由 coordinator 写在事件上，但此前没有复制到 span，
// 导致在 APM 里只能靠 trace 层级看父子关系，无法按父会话 ID 过滤或聚合。
export function buildCommonSpanAttrs(event: TurnEventRecord) {
  const attrs: Record<string, any> = {}
  if (event["gen_ai.conversation.id"]) attrs["gen_ai.conversation.id"] = event["gen_ai.conversation.id"]
  else if (event["gen_ai.session.id"]) attrs["gen_ai.conversation.id"] = event["gen_ai.session.id"]
  if (event["user.id"]) attrs["gen_ai.user.id"] = event["user.id"]
  attrs["probe_version"] = PROBE_VERSION
  if (event["gen_ai.resource.id"]) attrs["gen_ai.resource.id"] = event["gen_ai.resource.id"]
  if (event["gen_ai.resource.type"]) attrs["gen_ai.resource.type"] = event["gen_ai.resource.type"]
  if (event["gen_ai.project.id"]) attrs["gen_ai.project.id"] = event["gen_ai.project.id"]
  if (event["gen_ai.call.status"]) attrs["gen_ai.call.status"] = event["gen_ai.call.status"]
  if (event["gen_ai.agent.type"]) attrs["gen_ai.agent.type"] = event["gen_ai.agent.type"]
  if (event["gen_ai.agent.name"]) attrs["gen_ai.agent.name"] = event["gen_ai.agent.name"]
  if (event["resource_version"]) attrs["resource_version"] = event["resource_version"]
  // ── 子 agent 归属 ──
  // 父会话 ID：即便关闭 trace 串联，也能据此把子 span 归到父会话之下
  if (event["dsh.session.parent_id"]) attrs["dsh.session.parent_id"] = event["dsh.session.parent_id"]
  // 委派深度：0 是有效值，需用 undefined 判断而非真值判断

  if (event["dsh.session.origin"]) attrs["dsh.session.origin"] = event["dsh.session.origin"]
  // 请求级项目维度属性（agentarts.user.id / channel.id / workspace.id / project.id）：协调器在每轮开始时
  // 从环境变量读取并写在事件上；本轮缺失的变量不写，不沿用其他轮的取值（进程级常量由静态处理器注入）
  for (const [key, value] of Object.entries(event)) {
    if (key.startsWith("agentarts.") && typeof value === "string" && value !== "") attrs[key] = value
  }
  return attrs
}

/** 把请求级项目维度属性写到 span 上；写入失败只丢这些属性，不影响 span 本身 */
function applyRequestAttributes(span: Span, attributes: Readonly<Record<string, string>>) {
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === "string" && value !== "") {
      try {
        span.setAttribute(key, value)
      } catch {
        // 属性写入失败不影响 span 创建
      }
    }
  }
}

/** skill 工具的技能名：从工具参数 JSON 的 skill / name 字段解析；其他工具或解析失败返回 undefined */
function parseSkillNameFromTool(callEvent: TurnEventRecord | undefined, resultEvent: TurnEventRecord | undefined) {
  const toolName = callEvent?.["gen_ai.tool.name"] || resultEvent?.["gen_ai.tool.name"]
  if (!toolName || String(toolName).toLowerCase() !== "skill") {
    return undefined
  }
  const argsStr = callEvent?.["gen_ai.tool.call.arguments"] || resultEvent?.["gen_ai.tool.call.arguments"]
  if (!argsStr) return undefined
  try {
    const parsed = JSON.parse(String(argsStr))
    const name = parsed.skill || parsed.name
    return name ? String(name) : undefined
  } catch {
    return undefined
  }
}

function sortByTime(events: TurnEventRecord[]) {
  return [...events].sort((a, b) => Number(a.time_unix_nano || 0) - Number(b.time_unix_nano || 0))
}

/** 设置每个内容属性的字符预算（features.maxContentChars；0 表示不限制）。支持热更新 */
export function setContentCharsLimit(maxChars: number) {
  pipelineState.contentCharsLimit = Number.isFinite(maxChars) && maxChars >= 0 ? Math.floor(maxChars) : DEFAULT_MAX_CONTENT_CHARS
}

export function maxContentChars() {
  return pipelineState.contentCharsLimit
}

/**
 * 内容属性（输入 / 输出消息、工具参数与结果）写入 span 之前按字符预算截断，返回可直接作为属性值的字符串。
 * 截断与省略的个数计入健康快照（content.truncated / content.omitted）。
 */
function contentAttribute(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const limited = limitContent(value, pipelineState.contentCharsLimit)
  if (limited.truncated > 0 || limited.omitted > 0) recordContentLimited(limited.truncated, limited.omitted)
  return typeof limited.value === "string" ? limited.value : JSON.stringify(limited.value)
}

function messagesWithRole(event: TurnEventRecord | undefined, key: string, role: string) {
  const messages = event?.[key]
  if (!Array.isArray(messages)) return undefined
  const filtered = messages.filter((m) => m && m.role === role)
  return filtered.length > 0 ? filtered : undefined
}

/** 把一个 step 内的 LLM 请求 / 响应事件按调用配对：优先按 dsh.llm.attempt，其次按请求—响应的先后顺序 */
function splitLlmCalls(llmEvents: TurnEventRecord[]) {
  const sorted = sortByTime(llmEvents)
  const groups = new Map<string, TurnEventRecord[]>()
  const order: string[] = []
  let seq = 0
  let openKey: string | null = null
  let lastRequestKey: string | null = null
  const groupOf = (key: string) => {
    let group = groups.get(key)
    if (group === undefined) {
      group = []
      groups.set(key, group)
      order.push(key)
    }
    return group
  }
  for (const e of sorted) {
    const attempt = e["dsh.llm.attempt"]
    let key: string
    if (typeof attempt === "number") {
      key = `attempt-${attempt}`
    } else if (e["event.name"] === "llm.request") {
      key = `seq-${seq++}`
    } else if (openKey !== null) {
      key = openKey
    } else if (lastRequestKey !== null) {
      key = lastRequestKey
    } else {
      key = `seq-${seq++}`
    }
    groupOf(key).push(e)
    if (e["event.name"] === "llm.request") {
      openKey = key
      lastRequestKey = key
    } else if (e["event.name"] === "llm.response") {
      openKey = null
    }
  }
  return order.map((k) => groups.get(k)!)
}

function setAttr(span: Span, key: string, value: AttributeValue | null | undefined) {
  if (value !== undefined && value !== null) {
    span.setAttribute(key, value)
  }
}

/**
 * 统一设置 span 状态。
 *
 * OTel 的默认状态是 UNSET，必须在成功路径上显式置为 OK，否则平台侧无法区分
 * "成功"与"未设置"。失败路径统一置 ERROR，并附带截断后的错误信息。
 */
/** 错误信息写入 span 时的长度上限（status message 与根 span 的 error.message 共用） */
const ERROR_MESSAGE_MAX_CHARS = 500

export function applySpanStatus(span: Span, ok: boolean, message?: unknown) {
  if (ok) {
    span.setStatus({ code: SpanStatusCode.OK })
    return
  }
  // ERROR 必须带 status_message，否则平台侧显示为空、无法据此排障
  const text =
    message === undefined || message === null || message === ""
      ? "unknown error"
      : String(message).slice(0, ERROR_MESSAGE_MAX_CHARS)
  span.setStatus({ code: SpanStatusCode.ERROR, message: text })
}

/**
 * 把导致整轮失败的 LLM 调用原因写到根 span 上。
 *
 * 根 span 此前只置 gen_ai.call.status=false 与 ERROR 状态，属性里没有任何原因，
 * 平台列表与详情页只能看到一个"失败"，必须下钻到子 span 才知道原因。
 * 这里补上与子 span 同名的 error.type / error.message；error.message 与
 * status message 截断到相同长度。
 */
export function applyRootFailureAttributes(span: Span, failed: TurnEventRecord) {
  setAttr(span, "error.type", failed["error.type"])
  const message = failed["error.message"]
  if (message !== undefined && message !== null && String(message) !== "") {
    span.setAttribute("error.message", String(message).slice(0, ERROR_MESSAGE_MAX_CHARS))
  }
}

/** 工具调用是否成功：无结果事件视为成功，结果显式标记失败或带 error.type 视为失败。 */
export function toolCallSucceeded(resultEvent: TurnEventRecord | undefined): boolean {
  if (!resultEvent) return true
  const status = resultEvent["gen_ai.call.status"]
  if (status === false || status === "false") return false
  return !resultEvent["error.type"]
}

/**
 * 这条 LLM 响应的失败是否已被同一步骤内后续 attempt 的成功覆盖（如限流后重试成功）。
 * 协调器在重试成功时给之前的失败响应打上标记；这样的 attempt 自身仍是失败的（其 chat span 为 ERROR），
 * 但不再决定 step / 根 span 的状态。
 */
function isRetryRecovered(event: TurnEventRecord): boolean {
  return event["dsh.llm.retry_recovered"] === true
}

/** 这组事件里是否存在（最终的）失败：LLM 响应或工具结果带 error.type，且不是已被重试覆盖的 LLM attempt。 */
export function eventsHaveFailure(events: TurnEventRecord[]): boolean {
  return events.some((e) => e["error.type"] && !isRetryRecovered(e))
}

/** 从一组事件里取第一条（最终的）错误信息，用于 span 的 status message；已被重试覆盖的 LLM attempt 不算。 */
function firstErrorMessage(events: TurnEventRecord[]): string | undefined {
  for (const event of events) {
    if (isRetryRecovered(event)) continue
    if (!event["error.type"] && !event["error.message"]) continue
    return String(event["error.message"] || event["error.type"])
  }
  return undefined
}
