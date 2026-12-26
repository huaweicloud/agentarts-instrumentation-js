// span 内容属性的长度上限。
//
// 内容采集开启时，每次 LLM 调用的 span 会携带完整的输入上下文（gen_ai.input.messages）、
// 工具定义，工具 span 会携带参数与结果原文。编码智能体的上下文动辄几十万字符，一次文件读取的
// 工具结果也可能有几 MB：单个 span 超过服务端接收上限（约 4MB）时整批被拒、数据丢失，
// 而且每个 span 都完整持有这些字符串，内存随之膨胀。
//
// 这里按「每个内容属性内的长字符串共享一个字符预算」做截断：
// - 短字符串（角色名、内容块类型、ID 等结构字段，不超过 PROTECTED_MAX_CHARS）原样保留、不占预算，
//   保证截断后仍是结构完整的 JSON；
// - 其余字符串按「从新到旧」分配预算：最新的内容（最近的消息、最近的工具结果）优先保留，
//   预算用完后再轮到较早的内容；
// - 预算不足的字符串被截断（末尾带标记与剩余字符数）或整体省略（替换为占位文本）。
// maxChars <= 0 表示不限制。

/** 每个内容属性的默认预算（字符数） */
export const DEFAULT_MAX_CONTENT_CHARS = 200_000
/** 不超过该长度的字符串视为结构字段，原样保留 */
export const PROTECTED_MAX_CHARS = 200
/** 剩余预算低于该值时整体省略，而不是只留下开头几个字符 */
const MIN_KEEP_CHARS = 1_000
/** 截断标记，后跟被截掉的字符数 */
export const TRUNCATED_MARKER = "…[truncated by agentarts-dsh:"
/** 预算耗尽后的占位文本 */
export const OMITTED_TEXT = "[omitted by agentarts-dsh: content budget exhausted]"

export interface ContentLimitResult<T> {
  /** 截断后的值（新对象，入参不被修改） */
  value: T
  /** 被截断的字符串个数 */
  truncated: number
  /** 被整体省略的字符串个数 */
  omitted: number
}

interface StringSlot {
  holder: Record<string, unknown> | unknown[]
  key: string | number
  text: string
}

/** 深拷贝并登记所有需要参与预算分配的长字符串（按文档顺序：旧 → 新） */
function cloneAndCollect(value: unknown, slots: StringSlot[]): unknown {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length)
    for (let i = 0; i < value.length; i++) {
      const entry = value[i]
      if (typeof entry === "string") {
        out[i] = entry
        if (entry.length > PROTECTED_MAX_CHARS) slots.push({ holder: out, key: i, text: entry })
      } else {
        out[i] = cloneAndCollect(entry, slots)
      }
    }
    return out
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === "string") {
        out[key] = entry
        if (entry.length > PROTECTED_MAX_CHARS) slots.push({ holder: out, key, text: entry })
      } else {
        out[key] = cloneAndCollect(entry, slots)
      }
    }
    return out
  }
  return value
}

function truncateText(text: string, keep: number): string {
  return `${text.slice(0, keep)}${TRUNCATED_MARKER} ${text.length - keep} more characters]`
}

/**
 * 按字符预算限制一个内容属性的值。
 *
 * 字符串直接截断；数组 / 对象深拷贝后在副本上截断或省略其中的长字符串，入参不被修改。
 * 结果仍可被 JSON.stringify（结构完整）。
 */
export function limitContent<T>(value: T, maxChars: number): ContentLimitResult<T> {
  if (maxChars <= 0) return { value, truncated: 0, omitted: 0 }
  if (typeof value === "string") {
    if (value.length <= maxChars) return { value, truncated: 0, omitted: 0 }
    return { value: truncateText(value, maxChars) as unknown as T, truncated: 1, omitted: 0 }
  }
  if (value === null || typeof value !== "object") return { value, truncated: 0, omitted: 0 }
  const slots: StringSlot[] = []
  const cloned = cloneAndCollect(value, slots)
  let budget = maxChars
  let truncated = 0
  let omitted = 0
  // 从最新的内容开始分配预算
  for (let i = slots.length - 1; i >= 0; i--) {
    const slot = slots[i]
    if (slot.text.length <= budget) {
      budget -= slot.text.length
      continue
    }
    if (budget >= MIN_KEEP_CHARS) {
      slot.holder[slot.key] = truncateText(slot.text, budget)
      truncated += 1
    } else {
      slot.holder[slot.key] = OMITTED_TEXT
      omitted += 1
    }
    budget = 0
  }
  return { value: cloned as T, truncated, omitted }
}
