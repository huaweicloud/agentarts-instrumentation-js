# 变更日志

本文件记录 `agentarts-instrumentation-dsh`（DSH 探针）的所有重要变更。

格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)，
与 `package.json` 的 `version` 一致。带 `-rc.N` 后缀的是候选版：功能已完成并通过本地的构建、单元测试与端到端冒烟，
但尚未完成全部验证（例如真实沙箱、平台入库）；验证通过后去掉后缀发布正式版。

条目分类：

- **新增 / 变更 / 修复 / 安全**：面向插件使用者的变更，"变更"下会注明升级注意事项。
- **指标契约**：指标名、Label、`error_type` 枚举等会影响的看板、查询与告警的口径变化；
  完整口径见 [指标上报说明](docs/指标上报说明.md) 与 [指标定义](docs/指标定义.md)。

## [Unreleased]

以下变更已通过 `tsc` / esbuild 构建、全部单元测试与 `npm run e2e`（本地 OTLP gRPC 接收端）；
**尚未在 AgentArts 运行沙箱中验证**，见文末「待完成的验证」。

### 新增

- **智能体项目 ID 上报（`agentarts_agent_project_id`，选填）**：按最新版指标定义，公共 Label 新增选填的
  `agentarts_agent_project_id`（智能体项目 ID），每个指标数据点都带该 Label；`agentarts_project_id` 的含义明确为 IAM 项目 ID，
  它不再作为指标 Label 上报（见「指标契约」）。智能体项目 ID 的取值优先取平台注入沙箱的环境变量 `AGENTARTS_AGENT_PROJECT_ID`，
  沙箱未注入时取配置项 `otel.agentarts_agent_project_id`（支持同名环境变量覆盖）；两者都没有时该 Label 按空值上报，
  不影响指标通道启用。调用链 span 上的 `agentarts.project.id` 在沙箱未注入时也由该配置项回填，与指标 Label 取同一个值。
  配置脚本新增 `-AgentProjectId` / `--agent-project-id`（选填），`status` 分别显示 IAM 项目 ID 与智能体项目 ID。
- **记忆观测（`memory.*` 子 span + `MEMORY` 指标）**：安装记忆插件（`dsh-agentarts-memory`）后，探针在进程内包装
  `globalThis.fetch`，按 URL 路径 `/v1/core/spaces/` 识别记忆插件发往 AgentArts memory 数据面的 REST 调用
  （语义检索、删除长期记忆、建立 / 列出记忆会话、写入 / 读取会话消息，其余走 `memory.http` 兜底），
  在调用链上生成 `gen_ai.span.kind=MEMORY` 的 `memory.*` 子 span，并把每次调用计入 `span_kind=MEMORY` 的 `genai_*` 指标。
  子 span 按发起位置挂靠：正在执行的工具（`execute_tool`）→ 当前步骤（`react step`）→ 当前 turn 的根 span →
  独立根 span（会话销毁后 capture 推送的调用，靠 `gen_ai.conversation.id` 关联会话）。
  会话归属：按探针当前的活动上下文推断（优先正在执行工具的会话，其次最近有活动的会话；没有活动 turn 时取
  60 秒内最近结束 turn 或最近销毁的会话），推断只用于当次调用、不登记为长期归属；无法确认属于当前活动会话的调用
  （带 memory 会话 ID、不是在工具执行中发出、另有会话刚销毁或刚结束 turn）按无法归属的独立调用处理，
  不挂到其他活动会话。推断不出会话时不带会话 ID。记忆调用的公共属性只按白名单沿用会话的标识与资源字段，
  不带入该会话的对话内容。
  属性：`traceloop.span.type`、`gen_ai.call.type=SDK`、`gen_ai.operation.name`、`gen_ai.memory.operation` / `.type` /
  `.space.id` / `.session.id` / `.endpoint` / `.operation.latency_ms`、`http.status_code`、`gen_ai.memory.response.size_bytes`，
  失败时带 `gen_ai.memory.error.type`（超时 / 网络错误 / `HTTP_<status>`）；请求 / 响应体只在 `captureMessageContent` 开启时采集，
  写在记忆类 span 的 `gen_ai.memory.input.messages` / `gen_ai.memory.output.messages`（与 AgentArts TRACE 语义规范、Python 版记忆探针
  一致；不复用 LLM / 根 span 的 `gen_ai.input.messages` / `gen_ai.output.messages`），并受 `maxContentChars` 限长。探针不新增任何数据面配置（端点与密钥由记忆插件管理），不向 session log 写入新事件类型，
  非 memory 请求原样透传。联调验证步骤见接入指导「记忆观测联调验证」。
- `features.memory.enabled`：记忆观测开关，默认 `true`，热生效；关闭时补丁对请求纯透传，插件卸载时还原原始 `fetch`。
  配置脚本新增 `-MemoryEnabled` / `--memory-enabled`。
- **指标上报（AOM）**：LLM / 工具 / 步骤 / turn 每次结束即累计，按周期（默认 60 秒，可配 10~3600 秒）以周期增量 Gauge
  上报 `genai_*` 指标（调用量、错误数、耗时与 TTFT 分布、Token 用量）；不上报 CPU / 内存使用率等状态类指标（见「变更」）。
  公共 Label 为 Span 属性的去点号投影，`conversation_id` / `user_id` 设有基数上限，空闲周期对基础 Label 补 0
  的心跳只上报 `genai_call_count`（值为 0），其余指标不补 0。(#4)
- **项目维度 span 属性**：从运行沙箱的环境变量读取 `AGENT_VERSION`、`AGENTARTS_AGENT_PROJECT_ID`、`AGENTARTS_WORKSPACE_ID`、
  `AGENTARTS_USER_ID`、`AGENTARTS_CHANNEL_ID`，写入每一个上报 span 的 `agentarts.*` 属性（根 span 与各级子 span 全部携带）；
  未设置的变量不写空属性。`AGENT_VERSION` 在插件初始化时读取一次；其余 4 个是请求级变量，每轮对话开始时重新读取并
  只用于该轮的 span（含该会话之后的独立 `memory.*` span），本轮缺失的变量不沿用其他轮——托管运行时复用同一个 DSH 进程
  逐轮切换用户 / 渠道时，各轮带上自己的取值。(#5)
- **探针自监控**：`health.json`（每次导出后更新）记录两条通道的入队 / 导出 / 失败 / 重试 / 丢弃 / 队列深度与最近一次成功、失败的原因；
  导出次数与导出失败次数不作为指标上报（探针自监控指标已下线，见「变更」）。(#4)
- **配置**：新增 `metrics` 段（上报周期、基数上限、`legacyMetrics`、`maxSeriesPerWindow`），
  全部支持同名环境变量；配置脚本新增 `-ProjectId` / `--project-id` 与 `-EnableAom` / `--enable-aom`。(#4)
- `features.maxContentChars`：每个内容属性（输入 / 输出消息、工具参数与结果）的字符预算，默认 200000，`0` 不限制，热生效，
  避免超大上下文让单个 span 超过服务端接收上限。(#4)
- `npm run e2e`：本地 OTLP gRPC 接收端 + 隔离 HOME 的子进程，验证真实产物经 gRPC 发出的调用链、指标、鉴权 metadata 与日志脱敏；
  含「沙箱环境变量 → 每个 span 带 `agentarts.*` 属性」的正反两个场景。
- 新增 [DFX Checklist](docs/probe-dfx-checklist.md) 与本变更日志。

### 变更

- **升级注意（已开启指标上报的用户，需要补配置）**：
  1. `agentarts_project_id` 改为开启 AOM 的必填项（它是 IAM 项目 ID，同时用作 AOM 的 `projectid` 请求头与 span 属性 `gen_ai.project.id`；
     不作为指标 Label 上报）；
     未配置时指标通道不启用，DSH 主日志会提示缺失项。
  2. `agent_resource_id` 改为开启 AOM 的必填项（指标公共 Label `resource_id` 的来源）；未配置时指标通道不启用，
     DSH 主日志会提示缺失项。
  3. 旧的累计型指标（`gen_ai.usage.input_tokens`、`gen_ai_client_operation_duration_seconds`、`gen_ai_server_time_to_first_token_seconds`、
     `total.requests` 等）默认不再上报，改由 `metrics.legacyMetrics` 控制（默认 `false`）。旧看板尚未迁移时可临时设为 `true` 双发。
     详见接入指导「从旧版本升级」。(#4)
- **升级注意（指标口径，按 2026-12-28 的指标定义，不需要改配置）**：
  1. `AGENT` 不再产出 TTFT 指标：`genai_time_to_first_token_seconds_{sum,bucket}` 只有 `span_kind=LLM` 的数据点
     （此前按「turn 开始 → 首个可见 token」上报 `AGENT` 的 TTFT）。按 TTFT 分析端到端响应的看板请改用 `span_kind=LLM`。
  2. Token 指标维持只对 `LLM` 上报：指标定义表 4 把 `genai_token_usage_count` 的 `span_kind` 写为「LLM，AGENT」，经确认探针不对 `AGENT`
     上报回合累计的 Token（避免 LLM 与 AGENT 的 Token 相加时重复计算），该指标仍只有 `span_kind=LLM` 的数据点。
  3. 探针自监控指标不再上报：指标定义 2.1 只包含 7 个 `genai_*` 指标，`agentarts_probe_export_count` 与
     `agentarts_probe_export_failure_count`（带 `channel`、`instance` 标签）已下线，平台侧的告警最佳实践也移除了基于它们的
     「数据导出持续失败」告警；导出次数、失败次数与丢弃数请在本机 `health.json` 与日志摘要中查看。
  4. `resource_type` 的缺省值由 `agent` 改为 `api`（指标定义 1.1：代表第三方智能体上报），该值同时写入指标 Label `resource_type`
     与 span 属性 `gen_ai.resource.type`。需要沿用旧取值的用户请显式配置 `otel.resource_type: "agent"`（`agent` 仍是已知取值）。
  5. 智能体项目 ID `agentarts_agent_project_id` 为选填公共 Label：未配置（沙箱也未注入 `AGENTARTS_AGENT_PROJECT_ID`）时该 Label
     按空值上报，不影响指标通道启用；需要按智能体项目聚合时再配置（配置脚本 `-AgentProjectId` / `--agent-project-id`，或
     `config.json` 的 `otel` 段）。
  6. 指标不再上报 `agentarts_project_id`（IAM 项目 ID）Label：一个 IAM 项目对应一个 AOM Prometheus 实例，数据按 gRPC 请求头
     `projectid` 归属，每个数据点重复携带没有意义。配置项 `otel.agentarts_project_id` 仍是开启 AOM 的必填项（`projectid` 头与
     span 属性 `gen_ai.project.id` 的来源）。按 `agentarts_project_id` 过滤或分组的看板请去掉该条件。
  7. `model_name` 只在 `span_kind=LLM` 的数据点上上报：`AGENT` / `TOOL` / `STEP` / `MEMORY`（含其空闲心跳）不再携带空串的
     `model_name`。此前用 `model_name=""` 过滤非 LLM 调用的查询请改为按 `span_kind` 过滤。
  8. `genai_token_usage_count` 的 `usage_type` 新增 `cache_read` / `cache_creation`（`input` 中缓存读写部分的拆分，见「指标契约」）。
     `input` / `output` 的口径不变，按 `usage_type=~"input|output"` 过滤的现有查询不受影响。
- `AGENT` 与 `STEP` 的失败判定改为以最终结果为准，与其 span 状态一致：LLM 调用失败（如限流）后同一步骤内重试成功的，
  失败的 attempt 仍计入 `LLM` 的失败次数，但所在的步骤与整轮不再记为失败（此前只要有失败的子调用就记为失败）。
  step span 与根 span 的状态同步调整：失败的 attempt 自己的 `chat` span 仍为 ERROR，step span 与根 span 为 OK。
- 指标上报周期的边界与 UTC 整分对齐：每个周期固定为整分到下一个整分，调用按结束时刻归入所在周期，
  周期结束后才导出；采集定时器的抖动不再影响周期的时间范围，相邻周期不会重复计数或漏计。
  启动后的第一个周期从启动时刻算到下一个整分，关闭时的最终导出把最后一个未满的周期导出到关闭时刻。
- **升级注意（1.1.0 候选版用户）**：为与 openjiuwen 保持一致，探针不再上报 CPU 与内存使用率
  （`agent_cpu_utilization_ratio`、`agent_memory_utilization_ratio`），依赖这两项指标的看板与告警需要移除；
  指标定义与告警配置最佳实践已同步去掉这两项。`metrics.stateMetrics` 与 `metrics.stateScope` 随之废弃：
  已有配置里保留这两个键不会报错，启动时只提示可以删除；同名环境变量不再读取；配置脚本不再写入它们。
  探针自监控指标此后也已下线（见上方「指标口径」升级注意）。
- `metrics.maxConversationCardinality` 默认值由 `100` 提高到 `10000`：`conversation_id` 的基数上限过小，长时间运行的 DSH 进程里
  新会话很快被归并为 `other`。配置脚本首次生成的 `config.json` 与 `config.example.json` 同步更新；
  `maxUserCardinality`（默认 100）与单个周期内的序列总数上限 `maxSeriesPerWindow`（默认 2000）不变，
  需要在单个周期内保留更多会话时可一并调大。
- **升级注意（1.1.0-rc.1 用户）**：按最新版指标定义（第 5 节），状态类指标只保留 `agent_cpu_utilization_ratio` 与
  `agent_memory_utilization_ratio`；`agent_active_sessions` 与 `agent_instances` 已从规范移除，探针不再上报，
  依赖这两项指标的看板与告警需要移除。CPU 与内存使用率也不再上报（见上一条）。
- DSH 收到 SIGINT / SIGTERM 后只给插件树 5 秒卸载：该路径上的最终导出预算改为 3 秒、最多重试 2 次（普通卸载仍为 35 秒预算），
  关闭顺序改为「导出队列 → 内存缓冲补报 → 关闭 exporter」。(#4)
- **升级注意（平台侧）**：项目维度属性 `agentarts.project.id` 对应的沙箱环境变量由 `AGENTARTS_PROJECT_ID`
  改名为 `AGENTARTS_AGENT_PROJECT_ID`。旧变量名与配置项 `agentarts_project_id` 的同名环境变量只差大小写，
  在 Windows 上容易互相混淆；改名后两者不再冲突。**旧变量名不再读取**：AgentArts 平台注入沙箱的变量名
  需同步更新，更新前这些 span 上不会带 `agentarts.project.id`。
- 配置项的同名环境变量与沙箱环境变量都按变量名**大小写精确匹配**读取，各平台行为与 Linux 一致。(#5)

### 修复

- 记忆观测不再把按活动上下文推断的会话归属登记为长期归属：会话 A 销毁后的 capture 推送若延迟到会话 B 开始之后才
  追加消息，此前会被推断给 B 并登记，之后带同一 memory 会话 ID 的调用持续错挂到 B。现在推断只用于当次调用；
  无法确认属于当前活动会话的调用（带 memory 会话 ID、不是在工具执行中发出、另有会话刚销毁或刚结束 turn）
  按无法归属的独立调用处理，不挂到其他活动会话。
- 记忆调用的失败判定补齐正文阶段：fetch 拒绝而请求体副本还在异步读取时，失败原因不再丢失（此前记录为成功）；
  响应头已到 2xx 但正文阶段调用方超时（`AbortSignal.timeout`）、主动取消或响应流中断时，按实际错误归类
  （`TIMEOUT` / `ABORTED` / `NETWORK_ERROR`），不再按 2xx 判成功。
- 记忆调用的响应体 / 请求体副本改用显式 reader 读取：读取超时、调用方取消信号触发或累计读取量超过 2 MiB 时，
  通过持有锁的 reader 取消副本并释放锁，连接随之释放。此前超时后对已锁定的流调用取消会被拒绝，读操作一直占着连接，
  调用方取消响应体也要等到服务端结束响应才返回。
- 记忆观测的请求体采集不再局限于字符串 / 字节 body：记忆插件（或它依赖的 SDK）以 `Request` 对象、流、Blob、
  `URLSearchParams` 或表单发出请求时，`memory.*` span 此前只有 `gen_ai.memory.output.messages`、没有
  `gen_ai.memory.input.messages`。现在 `Request` 对象经 clone、流经 tee 后从副本读取（业务请求收到相同的字节；
  内容采集关闭时不做任何复制），读不了时只在 debug 日志里说明请求体形态；debug 日志同时记录每次调用是否采集到
  请求体与响应体（只记长度）。
- 调用链导出重试耗尽的批次不再丢弃，进入内存缓冲（默认最多 4096 条 / 32 MiB，缓存 30 分钟），网络恢复后按先进先出补报；
  关闭时在预算内尽力补报，仍未能发出的数据明确记录丢失数量。(#4)
- 指标导出失败的数据块保留原始时间范围，在下一次导出前逐块单独补发（分块部分成功时只补发未成功的块）；
  被 AOM 永久拒绝的数据（如 `out of order sample`）直接丢弃并计入 `dropped`，不再反复重试。(#4、#5)
- 关闭管线时取消仍在重试中的本周期指标导出，数据交回补发队列由最终导出先补发；此前这个窗口既不补发也不计入丢弃。(#5)
- 同一进程内重新初始化或新实例接管时，旧管线的关闭流程不再清掉新管线的指标状态（指标失败重发失效）。(#4)
- 同一进程出现第二个探针实例时先让旧实例停止再接管，避免双倍上报；卸载后登记项按句柄身份清除，重新启用插件不再误报「已有实例在上报」。(#4、#5)
- 配置热重载：编辑器原子保存（临时文件 rename 覆盖）后重新建立监听；`config.json` 被删除后按 1 秒 / 2 秒 / 5 秒重试恢复监听，
  重试用尽或监听器出错时明确提示热重载已失效。(#5)
- 导出器同步抛错（地址非法、通道已关闭）同样走重试与健康计数，不再穿回 SDK 的导出回调。(#4)
- `health.json` 改为临时文件 + rename 的原子写入，同一时刻只写一次，读取方不会看到半截 JSON。(#5)
- 映射层对畸形输入设防：`tool/result` 负载异常时仍生成事件，不再把工具误判为被中断的失败。(#4)
- 根 span 失败时补充 `error.type` / `error.message`，平台列表上可直接看到失败原因。(#5)
- 日志目录在同一天内重新初始化后不再写入旧路径；告警按类别限频（60 秒窗口）。(#4)

### 安全

- APM token 与 AOM 接入码登记为敏感值，文件日志写入前强制替换为 `***`；上报地址中的 userinfo 脱敏为 `***@host`
  （含不带协议头的 `user:pass@host:443` 写法）。(#4、#5)
- 写入 gRPC metadata 的值去掉 CR / LF 等控制字符，配置里出现时启动告警（不回显凭据）。(#4)
- 配置解析错误只保留错误类别与位置，不把含凭据的配置原文回显到 DSH 主日志。(#5)
- 项目维度属性的初始化日志只记录已读到的属性键名与缺失的变量名，不记录沙箱环境变量的值。(#5)
- 智能体项目 ID 的初始化日志只记录取值来源（`agentProjectIdSource`：`sandbox` / `config` / 未设置）与由配置回填的属性键名，
  不记录沙箱环境变量或配置项的取值。

### 指标契约

- 新增周期增量 Gauge：`genai_call_count`、`genai_call_errors_count`、`genai_call_duration_seconds_{sum,bucket}`、
  `genai_time_to_first_token_seconds_{sum,bucket}`、`genai_token_usage_count`。探针只上报这 7 个 `genai_*` 指标；
  探针自监控指标 `agentarts_probe_export_count`、`agentarts_probe_export_failure_count` 已随指标定义的更新下线，不再上报。
- `AGENT` 不产出 TTFT：`genai_time_to_first_token_seconds_{sum,bucket}` 只有 `span_kind=LLM` 的数据点（指标定义表 3）。
- `genai_token_usage_count` 仍只有 `span_kind=LLM` 的数据点：指标定义表 4 把 `span_kind` 写为「LLM，AGENT」，经确认探针不对 `AGENT`
  上报回合累计的 Token，避免 LLM 与 AGENT 的 Token 相加时重复计算。
- 公共 Label 中 `resource_type` 缺省为 `api`（指标定义 1.1：代表第三方智能体上报），`agentarts_agent_project_id` 为选填
  （未配置时按空值上报）。
- 不上报任何状态类指标：CPU 与内存使用率为与 openjiuwen 保持一致而去掉；`agent_active_sessions`、`agent_instances`、
  `agent_network_io_bytes_interval` 与 `knowledge_base_remaining_capacity_bytes` 不在规范内。
- 空闲周期的心跳只为 `genai_call_count` 补 0：`genai_call_errors_count`、`genai_call_duration_seconds_{sum,bucket}`、
  `genai_time_to_first_token_seconds_{sum,bucket}` 与 `genai_token_usage_count` 只在本周期出现对应的调用时上报，不再在空闲周期补 0。
  没有调用 / 失败的周期没有这些指标的数据点（`sum_over_time` 的结果为空而不是 0，错误率类查询同样无数据）。
  此前心跳会为这些指标一并补 0，空闲时段的 Token 用量等在平台上恒为 0，平均值类查询也会被这些 0 稀释。
- `genai_call_errors_count` 中 `span_kind=STEP` / `AGENT` 的数据点只在步骤 / 整轮最终失败时出现：LLM 失败后重试成功的不算，
  失败的 attempt 只计入 `span_kind=LLM`。
- 周期增量指标的时间戳为 UTC，窗口边界与整分对齐（周期为 60 秒的整数倍时对齐到相应的整分时刻）。
- 公共 Label（6 个）：`resource_id`、`resource_type`、`user_id`、`conversation_id`、`agentarts_agent_project_id`（智能体项目 ID）、
  `probe_version`，调用类指标另带 `span_kind`（`AGENT` / `LLM` / `TOOL` / `STEP` / `MEMORY`）。
  IAM 项目 ID（配置项 `otel.agentarts_project_id`）不作为 Label 上报：一个 IAM 项目对应一个 AOM Prometheus 实例，数据按 gRPC
  请求头 `projectid` 归属；该配置项仍是开启 AOM 的必填项，并写入 span 属性 `gen_ai.project.id`。
- `model_name` 只在 `span_kind=LLM` 的数据点上上报；`AGENT` / `TOOL` / `STEP` / `MEMORY`（含空闲心跳）不携带该 Label
  （1.1.0 候选版曾按空串上报）。
- `genai_token_usage_count` 的 `usage_type` 取值为 `input` / `output` / `cache_read` / `cache_creation`：`input` 仍与 span 的
  `gen_ai.usage.input_tokens` 同口径（包含缓存读写 token），`cache_read` / `cache_creation` 分别等于 span 的
  `gen_ai.usage.cache_read.input_tokens` / `gen_ai.usage.cache_creation.input_tokens`，是 `input` 中缓存读取 / 缓存写入部分的拆分，
  **不能与 `input` 相加**（Token 总量仍为 `input` + `output`）。本周期没有缓存用量时不产出这两类数据点（不补 0）。
- `span_kind=MEMORY`：记忆插件发往 AgentArts memory 数据面的每次调用计一次，`conversation_id` 取发起调用的 DSH 会话 ID；
  失败归 `memory_error`（HTTP 非 2xx、网络错误、超时），调用方主动取消不计入错误。`MEMORY` 与 `AGENT` / `TOOL` / `STEP` 一样
  在启动时登记心跳（空闲周期 `genai_call_count{span_kind="MEMORY"}` 为 0）；未安装记忆插件时不会出现活动序列。
- `error_type` 为受控枚举；被 harness 强制结束的调用（`INTERRUPTED` / `PLUGIN_UNLOADED`）归 `internal_error`，
  请求发出前即被取消（`ABORTED_BEFORE_DISPATCH`）不计入错误。
- 旧的累计型指标（`gen_ai.*` 与下划线别名）默认不再上报，见上文「变更」。

### 文档

- 接入指导新增「建议配置用户标识（`user.id`）」：说明不配置时会上报主机名、会被统计成另一个用户，
  并给出取值、粒度与基数上限的建议；配置脚本示例与 AI 辅助接入提示词同步加上 `-UserId` / `--user-id`。
- 同步最新版 [指标定义](docs/指标定义.md)：第 5 节的状态类指标只保留 CPU 与内存使用率，告警内置统计项去掉「网络带宽」。

### 工程

- `src/otel-reporter.ts`（2719 行）按职责拆分为 `src/otel/` 下的 5 个模块：调用链（`trace.ts` 管线与导出、`spans.ts` span 构建）、
  指标（`metrics.ts`，含旧的累计型指标）、关闭流程（`shutdown.ts`），以及两条通道共用的 `pipeline.ts`
  （共享状态、导出重试与取消、健康快照）；`otel-reporter.ts` 保留为对外入口，符号名不变。

## [1.0.2] - 2026-12-08

### 变更

- 不再上报 span 属性 `domain.id` 与 `gen_ai.project.id`；配置脚本去掉 `-DomainId` / `-ProjectId`（`--domain-id` / `--project-id`）参数。
  （`gen_ai.project.id` 在之后的未发布版本中恢复上报，取自配置项 `otel.agentarts_project_id`。）

## [1.0.1] - 2026-12-07

### 变更

- `service.name` 由资源 ID 生成：`AgentArts.<resource_id>.default`，资源 ID 缺失时回退为 `AgentArts.default.default`。

## [1.0.0] - 2026-11-30

首个正式版，内容与 1.0.0-rc.12 相同。

## [1.0.0-rc.12] - 2026-11-30

### 变更

- 插件市场索引托管到 GitHub Pages，文档补充市场地址。

## [1.0.0-rc.11] - 2026-11-30

### 变更

- 市场索引改用 npm 作为安装源；README 补充 npm 安装说明。

## [1.0.0-rc.10] - 2026-11-30

### 变更

- 发布准备：补充 LICENSE、npm 发布配置与 npm 安装说明。

## [1.0.0-rc.9] - 2026-11-30

### 修复

- 导出按字节预算分批（默认每批不超过 3 MiB），避免单条 gRPC 消息超过服务端接收上限；单个 span 超预算时单独成批。

## [1.0.0-rc.8] - 2026-11-28

### 修复

- 每批导出的 span 数默认由 512 降为 64，避免单批过大被服务端整批拒绝（可用 `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` 调整）。

## [1.0.0-rc.7] - 2026-11-28

### 变更

- 未配置任何上报通道时插件完全惰性：不注册采集钩子、不订阅事件、不创建日志。

## [1.0.0-rc.6] - 2026-11-28

### 新增

- `features` 段的布尔项（含输入输出内容采集开关）支持同名环境变量。

## [1.0.0-rc.5] - 2026-11-27

### 变更

- **升级注意**：移除整段 JSON 环境变量配置方式（`DSH_AGENTARTS_CONFIG`），改用「配置键名即环境变量名」或 `${VAR}` 占位符。

## [1.0.0-rc.4] - 2026-11-27

版本号调整，无功能变更。

## [1.0.0-rc.3] - 2026-11-27

### 新增

- 容器化部署：配置中的字符串值支持 `${VAR}` 占位符展开（未定义的变量保留原样并告警）；
  `otel` 配置项支持用同名环境变量直接覆盖。
- 配置脚本支持切换 `resource_type`（默认 `agent`）。

### 修复

- 热替换插件时不再重复注册全局 context manager（消除 OTel 的重复注册告警）。
- 配置文件带 UTF-8 BOM 时仍可正常解析。
- 布尔配置统一归一化，字符串 `"true"` / `"false"` 不再引发静默异常。
- 配置脚本：`agent-name` 占位符加引号；参数含空格时给出明确提示。

## [1.0.0-rc.2] - 2026-11-21

### 变更

- 插件（包名）重命名为 `agentarts-instrumentation-dsh`。

## [1.0.0-rc.1] - 2026-11-21

首个候选版。

### 新增

- 调用链上报：`invoke_agent` → `react step` → `chat <model>` / `execute_tool <tool>` 的 span 层级，
  携带 token 用量（含缓存读写）、TTFT、模型与工具参数 / 结果等属性，经 OTLP gRPC 上报 AgentArts APM。
- 子 agent 归属：span 带 `dsh.session.parent_id` / `dsh.session.origin`；子 agent 无名称时根 span 命名为 `invoke_agent subagent`。
- 工具 span 上报 `gen_ai.tool.description`。
- 配置脚本 `configure/dsh-agentarts-plugin.{ps1,sh}`（只写 `config.json`，不安装插件）与接入指导、AI 辅助接入提示词。
- `features.captureMessageContent`：关闭内容采集（隐私模式）时仍保留技能名用于技能观测。

### 修复

- span 状态显式置 OK / ERROR，工具失败正确标记为错误；ERROR 状态一律带 status message。
- 根 span 累计上报缓存读写 token。

### 安全

- 配置脚本加固凭据处理：写入 `config.json` 后收紧文件权限，含明文凭据的备份最多保留 5 份。
- 升级 OTel 依赖修复已知漏洞，加强隐私提示；新增安全审查记录 SECURITY-NOTES.md。

---

## 待完成的验证（未发布版本）

| 验证项 | 状态 | 说明 |
|---|---|---|
| 构建、单元测试、端到端冒烟 | ✅ | `npm run build`、`npm test`（354 个用例）、`npm run e2e`（65 项断言，含沙箱环境变量、两个项目 ID Label、AGENT 无 TTFT / 无 Token 与记忆数据面调用场景） |
| 真实 DSH 宿主：加载、热重载、关闭、双通道导出 | ✅ | 已在本机 DSH 上用真实的 APM / AOM 接入点验证（拆分 `otel-reporter.ts` 之前的代码）；拆分后的构建已通过单元测试与端到端冒烟，发布前需在真实宿主上回归一次 |
| **AgentArts 运行沙箱：项目维度属性** | ⏳ 待验证 | 平台注入沙箱的 5 个环境变量是否出现在 DSH 进程环境里、上报的 span 是否带 `agentarts.*` 属性。目前只用模拟的环境变量做过产物级验证（`npm run e2e` 的沙箱场景）与真实宿主验证。验证步骤见接入指导「项目维度属性 → 在沙箱中验证」 |
| **记忆观测：真实记忆插件 + 平台联调** | ✅（2026-12-26 ~ 2026-12-28） | 使用真实的 `dsh-agentarts-memory` 插件（`recall.mode: auto`）、AgentArts memory 数据面与 APM / AOM 平台，在 DSH 0.3.0-rc.5 上完成联调（12 月 26 日首轮使用 rc.3 发布前的分支构建，12 月 28 日使用 1.1.0-rc.3）。工具触发的检索（`memory.search_memories`）与保存（`memory.create_memory_session` / `memory.add_messages`）挂在对应的 `execute_tool` 之下；recall 的 `memory.*` 直接挂在根 span `invoke_agent` 之下、排在第一个 `react step` 之前（记忆插件的 recall 在 `agent/pre-step` 钩子内执行并等待结果，该钩子先于 DSH 的 `step/start`）；API Key 无效时（数据面返回 403）memory span 带 `gen_ai.memory.error.type=HTTP_403` 且只标记自身，所在工具 / 步骤 / 根 span 不受影响；`features.memory.enabled=false` 热生效后记忆插件照常工作，不再产生 `memory.*` span 与 `MEMORY` 指标。探针上报的指标全部到达 AOM 的 `AgentArts` 实例，按会话的 `genai_call_count{span_kind="MEMORY"}` 与调用链中的 memory span 条数一致，空闲心跳为 0，失败调用计入 `genai_call_errors_count{span_kind="MEMORY", error_type="memory_error"}`。同一会话内重复保存时，`memory.create_memory_session` 因会话已存在收到数据面的 400（`AgentArts.01020001`），记忆插件随即读回会话（显示为 `memory.http`）再写入消息（`memory.add_messages`，201）；该 400 调用被探针记为失败的 memory span（`gen_ai.memory.error.type=HTTP_400`）并计入 MEMORY 错误指标。尚未在真实环境验证：capture 推送（会话销毁后的独立根 span）。验证步骤见接入指导「记忆观测联调验证」 |

沙箱验证通过后确定版本号并发布，再把本节的验证状态改为已完成。
