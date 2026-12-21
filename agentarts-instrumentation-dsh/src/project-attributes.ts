// 项目维度 span 属性：DSH SDK 从运行沙箱的环境变量读取 5 个值（Agent 版本、项目、
// 工作空间、用户、接入渠道），写入上报的每一个 span——包括子 span 与非 HTTP span，
// 供 AgentArts 平台按项目维度过滤、聚合 trace。
import type { Context } from "@opentelemetry/api"
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base"

/**
 * 沙箱环境变量 → span attribute key。
 * 键名是与 AgentArts 平台约定的契约，不可随意更改。
 */
export const PROJECT_ATTRIBUTE_ENV_KEYS = {
  AGENT_VERSION: "agentarts.agent.version",
  AGENTARTS_PROJECT_ID: "agentarts.project.id",
  AGENTARTS_WORKSPACE_ID: "agentarts.workspace.id",
  AGENTARTS_USER_ID: "agentarts.user.id",
  AGENTARTS_CHANNEL_ID: "agentarts.channel.id"
} as const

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
  env: Readonly<Record<string, string | undefined>> = process.env
): ProjectSpanAttributes {
  const attributes: Record<string, string> = {}
  const missingEnv: string[] = []
  for (const [envName, attributeKey] of Object.entries(PROJECT_ATTRIBUTE_ENV_KEYS)) {
    const value = env[envName]?.trim()
    if (value) attributes[attributeKey] = value
    else missingEnv.push(envName)
  }
  return { attributes, missingEnv }
}

/**
 * 在 span 创建时追加一组固定属性，其余行为原样委托给被包装的处理器。
 *
 * 选择在 SpanProcessor.onStart 注入，而不是在各处 startSpan 里逐个补：本插件的所有 span
 *（提前创建的 root span、react step、chat、execute_tool，以及今后新增的类型）都由同一个
 * tracer 产生，在处理器里统一写入才能保证"每一个 span 都带"，不会因新增 span 类型而遗漏。
 */
export class StaticAttributesSpanProcessor implements SpanProcessor {
  private readonly hasAttributes: boolean

  constructor(
    private readonly delegate: SpanProcessor,
    private readonly attributes: Readonly<Record<string, string>>
  ) {
    this.hasAttributes = Object.keys(attributes).length > 0
  }

  onStart(span: Span, parentContext: Context): void {
    if (this.hasAttributes) span.setAttributes(this.attributes)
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
