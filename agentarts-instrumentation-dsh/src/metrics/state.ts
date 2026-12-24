// 状态类指标采样：CPU / 内存使用率（当前值，不做窗口求和）。
//
// 指标定义第 5 节保留的状态类指标只有这两项：会话数、实例数、网络收发字节数与
// 知识库剩余容量已从规范移除，探针不上报（agent_active_sessions、agent_instances、
// agent_network_io_bytes_interval、knowledge_base_remaining_capacity_bytes）。
//
// 口径可配置（metrics.stateScope）：
// - system（默认）：整机 CPU / 内存使用率。
// - process：DSH 进程自身。CPU 为进程占用的 CPU 时间占整机全部核心的比例，
//   内存为进程 RSS 占整机总内存的比例。
import * as os from "node:os"

export const STATE_SCOPES = ["process", "system"] as const
export type StateScope = (typeof STATE_SCOPES)[number]

export interface StateSample {
  /** CPU 使用率，0～1 */
  cpuRatio: number | null
  /** 内存使用率，0～1 */
  memoryRatio: number | null
}

function clampRatio(value: number): number | null {
  if (!Number.isFinite(value)) return null
  return Math.min(1, Math.max(0, value))
}

interface PreviousSample {
  timeMs: number
  processCpuUs: number
  systemBusyMs: number
  systemTotalMs: number
}

export class StateMetricsSampler {
  private previous: PreviousSample | null = null

  /** 本进程的实例标识：用于区分同一用户同时运行的多个 DSH 进程（如 desktop 与 web） */
  readonly instanceId: string

  constructor(readonly scope: StateScope = "system", private readonly startedAtMs = Date.now()) {
    this.instanceId = `dsh-${process.pid}-${startedAtMs}`
  }

  /** 采样一次；两次采样之间取差分，首次采样回退为「自进程启动 / 自开机以来的平均值」 */
  sample(): StateSample {
    const now = Date.now()
    const cores = Math.max(1, os.cpus().length || 1)
    const usage = process.cpuUsage()
    const processCpuUs = usage.user + usage.system
    let systemBusyMs = 0
    let systemTotalMs = 0
    if (this.scope === "system") {
      for (const cpu of os.cpus()) {
        const t = cpu.times
        systemBusyMs += t.user + t.nice + t.sys + t.irq
        systemTotalMs += t.user + t.nice + t.sys + t.idle + t.irq
      }
    }
    const previous = this.previous
    this.previous = { timeMs: now, processCpuUs, systemBusyMs, systemTotalMs }

    let cpuRatio: number | null
    if (this.scope === "system") {
      cpuRatio =
        previous && now > previous.timeMs && systemTotalMs > previous.systemTotalMs
          ? (systemBusyMs - previous.systemBusyMs) / (systemTotalMs - previous.systemTotalMs)
          : systemTotalMs > 0
            ? systemBusyMs / systemTotalMs
            : null
    } else {
      // 进程 CPU 时间占「经过的墙钟时间 × 全部核心」的比例，因此取值范围是 0～1
      const elapsedMs =
        previous && now > previous.timeMs ? now - previous.timeMs : Math.max(1, process.uptime() * 1000)
      const usedUs = previous ? processCpuUs - previous.processCpuUs : processCpuUs
      cpuRatio = usedUs / (elapsedMs * 1000 * cores)
    }

    const totalBytes = os.totalmem()
    let memoryRatio: number | null
    if (this.scope === "system") {
      memoryRatio = totalBytes > 0 ? (totalBytes - os.freemem()) / totalBytes : null
    } else {
      memoryRatio = totalBytes > 0 ? process.memoryUsage().rss / totalBytes : null
    }
    return { cpuRatio: clampRatio(cpuRatio), memoryRatio: clampRatio(memoryRatio) }
  }
}
