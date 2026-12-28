// DSH 插件入口：服务类默认导出。
// 订阅 session 生命周期事件 + 拦截 llm/stream，把 DSH 运行时观测数据
// 经 coordinator 聚合后由 otel-reporter 上报 AgentArts APM（trace）/AOM（metric）。
// 运行参数从 ~/.dsh/plugins/agentarts-instrumentation-dsh/config.json 读取。
import * as os from "node:os"
import * as path from "node:path"
import {
  CONFIG_PATH,
  describeConfigError,
  detectDshVersion,
  loadConfig,
  resolveOutputDir,
  resolveReportingState,
  validateConfig,
  watchConfig
} from "./config.js"
import {
  initLogger,
  log,
  logDebug,
  logError,
  redactEndpoint,
  setDebugEnabled,
  setLogRetentionDays,
  setRedactedValues
} from "./logger.js"
import { noteObserverError } from "./health.js"
import { DshTraceCoordinator } from "./coordinator.js"
import {
  beginRootSpan,
  initOtel,
  markHostShutdown,
  recordCallMetric,
  reportEvents,
  reportMemoryEvent,
  setAgentName,
  setCaptureContentEnabled,
  setContentCharsLimit,
  shutdownOtel
} from "./otel-reporter.js"
import { installMemoryFetchPatch } from "./memory/fetch-patch.js"
import type { MemoryFetchPatchHandle } from "./memory/fetch-patch.js"
import { PROBE_VERSION } from "./probe-version.generated.js"

// ~standard 校验型 Config：cordis 行的 config 节点（仅 enabled 开关，业务参数在 config.json）
const ConfigSchema = {
  "~standard": {
    version: 1,
    vendor: "agentarts-dsh",
    validate(value: any) {
      if (value === null || value === undefined) return { value: { enabled: true } }
      return { value: { enabled: value.enabled !== false } }
    }
  }
}

/**
 * 同一进程内只允许一个探针实例上报。
 *
 * 配置文件是全局共享的，若两份插件副本（例如热重载时新旧模块重叠、或同一进程加载了两个
 * profile 的插件）同时上报，平台会收到双倍的 span 与指标。当前实例在 globalThis 上登记
 * 自己的「停止函数」；新实例启动时先调用旧实例的停止函数（如果还在），再接管。
 */
const PROBE_STOP_KEY = "__agentartsDshProbeStop__"
type ProbeStopHandle = { version: string; stop: () => void }
const stopRegistry = globalThis as unknown as { [PROBE_STOP_KEY]?: ProbeStopHandle }

export default class DshMetricsPlugin {
  static inject = ["sessions"]
  static Config = ConfigSchema
  coordinator: DshTraceCoordinator | null = null
  /** 本实例持有的上报管线令牌（关闭时只有持有者才能关闭） */
  private pipelineToken: symbol | null = null
  /** 已登记的资源清理函数（配置监听、事件订阅）；初始化中途失败时据此回收 */
  private disposers: (() => void)[] = []
  /** 幂等的卸载函数；takeover 时也会被新实例调用 */
  private unload: (() => void) | null = null

  constructor(ctx: any, cordisConfig: { enabled?: boolean }) {
    const dsh = ctx
    if (cordisConfig.enabled === false) {
      dsh.logger.info("[agentarts-dsh] collection is disabled by cordis config")
      return
    }
    const config = loadConfig()
    if (!config.enabled) {
      dsh.logger.info("[agentarts-dsh] collection is disabled")
      return
    }
    // 未配置任何上报通道时保持完全惰性：不建日志、不建 coordinator、
    // 不订阅会话事件、不拦截 llm/stream，避免给未接入的 profile 增加开销。
    const reporting = resolveReportingState(config)
    if (!reporting.ready) {
      const detail = reporting.missing.length > 0 ? ` (incomplete: ${reporting.missing.join(", ")})` : ""
      dsh.logger.info(
        `[agentarts-dsh] not configured, plugin stays idle${detail}; set APM/AOM settings in ${CONFIG_PATH} or via environment variables`
      )
      return
    }
    // 纵深防御：凭据一旦进入任何日志参数都会被替换为占位符
    setRedactedValues([config.otel?.agentarts_agentops_apm_token, config.otel?.agentarts_agentops_aom_access_code])
    try {
      this.start(dsh, config, reporting.apmEnabled, reporting.aomEnabled)
    } catch (error) {
      // 探针初始化失败绝不能影响宿主：输出可操作的错误，回收已启动的资源，插件保持惰性
      const message = `[agentarts-dsh] plugin initialization failed; collection is disabled for this session: ${
        error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      }`
      dsh.logger.warn(message)
      logError(message)
      try {
        if (this.unload) {
          this.unload()
        } else {
          // 卸载函数尚未建立：逐项回收已登记的资源，再关闭可能已启动的上报管线
          for (const dispose of this.disposers.reverse()) {
            try {
              dispose()
            } catch {
              // 单个清理失败不影响其余清理
            }
          }
          void shutdownOtel(this.pipelineToken ?? undefined)
        }
      } catch (cleanupError) {
        dsh.logger.warn(`[agentarts-dsh] cleanup after a failed initialization also failed: ${String(cleanupError)}`)
      }
    }
  }

  /** 监听宿主关闭信号，返回取消监听的清理函数 */
  private watchHostShutdownSignals(): (() => void)[] {
    const onSignal = () => markHostShutdown()
    const cleanups: (() => void)[] = []
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      try {
        process.once(signal, onSignal)
        cleanups.push(() => process.removeListener(signal, onSignal))
      } catch (error) {
        // 个别运行时不允许监听该信号：忽略，关闭流程仍按普通预算进行
        logError(`[agentarts-dsh] cannot watch ${signal}; the final flush will use the normal shutdown budget:`, error)
      }
    }
    return cleanups
  }

  /** 初始化日志、上报管线、协调器与事件订阅（可能抛错，由构造函数兜底） */
  private start(dsh: any, config: any, apmEnabled: boolean, aomEnabled: boolean) {
    const outputDir = resolveOutputDir(config)
    const logsDir = path.join(outputDir, "logs")
    initLogger(logsDir, config.features?.logRetentionDays ?? 14)
    setDebugEnabled(config.features.debug)
    setCaptureContentEnabled(config.features.captureMessageContent)
    setContentCharsLimit(config.features.maxContentChars)
    setAgentName(config.agent_name)
    log("[agentarts-dsh] plugin starting, version:", PROBE_VERSION)
    log("[agentarts-dsh] config loaded:", {
      outputDir,
      debug: config.features.debug,
      captureMessageContent: config.features.captureMessageContent,
      memory: memoryObservabilityEnabled(config),
      // 资源版本上报值：自动探测的 DSH 版本
      resourceVersion: detectDshVersion(),
      apmEnabled,
      aomEnabled
    })
    // 启动校验：字段拼写/缺失/类型问题集中告警（仅告警，不阻止运行）
    const reportIssues = (target: Record<string, any>) => {
      for (const issue of validateConfig(target)) {
        const message = `[agentarts-dsh] config warning [${issue.field}]: ${issue.message}`
        dsh.logger.warn(message)
        logError(message)
      }
    }
    reportIssues(config)
    // 同进程冲突检测：若已有另一个探针实例在上报，先让它停止，避免双倍上报
    const previous = stopRegistry[PROBE_STOP_KEY]
    if (previous) {
      dsh.logger.warn(
        `[agentarts-dsh] another AgentArts DSH probe instance (version ${previous.version}) is already reporting in this process; stopping it to avoid duplicate reporting`
      )
      logError("[agentarts-dsh] stopped another active AgentArts DSH probe instance in this process before taking over")
      try {
        previous.stop()
      } catch (error) {
        dsh.logger.warn(`[agentarts-dsh] failed to stop the previous probe instance cleanly: ${String(error)}`)
      }
    }
    // 只启用确定可用的通道：声明开启但缺字段的那一路不注册导出器
    const userId = config["user.id"] || os.hostname()
    this.pipelineToken = initOtel(
      {
        ...config.otel,
        agentarts_agentops_otel_agent_apm_enable: apmEnabled,
        agentarts_agentops_otel_agent_aom_enable: aomEnabled,
        metrics: config.metrics
      },
      { userId, healthFilePath: path.join(outputDir, "health.json") }
    )
    log("[agentarts-dsh] OTel initialized", {
      apm: apmEnabled,
      aom: aomEnabled,
      metrics: config.metrics
    })
    const coordinator = new DshTraceCoordinator(config, userId, dsh.logger)
    coordinator.onTurnStart = (startTime, parentContext, subagentName, isSubagent, requestAttributes) => {
      return beginRootSpan(startTime, parentContext, subagentName, isSubagent, requestAttributes)
    }
    coordinator.onTurnComplete = (events, handle) => {
      if (events.length === 0) return undefined
      log("[agentarts-dsh] reporting turn events:", events.length, handle ? "(pre-created root span)" : "")
      return reportEvents(events, handle)
    }
    // 调用类指标：LLM / 工具 / 步骤 / turn 结束时即时累计（AOM 未开启时为空操作）
    coordinator.onMetricEvent = recordCallMetric
    // 观测面自身异常计入健康计数（health.json）
    coordinator.onObserverError = (message) => noteObserverError(new Error(message))
    // 没有活动 turn 的 memory 调用（如 capture 在会话销毁后推送）：独立根 span
    coordinator.onMemoryStandalone = (event) => reportMemoryEvent(event)
    this.coordinator = coordinator
    // 记忆观测：包装 globalThis.fetch，按 URL 模式识别记忆插件发往 AgentArts memory 数据面的调用，
    // 生成 memory.* 子 span 与 MEMORY 指标。补丁只安装一层，features.memory.enabled 经开关热生效
    //（关闭时补丁是纯透传）；卸载时还原原始 fetch。
    let memoryFetch: MemoryFetchPatchHandle | null = null
    const applyMemoryEnabled = (enabled: boolean) => {
      try {
        if (memoryFetch === null) {
          if (!enabled) return
          memoryFetch = installMemoryFetchPatch({
            onStart: (info) => coordinator.beginMemoryCall(info),
            onEnd: (ticket, record) => coordinator.endMemoryCall(ticket, record),
            captureContent: () => coordinator.config.features.captureMessageContent === true,
            // 请求体读不了时说明形态（只在 features.debug 开启时写入日志）
            debug: (message) => logDebug(`[agentarts-dsh] ${message}`)
          })
          log("[agentarts-dsh] memory observability enabled (globalThis.fetch patched for the memory data plane)")
          return
        }
        memoryFetch.setEnabled(enabled)
        log(`[agentarts-dsh] memory observability ${enabled ? "enabled" : "disabled (fetch passes through untouched)"}`)
      } catch (error) {
        // 补丁安装 / 卸载失败只影响记忆观测本身：记录为观测面异常，不影响其他采集
        const message = `[agentarts-dsh] failed to ${enabled ? "enable" : "disable"} memory observability: ${String(error)}`
        dsh.logger.warn(message)
        logError(message)
      }
    }
    this.disposers.push(() => {
      if (memoryFetch === null) return
      try {
        const removed = memoryFetch.restore()
        log(
          removed
            ? "[agentarts-dsh] memory observability disabled (original fetch restored)"
            : "[agentarts-dsh] memory observability disabled (another fetch wrapper sits on top of the probe's patch; the patch now passes requests through untouched)"
        )
      } catch (error) {
        const message = `[agentarts-dsh] failed to restore the original fetch while unloading: ${String(error)}`
        dsh.logger.warn(message)
        logError(message)
      }
    })
    applyMemoryEnabled(memoryObservabilityEnabled(config))
    for (const session of dsh.sessions.list()) coordinator.adoptSession(session)
    // 热重载：轻量字段（features/agent_name）即时生效；otel/metrics/enabled/outputDir/user.id
    // 变更只提示重启（OTel 管线与 userId 在构造期绑定，不支持热切换）。
    const stopConfigWatch = watchConfig(
      CONFIG_PATH,
      (next) => {
        // 回调运行在定时器里：任何异常都不能变成未捕获异常拖垮宿主进程
        try {
          const restartReasons: string[] = []
          if (JSON.stringify(config.otel ?? null) !== JSON.stringify(next.otel ?? null)) {
            restartReasons.push("otel (reporting settings)")
          }
          if (JSON.stringify(config.metrics ?? null) !== JSON.stringify(next.metrics ?? null)) {
            restartReasons.push("metrics (metric export settings)")
          }
          if (config.enabled !== next.enabled) restartReasons.push("enabled")
          if (config.outputDir !== next.outputDir) restartReasons.push("outputDir")
          if (config["user.id"] !== next["user.id"]) restartReasons.push("user.id")
          // 原地更新共享 config 对象（coordinator 持有同一引用，features 开关即时生效）
          config.features.debug = next.features.debug
          config.features.captureMessageContent = next.features.captureMessageContent
          config.features.linkSubagentTrace = next.features.linkSubagentTrace
          config.features.logRetentionDays = next.features.logRetentionDays
          config.features.maxContentChars = next.features.maxContentChars
          const memoryEnabled = memoryObservabilityEnabled(next)
          config.features.memory = { enabled: memoryEnabled }
          config.agent_name = next.agent_name
          setDebugEnabled(next.features.debug)
          setCaptureContentEnabled(next.features.captureMessageContent)
          setContentCharsLimit(next.features.maxContentChars)
          setAgentName(next.agent_name)
          setLogRetentionDays(next.features.logRetentionDays)
          reportIssues(next)
          applyMemoryEnabled(memoryEnabled)
          log("[agentarts-dsh] config reloaded (hot-applied: features, agent_name, memory.enabled)")
          dsh.logger.info("[agentarts-dsh] config reloaded; features (incl. memory.enabled) and agent_name applied without restart")
          if (restartReasons.length > 0) {
            const message = `[agentarts-dsh] config change requires a DSH restart to take effect: ${restartReasons.join(", ")}`
            dsh.logger.warn(message)
            logError(message)
          }
        } catch (error) {
          const message = `[agentarts-dsh] failed to apply the reloaded config; keeping current settings: ${String(error)}`
          dsh.logger.warn(message)
          logError(message)
        }
      },
      (error) => {
        // 只输出错误类别与位置：解析错误信息可能回显配置原文（含凭据片段）
        const message = `[agentarts-dsh] config.json changed but failed to parse; keeping current config: ${describeConfigError(error)}`
        dsh.logger.warn(message)
        logError(message)
      },
      (error) => {
        // 监听器出错后不再跟踪配置变更：明确提示热重载已失效，而不是静默
        const message = `[agentarts-dsh] config file watcher stopped after an error; config changes will not be hot-applied until DSH restarts: ${String(error)}`
        dsh.logger.warn(message)
        logError(message)
      }
    )
    const disposers = this.disposers
    disposers.push(
      stopConfigWatch,
      // DSH 宿主在收到 SIGINT / SIGTERM 后只给插件树 5 秒时间卸载，随后强制退出进程：
      // 收到信号时通知上报层缩短最终导出预算。这里只做标记，不改变进程的信号处理（退出仍由 DSH 负责）。
      ...this.watchHostShutdownSignals(),
      dsh.on("session/created", (session: any) => {
        try {
          this.coordinator!.adoptSession(session)
        } catch (error) {
          dsh.logger.warn(`[agentarts-dsh] failed to adopt session ${String(session.id)}: ${String(error)}`)
        }
      }),
      dsh.on("session/event", (session: any, event: any) => this.coordinator!.onSessionEvent(session, event)),
      dsh.on("session/disposed", (session: any) => {
        try {
          this.coordinator!.disposeSession(session)
        } catch (error) {
          dsh.logger.warn(`[agentarts-dsh] failed to dispose session ${String(session.id)}: ${String(error)}`)
        }
      }),
      dsh.on("llm/stream", (options: any, next: () => AsyncIterable<any>) => this.coordinator!.interceptLlm(options, next))
    )
    /** 卸载：解除监听、收尾进行中的 span、flush 并关闭上报管线；可安全重复调用 */
    let unloaded = false
    /** 本实例在同进程登记表中的句柄：卸载时按句柄身份清除登记（不能用函数相等比较） */
    let handle: ProbeStopHandle
    const unload = async () => {
      if (unloaded) return
      unloaded = true
      for (const dispose of disposers.reverse()) {
        // 单个清理失败不能跳过其余订阅的取消与后面的最终导出
        try {
          dispose()
        } catch (error) {
          dsh.logger.warn(`[agentarts-dsh] failed to release a listener during unload: ${String(error)}`)
        }
      }
      if (stopRegistry[PROBE_STOP_KEY] === handle) delete stopRegistry[PROBE_STOP_KEY]
      try {
        this.coordinator?.closeAll()
      } catch (error) {
        dsh.logger.warn(`[agentarts-dsh] failed to close live spans: ${String(error)}`)
      }
      await shutdownOtel(this.pipelineToken ?? undefined)
      log("[agentarts-dsh] plugin unloaded")
    }
    this.unload = () => {
      void unload()
    }
    handle = { version: PROBE_VERSION, stop: this.unload }
    stopRegistry[PROBE_STOP_KEY] = handle
    dsh.effect(
      () => unload,
      "agentarts-dsh: detach listeners and shutdown OTLP"
    )
    const traceEndpoint = config.otel?.agentarts_agentops_apm_exporter_endpoint ?? "(not configured)"
    const metricEndpoint = config.otel?.agentarts_agentops_aom_exporter_endpoint ?? "(not configured)"
    dsh.logger.info(
      `[agentarts-dsh] loaded; traces=${redactEndpoint(traceEndpoint)}; metrics=${redactEndpoint(metricEndpoint)}; content=${
        config.features.captureMessageContent ? "enabled" : "disabled"
      }; memory=${memoryObservabilityEnabled(config) ? "enabled" : "disabled"}`
    )
    log("[agentarts-dsh] plugin loaded successfully")
  }
}

/** 记忆观测是否开启（features.memory.enabled，缺省开启；只有显式 false 才关闭） */
function memoryObservabilityEnabled(config: { features?: { memory?: { enabled?: unknown } } }): boolean {
  return config.features?.memory?.enabled !== false
}
