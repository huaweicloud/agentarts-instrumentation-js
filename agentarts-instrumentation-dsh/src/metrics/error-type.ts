// error_type 分类：把 DSH 的失败码（LLM_FAILURE_CODES、HTTP_<status>、ToolErrorInfo.code 等）
// 映射到规范定义的 9 类受控枚举。
import type { ErrorType, SpanKind } from "./types.js"

/**
 * 不计入错误的失败码。
 *
 * 用户取消（AbortSignal 触发）不是调用失败：调用仍然计数并计入耗时，
 * 但不进入 genai_call_errors_count，避免错误率告警因用户主动取消而误报。
 * ABORTED_BEFORE_DISPATCH 是 DSH 在请求发往模型之前就被取消时的失败码，同样属于用户取消。
 */
export const NON_ERROR_CODES: ReadonlySet<string> = new Set([
  "ABORTED",
  "ABORT_ERR",
  "ABORTERROR",
  "ABORTED_BEFORE_DISPATCH"
])

/**
 * 协调器在 harness 生命周期中断时合成的失败码：会话被替代、步骤被新步骤顶替、插件卸载。
 *
 * 这类失败描述的是「调用被 harness 强制结束」而不是调用自身出错，因此不区分调用类型，
 * 一律归 internal_error。否则被强制结束的工具调用会被记成 tool_error，
 * 并经由步骤 / AGENT 级的「首个失败子调用」传导，让工具错误率被这类中断抬高。
 */
export const HARNESS_INTERRUPT_CODES: ReadonlySet<string> = new Set(["INTERRUPTED", "PLUGIN_UNLOADED"])

/**
 * 精确失败码 → error_type。
 *
 * 键集合覆盖 DSH `@deepseek-ai/dsh-llm` 的全部 LLM_FAILURE_CODES，
 * 外加 coordinator 在 harness 生命周期中断时合成的 INTERRUPTED / PLUGIN_UNLOADED。
 * 未列出的码一律归 unknown（见 classifyErrorType）。
 */
export const ERROR_CODE_MAPPING: Readonly<Record<string, ErrorType>> = Object.freeze({
  // ── timeout：请求超时 ──
  TIMEOUT: "timeout",

  // ── rate_limit：限流与配额耗尽（配额耗尽同样表现为请求被拒，建议与限流同归一类） ──
  RATE_LIMIT: "rate_limit",
  QUOTA: "rate_limit",
  ACCOUNT_QUOTA: "rate_limit",

  // ── content_blocked：内容被拒 ──
  CONTENT_REFUSED: "content_blocked",

  // ── invalid_request：请求、模型参数或凭据问题（修正请求/配置后可恢复） ──
  INVALID_REQUEST: "invalid_request",
  INVALID_MODEL_CONTEXT: "invalid_request",
  INVALID_MODEL_INFO: "invalid_request",
  INVALID_MODEL_MAX_TOKENS: "invalid_request",
  INVALID_MODEL_REASONING: "invalid_request",
  INVALID_PREPARED_CALL: "invalid_request",
  CONTEXT_WINDOW_EXCEEDED: "invalid_request",
  UNSUPPORTED_OPTION: "invalid_request",
  UNSUPPORTED_REASONING_EFFORT: "invalid_request",
  UNSUPPORTED_CONTENT: "invalid_request",
  MODEL_UNSUPPORTED: "invalid_request",
  UNKNOWN_MODEL: "invalid_request",
  IMAGE_OFFLOAD_REQUIRED: "invalid_request",
  AUTH: "invalid_request",
  INVALID_CREDENTIAL: "invalid_request",
  MISSING_CREDENTIAL: "invalid_request",
  ACCOUNT_SIGN_IN_REQUIRED: "invalid_request",
  ACCOUNT_TOKEN_INVALID: "invalid_request",
  NO_CREDENTIAL_STORE: "invalid_request",

  // ── model_error：模型服务端或响应异常 ──
  SERVER: "model_error",
  EMPTY_RESPONSE: "model_error",
  MALFORMED_RESPONSE: "model_error",
  INVALID_RESPONSE: "model_error",
  INVALID_TOOL_ARGUMENTS: "model_error",
  STREAM_CLOSED: "model_error",
  MODEL_SWITCH_COMPACTION_FAILED: "model_error",
  FILES_API: "model_error",

  // ── internal_error：探针 / harness 自身的配置、注册与传输问题 ──
  NO_ADAPTER: "internal_error",
  NO_DISCOVERY: "internal_error",
  DISCOVERY_FAILED: "internal_error",
  DISCOVERY_UNSUPPORTED: "internal_error",
  INVALID_DISCOVERY: "internal_error",
  DUPLICATE_DISCOVERY: "internal_error",
  DUPLICATE_ADAPTER: "internal_error",
  DUPLICATE_DIRECTORY: "internal_error",
  INVALID_ADAPTER: "internal_error",
  INVALID_DIRECTORY: "internal_error",
  INVALID_CATALOG: "internal_error",
  INVALID_CONFIG: "internal_error",
  INVALID_REPLAY_STATE: "internal_error",
  REGISTRATION_DISPOSED: "internal_error",
  PI_AI_ERROR: "internal_error",
  TRANSPORT: "internal_error",
  UNKNOWN: "internal_error",
  REQUEST_EXTENSION: "internal_error",
  REQUEST_HEADERS: "internal_error",
  UNSTORABLE_PROVIDER_ID: "internal_error",
  CLIENT_UPGRADE_REQUIRED: "internal_error",
  // coordinator 合成：会话被替代 / 插件卸载导致进行中的调用被强制结束
  INTERRUPTED: "internal_error",
  PLUGIN_UNLOADED: "internal_error"
})

/** HTTP 状态码兜底分类：未归类的 provider HTTP 状态 */
function httpStatusErrorType(status: number): ErrorType {
  if (status === 408 || status === 504) return "timeout"
  if (status === 429) return "rate_limit"
  if (status >= 400 && status < 500) return "invalid_request"
  if (status >= 500 && status < 600) return "model_error"
  return "unknown"
}

/**
 * 把 DSH 失败码映射为 error_type。
 *
 * @param spanKind 调用类型：TOOL 的失败归 tool_error，MEMORY 归 memory_error
 *                   （被 harness 强制结束的调用除外，见 HARNESS_INTERRUPT_CODES）
 * @param code     DSH 失败码（HarnessError.code / LlmFailure.code / ToolErrorInfo.code）
 * @returns 分类结果；用户取消返回 undefined（不计入错误）
 */
export function classifyErrorType(spanKind: SpanKind, code: unknown): ErrorType | undefined {
  const normalized = typeof code === "string" ? code.trim().toUpperCase() : ""
  if (NON_ERROR_CODES.has(normalized)) return undefined
  // 先于调用类型短路：被强制结束的工具调用不是工具自身失败，与同场景的 LLM 保持一致
  if (HARNESS_INTERRUPT_CODES.has(normalized)) return "internal_error"
  if (spanKind === "TOOL") return "tool_error"
  if (spanKind === "MEMORY") return "memory_error"
  // 失败但没有给出码：按兜底分类
  if (normalized === "") return "unknown"
  const http = normalized.match(/^HTTP_(\d{3})$/)
  if (http) return httpStatusErrorType(Number(http[1]))
  return ERROR_CODE_MAPPING[normalized] ?? "unknown"
}
