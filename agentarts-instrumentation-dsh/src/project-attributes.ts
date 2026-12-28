// 项目维度 span 属性：DSH SDK 从运行沙箱的环境变量读取 5 个值（Agent 版本、项目、
// 工作空间、用户、接入渠道），写入上报的每一个 span——包括子 span 与非 HTTP span，
// 供 AgentArts 平台按项目维度过滤、聚合 trace。
// 其中 agentarts.project.id（智能体项目 ID）在沙箱未注入环境变量时由调用链通道用配置项
// otel.agentarts_agent_project_id 回填（见 otel/trace.ts），与指标公共 Label
// agentarts_agent_project_id 的取值保持一致。
//
// 5 个变量分两类：
// - 进程级常量（AGENT_VERSION）：DSH 启动后不变，由 otel/trace.ts 的静态处理器写入每一个 span；
// - 请求级（项目 / 工作空间 / 用户 / 渠道）：托管运行时（agentarts-adapter-js 的 turn-control 插件）可以复用
//   同一个 DSH 进程逐轮切换它们——每轮开始时改写 process.env、结束后还原。探针在每轮开始时重新读取并
//   快照到该轮（见 coordinator.ts 的 startTurn），随该轮的根 span、子 span 与该会话之后的独立 memory span
//   一起上报；本轮缺失的变量不沿用其他轮的取值。静态处理器不再写入这 4 个属性。
import type { Context } from "@opentelemetry/api"
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base"
import { logError } from "./logger.js"
import { readEnvExact } from "./config.js"

/**
 * 沙箱环境变量 → span attribute key。
 * 键名是与 AgentArts 平台约定的契约，不可随意更改。
 */
export const PROJECT_ATTRIBUTE_ENV_KEYS = {
  AGENT_VERSION: "agentarts.agent.version",
  AGENTARTS_AGENT_PROJECT_ID: "agentarts.project.id",
  AGENTARTS_WORKSPACE_ID: "agentarts.workspace.id",
  AGENTARTS_USER_ID: "agentarts.user.id",
  AGENTARTS_CHANNEL_ID: "agentarts.channel.id"
} as const

/** 进程级常量对应的环境变量名：DSH 启动后不再变化 */
export const PROCESS_SCOPED_ENV_NAMES = ["AGENT_VERSION"] as const

/**
 * 请求级环境变量名：托管运行时逐轮切换（与 agentarts-adapter-js 的 turn-control 插件 MONITORING_ENV_KEYS 一致），
 * 每轮开始时重新读取。
 */
export const REQUEST_SCOPED_ENV_NAMES = [
  "AGENTARTS_AGENT_PROJECT_ID",
  "AGENTARTS_WORKSPACE_ID",
  "AGENTARTS_USER_ID",
  "AGENTARTS_CHANNEL_ID"
] as const

export interface ProjectSpanAttributes {
  /** 可写入 span 的属性：键为 span attribute key，值为去除首尾空白后的环境变量值 */
  attributes: Readonly<Record<string, string>>
  /** 未设置或仅含空白的环境变量名（用于日志排查） */
  missingEnv: readonly string[]
}

/**
 * 从沙箱环境变量解析项目维度 span 属性。
 *
 * 未设置或仅含空白的环境变量不产生属性（不写空串，避免平台上出现空值维度），
 * 而是记入 missingEnv。
 */
export function resolveProjectSpanAttributes(
  env: Readonly<Record<string, string | undefined>> = process.env,
  /** 只解析这些变量（缺省为全部 5 个）；未设置或仅含空白的变量记入 missingEnv */
  envNames: readonly string[] = Object.keys(PROJECT_ATTRIBUTE_ENV_KEYS)
): ProjectSpanAttributes {
  const attributes: Record<string, string> = {}
  const missingEnv: string[] = []
  for (const envName of envNames) {
    const attributeKey = (PROJECT_ATTRIBUTE_ENV_KEYS as Record<string, string>)[envName]
    if (attributeKey === undefined) continue
    // 变量名按大小写精确匹配，与配置项同名环境变量的读取规则一致（Windows 上 process.env 不区分
    // 大小写，直接按属性名读取会命中仅大小写不同的变量）。沙箱变量 AGENTARTS_AGENT_PROJECT_ID 与
    // 配置项 agentarts_project_id 名字不同，即使不区分大小写也不会互相混淆。
    // 只接受字符串：process.env 的值恒为字符串；非字符串（只可能来自调用方显式传入）
    // 按缺失处理，避免对任意类型调用 .trim() 抛错
    const raw = readEnvExact(envName, env)
    const value = typeof raw === "string" ? raw.trim() : ""
    if (value) attributes[attributeKey] = value
    else missingEnv.push(envName)
  }
  return { attributes, missingEnv }
}

/** 解析请求级（逐轮变化）的项目维度属性：每轮开始时调用，缺省读取 process.env */
export function resolveRequestScopedSpanAttributes(
  env: Readonly<Record<string, string | undefined>> = process.env
): ProjectSpanAttributes {
  return resolveProjectSpanAttributes(env, REQUEST_SCOPED_ENV_NAMES)
}

/** 解析请求级属性并带异常兜底：失败时退化为不注入，原因交给 onError */
export function resolveRequestScopedSpanAttributesSafely(
  env: Readonly<Record<string, string | undefined>> = process.env,
  onError?: (error: unknown) => void
): ProjectSpanAttributes {
  try {
    return resolveRequestScopedSpanAttributes(env)
  } catch (error) {
    onError?.(error)
    return { attributes: {}, missingEnv: [...REQUEST_SCOPED_ENV_NAMES] }
  }
}

/** 解析失败时的兜底结果：不注入任何项目维度属性，全部变量记为缺失 */
export function emptyProjectSpanAttributes(): ProjectSpanAttributes {
  return { attributes: {}, missingEnv: Object.keys(PROJECT_ATTRIBUTE_ENV_KEYS) }
}

/**
 * 带异常兜底的解析：无论环境变量取值多么异常，都返回一个可用的结果。
 *
 * 项目维度属性只是 trace 的附加信息。解析失败时退化为"不注入"，绝不能让
 * APM 初始化失败而丢掉整个 trace 上报；失败原因通过 onError 交给调用方记录。
 */
export function resolveProjectSpanAttributesSafely(
  env: Readonly<Record<string, string | undefined>> = process.env,
  onError?: (error: unknown) => void,
  envNames?: readonly string[]
): ProjectSpanAttributes {
  try {
    return envNames === undefined ? resolveProjectSpanAttributes(env) : resolveProjectSpanAttributes(env, envNames)
  } catch (error) {
    onError?.(error)
    return envNames === undefined ? emptyProjectSpanAttributes() : { attributes: {}, missingEnv: [...envNames] }
  }
}

/**
 * 在 span 创建时追加一组固定属性，其余行为原样委托给被包装的处理器。
 *
 * 选择在 SpanProcessor.onStart 注入，而不是在各处 startSpan 里逐个补：本插件的所有 span
 *（提前创建的 root span、react step、chat、execute_tool，以及今后新增的类型）都由同一个
 * tracer 产生，在处理器里统一写入才能保证"每一个 span 都带"，不会因新增 span 类型而遗漏。
 * 注入失败只丢项目维度属性本身，不打断 span 创建，也不影响下游处理器。
 *
 * 只用于进程级常量（AGENT_VERSION 与配置项回填的智能体项目 ID）。请求级属性（用户 / 渠道等）
 * 逐轮变化，由协调器在每轮开始时快照并写到该轮的 span 上，不能放在这里：静态处理器只在初始化时
 * 读一次环境，复用进程逐轮切换用户时之后的轮次仍会带上首个用户的标识。
 */
export class StaticAttributesSpanProcessor implements SpanProcessor {
  private readonly hasAttributes: boolean
  /** 注入失败只告警一次，避免逐 span 刷屏 */
  private injectionFailureReported = false

  constructor(
    private readonly delegate: SpanProcessor,
    private readonly attributes: Readonly<Record<string, string>>
  ) {
    this.hasAttributes = Object.keys(attributes).length > 0
  }

  onStart(span: Span, parentContext: Context): void {
    if (this.hasAttributes) {
      try {
        span.setAttributes(this.attributes)
      } catch (error) {
        // onStart 由 tracer.startSpan 同步调用，异常会直接打断 span 创建：轻则丢掉这一个
        // span，重则让整批事件聚合（reportEvents）失败。注入失败只应丢项目维度属性本身，
        // span 照常创建并交给下游处理器。
        if (!this.injectionFailureReported) {
          this.injectionFailureReported = true
          logError("[agentarts-dsh] project span attributes injection failed; spans are reported without them:", error)
        }
      }
    }
    this.delegate.onStart(span, parentContext)
  }

  onEnd(span: ReadableSpan): void {
    this.delegate.onEnd(span)
  }

  forceFlush(): Promise<void> {
    return this.delegate.forceFlush()
  }

  shutdown(): Promise<void> {
    return this.delegate.shutdown()
  }
}
