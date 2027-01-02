// 会话/turn/step/LLM/工具事件协调器：
// 订阅 DSH session 事件与 llm/stream 拦截，聚合成 AgentArts 事件记录
//（EventRecord），turn 结束时交给 otel-reporter 生成 span / metric。
import {
  mapContent,
  mapFinishReason,
  mapInputMessage,
  mapInputMessages,
  mapOutputMessage,
  mapSystemInstruction,
  mapToolDefinitions,
  applyUsageToRecord,
  extractToolResultText,
  llmRequestAttributes
} from "./mapping.js"
import { logDebug, logError, takeLogSlot } from "./logger.js"
import { DEFAULT_RESOURCE_TYPE, detectDshVersion } from "./config.js"
import { resolveRequestScopedSpanAttributesSafely } from "./project-attributes.js"
import type { Span } from "@opentelemetry/api"
import { classifyErrorType } from "./metrics/error-type.js"
import type { CallMetricEvent } from "./metrics/types.js"
import type { MemoryCallRecord } from "./memory/fetch-patch.js"
import type { MemoryRequestInfo } from "./memory/operations.js"

export interface RootSpanContext {
  traceId: string
  spanId: string
}

export interface RootSpanHandle {
  span: Span
  context: RootSpanContext
}

/**
 * memory 数据面调用的挂靠票据：请求发出时从探针当前活动上下文截取，请求结束时据此归入 turn
 * 的 span 树（工具 → 步骤 → 根 span）或建立独立根 span（没有活动 turn，如 capture 在会话销毁后推送）。
 */
export interface MemoryCallTicket {
  /** 请求发出时所在的活动 turn；undefined 表示没有活动 turn */
  turn?: TurnState
  /** 当时所在步骤的 gen_ai.step.id */
  stepId?: string
  /** 当时正在执行的工具调用 ID（gen_ai.tool.call.id） */
  toolCallId?: string
  /**
   * 请求发出时挂靠到的活动 turn 所属的 DSH 会话。请求结束前该 turn 已结束时据此归属，
   * 不再按「最近结束 / 销毁的会话」推断。
   */
  sessionId?: string
  /**
   * 无法确认属于哪个会话：URL 里的 memory 会话 ID 没有登记过归属，调用也不是在工具执行过程中发出，
   * 而此时另有会话刚销毁 / 刚结束 turn——它既可能是那个会话销毁后的 capture 推送，也可能来自当前活动 turn。
   * 这类调用不挂到任何会话：独立根 span、不带会话 ID，也不按「最近销毁 / 结束的会话」推断。
   */
  unattributed?: boolean
}

/** AgentArts 事件记录（gen_ai.* 规范字段 + 事件元数据） */
export interface TurnEventRecord {
  "time_unix_nano": string
  "event.name": string
  [key: string]: any
}

interface DshLogger {
  debug?: (message: string) => void
  info: (message: string) => void
  warn: (message: string) => void
}

interface DshSession {
  id: string | number
  header: {
    cwd?: string
    parentSession?: string | number
    origin?: string
    delegationDepth?: number
    agentPreset?: string
  }
}

interface UsageTotals {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

interface TurnEndReason {
  kind: "stop" | "error" | "aborted" | "interrupted" | (string & {})
  error?: { message: string; code: string }
}

interface LlmFinishReason {
  kind: "stop" | "tool-calls" | "max-tokens" | "error" | "aborted" | (string & {})
  failure?: { message: string; code: string }
}

interface ToolCallState {
  callId: string
  name: string
  startTimeMs: number
  arguments: string
  ended: boolean
}

interface LlmStreamState {
  options: any
  attempt: number
  inputMessages: any[]
  blocks: any[]
  ended: boolean
  firstTokenSeen: boolean
  tokenCount: number
  startTimeMs: number
  firstTokenMs: number | null
  lastTokenMs: number | null
  usage?: any
  /** 本次 attempt 失败时写入的响应事件：同一步骤内后续 attempt 成功时标记为「已被重试覆盖」 */
  failureEvent?: TurnEventRecord
}

interface StepState {
  turn: number
  step: number
  startTimeMs: number
  tools: Map<string, ToolCallState>
  llms: Set<LlmStreamState>
  nextAttempt: number
  lastEndTimeMs: number
  lastFinishReason?: string
  /**
   * 本步骤内失败的子调用（按发生顺序），第一个即步骤级 error_type 的来源。
   * LLM 调用的失败是暂定的：同一步骤内后续 attempt 成功（如限流后重试成功）时移除，
   * 步骤以 span 的最终结果为准——最终成功就不算失败。
   */
  failures: FailureRecord[]
}

/** 一次失败调用的记录：调用类型 + DSH 失败码 */
interface FailureRecord {
  spanKind: "LLM" | "TOOL"
  code: string
}

interface TurnState {
  session: DshSession
  turn: number
  startTimeMs: number
  /**
   * 本轮开始时从沙箱环境变量读取的请求级项目维度属性（agentarts.user.id / channel.id / workspace.id / project.id）。
   * 托管运行时可以复用同一个 DSH 进程逐轮切换用户与渠道（每轮开始时改写环境变量、结束后还原），
   * 这些属性只在某一轮内有效：快照随该轮的根 span、各级子 span 与该会话之后的独立 memory span 一起上报，
   * 本轮缺失的变量不沿用其他轮的取值。
   */
  requestAttributes: Readonly<Record<string, string>>
  step?: StepState
  contextMessages: any[]
  inputs: any[]
  outputs: any[]
  usage: UsageTotals
  events: TurnEventRecord[]
  traceId: string
  ended: boolean
  rootSpanHandle?: RootSpanHandle
  /** 已结束步骤的失败子调用（按发生顺序），第一个即 AGENT 级 error_type 的来源 */
  failures: FailureRecord[]
  /** 最近一次活动（turn / 步骤 / 工具 / LLM 开始）的时刻：多个会话同时活跃时据此判断 memory 调用属于谁 */
  lastActivityMs: number
}

interface SessionState {
  session: DshSession
  turn?: TurnState
  parentSessionId?: string
  /** 最近一个 turn 的 other 事件：没有活动 turn 的 memory 调用据此带上会话与资源属性（只沿用标识类字段） */
  lastTurnEvent?: TurnEventRecord
  /** 最近一个 turn 的结束时刻：没有活动 turn 的 memory 调用据此推断归属的会话 */
  lastTurnEndMs?: number
}

/** 已销毁会话的登记项（只留标识与资源类字段的快照）：会话销毁后到达的 memory 调用（capture 推送）据此带上会话属性 */
interface RememberedSession {
  sessionId: string
  disposedAt: number
  base: TurnEventRecord
}

export interface CoordinatorConfig {
  agent_name: string
  features: { debug: boolean; captureMessageContent: boolean; linkSubagentTrace: boolean }
  otel?: {
    agent_resource_id?: string
    resource_type?: string
    agentarts_project_id?: string
  }
}

/** 会话销毁后，到达的 memory 调用仍可归属于该会话的时间窗口 */
const MEMORY_SESSION_MEMORY_MS = 60_000
/** 最多记住多少个已销毁的会话 */
const MEMORY_REMEMBERED_SESSIONS = 8
/**
 * 有工具正在执行的 turn 优先于「最近有活动的 turn」的时间窗口。
 * 记忆工具在开始后随即发起数据面调用，这段时间里别的会话即使插入了事件，调用仍更可能来自该工具；
 * 而另一个会话的工具长时间运行期间，最近有活动的会话发起的调用（如 recall）不应被归到那个工具下。
 */
const MEMORY_TOOL_PRIORITY_WINDOW_MS = 1_000

/**
 * memory.call 事件从所属会话的基础事件（turn 的 other 事件）沿用的字段：只取标识与资源类字段。
 * 不能整体展开：turn 的根事件上带有整轮对话的输入 / 输出与 token 用量，它们不属于 memory 调用。
 */
const MEMORY_BASE_FIELDS = [
  "trace_id",
  "gen_ai.session.id",
  "gen_ai.conversation.id",
  "gen_ai.turn.id",
  "dsh.session.id",
  "dsh.turn",
  "dsh.session.parent_id",
  "dsh.session.origin",
  "user.id",
  "gen_ai.agent.type",
  "gen_ai.agent.name",
  "gen_ai.resource.id",
  "gen_ai.resource.type",
  "gen_ai.project.id",
  "resource_version"
] as const

/** 从基础事件里取出 memory.call 事件可以沿用的字段（新对象，不带对话内容与用量） */
function memoryBaseFields(base: TurnEventRecord): TurnEventRecord {
  const out: TurnEventRecord = { "time_unix_nano": base.time_unix_nano, "event.name": "memory.call" }
  for (const key of MEMORY_BASE_FIELDS) {
    const value = base[key]
    if (value !== undefined && value !== null && value !== "") out[key] = value
  }
  // 请求级项目维度属性（agentarts.*）随基础事件所属的那一轮走：会话销毁后的独立 memory span 带该会话最近一轮的取值
  for (const key of Object.keys(base)) {
    if (key.startsWith("agentarts.") && typeof base[key] === "string" && base[key] !== "") out[key] = base[key]
  }
  return out
}

function nowNanos() {
  return String(Date.now() * 1e6)
}

function msToNanos(ms: number) {
  return String(Math.round(ms * 1e6))
}

function errorMessage(error: unknown) {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/** memory 调用请求体 / 响应体的长度描述（debug 日志用；没有内容时说明是没有请求体还是没有采集到） */
function contentSize(text: string | undefined) {
  return text === undefined ? "none" : `${text.length} chars`
}

/** 取出 DSH HarnessError / LlmFailure 的稳定失败码（没有则返回 undefined） */
function failureCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === "string" && code !== "") return code
  }
  return undefined
}

/** 构造带稳定失败码的合成错误（harness 自身中断流/步骤时使用） */
function syntheticError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

function finishFailure(reason: TurnEndReason): { message: string; code: string } | undefined {
  if (reason.kind === "error") {
    const value = reason.error
    return value ?? { message: "DSH turn ended with an error", code: "ERROR" }
  }
  if (reason.kind === "aborted") {
    return { message: "DSH turn was aborted", code: "ABORTED" }
  }
  if (reason.kind === "interrupted") {
    return { message: "DSH turn was interrupted", code: "INTERRUPTED" }
  }
  return undefined
}

function usageTotals(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

function addUsage(total: UsageTotals, usage: any) {
  total.inputTokens += usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  total.outputTokens += usage.outputTokens
  total.cacheReadTokens += usage.cacheReadTokens ?? 0
  total.cacheWriteTokens += usage.cacheWriteTokens ?? 0
}

function isVisibleToken(chunk: any) {
  if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
    return typeof chunk.text === "string" && chunk.text !== ""
  }
  if (chunk.type !== "tool-call-delta") return false
  const value = chunk
  return value.name !== undefined || (typeof value.argumentsDelta === "string" && value.argumentsDelta !== "")
}

/** 是否为 DSH 的 skill 工具（技能通过该工具加载）。 */
export function isSkillToolName(name: unknown): boolean {
  return typeof name === "string" && name.toLowerCase() === "skill"
}

/**
 * 从 skill 工具的参数里取出技能名。
 *
 * skill 的参数形如 `{"name":"dsh-doc"}`（也兼容 `{"skill":"..."}`）。
 * 解析失败返回 undefined，调用方据此决定是否写入参数。
 */
export function extractSkillName(argumentsJson: unknown): string | undefined {
  if (typeof argumentsJson !== "string" || argumentsJson === "") return undefined
  try {
    const parsed = JSON.parse(argumentsJson)
    const name = parsed?.skill ?? parsed?.name
    return typeof name === "string" && name !== "" ? name : undefined
  } catch {
    return undefined
  }
}

function scalarAttributes(session: DshSession, turn: number, agentName: string) {
  const header = session.header
  return {
    "gen_ai.session.id": String(session.id),
    "gen_ai.turn.id": `${String(session.id)}:${turn}`,
    "dsh.session.id": String(session.id),
    "dsh.turn": turn,
    ...(header.parentSession === undefined ? {} : { "dsh.session.parent_id": String(header.parentSession) }),
    ...(header.origin === undefined ? {} : { "dsh.session.origin": header.origin }),
    // gen_ai.agent.name 从配置 agent_name 读取（为空兜底 deepseek-harness）
    "gen_ai.agent.name": agentName || "deepseek-harness"
  }
}

export class DshTraceCoordinator {
  config: CoordinatorConfig
  userId: string
  logger: DshLogger

  constructor(config: CoordinatorConfig, userId: string, logger: DshLogger) {
    this.config = config
    this.userId = userId
    this.logger = logger
  }
  sessions = new Map<string, SessionState>()
  // 工具名 -> 描述（来自 LLM 请求携带的工具定义，用于 tool span 的属性）
  toolDescriptions = new Map<string, string>()
  // ── 子 agent trace 串联（方案 B：提前创建 root span，无缓冲） ──
  // 活跃 turn 的 root span context 注册表：key = sessionId
  //（startTurn 时写入，closeTurn/disposeSession 时清除；子 turn/start 查父用）
  rootSpanRegistry = new Map<string, RootSpanContext>()
  // 子 agent 独立名称：key = childSessionId，value = subagent/catalog 事件注册的 name
  //（父 session 的 catalog 事件写入；子 startTurn 查名用于 root span 名）
  subagentNames = new Map<string, string>()
  // 最近销毁的会话（按销毁先后）：会话销毁后到达的 memory 调用（capture 推送）据此推断归属的会话，
  // 也用于判断一次调用是否可能来自别的会话（见 isAmbiguousMemoryCall）
  private rememberedSessions: RememberedSession[] = []

  adoptSession(session: DshSession) {
    const id = String(session.id)
    const previous = this.sessions.get(id)
    if (previous?.session === session) return
    if (previous?.turn !== undefined) {
      this.closeTurn(previous, { kind: "interrupted" }, Date.now())
    }
    const parentSessionId = session.header.parentSession ? String(session.header.parentSession) : undefined
    this.sessions.set(id, { session, turn: undefined, parentSessionId })
    this.debug(`adopted session ${id}${parentSessionId ? ` (child of ${parentSessionId})` : ""}`)
  }

  disposeSession(session: DshSession) {
    const state = this.sessions.get(String(session.id))
    if (state === undefined || state.session !== session) return
    if (state.turn !== undefined) this.closeTurn(state, { kind: "interrupted" }, Date.now())
    this.rememberSession(state, Date.now())
    this.sessions.delete(String(session.id))
    this.rootSpanRegistry.delete(String(session.id))
    this.subagentNames.delete(String(session.id))
    this.debug(`disposed session ${String(session.id)}`)
  }

  onSessionEvent(session: DshSession, event: { type: string; time: number; data: any }) {
    try {
      const state = this.ensureSession(session)
      switch (event.type) {
        case "turn/start":
          this.startTurn(state, event.data.turn, event.time)
          break
        case "turn/end": {
          const data = event.data
          if (state.turn?.turn === data.turn) this.closeTurn(state, data.reason, event.time)
          break
        }
        case "step/start": {
          const data = event.data
          this.startStep(state, data.turn, data.step, event.time)
          break
        }
        case "step/end": {
          const data = event.data
          const step = state.turn?.step
          if (step?.turn === data.turn && step.step === data.step) {
            this.closeStep(state.turn!, event.time)
          }
          break
        }
        case "user/message":
          this.captureTurnInput(state, event.data)
          break
        case "assistant/message": {
          const data = event.data
          this.captureTurnOutput(state, data.turn, data.step, data.message)
          break
        }
        case "tool/call": {
          const data = event.data
          this.startTool(state, data, event.time)
          break
        }
        case "subagent/catalog": {
          const data = event.data
          if (data.childId && data.name) {
            this.subagentNames.set(data.childId, data.name)
            const childState = this.sessions.get(data.childId)
            const handle = childState?.turn?.rootSpanHandle
            if (handle?.span?.updateName) {
              try {
                handle.span.updateName(`invoke_agent ${data.name}`)
                this.debug(`updated root span name for late catalog: ${data.childId} → ${data.name}`)
              } catch {
                // span 已结束等情况：忽略
              }
            }
          }
          break
        }
        case "tool/result": {
          const data = event.data
          this.endTool(state, data, event.time)
          break
        }
      }
    } catch (error) {
      this.warn(
        `observe:${event.type}`,
        `failed to observe ${event.type} for session ${String(session.id)}: ${errorMessage(error)}`
      )
    }
  }

  interceptLlm(options: any, next: () => AsyncIterable<any>) {
    if (options.sessionId === undefined || options.purpose !== undefined) return next()
    let llm
    try {
      llm = this.startLlm(options)
    } catch (error) {
      this.warn("llm-start", `failed to start LLM telemetry for session ${options.sessionId}: ${errorMessage(error)}`)
    }
    let stream: AsyncIterable<any>
    try {
      stream = next()
    } catch (error) {
      if (llm !== undefined) this.failLlm(llm, error, Date.now())
      throw error
    }
    return llm === undefined ? stream : this.observeLlmStream(llm, stream)
  }

  closeAll(reason = "plugin unloaded") {
    const now = Date.now()
    for (const state of this.sessions.values()) {
      if (state.turn !== undefined) {
        this.closeTurn(state, { kind: "error", error: { message: reason, code: "PLUGIN_UNLOADED" } }, now)
      }
    }
    this.sessions.clear()
    this.rootSpanRegistry.clear()
    this.rememberedSessions = []
  }

  // -------------------------------------------------------------------------
  // memory 数据面调用（由 fetch 补丁驱动）
  // -------------------------------------------------------------------------

  /**
   * memory 数据面请求发出：截取探针当前活动上下文，返回挂靠票据。
   *
   * 会话归属（哪个 DSH 会话发出的调用）与挂靠位置（工具 → 步骤 → 根 span）分开判断：
   * - 按活动上下文推断：正在执行的工具调用（execute_tool）→ 当前步骤（react step）→ 当前 turn 的根 span；
   *   多个会话同时活跃时的取舍见 resolveMemoryTurn。推断结果只用于这一次调用，不登记为长期归属：
   *   记忆插件在会话销毁后异步推送（先建会话、等响应回来再追加消息），响应可能延迟到别的会话开始之后，
   *   此时按「当前谁活跃」推断会出错，登记下来会让之后的调用持续错挂。
   * - 无法确认属于当前活动 turn 的调用（带 memory 会话 ID、不是在工具执行中发出、另有会话刚销毁 / 结束，
   *   见 isAmbiguousMemoryCall）：不挂到任何会话，按无法归属的独立调用处理。
   * - 没有活动 turn：独立根 span，会话归属在请求结束时再推断（见 endMemoryCall）。
   */
  beginMemoryCall(info: MemoryRequestInfo): MemoryCallTicket {
    const turn = this.resolveMemoryTurn()
    if (turn === undefined) return {}
    // 无法确认属于当前活动 turn 的调用（见 isAmbiguousMemoryCall）：不挂到任何会话
    if (this.isAmbiguousMemoryCall(turn, info.memorySessionId, Date.now())) return { unattributed: true }
    const step = turn.step
    return {
      turn,
      stepId: step === undefined ? undefined : `${String(turn.session.id)}:${turn.turn}:${step.step}`,
      toolCallId: this.runningTool(turn)?.callId,
      sessionId: String(turn.session.id)
    }
  }

  /**
   * memory 数据面请求结束：生成 memory.call 事件并即时产出 MEMORY 指标。
   *
   * 发起时的 turn 仍在进行中：事件并入该 turn，随 turn 结束一起建成 span（挂在该次工具调用 /
   * 步骤 / 根 span 之下）；turn 已结束或本来就没有活动 turn（capture 在会话销毁后推送，此时
   * turn 级根 span 已结束，OTel 不允许再向它添加子 span）：交给 onMemoryStandalone 建立独立根 span，
   * 靠 gen_ai.conversation.id 关联到同一会话。
   */
  endMemoryCall(ticket: MemoryCallTicket | undefined, record: MemoryCallRecord) {
    const turn = ticket?.turn
    const live =
      turn !== undefined && !turn.ended && this.sessions.get(String(turn.session.id))?.turn === turn
    // 公共属性只沿用标识与资源类字段（memoryBaseFields）：turn 根事件上的对话内容与用量
    // 不能带到 memory 调用上。没有活动 turn 时，会话归属取已确定的会话（memory 会话 ID 的归属）；
    // 无法确认归属的调用不带会话 ID；其余取最近结束 turn（或销毁）的会话
    let conversationId: string
    let base: TurnEventRecord
    if (live) {
      conversationId = String(turn.session.id)
      base = memoryBaseFields(turn.events[0])
    } else if (ticket?.sessionId !== undefined) {
      conversationId = ticket.sessionId
      base = this.baseEventOfSession(ticket.sessionId) ?? this.createBaseEvent(undefined, undefined, "memory.call")
    } else if (ticket?.unattributed === true) {
      conversationId = ""
      base = this.createBaseEvent(undefined, undefined, "memory.call")
    } else {
      const remembered = this.resolveRememberedSession(Date.now())
      conversationId = remembered?.sessionId ?? ""
      base = remembered?.base ?? this.createBaseEvent(undefined, undefined, "memory.call")
    }
    const event = this.memoryEvent(base, ticket, record)
    if (live) {
      turn.events.push(event)
    } else {
      try {
        this.onMemoryStandalone?.(event)
      } catch (error) {
        this.warn("memory-standalone", `onMemoryStandalone callback failed: ${errorMessage(error)}`)
      }
    }
    // 与 LLM / 工具调用一致：调用结束即产出指标事件；失败归 memory_error，用户取消（ABORTED）不计入错误
    this.emitMetric({
      spanKind: "MEMORY",
      conversationId,
      userId: this.userId,
      durationSeconds: Math.max(0, record.endMs - record.startMs) / 1e3,
      errorType: record.errorCode === undefined ? undefined : classifyErrorType("MEMORY", record.errorCode)
    })
    this.debug(
      `memory ${record.operation} ${record.errorCode === undefined ? "ok" : `failed (${record.errorCode})`}` +
        `${live ? ` in turn ${String(turn!.session.id)}:${turn!.turn}` : ` (standalone, session ${conversationId || "unknown"})`}` +
        `${ticket?.unattributed === true ? " [unattributed]" : ""}` +
        // 请求体 / 响应体是否采集到（只记长度）：排查 span 上缺 input / output 时先看这里
        (this.config.features.captureMessageContent
          ? ` (request body: ${contentSize(record.input)}, response body: ${contentSize(record.output)})`
          : "")
    )
  }

  /** memory.call 事件：公共属性取自白名单字段构成的基础事件，memory 字段取自观测记录 */
  private memoryEvent(base: TurnEventRecord, ticket: MemoryCallTicket | undefined, record: MemoryCallRecord): TurnEventRecord {
    const event: TurnEventRecord = {
      ...base,
      "event.name": "memory.call",
      "time_unix_nano": msToNanos(record.startMs),
      "gen_ai.call.status": record.errorCode === undefined,
      // 结束时刻只用于建 span（span 的 end time 与所在步骤 / 根 span 的时间范围），不作为属性上报
      "dsh.memory.end_time_unix_nano": msToNanos(record.endMs),
      "dsh.memory.span_name": record.spanName,
      "gen_ai.memory.operation": record.operation,
      "gen_ai.memory.endpoint": record.endpoint
    }
    const set = (key: string, value: unknown) => {
      if (value !== undefined && value !== null && value !== "") event[key] = value
    }
    set("gen_ai.step.id", ticket?.stepId)
    set("gen_ai.tool.call.id", ticket?.toolCallId)
    set("gen_ai.memory.type", record.memoryType)
    set("gen_ai.memory.space.id", record.spaceId)
    set("gen_ai.memory.session.id", record.memorySessionId)
    set("gen_ai.memory.operation.latency_ms", Math.max(0, record.endMs - record.startMs))
    set("http.status_code", record.statusCode)
    set("gen_ai.memory.response.size_bytes", record.responseSizeBytes)
    set("gen_ai.memory.error.type", record.errorCode)
    set("error.message", record.errorMessage)
    // 请求 / 响应正文属于记忆类 span，走 gen_ai.memory.* 命名空间（与 AgentArts TRACE 语义规范的 MEMORY 章节、
    // Python 版记忆探针一致）；gen_ai.input.messages / gen_ai.output.messages 是 LLM / 根 span 的规范内命名，不用于 memory 调用
    if (this.config.features.captureMessageContent) {
      set("gen_ai.memory.input.messages", record.input)
      set("gen_ai.memory.output.messages", record.output)
    }
    return event
  }

  /**
   * 按活动上下文推断 memory 调用属于哪个 turn；没有活动 turn 时返回 undefined。
   *
   * 有工具正在执行的 turn 优先（memory 调用通常来自记忆工具的执行过程），但只在它同时也是最近有活动的
   * turn，或者它的工具刚开始不久（MEMORY_TOOL_PRIORITY_WINDOW_MS）时：别的会话在那之后很久才有活动，
   * 调用更可能来自那个会话（如它的 recall），不该归到这个长时间运行的工具下。其余情况取最近有活动的 turn。
   */
  private resolveMemoryTurn(): TurnState | undefined {
    let withTool: { turn: TurnState; toolStartMs: number } | undefined
    let latest: TurnState | undefined
    for (const state of this.sessions.values()) {
      const turn = state.turn
      if (turn === undefined || turn.ended) continue
      if (latest === undefined || turn.lastActivityMs > latest.lastActivityMs) latest = turn
      const tool = this.runningTool(turn)
      if (tool !== undefined && (withTool === undefined || turn.lastActivityMs > withTool.turn.lastActivityMs)) {
        withTool = { turn, toolStartMs: tool.startTimeMs }
      }
    }
    if (withTool === undefined || withTool.turn === latest) return withTool?.turn ?? latest
    return latest!.lastActivityMs - withTool.toolStartMs <= MEMORY_TOOL_PRIORITY_WINDOW_MS ? withTool.turn : latest
  }

  /** 步骤内最近开始、尚未结束的工具调用（并行工具调用时取最后开始的那个） */
  private runningTool(turn: TurnState): ToolCallState | undefined {
    const tools = turn.step?.tools
    if (tools === undefined) return undefined
    let running: ToolCallState | undefined
    for (const tool of tools.values()) {
      if (!tool.ended) running = tool
    }
    return running
  }

  /** 已确定归属的会话的基础事件快照：存活会话取其最近一个 turn 的根事件，已销毁的会话取登记的快照 */
  private baseEventOfSession(sessionId: string): TurnEventRecord | undefined {
    const state = this.sessions.get(sessionId)
    if (state?.lastTurnEvent !== undefined) return memoryBaseFields(state.lastTurnEvent)
    return this.rememberedSessions.find((entry) => entry.sessionId === sessionId)?.base
  }

  /**
   * 没有活动 turn 时，memory 调用最可能属于的会话：MEMORY_SESSION_MEMORY_MS 内最近结束过 turn 的存活会话，
   * 或最近销毁的会话（capture 在会话销毁后推送），取两者中时间更近的一个。推断不出时返回 undefined。
   * 会话销毁的监听器可能晚于记忆插件的推送执行，所以在请求结束时而不是发出时推断。
   */
  private resolveRememberedSession(nowMs: number): RememberedSession | undefined {
    let best: { sessionId: string; base: TurnEventRecord; at: number } | undefined
    const consider = (sessionId: string, base: TurnEventRecord, at: number) => {
      if (nowMs - at <= MEMORY_SESSION_MEMORY_MS && (best === undefined || at > best.at)) best = { sessionId, base, at }
    }
    for (const state of this.sessions.values()) {
      if (state.turn !== undefined || state.lastTurnEndMs === undefined || state.lastTurnEvent === undefined) continue
      consider(String(state.session.id), memoryBaseFields(state.lastTurnEvent), state.lastTurnEndMs)
    }
    for (const remembered of this.rememberedSessions) {
      consider(remembered.sessionId, remembered.base, remembered.disposedAt)
    }
    return best === undefined ? undefined : { sessionId: best.sessionId, base: best.base, disposedAt: best.at }
  }

  /**
   * 带 memory 会话 ID 的调用是否可能来自别的会话。
   *
   * 记忆工具执行过程中发出的调用一定来自正在执行它的会话。其余情况（如会话销毁后的 capture 推送、recall）
   * 只能按「当前谁活跃」推断；如果此时另有会话在 MEMORY_SESSION_MEMORY_MS 内刚销毁或刚结束 turn，
   * 调用同样可能是那个会话销毁后的推送：记忆插件先建会话、等建会话的响应回来后才追加消息，
   * 建会话的响应可能延迟到别的会话开始之后才回来，此时按「当前谁活跃」推断就会挂错。
   * 无法确认时不挂到当前活动 turn。
   */
  private isAmbiguousMemoryCall(turn: TurnState, memorySessionId: string | undefined, nowMs: number): boolean {
    if (memorySessionId === undefined) return false
    if (this.runningTool(turn) !== undefined) return false
    return this.hasRecentOtherSession(String(turn.session.id), nowMs)
  }

  /** 除 sessionId 之外，是否有会话在 MEMORY_SESSION_MEMORY_MS 内刚结束 turn 或刚销毁 */
  private hasRecentOtherSession(sessionId: string, nowMs: number): boolean {
    for (const state of this.sessions.values()) {
      if (String(state.session.id) === sessionId || state.turn !== undefined || state.lastTurnEndMs === undefined) continue
      if (nowMs - state.lastTurnEndMs <= MEMORY_SESSION_MEMORY_MS) return true
    }
    return this.rememberedSessions.some(
      (entry) => entry.sessionId !== sessionId && nowMs - entry.disposedAt <= MEMORY_SESSION_MEMORY_MS
    )
  }

  /** 会话销毁时登记：只保留标识与资源类字段的快照，不保留上一轮对话的内容 */
  private rememberSession(state: SessionState, disposedAt: number) {
    const sessionId = String(state.session.id)
    const base = state.lastTurnEvent === undefined ? this.createBaseEvent(state.session, undefined, "other") : memoryBaseFields(state.lastTurnEvent)
    this.rememberedSessions.push({ sessionId, disposedAt, base })
    if (this.rememberedSessions.length > MEMORY_REMEMBERED_SESSIONS) this.rememberedSessions.shift()
  }

  // -------------------------------------------------------------------------
  // private: session 管理
  // -------------------------------------------------------------------------
  private ensureSession(session: DshSession): SessionState {
    const id = String(session.id)
    const existing = this.sessions.get(id)
    if (existing?.session === session) return existing
    this.adoptSession(session)
    return this.sessions.get(id)!
  }

  // -------------------------------------------------------------------------
  // private: turn 生命周期
  // -------------------------------------------------------------------------
  private startTurn(state: SessionState, turn: number, startTime: number) {
    if (state.turn !== undefined) {
      this.closeTurn(state, { kind: "interrupted" }, startTime)
    }
    const sessionId = String(state.session.id)
    const traceId = `${sessionId}:${turn}:${Date.now()}`
    const parentCtx =
      state.parentSessionId && this.config.features.linkSubagentTrace
        ? this.rootSpanRegistry.get(state.parentSessionId)
        : undefined
    const subagentName = this.subagentNames.get(sessionId)
    // 是否子会话：与 trace 串联开关无关，用于子 agent span 的命名兜底
    const isSubagent = state.parentSessionId !== undefined
    // 请求级项目维度属性在每轮开始时从环境变量重新读取（托管运行时逐轮切换用户 / 渠道），
    // 解析失败时退化为不带，不影响 turn 的处理
    const requestAttributes = resolveRequestScopedSpanAttributesSafely(process.env, (error) => {
      this.warn("request-attributes", `request-scoped project attributes resolution failed; this turn is reported without them: ${errorMessage(error)}`)
    }).attributes
    if (this.config.features.debug && Object.keys(requestAttributes).length > 0) {
      this.debug(`request-scoped project attributes for turn ${sessionId}:${turn}: ${Object.keys(requestAttributes).join(", ")}`)
    }
    const rootSpanHandle = this.onTurnStart?.(startTime, parentCtx, subagentName, isSubagent, requestAttributes)
    state.turn = {
      session: state.session,
      turn,
      startTimeMs: startTime,
      requestAttributes,
      step: undefined,
      contextMessages: [],
      inputs: [],
      outputs: [],
      usage: usageTotals(),
      events: [],
      traceId,
      ended: false,
      rootSpanHandle,
      failures: [],
      lastActivityMs: startTime
    }
    if (rootSpanHandle) {
      this.rootSpanRegistry.set(sessionId, rootSpanHandle.context)
    }
    const turnEvent = this.createBaseEvent(state.session, turn, "other", requestAttributes)
    turnEvent.time_unix_nano = msToNanos(startTime)
    turnEvent["gen_ai.agent.type"] = "dsh"
    Object.assign(turnEvent, scalarAttributes(state.session, turn, this.config.agent_name))
    state.turn.events.push(turnEvent)
    state.lastTurnEvent = turnEvent
    this.debug(`started turn ${sessionId}:${turn}${parentCtx ? " (linked to parent trace)" : ""}`)
  }

  private startStep(state: SessionState, turn: number, step: number, startTime: number) {
    const active = state.turn
    if (active === undefined || active.turn !== turn) return
    if (active.step !== undefined) this.closeStep(active, startTime, "interrupted")
    active.step = {
      turn,
      step,
      startTimeMs: startTime,
      tools: new Map(),
      llms: new Set(),
      nextAttempt: 1,
      lastEndTimeMs: startTime,
      failures: []
    }
    active.lastActivityMs = Math.max(active.lastActivityMs, startTime)
    this.debug(`started step ${turn}:${step}`)
  }

  /**
   * 收尾步骤，并把仍在进行的子调用强制结束。
   *
   * 被强制结束的子调用按 turn 级原因合成失败码：用户取消（aborted）时用 ABORTED——
   * 这些调用仍然计数并计入耗时，但不计入错误；其余情况（会话被替代、步骤被新步骤顶替）用 INTERRUPTED。
   */
  private closeStep(turn: TurnState, endTime: number, forcedReason?: string, turnReason?: TurnEndReason) {
    const step = turn.step
    if (step === undefined) return
    const forcedCode = turnReason?.kind === "aborted" ? "ABORTED" : "INTERRUPTED"
    for (const llm of step.llms) {
      if (!llm.ended) {
        this.failLlm(llm, syntheticError(forcedCode, "DSH step ended before the LLM stream"), endTime)
      }
    }
    for (const tool of step.tools.values()) {
      if (!tool.ended) {
        this.failTool(
          turn,
          step,
          tool,
          syntheticError(forcedCode, "DSH step ended before the tool result"),
          endTime
        )
      }
    }
    step.lastFinishReason = forcedReason ?? step.lastFinishReason ?? "completed"
    step.lastEndTimeMs = endTime
    turn.step = undefined
    // 步骤结束即产出指标事件：与 step span 同口径——有最终失败的子调用则步骤失败
    //（LLM 失败后同一步骤内重试成功的不算，见 noteFailure）
    turn.failures.push(...step.failures)
    const failure = step.failures[0]
    this.emitMetric({
      spanKind: "STEP",
      conversationId: String(turn.session.id),
      userId: this.userId,
      durationSeconds: Math.max(0, endTime - step.startTimeMs) / 1e3,
      errorType: failure ? classifyErrorType(failure.spanKind, failure.code) : undefined
    })
  }

  private closeTurn(state: SessionState, reason: TurnEndReason, endTime: number) {
    const turn = state.turn
    if (turn === undefined || turn.ended) return
    turn.ended = true
    state.lastTurnEndMs = endTime
    if (turn.step !== undefined) this.closeStep(turn, endTime, "interrupted", reason)
    turn.events[0]["dsh.turn.end_reason"] = reason.kind
    const failure = finishFailure(reason)
    if (failure !== undefined) {
      const llmEvents = turn.events.filter((e) => e["event.name"] === "llm.response")
      if (llmEvents.length > 0) {
        const lastLlm = llmEvents[llmEvents.length - 1]
        // turn 级失败原因写在这条响应上：它现在代表整轮失败，不再是「已被重试覆盖」的 attempt
        delete lastLlm["dsh.llm.retry_recovered"]
        lastLlm["error.type"] = failure.code
        lastLlm["error.message"] = failure.message
        lastLlm["gen_ai.call.status"] = false
      }
    }
    const rootEvent = turn.events[0]
    if (this.config.features.captureMessageContent) {
      const inputText = turn.inputs
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "text" && p.content)
        .map((p) => p.content)
        .join("")
      const outputText = turn.outputs
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "text" && p.content)
        .map((p) => p.content)
        .join("")
      if (inputText)
        rootEvent["gen_ai.input.messages"] = [{ role: "user", parts: [{ type: "text", content: inputText }] }]
      if (outputText) {
        rootEvent["gen_ai.output.messages"] = [
          { role: "assistant", parts: [{ type: "text", content: outputText }] }
        ]
      } else if (failure !== undefined) {
        rootEvent["gen_ai.output.messages"] = [
          { role: "assistant", parts: [{ type: "text", content: `[${failure.code}] ${failure.message}` }] }
        ]
      }
    }
    rootEvent["gen_ai.usage.input_tokens"] = turn.usage.inputTokens
    rootEvent["gen_ai.usage.output_tokens"] = turn.usage.outputTokens
    rootEvent["gen_ai.usage.total_tokens"] = turn.usage.inputTokens + turn.usage.outputTokens
    if (turn.usage.cacheReadTokens > 0) {
      rootEvent["gen_ai.usage.cache_read.input_tokens"] = turn.usage.cacheReadTokens
    }
    if (turn.usage.cacheWriteTokens > 0) {
      rootEvent["gen_ai.usage.cache_write.input_tokens"] = turn.usage.cacheWriteTokens
    }
    this.emitTurnMetric(turn, reason, endTime)
    const sessionId = String(state.session.id)
    this.debug(`closed turn ${sessionId}:${turn.turn} with reason ${reason.kind}, events: ${turn.events.length}`)
    state.turn = undefined
    this.reportTurnEvents(turn.events, turn.rootSpanHandle)
    this.rootSpanRegistry.delete(sessionId)
  }

  /** 调 onTurnComplete 上报事件（带提前创建的 root span handle） */
  private reportTurnEvents(events: TurnEventRecord[], handle?: RootSpanHandle) {
    if (!this.onTurnComplete || events.length === 0) return undefined
    try {
      return this.onTurnComplete(events, handle)
    } catch (error) {
      this.warn("turn-report", `onTurnComplete callback failed: ${errorMessage(error)}`)
      return undefined
    }
  }

  /**
   * turn 结束即产出 AGENT 指标事件：调用量、错误量与耗时。
   * 按指标定义 AGENT 不产出 TTFT；经确认 Token 也只对 LLM 上报，AGENT 不上报回合累计的 Token。
   */
  private emitTurnMetric(turn: TurnState, reason: TurnEndReason, endTime: number) {
    const event: CallMetricEvent = {
      spanKind: "AGENT",
      conversationId: String(turn.session.id),
      userId: this.userId,
      durationSeconds: Math.max(0, endTime - turn.startTimeMs) / 1e3,
      errorType: this.turnErrorType(turn, reason)
    }
    this.emitMetric(event)
  }

  /**
   * AGENT 的失败分类：turn 级失败（reason.kind = error）优先，其次取 turn 内第一个最终失败的子调用。
   * 用户取消（aborted）时被强制结束的子调用按 ABORTED 收尾、不计入失败，因此纯粹的取消不会让 AGENT 记为错误；
   * 只有取消前已真实失败的子调用才会。会话被替代 / 插件卸载导致的收尾（interrupted）则按失败子调用计入。
   */
  private turnErrorType(turn: TurnState, reason: TurnEndReason) {
    if (reason.kind === "error") {
      return classifyErrorType("AGENT", reason.error?.code ?? "ERROR")
    }
    const first = turn.failures[0]
    return first ? classifyErrorType(first.spanKind, first.code) : undefined
  }

  /**
   * 记录步骤内的子调用失败（按发生顺序；步骤级与 AGENT 级 error_type 取第一个最终失败子调用的分类）。
   * 失败记录在步骤结束时才计入 turn：LLM 调用失败后同一步骤内重试成功的，会在 completeLlm 里被移除。
   */
  private noteFailure(step: StepState | undefined, record: FailureRecord) {
    if (step) step.failures.push(record)
  }

  /** 产出指标事件；任何异常只记日志，不影响 trace 上报 */
  private emitMetric(event: CallMetricEvent) {
    if (!this.onMetricEvent) return
    try {
      this.onMetricEvent(event)
    } catch (error) {
      this.warn("metric-event", `onMetricEvent callback failed: ${errorMessage(error)}`)
    }
  }

  // -------------------------------------------------------------------------
  // private: LLM 生命周期
  // -------------------------------------------------------------------------
  private startLlm(options: any): LlmStreamState | undefined {
    const session = this.sessions.get(String(options.sessionId))
    const turn = session?.turn
    const step = turn?.step
    if (session === undefined || turn === undefined || step === undefined) return undefined
    const attempt = step.nextAttempt++
    const startTimeMs = Date.now()
    turn.lastActivityMs = Math.max(turn.lastActivityMs, startTimeMs)
    const inputMessages = this.config.features.captureMessageContent ? mapInputMessages(turn.contextMessages) : []
    const requestEvent = this.createBaseEvent(session.session, turn.turn, "llm.request")
    Object.assign(requestEvent, turn.requestAttributes)
    requestEvent.time_unix_nano = msToNanos(startTimeMs)
    Object.assign(requestEvent, scalarAttributes(session.session, turn.turn, this.config.agent_name))
    requestEvent["gen_ai.step.id"] = `${String(options.sessionId)}:${turn.turn}:${step.step}`
    requestEvent["dsh.step"] = step.step
    requestEvent["dsh.llm.attempt"] = attempt
    Object.assign(requestEvent, llmRequestAttributes(options))
    // gen_ai.model.id 与请求 / 响应模型同源；指标 model_name 取同一值
    requestEvent["gen_ai.model.id"] = options.model
    if (this.config.features.captureMessageContent) {
      requestEvent["gen_ai.input.messages"] = inputMessages
      requestEvent["gen_ai.system_instructions"] = mapSystemInstruction(options.system)
      requestEvent["gen_ai.tool.definitions"] = mapToolDefinitions(options.tools)
    }
    // 记录工具名到描述的映射：tool/call 事件不含描述，工具 span 的
    // gen_ai.tool.description 只能从这里回查。描述属元数据，不受内容开关影响。
    if (Array.isArray(options.tools)) {
      for (const tool of options.tools) {
        if (typeof tool?.name === "string" && typeof tool?.description === "string" && tool.description) {
          this.toolDescriptions.set(tool.name, tool.description)
        }
      }
    }
    turn.events.push(requestEvent)
    const llm: LlmStreamState = {
      options,
      attempt,
      inputMessages,
      blocks: [],
      ended: false,
      firstTokenSeen: false,
      tokenCount: 0,
      startTimeMs,
      firstTokenMs: null,
      lastTokenMs: null
    }
    step.llms.add(llm)
    this.debug(
      `started LLM attempt ${attempt} for session ${String(options.sessionId)} using ${options.provider}/${options.model}`
    )
    return llm
  }

  private async *observeLlmStream(state: LlmStreamState, stream: AsyncIterable<any>) {
    try {
      for await (const chunk of stream) {
        try {
          this.observeLlmChunk(state, chunk)
        } catch (error) {
          this.warn("llm-chunk", `failed to process an LLM chunk: ${errorMessage(error)}`)
        }
        yield chunk
      }
      if (!state.ended) {
        this.failLlm(state, syntheticError("STREAM_CLOSED", "LLM stream ended without a finish chunk"), Date.now())
      }
    } catch (error) {
      if (!state.ended) this.failLlm(state, error, Date.now())
      throw error
    } finally {
      if (!state.ended) {
        this.failLlm(state, syntheticError("INTERRUPTED", "LLM stream consumer stopped early"), Date.now())
      }
    }
  }

  private observeLlmChunk(state: LlmStreamState, chunk: any) {
    if (state.ended) return
    if (isVisibleToken(chunk)) {
      if (!state.firstTokenSeen) {
        state.firstTokenSeen = true
        state.firstTokenMs = Date.now()
        state.lastTokenMs = state.firstTokenMs
        state.tokenCount = 1
      } else {
        state.lastTokenMs = Date.now()
        state.tokenCount++
      }
    }
    if (chunk.type === "block-end") {
      const block = chunk.block
      state.blocks.push(block)
      return
    }
    if (chunk.type === "usage") {
      state.usage = chunk.usage
      return
    }
    if (chunk.type !== "finish") return
    const reason = chunk.reason
    this.finishLlm(state, reason, Date.now())
  }

  private finishLlm(state: LlmStreamState, reason: LlmFinishReason, endTime: number) {
    if (state.ended) return
    state.ended = true
    const finishReason = mapFinishReason(reason.kind)
    this.completeLlm(state, finishReason, reason, endTime)
  }

  private failLlm(state: LlmStreamState, error: unknown, endTime: number) {
    if (state.ended) return
    state.ended = true
    const aborted = state.options.signal?.aborted === true
    const finishReason = aborted ? "cancelled" : "error"
    const failure = {
      message: error instanceof Error ? error.message : String(error),
      // 优先保留 DSH 的稳定失败码（HarnessError.code），指标据此映射 error_type
      code: aborted ? "ABORTED" : (failureCode(error) ?? "ERROR")
    }
    this.completeLlm(state, finishReason, { kind: finishReason, failure }, endTime)
  }

  private completeLlm(state: LlmStreamState, finishReason: string, reason: LlmFinishReason, endTime: number) {
    const session = this.sessions.get(String(state.options.sessionId))
    const turn = session?.turn
    const step = turn?.step
    if (turn === undefined || step === undefined || !step.llms.has(state)) return
    const responseEvent = this.createBaseEvent(session!.session, turn.turn, "llm.response")
    Object.assign(responseEvent, turn.requestAttributes)
    responseEvent.time_unix_nano = msToNanos(endTime)
    Object.assign(responseEvent, scalarAttributes(session!.session, turn.turn, this.config.agent_name))
    responseEvent["gen_ai.step.id"] = `${String(state.options.sessionId)}:${turn.turn}:${step.step}`
    responseEvent["dsh.step"] = step.step
    responseEvent["gen_ai.provider.name"] = state.options.provider
    responseEvent["gen_ai.request.model"] = state.options.model
    responseEvent["gen_ai.response.model"] = state.options.model
    responseEvent["gen_ai.model.id"] = state.options.model
    responseEvent["gen_ai.response.finish_reasons"] = [finishReason]
    responseEvent["dsh.llm.attempt"] = state.attempt
    const usage = state.usage ?? { inputTokens: 0, outputTokens: 0 }
    applyUsageToRecord(responseEvent, usage)
    addUsage(turn.usage, usage)
    // 失败信息：DSH 给出的 LlmFailure（含稳定失败码），没有时按 reason 合成
    const failure =
      reason.kind === "error" || reason.kind === "aborted"
        ? (reason.failure ?? { message: `LLM ${reason.kind}`, code: reason.kind.toUpperCase() })
        : undefined
    if (state.firstTokenMs !== null) {
      const ttftSec = (state.firstTokenMs - state.startTimeMs) / 1e3
      responseEvent["gen_ai.response.ttft"] = ttftSec
      const ttftMs = Math.round(ttftSec * 1e3)
      responseEvent["gen_ai.response.time_to_first_token"] = ttftMs
    }
    if (state.firstTokenMs !== null && state.lastTokenMs !== null && state.tokenCount > 1) {
      const tbtSec = (state.lastTokenMs - state.firstTokenMs) / 1e3 / (state.tokenCount - 1)
      responseEvent["gen_ai.response.tbt"] = tbtSec
    }
    if (this.config.features.captureMessageContent) {
      const contentBlocks = mapContent(state.blocks)
      if ((reason.kind === "error" || reason.kind === "aborted") && contentBlocks.length === 0) {
        const failure = reason.failure ?? { message: `LLM ${reason.kind}`, code: reason.kind.toUpperCase() }
        contentBlocks.push({ type: "text", content: `[${failure.code}] ${failure.message}` })
      }
      const outputMessage = {
        role: "assistant",
        parts: contentBlocks,
        finish_reason: finishReason
      }
      responseEvent["gen_ai.output.messages"] = [outputMessage]
      if (state.inputMessages.length > 0) {
        responseEvent["gen_ai.input.messages"] = state.inputMessages
      }
    }
    if (failure) {
      responseEvent["error.type"] = failure.code
      responseEvent["error.message"] = failure.message
      responseEvent["gen_ai.call.status"] = false
      state.failureEvent = responseEvent
    }
    turn.events.push(responseEvent)
    step.lastFinishReason = finishReason
    step.lastEndTimeMs = endTime
    if (failure) {
      this.noteFailure(step, { spanKind: "LLM", code: failure.code })
    } else {
      // 本次 attempt 成功：同一步骤内此前失败的 attempt 已被重试覆盖，不再决定步骤 / AGENT 的失败
      step.failures = step.failures.filter((record) => record.spanKind !== "LLM")
      for (const llm of step.llms) {
        if (llm.failureEvent) llm.failureEvent["dsh.llm.retry_recovered"] = true
      }
    }
    // LLM 调用结束即产出指标事件（每次重试 attempt 各计一次，与 span 一致）
    const event: CallMetricEvent = {
      spanKind: "LLM",
      modelName: String(state.options.model ?? ""),
      conversationId: String(state.options.sessionId),
      userId: this.userId,
      durationSeconds: Math.max(0, endTime - state.startTimeMs) / 1e3,
      errorType: failure ? classifyErrorType("LLM", failure.code) : undefined,
      // 与 span 的 gen_ai.usage.* 同口径：input 含缓存读写 token；其中的缓存读写部分
      // 另按 usage_type=cache_read / cache_creation 上报（DSH 未给出缓存用量时为 0，不产出这两类数据点）
      inputTokens: Number(responseEvent["gen_ai.usage.input_tokens"]) || 0,
      outputTokens: Number(responseEvent["gen_ai.usage.output_tokens"]) || 0,
      cacheReadTokens: Number(responseEvent["gen_ai.usage.cache_read.input_tokens"]) || 0,
      cacheCreationTokens: Number(responseEvent["gen_ai.usage.cache_creation.input_tokens"]) || 0
    }
    if (state.firstTokenMs !== null) {
      event.ttftSeconds = Math.max(0, state.firstTokenMs - state.startTimeMs) / 1e3
    }
    this.emitMetric(event)
    this.debug(`finished LLM for session ${String(state.options.sessionId)}: ${finishReason}`)
  }

  // -------------------------------------------------------------------------
  // private: Tool 生命周期
  // -------------------------------------------------------------------------
  private startTool(state: SessionState, data: any, startTime: number) {
    const turn = state.turn
    const step = turn?.step
    if (turn === undefined || turn.turn !== data.turn || step === undefined || step.step !== data.step) return
    const callEvent = this.createBaseEvent(state.session, data.turn, "tool.call")
    Object.assign(callEvent, turn.requestAttributes)
    callEvent.time_unix_nano = msToNanos(startTime)
    Object.assign(callEvent, scalarAttributes(state.session, data.turn, this.config.agent_name))
    callEvent["gen_ai.step.id"] = `${String(state.session.id)}:${data.turn}:${data.step}`
    callEvent["dsh.step"] = data.step
    callEvent["gen_ai.tool.name"] = data.name
    callEvent["gen_ai.tool.call.id"] = data.callId
    // 工具描述不在 tool/call 事件里（DSH 的负载只有 name/arguments），
    // 只能从 LLM 请求携带的工具定义中按名字回查
    const description = this.toolDescriptions.get(data.name)
    if (description) callEvent["gen_ai.tool.description"] = description
    if (this.config.features.captureMessageContent) {
      callEvent["gen_ai.tool.call.arguments"] = data.arguments
    } else if (isSkillToolName(data.name)) {
      // 隐私模式例外：skill 工具的参数只用来识别技能名（如 {"name":"dsh-doc"}），
      // 这里只保留技能名、丢弃其余字段，避免把工具参数一并外发。
      const skillName = extractSkillName(data.arguments)
      if (skillName) callEvent["gen_ai.tool.call.arguments"] = JSON.stringify({ name: skillName })
    }
    turn.events.push(callEvent)
    turn.lastActivityMs = Math.max(turn.lastActivityMs, startTime)
    step.tools.set(data.callId, {
      callId: data.callId,
      name: data.name,
      startTimeMs: startTime,
      arguments: data.arguments,
      ended: false
    })
  }

  private endTool(state: SessionState, data: any, endTime: number) {
    const turn = state.turn
    const step = turn?.step
    if (turn === undefined || turn.turn !== data.turn || step === undefined || step.step !== data.step) return
    const message = data.message
    if (this.config.features.captureMessageContent && message !== undefined) turn.contextMessages.push(message)
    // tool/result 的负载可能不带 source（非工具来源的消息）；此时没有 callId 可对应，跳过
    const callId = typeof message?.source?.callId === "string" ? message.source.callId : undefined
    if (callId === undefined) return
    const tool = step.tools.get(callId)
    if (tool === undefined || tool.ended) return
    tool.ended = true
    const durationMs = endTime - tool.startTimeMs
    const isError = data.error !== undefined
    const resultText = extractToolResultText(message)
    const resultEvent = this.createBaseEvent(state.session, data.turn, "tool.result")
    Object.assign(resultEvent, state.turn?.requestAttributes)
    resultEvent.time_unix_nano = msToNanos(endTime)
    Object.assign(resultEvent, scalarAttributes(state.session, data.turn, this.config.agent_name))
    resultEvent["gen_ai.step.id"] = `${String(state.session.id)}:${data.turn}:${data.step}`
    resultEvent["dsh.step"] = data.step
    resultEvent["gen_ai.tool.name"] = tool.name
    resultEvent["gen_ai.tool.call.id"] = callId
    resultEvent["gen_ai.tool.call.duration"] = durationMs
    resultEvent["gen_ai.call.status"] = !isError
    if (this.config.features.captureMessageContent && resultText !== "") {
      resultEvent["gen_ai.tool.call.result"] = resultText
    }
    if (isError) {
      resultEvent["error.type"] = data.error?.code ?? "TOOL_ERROR"
      resultEvent["error.message"] = data.error?.name ?? "Tool execution failed"
    }
    turn.events.push(resultEvent)
    const failure: FailureRecord | undefined = isError
      ? { spanKind: "TOOL", code: data.error?.code ?? "TOOL_ERROR" }
      : undefined
    if (failure) this.noteFailure(step, failure)
    // 工具结束即产出指标事件
    this.emitMetric({
      spanKind: "TOOL",
      conversationId: String(state.session.id),
      userId: this.userId,
      durationSeconds: Math.max(0, durationMs) / 1e3,
      errorType: failure ? classifyErrorType("TOOL", failure.code) : undefined
    })
    this.debug(`ended tool ${tool.name} (${callId}): ${isError ? "error" : "success"}`)
  }

  private failTool(turn: TurnState, step: StepState, tool: ToolCallState, error: unknown, endTime: number) {
    if (tool.ended) return
    tool.ended = true
    const session = turn.session
    const message = error instanceof Error ? error.message : String(error)
    const resultEvent = this.createBaseEvent(session, turn.turn, "tool.result")
    Object.assign(resultEvent, turn.requestAttributes)
    resultEvent.time_unix_nano = msToNanos(endTime)
    Object.assign(resultEvent, scalarAttributes(session, turn.turn, this.config.agent_name))
    resultEvent["gen_ai.step.id"] = `${String(session.id)}:${turn.turn}:${step.step}`
    resultEvent["dsh.step"] = step.step
    resultEvent["gen_ai.tool.name"] = tool.name
    resultEvent["gen_ai.tool.call.id"] = tool.callId
    resultEvent["gen_ai.tool.call.duration"] = endTime - tool.startTimeMs
    resultEvent["gen_ai.call.status"] = false
    if (this.config.features.captureMessageContent) {
      resultEvent["gen_ai.tool.call.result"] = `[TOOL_ERROR] ${message}`
    }
    const code = failureCode(error) ?? "TOOL_ERROR"
    resultEvent["error.type"] = code
    resultEvent["error.message"] = message
    turn.events.push(resultEvent)
    this.noteFailure(step, { spanKind: "TOOL", code })
    this.emitMetric({
      spanKind: "TOOL",
      conversationId: String(session.id),
      userId: this.userId,
      durationSeconds: Math.max(0, endTime - tool.startTimeMs) / 1e3,
      errorType: classifyErrorType("TOOL", code)
    })
    this.debug(`failed tool ${tool.name} (${tool.callId}): ended without result`)
  }

  // -------------------------------------------------------------------------
  // private: turn input/output 捕获
  // -------------------------------------------------------------------------
  private captureTurnInput(state: SessionState, message: any) {
    if (state.turn === undefined) return
    if (this.config.features.captureMessageContent) state.turn.contextMessages.push(message)
    if (message.source.kind !== "user") return
    state.turn.inputs.push(mapInputMessage(message))
  }

  private captureTurnOutput(state: SessionState, turn: number, step: number, message: any) {
    const active = state.turn
    if (active === undefined || active.turn !== turn) return
    const stepState = active.step
    const finish = stepState?.step === step ? stepState.lastFinishReason ?? "unknown" : "unknown"
    if (this.config.features.captureMessageContent) active.contextMessages.push(message)
    active.outputs.push(mapOutputMessage(message, finish))
  }

  // -------------------------------------------------------------------------
  // private: EventRecord 创建
  // -------------------------------------------------------------------------
  /**
   * 事件记录的公共字段；session / turn 省略时（无法归属到会话的 memory 调用）会话类字段留空。
   * requestAttributes 为所属 turn 开始时读取的请求级项目维度属性（agentarts.*），随事件带到 span 上。
   */
  private createBaseEvent(
    session: DshSession | undefined,
    turn: number | undefined,
    eventName: string,
    requestAttributes: Readonly<Record<string, string>> = {}
  ): TurnEventRecord {
    const otel = this.config.otel
    const sessionId = session === undefined ? "" : String(session.id)
    return {
      "time_unix_nano": nowNanos(),
      "trace_id": turn === undefined ? sessionId : `${sessionId}:${turn}`,
      "gen_ai.session.id": sessionId,
      "gen_ai.turn.id": turn === undefined ? sessionId : `${sessionId}:${turn}`,
      "user.id": this.userId,
      "gen_ai.agent.type": "dsh",
      "gen_ai.agent.name": this.config.agent_name || "deepseek-harness",
      "gen_ai.resource.id": otel?.agent_resource_id ?? "",
      // 资源类型可配置（otel.resource_type），未配置时用默认值；
      // 资源版本统一取运行中的 DSH 版本
      "gen_ai.resource.type": otel?.resource_type || DEFAULT_RESOURCE_TYPE,
      // IAM 项目 ID（配置项 otel.agentarts_project_id）：只写入 span 属性，不再作为指标 Label 上报
      "gen_ai.project.id": otel?.agentarts_project_id ?? "",
      "resource_version": detectDshVersion(),
      "gen_ai.call.status": true,
      "event.name": eventName,
      ...requestAttributes
    }
  }

  // -------------------------------------------------------------------------
  // private: 日志
  // -------------------------------------------------------------------------
  /**
   * turn 开始回调：由 plugin.ts 注入 otel-reporter 的 beginRootSpan（提前创建 root span，返回句柄；
   * subagentName 为子 agent 独立名称；requestAttributes 为本轮开始时读取的请求级项目维度属性，
   * 写到提前创建的根 span 上）
   */
  onTurnStart: ((
    startTime: number,
    parentContext: RootSpanContext | undefined,
    subagentName: string | undefined,
    isSubagent: boolean,
    requestAttributes: Readonly<Record<string, string>>
  ) => RootSpanHandle | undefined) | null = null
  /** turn 完成回调：由 plugin.ts 注入 otel-reporter 的 reportEvents（带提前创建的 handle，返回 root context） */
  onTurnComplete: ((events: TurnEventRecord[], handle: RootSpanHandle | undefined) => any) | null = null
  /**
   * 调用指标事件回调：由 plugin.ts 注入 otel-reporter 的 recordCallMetric。
   * 在 LLM / 工具 / 步骤 / turn 四个结束点即时触发，数据与对应的 span 同源。
   */
  onMetricEvent: ((event: CallMetricEvent) => void) | null = null
  /**
   * 观测面异常回调：事件处理、上报回调、指标回调抛错时触发（每次异常都计一次，
   * 不受日志限频影响），由 plugin.ts 注入健康计数。
   */
  onObserverError: ((message: string) => void) | null = null
  /**
   * 独立 memory 调用回调：请求发出时没有活动 turn，或请求结束前所属 turn 已结束
   * （如 capture 在会话销毁后推送）。由 plugin.ts 注入 otel-reporter 的 reportMemoryEvent，
   * 为这类调用建立独立根 span。
   */
  onMemoryStandalone: ((event: TurnEventRecord) => void) | null = null

  private debug(message: string) {
    if (this.config.features.debug) this.logger.debug?.(`[agentarts-dsh] ${message}`)
    logDebug("[agentarts-dsh]", message)
  }

  /**
   * 限频告警：同一类 key 在一个窗口内只输出第一条，其余累计到窗口结束后的第一条里。
   * DSH 主日志（logger.warn）与插件文件日志同步限频，避免持续性故障逐事件刷屏。
   */
  private warn(key: string, message: string) {
    this.onObserverError?.(message)
    const { allowed, suppressedSinceLast } = takeLogSlot(`coordinator:${key}`)
    if (!allowed) return
    const suffix = suppressedSinceLast > 0 ? ` (${suppressedSinceLast} similar warning(s) suppressed in the last 60s)` : ""
    this.logger.warn(`[agentarts-dsh] ${message}${suffix}`)
    logError("[agentarts-dsh]", `${message}${suffix}`)
  }
}
