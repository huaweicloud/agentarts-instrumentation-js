// 文件日志：输出到 <outputDir>/logs/plugin-YYYY-MM-DD.log（按日切分），
// 支持按天保留（retentionDays：删除更早的日志文件；0 关闭清理）。
import * as fs from "node:fs"
import * as path from "node:path"

let logsDir: string | null = null
let currentLogDate: string | null = null
let logFilePath: string | null = null
let debugEnabled = false
let logRetentionDays = 0

function localDate() {
  const now = new Date()
  const mo = String(now.getMonth() + 1).padStart(2, "0")
  const d = String(now.getDate()).padStart(2, "0")
  return `${now.getFullYear()}-${mo}-${d}`
}

function refreshLogFile() {
  if (!logsDir) return
  const date = localDate()
  if (date !== currentLogDate) {
    currentLogDate = date
    logFilePath = path.join(logsDir, `plugin-${date}.log`)
    cleanupOldLogs()
  }
}

export function initLogger(dir: string, retentionDays = 0) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    logsDir = dir
    logRetentionDays = retentionDays
    // 重新初始化（例如同一天内切换日志目录）时必须重算日志文件路径
    currentLogDate = null
    refreshLogFile()
  } catch {
    // 忽略：日志目录创建失败时静默降级（仅 logger.warn 到 dsh 主日志）
  }
}

export function setDebugEnabled(enabled: boolean) {
  debugEnabled = enabled
}

export function setLogRetentionDays(days: number) {
  logRetentionDays = days
}

export function isDebugEnabled() {
  return debugEnabled
}

/** 删除超过保留天数的按日日志文件（plugin-YYYY-MM-DD.log）；失败静默 */
function cleanupOldLogs() {
  if (!logsDir || logRetentionDays <= 0) return
  try {
    const cutoff = Date.now() - logRetentionDays * 86_400_000
    const files = fs.readdirSync(logsDir)
    for (const file of files) {
      const m = file.match(/^plugin-(\d{4})-(\d{2})-(\d{2})\.log$/)
      if (!m) continue
      const fileDate = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime()
      if (Number.isFinite(fileDate) && fileDate < cutoff) {
        fs.promises.rm(path.join(logsDir, file), { force: true }).catch(() => {})
      }
    }
  } catch {
    // 清理失败不影响日志写入
  }
}

function localTimestamp() {
  const now = new Date()
  const y = now.getFullYear()
  const mo = String(now.getMonth() + 1).padStart(2, "0")
  const d = String(now.getDate()).padStart(2, "0")
  const h = String(now.getHours()).padStart(2, "0")
  const mi = String(now.getMinutes()).padStart(2, "0")
  const s = String(now.getSeconds()).padStart(2, "0")
  const ms = String(now.getMilliseconds()).padStart(3, "0")
  return `${y}-${mo}-${d} ${h}:${mi}:${s}.${ms}`
}

// ── 凭据脱敏 ──────────────────────────────────────────────────────────────
// 注册过的敏感值（APM token、AOM 接入码等）在任何日志参数中被替换为占位符。
// 当前没有任何日志会主动打印凭据，这里作为纵深防御：将来新增日志时也不会把凭据写进文件。
let redactedValues: string[] = []

/** 敏感值的占位符 */
export const REDACTED_PLACEHOLDER = "***"
/** 短于该长度的值不参与脱敏，避免过短的测试值把日志刷成占位符 */
const MIN_REDACTED_LENGTH = 4

/** 注册需要脱敏的敏感值（重复调用以最后一次为准）；过短或非字符串的值忽略 */
export function setRedactedValues(values: readonly (string | null | undefined)[]) {
  redactedValues = values.filter((value): value is string => typeof value === "string" && value.length >= MIN_REDACTED_LENGTH)
}

/** 把文本中出现过的已注册敏感值全部替换为占位符 */
export function redactText(text: string): string {
  let output = text
  for (const value of redactedValues) output = output.split(value).join(REDACTED_PLACEHOLDER)
  return output
}

/**
 * 端点脱敏：去掉 URL 中的 userinfo（`https://user:pass@host` → `https://***@host`）。
 * 上报地址允许各种写法（含不带协议头的 `user:pass@host:443`），使用者可能把账号写进地址；
 * 启动摘要与导出日志只应出现主机部分。
 */
export function redactEndpoint(endpoint: unknown): string {
  // 协议头可选；userinfo 部分不含 / @ 和空白，因此不会越过主机去匹配路径或查询串里的 @
  return String(endpoint ?? "").replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/@\s]*@/i, `$1${REDACTED_PLACEHOLDER}@`)
}

function formatArg(a: unknown) {
  if (a instanceof Error) return redactText(a.stack || a.message)
  if (typeof a === "object") {
    return redactText(JSON.stringify(a).replace(/\\{2,}/g, "\\"))
  }
  return redactText(String(a))
}

function appendLog(line: string) {
  if (!logsDir) return
  refreshLogFile()
  if (!logFilePath) return
  fs.promises.appendFile(logFilePath, line).catch(() => {})
}

export function log(...args: unknown[]) {
  if (!logsDir) return
  const message = args.map(formatArg).join(" ")
  appendLog(`[${localTimestamp()}] ${message}\n`)
}

export function logError(...args: unknown[]) {
  if (!logsDir) return
  const message = args.map(formatArg).join(" ")
  appendLog(`[${localTimestamp()}] [ERROR] ${message}\n`)
}

export function logDebug(...args: unknown[]) {
  if (!logsDir || !debugEnabled) return
  const message = args.map(formatArg).join(" ")
  appendLog(`[${localTimestamp()}] [DEBUG] ${message}\n`)
}

// ── 告警限频 ──────────────────────────────────────────────────────────────
// 同一类告警在窗口内只输出第一条，其余累计计数；窗口结束后的第一条附带
// 「此前已抑制 N 条」。避免持续性故障（如某个会话的每个事件都处理失败）逐条刷屏。
export const LOG_RATE_WINDOW_MS = 60_000

interface RateBucket {
  windowStart: number
  suppressed: number
}

const rateBuckets = new Map<string, RateBucket>()
let totalSuppressed = 0

/**
 * 申请一个日志输出名额（纯决策，不做输出）。
 *
 * 同一 key 在 LOG_RATE_WINDOW_MS 内首次申请被允许；之后的申请被抑制并累计，
 * 直到窗口结束。再次被允许时返回此前累计的抑制数，供调用方附加到日志里。
 */
export function takeLogSlot(key: string, now: number = Date.now()): { allowed: boolean; suppressedSinceLast: number } {
  const bucket = rateBuckets.get(key)
  if (bucket === undefined || now - bucket.windowStart >= LOG_RATE_WINDOW_MS) {
    const suppressedSinceLast = bucket?.suppressed ?? 0
    rateBuckets.set(key, { windowStart: now, suppressed: 0 })
    return { allowed: true, suppressedSinceLast }
  }
  bucket.suppressed += 1
  totalSuppressed += 1
  return { allowed: false, suppressedSinceLast: 0 }
}

/** 限频的错误日志：同一 key 每个窗口最多一条 */
export function logErrorLimited(key: string, ...args: unknown[]) {
  const { allowed, suppressedSinceLast } = takeLogSlot(key)
  if (!allowed) return
  if (suppressedSinceLast > 0) {
    logError(...args, `(suppressed ${suppressedSinceLast} similar message(s) in the last ${LOG_RATE_WINDOW_MS / 1000}s)`)
    return
  }
  logError(...args)
}

/** 因限频而未写出的日志条数（进程启动以来累计） */
export function suppressedLogCount(): number {
  return totalSuppressed
}

/** 清空限频状态（测试与插件重新加载时使用） */
export function resetRateLimits() {
  rateBuckets.clear()
  totalSuppressed = 0
}
