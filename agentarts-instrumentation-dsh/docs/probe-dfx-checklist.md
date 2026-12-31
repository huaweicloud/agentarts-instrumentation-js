# DSH 探针 DFX Checklist

> 参考通用的[框架探针 DFX 必做 Checklist 与设计参考](https://github.com/huaweicloud/agentarts-instrumentation-python/blob/jiuwen-metrics/openjiuwen/docs/probe-dfx-checklist.md)，
> 按 DSH 插件的形态逐项落地与评估。评估对象是 `agentarts-instrumentation-dsh`（分支 `feat/dsh-genai-metrics`）。
>
> 术语：DFX = Design for X，涵盖可靠性、可观测性、安全、性能、兼容性、可测试性、可维护性、可运维性。
> 优先级：**P0** 必做项，缺失时不应发布；**P1** 推荐的工程化增强项；**P2** 可选项。

状态图例：✅ 已满足　⚠️ 部分满足（已注明缺口）　❌ 未满足　➖ 不适用于本探针形态

## 0. 探针形态与评估口径

DSH 探针不是 import hook / javaagent 式的自动插桩，而是运行在 DSH 宿主进程内的 cordis 插件：
订阅宿主事件（`session/created|event|disposed`、`llm/stream`）得到会话、turn、step、LLM 与工具调用的生命周期，
在内存中聚合成 span 与周期增量指标，经 OTLP gRPC 直连 AgentArts APM / AOM。因此：

- 「注入」相关条目按**插件加载与事件订阅**的语义评估，不存在 patch 宿主模块、改写 loader 的步骤；
- 「业务线程」指 DSH 的事件回调线程：探针在回调里只做内存级工作，网络导出全部发生在 SDK 的后台定时器上；
- DSH 宿主本身没有 OTLP 导出能力，探针使用私有的 `TracerProvider` / `MeterProvider`，不注册全局 provider。

## 1. 核心设计原则（DSH 落地）

1. **观测面不侵入业务面**：事件回调里只做事件记录、内存聚合与 span 对象创建；导出、重试、序列化都在
   `BatchSpanProcessor` 与指标 reader 的后台定时器上进行；文件日志是异步追加，没有同步网络 I/O，也没有锁。
2. **失败必须降级且有界**：导出队列 2048 条、单批 64 条 / 3 MiB、指标单批 5000 个数据点、重试 3 次、
   退避 2s / 8s、普通卸载等待 35s、宿主关闭时 3s、单窗口序列 2000 条、Label 取值 128 字节、
   每个内容属性 20 万字符、待补发的失败导出 50 个——每一项都有硬上限和计数。
3. **配置与语义尽早校验**：启动时 `validateConfig` 汇总告警（拼错键给建议、必填项缺失、取值越界、凭据含控制字符）；
   声明开启但缺必填项的通道不注册导出器，并在 DSH 主日志说明缺什么；非法数值回退默认值而不是带病运行。
4. **自观测是一等公民**：`health.ts` 维护两条通道的入队 / 导出 / 失败 / 重试 / 丢弃 / 队列深度与最近一次成功、失败时间及原因，
   经 `health.json`、每次指标导出的摘要行、关闭时的摘要行暴露，回答「开没开、发了多少、丢了多少、为什么」。
5. **凭据最小暴露**：凭据只进入 gRPC metadata；登记为敏感值后任何日志参数都会被替换为 `***`；
   端点 userinfo 在日志里脱敏；告警信息不回显凭据；内容采集有总开关且支持热关闭。
6. **可回归、可回滚**：`dsh plugin add / remove` 即安装 / 卸载；插件卸载（含热重载）时解除监听、flush 并关闭管线；
   225 个单元测试覆盖配置、导出、聚合、协调器与各项 DFX 保护，另有本地 OTLP 接收端的端到端冒烟（`npm run e2e`）。

## 2. 参考架构（DSH 版：数据面 / 控制面）

```text
DSH 宿主进程
├─ 插件入口 plugin.ts（cordis 插件，按需加载）
│    ├─ 无可用配置 → 完全惰性（不建日志、不订阅事件、不拦截 llm/stream）
│    ├─ 配置加载 config.ts：JSONC + 同名环境变量 + ${VAR} 占位符 + 布尔归一化，启动校验告警
│    ├─ 同进程冲突检测：已有探针实例在上报 → 先让它停止，再接管（避免双倍上报）
│    └─ 初始化失败 → 回收已启动资源、保持惰性，DSH 主日志给出原因
├─ 数据面（宿主事件回调）
│    ├─ coordinator.ts：session / turn / step / LLM / tool 生命周期 → EventRecord；映射失败回退（不丢事件）
│    ├─ otel/spans.ts：EventRecord → invoke_agent / react step / chat / execute_tool span（上报层入口 otel-reporter.ts）
│    │    └─ content-limit.ts：内容属性按字符预算截断（保留最新内容，结构字段不动，结果仍是合法 JSON）
│    └─ metrics/aggregator.ts：调用结束时即时累计（周期增量，双缓冲窗口，基数 / 序列 / 字节上限）
├─ 导出面（SDK 后台定时器）
│    ├─ TracePipeline：BatchSpanProcessor（队列 2048）→ 按 64 条 / 3 MiB 分批 → 有界重试 → 失败批次内存缓冲补报 → 丢弃可观测
│    └─ MetricsPipeline：PeriodicExportingMetricReader → GenaiMetricProducer → 按数据点分批 → 有界重试
│                                                             └─ 失败的数据块保留原始时间范围，逐块单独补发；后端永久拒绝的直接丢弃并计数
└─ 控制面 / 观测面
     ├─ health.ts：通道计数 + observer 异常 + 指标管道计数 → health.json / 日志摘要 / getHealth()
     ├─ logger.ts：按日切分日志、按天保留、凭据脱敏、告警限频
     └─ ShutdownCoordinator：解除监听 → 收尾进行中的 span → 两通道并行最终导出
          （普通卸载 35s；DSH 收到 SIGINT / SIGTERM 后只给插件树 5 秒，此时改为 3s 并缩短重试）
```

## 3. DFX Checklist（逐项结论）

### A. 注入与宿主兼容性

| 项 | 优先级 | 状态 | 说明与证据 |
|---|---|---|---|
| 延迟注入 | P0 | ✅ | cordis 按需加载插件；无可用配置时在创建日志、协调器与事件订阅之前直接返回，对未接入的 profile 零开销（`src/plugin.ts` 构造函数、`resolveReportingState`） |
| 幂等 | P0 | ✅ | 同一模块内重复 `initOtel` 会先分离并关闭旧管线再重建，归属令牌保证旧实例的卸载不会关掉新管线；`shutdownOtel`、卸载函数、`adoptSession` 均幂等；`turn.ended` 防止重复上报；context manager 以 globalThis 标记防止重复注册（`src/otel-reporter.ts` `initOtel`、`src/otel/shutdown.ts` `shutdownOtel`、`src/otel/trace.ts` `ensureContextManager`） |
| 冲突检测 | P0 | ✅ | DSH 宿主无原生 OTLP 导出；探针只用私有 provider，不会与宿主或第三方 OTel 叠加；同一进程出现第二个探针实例时，新实例先调用旧实例登记的停止函数再接管（`src/plugin.ts` `PROBE_STOP_KEY`） |
| 多进程 / 沙箱传播 | P0 | ✅ / ➖ | LLM 调用全部经过宿主 `llm/stream`，工具子进程不产生 LLM 调用，无需重新布防；子 agent 会话在同一进程内经 `parentSession` 识别；配置可完全由同名环境变量提供，不依赖父进程内存（`src/config.ts` `applyDirectEnvOverrides`） |
| 失败不影响宿主 | P0 | ✅ | 构造函数整体兜底：初始化异常时回收已登记的监听与管线、插件保持惰性并输出原因；每个事件回调、LLM chunk、span 构建、指标记录各自捕获异常；LLM 流自身的错误原样抛回宿主，不吞错（`src/plugin.ts`、`src/coordinator.ts` `onSessionEvent`） |
| 兼容性矩阵 | P0 | ⚠️ | `engines.dsh >= 0.2.1-rc.2`、`engines.node >= 24.9.0` 已声明，接入指导列出支持的操作系统；但仓库 CI 仍是占位脚本，没有按 DSH / Node 版本做矩阵验证 |
| 热重载 / 诊断命令 | P1 | ✅ | `features.*` 与 `agent_name` 热生效，其余变更提示重启；配置脚本有 `status` 子命令（不打印凭据）；`health.json` 可随时查看探针状态 |

### B. 业务无侵扰 / 故障隔离

| 项 | 优先级 | 状态 | 说明与证据 |
|---|---|---|---|
| 业务路径零网络 | P0 | ✅ | 事件回调只做内存聚合；导出发生在 SDK 定时器上；日志为异步追加；没有会在回调里等待的锁。每条 span 的明细日志已降为 debug 级别 |
| 全回调异常隔离 | P0 | ✅ | 投影、span 构建、指标派生、flush、shutdown 每层独立捕获；保留窗口重建补发数据失败只丢该窗口并计数，已取走的调用指标窗口照常导出；配置热重载回调运行在定时器里，也有兜底（`src/metrics/producer.ts` `collect`、`src/plugin.ts` `watchConfig` 回调） |
| fetch 补丁不影响业务请求 | P0 | ✅ | 记忆观测的整个观测逻辑（识别、挂靠、读请求 / 响应体）都在 try/catch 内；观测回调抛错、请求体 / 响应体副本读取失败或超时（5s）只影响观测记录，业务请求与响应对象不受影响；memory 请求返回的 Promise 与原始调用同生同灭（同样的响应对象 / 拒绝原因）。请求体只读字符串 / 字节与副本：`Request` 对象经 clone、流经 tee 后读副本（业务请求收到相同的字节；流式请求体发给原始 fetch 的是 tee 出来的一份），内容采集关闭时不做任何复制（`src/memory/fetch-patch.ts` `captureRequestInput` / `observeMemoryCall`） |
| 投影失败回退 | P0 | ✅ | 映射函数对畸形输入设防：`content` 不是数组、缺少 `source` 等情况返回空结果而不是抛错，`tool.result` 事件照常生成，工具不会被误判为被 harness 中断的失败；异常计入 `observer.errors`（`src/mapping.ts`、`src/coordinator.ts` `endTool`） |
| 不污染全局状态 | P0 | ✅ | 私有 `TracerProvider` / `MeterProvider`，从不调用全局注册；context manager 只在尚未注册时注册；OTel diag logger 只作用于 bundle 内的 API 副本。唯一的全局改动是记忆观测对 `globalThis.fetch` 的包装（`features.memory.enabled`，默认开启）：非 memory 请求原样透传（同一个 Promise），关闭开关时补丁是纯透传，插件卸载时还原；同进程只保留一层补丁，新实例安装前先还原遗留补丁（`src/memory/fetch-patch.ts`） |
| 构造 / 关闭清理 | P0 | ✅ | APM 与 AOM 初始化各自捕获异常，一路失败不影响另一路；关闭时两通道并行、各自带超时、`allSettled` 汇合；构造失败时逐项回收已登记的资源 |
| 避免无限等待 | P0 | ✅ | 关闭等待 35s（两条通道各自竞速；DSH 收到关闭信号时宿主只给 5 秒，此时缩短为 3s，见「进程异常退出语义」）；`BatchSpanProcessor` 与指标 reader 的导出超时已与探针的重试总时长（3 × 30s + 10s 退避）对齐，SDK 不会在重试尚未结束时误报超时；重试定时器 `unref`，不拖住进程退出（`EXPORT_TOTAL_DEADLINE_MS`） |
| 延迟 / CPU 开销基准 | P1 | ❌ | 没有事件处理开销的基准回归 |

### C. 可靠性与容量

| 项 | 优先级 | 状态 | 说明与证据 |
|---|---|---|---|
| 有界队列 | P0 | ✅ | trace：队列 2048 条，单批 64 条 / 3 MiB；metrics：单批 5000 个数据点。队列满时 SDK 丢弃新 span，探针按「入队 − 已导出 − 队列深度」推导丢弃量写入 `health.json`，SDK 的 WARN 也会进入日志 |
| 有限重试 | P0 | ✅ | 每批最多 3 次，退避 2s / 8s，单次超时 30s；耗尽后 `export FAILED` 日志含端点、错误码与错误信息，便于排查端点 / 凭据 / 网络（`exportWithRetry`）；调用链重试耗尽的批次进入内存缓冲（`src/export-resend.ts`），网络恢复后按先进先出补报，不立即丢弃 |
| 重试恢复可观察 | P0 | ✅ | 重试与最终成功都有日志并带 `attempt`；`health.json` 记录累计重试次数与最近一次失败原因 |
| Metrics 失败数据保留补发 | P0 | ✅ | 一次导出中没有发送成功的数据块被保留，各自保留原始时间范围（不并入后来的周期，不改变时间位置），在下一次导出前逐块单独补发；分块导出部分成功时只补发未成功的块，已入库的部分不会重复发送（至少一次语义只剩「平台已入库但回调报告失败」这一极端情况）；连续失败的导出累积超过 50 个单元后丢弃并计数；关闭时仍未能补发的数据（含在途的补发块）明确记录为丢弃。联调确认 AOM（Prometheus）只接受时间戳递增的样本：失败期间已有更新数据入库时，按原始时间补发会被拒绝（`400 out of order sample`），这类后端永久拒绝的数据不重试、直接丢弃并计入 `dropped`（`isPermanentMetricRejection`），不会每周期反复失败（`GenaiMetricProducer.settleUnsent` / `takeResendChunks` / `rejectUnsent` / `noteResendRejected`、`createResendingMetricExport`）。关闭时仍在重试中的本周期导出会被取消并交回补发队列，由最终导出先补发，不再出现既不补发也不计入丢弃的窗口；被取消的导出不计为失败（`exportWithRetry` 的取消函数、`MetricExportHooks.onInFlightChange`） |
| 高基数防护 | P0 | ✅ | `conversation_id` / `user_id` 各有基数上限（默认分别为 10000 / 100，超限归并 `other`，长期不活跃的取值被淘汰）；单窗口序列总数上限（默认 2000，超限折叠到 `other`）；Label 取值 128 字节上限（超长截断并加省略号）；三类折叠 / 截断都有计数 |
| 优雅关闭与 flush | P0 | ✅ | 卸载时收尾进行中的 span，两通道各自完成最后一次导出；超时与失败都有日志；`health.json` 写入最终快照 |
| 进程异常退出语义 | P0 | ✅ | 已确认并按宿主行为调整：DSH 在收到 SIGINT / SIGTERM（或主动关闭）后会卸载整棵插件树，但只给 5 秒，随后 `process.exit`（`@deepseek-ai/dsh` 0.3.0-rc.3 的 `lib/profile-boot-*.js`：`PROCESS_SHUTDOWN_TIMEOUT_MS = 5000`）。插件监听这两个信号，把最终导出预算从 35s 缩短为 3s、重试改为最多 2 次并缩短退避，超时前输出可能丢失的数据量；顺序为「先发导出队列 → 再补报内存缓冲 → 最后关闭 exporter」。已声明：进程被强杀（SIGKILL）或崩溃时没有卸载流程，丢失导出队列中尚未导出的 span（最多 2048 条）、内存缓冲中待补报的 span（最多 4096 条 / 32 MiB）、当前指标窗口（最多一个周期）与待补发的指标数据；网络在 3 秒内没有恢复时，宿主关闭路径上的最终导出也可能丢失。不做磁盘 spool（有意取舍） |
| 过载降级 | P1 | ❌ | 没有采样或按优先级丢弃 |

### D. 可观测性 / 自监控

| 项 | 优先级 | 状态 | 说明与证据 |
|---|---|---|---|
| 启动摘要 | P0 | ✅ | `OTel init config` 与 `APM (Traces) initialized` / `AOM (Metrics) initialized` 输出通道开关、脱敏后的端点、协议、导出超时、重试次数与退避、导出周期、队列与批次上限、基数上限；不输出凭据 |
| 禁用原因明确 | P0 | ✅ | `collection is disabled` / `not configured, plugin stays idle (incomplete: APM (endpoint + token), ...)`；`validateConfig` 对拼错键、缺失项、越界值、含控制字符的凭据逐项告警；通道初始化失败有独立日志 |
| 健康计数 | P0 | ✅ | `src/health.ts`：trace 与 metrics 各有 `enqueued / exported / exportOk / exportFail / retries / dropped / queueDepth / inFlight / buffered / resent / lastSuccessTs / lastFailureTs / lastError`（`inFlight / buffered / resent` 用于 trace：导出中、内存缓冲待补报、已补报成功的 span 数）；metrics 另有 `pendingWindows / resentWindows / foldedOther / seriesCapFolded / labelsTruncated`；observer 有 `errors / lastError / suppressedLogs` |
| 关键节点汇总日志 | P0 | ✅ | 每次指标导出的 `exporting` 行附带一行健康摘要；关闭时输出 `OTel shutdown complete; health: ...`；导出最终失败、待补发数据被丢弃都有明确日志 |
| 告警限频 | P0 | ✅ | 协调器的告警按事件类型限频（60 秒窗口只输出第一条，窗口结束后的第一条注明抑制条数），DSH 主日志与文件日志同步限频；上报层的异常按位置限频；被抑制条数计入 `observer.suppressedLogs` |
| 可查询接口 | P0 | ✅ | 进程内 `getHealth()`；运行期间每次导出后更新 `<outputDir>/health.json`，不必翻日志即可判断通道状态；各通道的导出次数、导出失败次数与丢弃数记录在 `health.json` 与日志摘要中（探针自监控指标 `agentarts_probe_export_*` 已随指标定义的更新下线，不再上报） |
| 诊断审计模式 | P1 | ✅ | `features.debug` 输出每个数据点的 Label 与取值、step 事件时间戳、span 创建明细 |

### E. 安全与隐私

| 项 | 优先级 | 状态 | 说明与证据 |
|---|---|---|---|
| 凭据来源 | P0 | ✅ | `config.json`（配置脚本写入后收紧权限：Windows 移除继承仅保留当前用户 / SYSTEM / Administrators，Linux / macOS `600`）、同名环境变量、`${VAR}` 占位符；仓库内无硬编码凭据（`SECURITY-NOTES.md`） |
| 日志脱敏 | P0 | ✅ | APM token 与 AOM 接入码登记为敏感值，文件日志的任何参数在写入前替换为 `***`；端点中的 userinfo 只保留 `***@host`；告警信息不回显凭据；有单元测试断言凭据不出现在日志文件中（`src/logger.ts` `setRedactedValues` / `redactEndpoint`） |
| 输入校验 | P0 | ✅ | 写入 gRPC metadata 的值去掉 CR / LF 等控制字符，配置里出现时启动告警；metadata 键全部小写；导出批量 / 字节预算等数值环境变量非法时回退默认值并记录 |
| 传输安全 | P0 | ⚠️ | 域名形式的端点默认补 `https://`；IP 或非 443 端口的端点默认补 `http://`（内网 gRPC 约定，需走 TLS 时显式写 `https://`）；没有跳过证书校验的选项 |
| PII 控制 | P0 | ✅ | `features.captureMessageContent` 总开关（默认开启、热生效），关闭后 `skill` 工具仍只上报技能名，记忆数据面调用的请求体 / 响应体（`memory.*` span 的 `gen_ai.memory.input/output.messages`）也不上报；`features.maxContentChars`（默认 20 万字符，热生效）对输入 / 输出消息、工具参数与结果、记忆调用的请求体 / 响应体做截断，截断处带标记（结构化内容截断后仍是合法 JSON，字符串原文则不是）。字段级的 drop / redact 规则尚未提供（P1）。记忆调用的公共属性只按白名单沿用会话的标识与资源字段，不带入该会话的对话内容 |
| 最小权限 | P0 | ✅ | 凭据只用于 gRPC metadata，不进入任何 span 属性；配置脚本的中间文件在失败路径也会清理（`try/finally` / `trap`）；含明文凭据的备份最多保留 5 份并同样收紧权限 |
| 制品签名 / SBOM | P1 | ❌ | 没有制品签名或 SBOM；依赖漏洞曾用 `npm audit` 清零（`SECURITY-NOTES.md`） |

### F. 性能与资源

| 项 | 优先级 | 状态 | 说明与证据 |
|---|---|---|---|
| 异步导出 | P0 | ✅ | trace 批处理 + 后台导出；指标按窗口聚合，每个周期导出一次，不逐事件上报 |
| 内存封顶 | P0 | ✅ | 导出队列条数、单批字节、调用链内存缓冲（条数与估算字节）、单窗口序列数、Label 字节、待补发单元数都有硬上限；每个内容属性内的长字符串共享 `features.maxContentChars` 的字符预算（优先保留最新内容），单个 span 不会再被超长的工具结果或上下文撑到服务端接收上限；仍超过单批字节预算的 span 会单独成批，并限频告警、计入 `health.json` 的 `content.oversizeSpans` |
| 日志上限 | P0 | ✅ | 错误与告警限频；每条 span 的明细日志只在 debug 级别输出；日志按天切分并按 `logRetentionDays` 清理 |
| 不做无谓深拷贝 | P0 | ✅ | 只在导出前按 JSON 估算字节做分批，事件回调里没有序列化 |
| 基准测试门禁 | P1 | ❌ | 没有延迟、CPU、内存、启动与关闭时长的基线 |

### G. 可运维 / 可部署

| 项 | 优先级 | 状态 | 说明与证据 |
|---|---|---|---|
| 一键安装 / 卸载 / 回滚 | P0 | ✅ | `dsh plugin --profile <p> add / remove` 或插件市场；加载后输出 `plugin starting` / `plugin loaded successfully` / 通道 `initialized` 自检日志 |
| 配置文档与示例 | P0 | ✅ | `config.example.json`（带注释的 JSONC）、`docs/接入指导.md`（参数表、环境变量、容器部署、常见问题、`health.json` 说明）、`docs/指标上报说明.md` |
| 启动健康自检 | P0 | ✅ | 日志可确认插件已加载、通道已初始化、首轮导出成功；`health.json` 持续反映通道状态 |
| 纯净环境端到端回归 | P0 | ✅ | `npm run e2e`（`scripts/e2e-smoke.mjs`）：在隔离 HOME 的全新子进程里加载真实的 `dist/plugin.mjs`，用环境变量配置双通道指向本地 OTLP gRPC 接收端，模拟一轮对话后卸载插件，断言调用链层级、span 属性、指标名与取值、鉴权 metadata、`health.json` 与日志脱敏。第二轮按平台注入沙箱的方式设置 5 个项目维度环境变量，断言每个导出的 span 都带 `agentarts.*` 属性、与配置项产生的 `gen_ai.project.id` 互不覆盖、日志不记录变量值；第一轮不注入这些变量，断言 span 上不出现 `agentarts.*` 属性。不需要凭据、不访问真实网络；平台侧是否入库、真实沙箱是否注入了环境变量仍需按接入指导手工验证一次 |
| 升级兼容 / 发布自动化 | P1 | ⚠️ | `scripts/release.mjs` 提供构建 → 产物漂移校验 → 测试 → 打包清单校验 → 市场索引的发布流水线；仓库 CI 仍是占位脚本 |

### H. 可测试性

| 项 | 优先级 | 状态 | 说明与证据 |
|---|---|---|---|
| 单元测试覆盖 | P0 | ✅ | 354 个用例（`node --test`）：配置加载与校验（含 AOM 必填项、选填的智能体项目 ID 与 `resource_type` 缺省值）、配置脚本内嵌的合并逻辑（首次生成的默认值与插件一致、合并保留已有取值、ps1 / sh 同步、智能体项目 ID 参数）、环境变量（含沙箱变量 `AGENTARTS_AGENT_PROJECT_ID` 与同名环境变量的大小写精确匹配）、配置文件监听（原子保存后重新建立监听、删除后重建自动恢复、重试用尽上报监听失效、解析错误描述不含配置原文）、导出重试与分批、调用链失败批次内存缓冲与补报、指标失败数据按块补发（保留原始时间范围、后端永久拒绝时丢弃并计数、关闭时补发、关闭时取消在途重试）、上报周期边界对齐 UTC 整分、聚合与基数、producer（含心跳只为 `genai_call_count` 补 0、只产出 7 个 `genai_*` 指标）、协调器口径（含 LLM 重试成功不计步骤 / AGENT 失败、AGENT 不产出 TTFT 与 Token）、项目 ID span 属性（`gen_ai.project.id` 随配置写入事件与 span；`agentarts.project.id` 沙箱变量优先、缺失时回退配置项）、指标数据点携带两个项目 ID Label（智能体项目 ID 未配置时为空值）、映射、脱敏、限频、投影回退、健康计数 |
| 故障注入测试 | P0 | ✅ | 已覆盖：导出失败 / 重试耗尽 / 重试后成功、导出器同步抛错（照常重试并计入健康计数）、导出器永不回调（不安排重试）、延迟失败（模拟导出超时）、分块导出中同步抛错（未发送的分块进入内存缓冲）、状态指标采样抛错、采集构造失败、畸形事件负载、关闭永不结束（按预算超时）与关闭抛异常（保留原始错误）、黑洞端点下宿主关闭预算（3s 内返回） |
| 契约测试 | P0 | ✅ | 指标名、公共 Label（含选填的 `agentarts_agent_project_id`、缺省 `api` 的 `resource_type`，以及数据点不携带 `agentarts_project_id`、非 LLM 不带 `model_name`）、`usage_type` 四类取值与缓存 token 拆分、`le` 边界、`error_type` 受控枚举与失败码映射、span 公共属性都有断言 |
| 安全测试 | P0 | ✅ | 断言 token / access code 不出现在日志文件、告警不回显凭据、CR / LF 被清理、端点 userinfo 脱敏 |
| 端到端测试 | P0 | ✅ | `npm run e2e` 在纯净子进程中经真实 gRPC 验证 trace + metrics 双通道的导出内容，以及沙箱环境变量 → 项目维度属性的正反两个场景（见 G4）；`npm run e2e:live` 用账号 AK/SK 回查真实平台上已入库的调用链（AgentArts 观测接口）与指标（AOM Prometheus 查询接口）并断言（缺凭据自动跳过）；真实沙箱的验证仍为手工步骤 |
| 混沌 / 长稳 | P1 | ❌ | 没有断网、DNS 抖动、5xx、token 过期、SIGKILL 与内存 soak 测试 |
| 多版本 CI 矩阵 | P1 | ❌ | CI 为占位脚本 |

### I. 可维护性 / 可扩展性

| 项 | 优先级 | 状态 | 说明与证据 |
|---|---|---|---|
| 分层解耦 | P0 | ✅ | 入口（plugin）→ 协调器（事件聚合）→ 映射（纯函数）→ 上报层（span / 导出）→ 指标层（聚合 / 产出 / 采样）→ 自监控（health），层间通过回调注入，协调器与指标层不依赖 OTel SDK。上报层按 trace / 指标 / 关闭流程拆分为 `src/otel/` 下的 5 个模块（最大的 `metrics.ts` 约 920 行；拆分前 `otel-reporter.ts` 为 2719 行），模块间无循环依赖，`otel-reporter.ts` 只保留 `initOtel` 的编排与再导出 |
| 注册机制 | P0 | ⚠️ | 协调器通过 `onTurnStart / onTurnComplete / onMetricEvent / onObserverError` 回调扩展；单框架探针没有框架适配注册表的需求 |
| 语义常量集中 | P0 | ✅ | 指标名、Label、桶边界集中在 `src/metrics/types.ts`，失败码映射集中在 `src/metrics/error-type.ts`，配置键集中在 `src/config.ts` |
| 文档同步 | P0 | ✅ | README、接入指导、指标上报说明、SECURITY-NOTES 与代码同步；本文档记录 DFX 现状 |
| 版本化契约 / CHANGELOG | P1 | ⚠️ | 已新增 `CHANGELOG.md`（Keep a Changelog 格式，回溯至 1.0.0-rc.1）：指标名、Label、`error_type` 口径的变化在「指标契约」小节按版本记录，候选版的验证状态单独列出；指标定义文档本身尚未标注版本 |

## 4. DSH 宿主接入适配要点

| 要点 | DSH 探针的处理 |
|---|---|
| 加载时机 | 作为 cordis 插件由宿主按需加载；配置不全时保持惰性，不订阅任何事件 |
| 事件入口 | `session/event`（turn / step / tool 生命周期）与 `llm/stream`（LLM 流式调用）；只处理带 `sessionId` 且无 `purpose` 的 LLM 调用 |
| 子 agent | 子会话经 `header.parentSession` 识别，`linkSubagentTrace` 开启时以父 turn 的 root span 为 parent；父 turn 结束后才启动的子 agent 形成独立 trace，但仍带 `dsh.session.parent_id` |
| 记忆数据面调用 | 宿主没有 memory 事件、记忆插件也不发事件：探针包装 `globalThis.fetch`，按 URL 路径 `/v1/core/spaces/` 识别记忆插件发往 AgentArts memory 数据面的 REST 调用，生成 `memory.*` 子 span（`gen_ai.span.kind=MEMORY`）与 `MEMORY` 指标。挂靠按发起时的活动上下文：正在执行的工具 → 当前步骤 → 当前 turn 的根 span → 独立根 span（会话销毁后 capture 推送的调用，靠 `gen_ai.conversation.id` 关联会话）；调用的会话归属按活动上下文推断，推断只用于当次调用、不登记为长期归属；无法确认属于当前活动会话的调用不挂到其他活动会话（规则与局限见接入指导「限制说明」）。span 在 turn 结束时随其他事件一起构建，与 LLM / 工具 span 的方式一致；独立调用的公共属性只按白名单沿用会话的标识字段，不带入该会话的对话内容 |
| 上下文传播 | 自定义 `MetricProducer` 直接构造数据点，不经过 SDK 仪表存储，避开单仪表 2000 个 Label 集合的上限与历史序列重发 |
| 热重载 | `features.*` 与 `agent_name` 即时生效；`otel` / `metrics` / `enabled` / `outputDir` / `user.id` 变更提示重启 |
| 进程模型 | 每个 DSH 进程各自上报；同一进程只允许一个探针实例上报 |

## 5. 发布前 Definition of Done（验收 10 问）

| # | 问题 | DSH 探针的回答 |
|---|---|---|
| 1 | 全新环境一条命令能安装、生效、卸载 / 回滚吗？ | 能：`dsh plugin add` 安装，配置脚本或环境变量写入接入信息后重启生效，`dsh plugin remove` 卸载；回滚即安装旧版本产物 |
| 2 | 断网 10 分钟，宿主延迟 / 内存是否仍然有界，丢弃量是否可见？ | 是：导出在后台定时器上进行，重试有界；trace 队列 2048 条封顶，溢出量见 `health.json` 的 `trace.dropped`；重试耗尽的 span 进入内存缓冲（最多 4096 条 / 32 MiB，缓存 30 分钟），网络恢复后补报；指标导出失败的数据块保留原始时间范围逐块补发，最多保留 50 个失败导出的数据；被 AOM 以 out of order 拒绝的补发块直接丢弃并计入 `metrics.dropped` |
| 3 | trace / metrics 各自丢了什么、丢了多少、为什么丢，能否从日志或 `health()` 得到？ | 能：`getHealth()` / `health.json` 的 `dropped`、`exportFail`、`lastError`；日志有 `export FAILED` 与待补发数据丢弃记录 |
| 4 | 启动摘要能否回答「开没开、连哪里、参数是什么、为什么没开」？ | 能：通道开关、脱敏端点、协议、超时、重试、周期、上限；未开启时说明缺少哪些必填项 |
| 5 | 投影 / 派生 / observer 异常是否绝不影响宿主与另一通道？ | 是：每层独立捕获；映射失败回退而不丢事件；状态指标失败不影响调用指标；一路通道初始化失败不影响另一路 |
| 6 | flush / shutdown 是否有明确预算，最后一窗能否尽力导出，慢链路是否不会拖死停机？ | 是：普通卸载两通道各 35s 上限并行关闭；DSH 宿主关闭进程时只给插件树 5 秒，探针据此把预算缩短为 3s 并缩短重试；调用链先发导出队列、再补报内存缓冲、最后才关闭 exporter；指标 reader 关闭时做最后一次采集导出；未能发出的数据明确记录数量 |
| 7 | 配置错误是否构造期直接报错？ | 以告警形式在加载时集中输出（拼错键给建议、缺必填项、越界、凭据含控制字符）；缺必填项的通道不启用并说明原因；非法数值回退默认值 |
| 8 | token / header / PII 是否确认不进入日志？敏感字段是否可裁剪？ | token / access code 不进入日志且有强制脱敏与测试；内容采集可整体关闭；字段级裁剪尚未提供 |
| 9 | 高基数 / 超长 label 场景内存是否封顶并有丢弃计数？ | 是：基数上限、单窗口序列上限、Label 字节上限，`foldedOther / seriesCapFolded / labelsTruncated` 计数 |
| 10 | 是否在纯净 Docker / 临时进程中完成过 trace + metrics 双通道平台入库验证？ | `npm run e2e` 在纯净子进程中完成了对本地 OTLP 接收端的双通道验证；对真实平台的入库由 `npm run e2e:live` 用账号 AK/SK 回查并断言——调用链走 AgentArts 观测接口，指标走 AOM 的 Prometheus 查询接口（verify 模式回查指定会话，harness 模式自发一轮对话再回查） |

## 6. 常见反模式对照

| 反模式 | DSH 探针的现状 |
|---|---|
| 业务线程里同步发送 OTLP 或等待导出锁 | 没有：事件回调只做内存聚合 |
| 无界队列、无界 pending、无界 series、无上限重试 | 全部有界：2048 条队列、50 个待补发的失败导出、2000 条序列、3 次重试 |
| 探针异常抛给宿主，或转换失败导致整批丢失 | 没有：回调全部捕获；映射失败只丢内容属性，事件与 span 照常生成 |
| 每个 span 打一条 warning 堆栈 | 没有：异常日志按类别限频，每条 span 的明细日志只在 debug 级别 |
| 替换宿主 / 全局 provider，或与宿主原生 OTLP 叠加 | 没有：私有 provider；同进程双实例由接管机制消除 |
| token 出现在日志 / 启动摘要 / 异常栈 | 没有：启动摘要不含凭据，日志强制脱敏 |
| 关闭时无预算 join 或忽略 shutdown 异常 | 没有：各通道 35s 竞速、异常记录、`allSettled` 汇合 |
| 只有静默丢弃，没有计数 / 告警 / 汇总 | 没有：丢弃量、失败次数、原因进入 `health.json` 与日志摘要 |

## 7. 本仓库参考实现对照

- 初始化隔离、同进程冲突接管、卸载清理：[plugin.ts](../src/plugin.ts)
- 配置加载、环境变量、启动校验、凭据输入校验：[config.ts](../src/config.ts)
- 事件聚合与投影失败回退：[coordinator.ts](../src/coordinator.ts)、[mapping.ts](../src/mapping.ts)
- 导出重试、按大小分批、导出超时对齐、调用链补报：[trace.ts](../src/otel/trace.ts)、[pipeline.ts](../src/otel/pipeline.ts)（入口 [otel-reporter.ts](../src/otel-reporter.ts)）
- EventRecord → span 层级构建：[spans.ts](../src/otel/spans.ts)
- 关闭流程（宿主关闭预算、最终导出）：[shutdown.ts](../src/otel/shutdown.ts)
- 周期增量聚合、基数 / 序列 / 字节上限、失败窗口合并：[aggregator.ts](../src/metrics/aggregator.ts)、[producer.ts](../src/metrics/producer.ts)
- 自监控计数与健康快照：[health.ts](../src/health.ts)
- 日志脱敏与告警限频：[logger.ts](../src/logger.ts)
- 指标契约常量与失败码映射：[types.ts](../src/metrics/types.ts)、[error-type.ts](../src/metrics/error-type.ts)
- 安全审查记录：[SECURITY-NOTES.md](../SECURITY-NOTES.md)
- DFX 相关测试：[health.test.ts](../src/test/health.test.ts)、[logger.test.ts](../src/test/logger.test.ts)、
  [projection-fallback.test.ts](../src/test/projection-fallback.test.ts)、
  [metrics-producer.test.ts](../src/test/metrics-producer.test.ts)、[config-metrics.test.ts](../src/test/config-metrics.test.ts)、
  [fault-injection.test.ts](../src/test/fault-injection.test.ts)、[content-limit.test.ts](../src/test/content-limit.test.ts)
- 本地端到端冒烟：[e2e-smoke.mjs](../scripts/e2e-smoke.mjs)（本地 OTLP 接收端与断言）、[e2e-harness.mjs](../scripts/e2e-harness.mjs)（子进程）
- span 内容属性长度上限：[content-limit.ts](../src/content-limit.ts)

## 8. 仍待补齐的项

按优先级排列，均为本文档评估中尚未满足的条目。P0 项已全部满足（原有 4 项的调研与处理见第 9 节）。

**P1**

1. **CI**：把 `.github/workflows/ci.yml` 的占位脚本替换为真实的 `npm ci` → 构建 → 测试 → `npm run e2e`，并按 DSH / Node 版本做矩阵。
2. **基准回归**：事件处理开销（p99 增量、CPU 占比）、启动与关闭时长基线。
3. **混沌与长稳**：断网、DNS 抖动、5xx、token 过期、SIGKILL 与内存 soak。
4. **过载降级**：按优先级丢弃（例如先丢低价值 span）或采样开关。
5. **字段级 PII 策略**：在总开关与长度截断之外，提供按字段的 drop / redact 规则。
6. **平台侧入库自动化**：端到端冒烟验证的是「数据按 OTLP 协议发出且结构正确」；对真实平台的入库已由 `scripts/e2e-live.mjs`（`npm run e2e:live`）用账号 AK/SK 回查并断言——调用链经 AgentArts `ListOpsTrace` / `ShowOpsTrace`，指标经 AOM 的 Prometheus `query_range`（按会话 ID 过滤 `genai_*`），缺少凭据时自动跳过。注意 AOM 以账号在该区域的 IAM 项目为准，脚本通过 IAM 自动解析项目 ID，不依赖探针配置里的 `agentarts_project_id`。
7. **制品签名 / SBOM、指标定义文档的版本标注**（CHANGELOG 与按版本记录的指标契约变化已补齐）。

## 9. 本次改动与验证

本次按上述 checklist 补齐了以下 P0 项（均有单元测试）：

| 补齐项 | 实现 |
|---|---|
| 健康计数、汇总日志、可查询接口 | 新增 `src/health.ts`；`health.json` 与 `getHealth()` |
| 自监控指标上报 | 已随指标定义（2026-12-28）下线：`GenaiMetricProducer` 只产出 7 个 `genai_*` 指标，导出次数与导出失败次数只在 `health.json` 与日志摘要中查看 |
| 凭据强制脱敏、端点脱敏、告警限频 | `src/logger.ts`；协调器与上报层接入 |
| 指标失败数据保留补发 | `GenaiMetricProducer.settleUnsent` / `takeResendChunks` 与 `createResendingMetricExport`：失败的数据块保留原始时间范围、逐块单独补发，部分成功只补发未成功的块；后端永久拒绝（`isPermanentMetricRejection`）的数据直接丢弃并计数 |
| 调用链失败批次内存缓冲与补报 | `src/export-resend.ts`；`createBufferedTraceExport`（`src/otel/trace.ts`） |
| 单窗口序列总数上限、Label 字节上限 | `CallMetricsAggregator`（新配置键 `metrics.maxSeriesPerWindow`） |
| 初始化失败隔离、重复初始化保护、同进程冲突接管 | `src/plugin.ts`、`initOtel` / `shutdownOtel` 的归属令牌；`shutdownOtel` 在 await 之后只使用关闭开始时捕获的引用，不再清掉新管线的 producer |
| 投影失败回退 | `src/mapping.ts` 对畸形输入设防 |
| 状态指标异常隔离 | `GenaiMetricProducer.collect` |
| 导出超时与重试总时长对齐、重试定时器 unref | `EXPORT_TOTAL_DEADLINE_MS` |
| gRPC header 的 CR / LF 校验 | `sanitizeHeaderValue`、`validateConfig` |
| 日志降级 | 每条 span 的明细日志改为 debug 级别 |

验证方式：

```sh
cd agentarts-instrumentation-dsh
npm run build   # tsc + esbuild，重新生成 dist/plugin.mjs
npm test        # node --test dist/test/*.test.js
npm run e2e     # 本地 OTLP 接收端 + 隔离子进程的端到端冒烟
```

第二轮：对第 8 节原有的 4 个 P0 项逐一调研后的结论都是「需要修改」，处理如下（均有测试）：

| 原缺口 | 调研结论 | 处理 |
|---|---|---|
| 进程退出语义未确认 | DSH 宿主在 SIGINT / SIGTERM 后只给插件树 5 秒卸载，随后强制退出进程；探针的 35 秒关闭预算在这条路径上无法兑现，补报缓冲又在 exporter 关闭之后才 flush | 监听宿主关闭信号，关闭预算缩短为 3s、重试最多 2 次；关闭顺序改为「导出队列 → 内存缓冲 → 关闭 exporter」，每一步只用剩余预算；黑洞端点下 3s 内返回 |
| 故障注入测试不全 | 分析发现 `exportWithRetry` 没有捕获导出器的同步抛错：异常会穿回 SDK 的导出回调，绕过重试，也不计入健康快照 | 同步抛错按一次失败处理；新增同步抛错、永不回调、延迟失败、关闭超时 / 抛异常、分块同步抛错等用例 |
| span 内容属性没有长度上限 | 每次 LLM 调用的 span 携带完整上下文，超大工具结果会原样进入 span：单个 span 超过服务端接收上限时整批被拒，内存也随之膨胀。Python 参考实现提供可选的 `truncate`（默认关闭） | 新增 `features.maxContentChars`（默认 20 万字符，0 不限制，热生效）：每个内容属性内优先保留最新内容，结构字段不动；超大 span 限频告警并计入 `health.json` |
| 没有端到端回归脚本 | 平台侧入库无法脱离凭据自动化，但「纯净子进程 + 本地 OTLP gRPC 接收端」可以验证真实产物经 gRPC 发出的数据 | 新增 `npm run e2e`：本地接收端 + 隔离 HOME 的子进程，断言调用链层级、span 属性、指标、metadata、`health.json` 与日志脱敏 |

第三轮：记忆观测（`memory.*` 子 span + `MEMORY` 指标），见第 4 节「记忆数据面调用」。新增 `src/memory/`（URL → operation 映射、fetch 补丁），
协调器按活动上下文挂靠，`features.memory.enabled` 开关（默认开启、热生效、卸载还原），`MEMORY` 心跳登记；配置脚本新增
`-MemoryEnabled` / `--memory-enabled`。单测覆盖映射表逐行、非 memory 请求零影响透传、属性逐项、限长与开关、错误分类、
挂靠优先级（含 capture 独立根）、dispose 后 fetch 还原；`npm run e2e` 增加三次 memory 调用（工具执行中 / 步骤内 / 会话销毁后）的断言。
与真实记忆插件、AgentArts 平台的联调已完成（2026-12-26 ~ 2026-12-28：`dsh-agentarts-memory` + AgentArts memory 数据面 +
APM / AOM，DSH 0.3.0-rc.5，探针 1.1.0-rc.3）：工具触发的检索 / 保存、recall（挂在根 span `invoke_agent` 之下）、
数据面调用失败（HTTP 403，只标记 memory span 自身）、`features.memory.enabled` 关闭（记忆插件照常工作，不再产生
`memory.*` span 与 `MEMORY` 指标），在探针日志、APM 调用链与 AOM 指标三处结果一致；AOM 侧按会话的
`genai_call_count{span_kind="MEMORY"}` 与 memory span 条数相同，空闲心跳为 0，失败调用计入
`genai_call_errors_count{span_kind="MEMORY", error_type="memory_error"}`。同一会话内重复保存已验证：`memory.create_memory_session` 因会话已存在返回 400，随后是读回会话的 `memory.http` 与写入消息的 `memory.add_messages`；该 400 调用被记为失败的 memory span 并计入 MEMORY 错误指标。尚未在真实环境验证：
capture 推送。步骤见接入指导「记忆观测联调验证」。

本次提交（按 2026-12-28 指标定义适配：AGENT 停止 TTFT、`agentarts_agent_project_id` 选填、`resource_type` 缺省 `api`、下线探针自监控指标；Token 仍只对 LLM 上报）：
`tsc` 与 esbuild 构建通过，`dist/plugin.mjs` 已重新构建；全量 354 个单元测试通过，`npm run e2e` 通过（65 项断言）。
