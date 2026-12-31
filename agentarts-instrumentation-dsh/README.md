# agentarts-instrumentation-dsh

DSH（DeepSeek Harness）可观测插件：采集 DSH 运行时的 **trace**（会话 / turn / step、LLM 调用、工具调用、子 agent 串联、记忆调用）与 **metric**（调用量、错误、耗时、TTFT、Token 等周期增量指标），经 OTLP gRPC 上报华为云 **AgentArts** 平台的 **APM** 与 **AOM**。

- 运行要求：DSH >= 0.2.1-rc.2，Node.js >= 24.9.0
- 许可证：Apache-2.0
- 仓库：[huaweicloud/agentarts-instrumentation-js](https://github.com/huaweicloud/agentarts-instrumentation-js)（`agentarts-instrumentation-dsh/`）

## 文档导航

| 想了解什么 | 看哪里 |
|---|---|
| 从零接入（获取参数 → 安装 → 配置 → 重启 → 验证 → 常见问题） | [docs/接入指导.md](docs/接入指导.md) |
| 指标口径、`error_type` 映射、告警配置 | [docs/指标上报说明.md](docs/指标上报说明.md)、[docs/指标定义.md](docs/指标定义.md)、[告警配置最佳实践](docs/AgentArts%20指标%20AOM%20告警配置最佳实践.md) |
| 版本变更、升级注意 | [CHANGELOG.md](CHANGELOG.md) |
| 隐私与数据外发、残余风险 | 本文「隐私与数据外发」、[SECURITY-NOTES.md](SECURITY-NOTES.md) |
| 可靠性评估（DFX） | [docs/probe-dfx-checklist.md](docs/probe-dfx-checklist.md) |

> 本文偏工程实现与仓库说明。接入指导的「AI 辅助接入」章节内嵌了按操作系统区分的提示词，可整段粘贴给 AI 代为完成接入。

## 快速开始

### 1. 安装

```bash
# web 形态
dsh plugin --profile web add agentarts-instrumentation-dsh

# 预发布通道（如需 rc 版本）
dsh plugin --profile web add agentarts-instrumentation-dsh@rc
```

- **插件市场**：Plugins → Discover → Add index source →
  `https://huaweicloud.github.io/agentarts-instrumentation-js/market/index.json`
- **desktop profile**：由客户端独占管理，请在 **Plugins → Add plugin** 中安装
- 从发布产物 / Git 仓库安装：见接入指导「步骤一：安装插件」

### 2. 配置

```bash
bash <插件目录>/configure/dsh-agentarts-plugin.sh \
  --agent-id <agent-id> \
  --endpoint https://apm-access.<region>.myhuaweicloud.com --token <apm-token> \
  --agent-name "<agent-name>"
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File <插件目录>\configure\dsh-agentarts-plugin.ps1 `
  -AgentId <agent-id> `
  -Endpoint https://apm-access.<region>.myhuaweicloud.com -Token <apm-token> `
  -AgentName "<agent-name>"
```

开启 AOM（指标）时还需：`-EnableAom`、`-AomEndpoint`、`-AomAccessCode`、`-AomPrometheusId`、`-ProjectId`（IAM 项目 ID）；`-AgentProjectId`（智能体项目 ID）选填。配置写入 `~/.dsh/plugins/agentarts-instrumentation-dsh/config.json`，完成后**重启 DSH**。容器场景可完全用环境变量提供配置（见接入指导「容器化部署」）。

### 3. 验证

- DSH 主日志出现 `plugin starting, version: <版本>`
- 文件日志 `<outputDir>/logs/plugin-YYYY-MM-DD.log` 出现 `APM (Traces) initialized` / `AOM (Metrics) initialized`
- 一轮对话后：APM 能看到 `invoke_agent ...` 调用链；AOM 能看到 `genai_call_count` 等指标

更完整的步骤见接入指导「步骤五：验证」。

## 能观测什么

### Trace（APM）

| span | 说明 |
|---|---|
| `invoke_agent <agent>` | 每轮对话一个根 span（子 agent 有自己的根 span） |
| `react step` | 一个 ReAct 步骤 |
| `chat <model>` | 一次 LLM 调用 |
| `execute_tool <tool>` | 一次工具调用 |
| `memory.*` | 记忆数据面调用（`gen_ai.span.kind=MEMORY`） |

**记忆观测**（`features.memory.enabled`，默认开启）：安装记忆插件 `dsh-agentarts-memory` 后，探针包装 `globalThis.fetch`，按 URL 路径 `/v1/core/spaces/` 识别发往 AgentArts memory 数据面的 REST 调用，生成 `memory.*` 子 span 并计入 `span_kind=MEMORY` 的指标；非 memory 请求原样透传。

- 支持的 operation：`search_memories`、`delete_memory`、`create_memory_session`、`list_sessions`、`add_messages`、`list_messages`，其余走 `memory.http` 兜底
- 挂靠位置：发起时正在执行的工具（`execute_tool`）→ 当前步骤（`react step`）→ 根 span；会话销毁后推送的调用是独立根 span
- 请求 / 响应体属性：`gen_ai.memory.input.messages` / `gen_ai.memory.output.messages`（受 `captureMessageContent` 与 `maxContentChars` 约束）
- 探针不新增数据面配置（端点与密钥由记忆插件管理）

**子 agent trace 串联**（`features.linkSubagentTrace`，默认开启）只串联**父 turn 进行中**启动的子 agent；父 turn 结束后才启动的子 agent 形成独立 trace。无论是否串联，子 span 都带 `dsh.session.parent_id`，可按父会话 ID 过滤或聚合。span 命名优先用 `subagent/catalog` 名称（如 `invoke_agent researcher`），拿不到时兜底为 `invoke_agent subagent`。

### Metric（AOM）

7 个**周期增量 Gauge**，默认每 60 秒一个周期（周期边界与 UTC 整分对齐）：

| 指标 | 含义 | 附加 Label |
|---|---|---|
| `genai_call_count` | 本周期调用次数 | — |
| `genai_call_errors_count` | 本周期失败调用次数 | `error_type` |
| `genai_call_duration_seconds_sum` / `_bucket` | 本周期调用耗时总和 / 分桶 | `le`（桶） |
| `genai_time_to_first_token_seconds_sum` / `_bucket` | 本周期 TTFT 总和 / 分桶（仅 LLM） | `le` |
| `genai_token_usage_count` | 本周期 Token 用量（仅 LLM） | `usage_type`（`input` / `output` / `cache_read` / `cache_creation`） |

- 公共 Label：`resource_id`、`resource_type`（缺省 `api`）、`user_id`、`conversation_id`、`agentarts_agent_project_id`（智能体项目 ID，选填）、`probe_version`；调用类另有 `span_kind`（`AGENT` / `LLM` / `TOOL` / `STEP` / `MEMORY`）与 `model_name`（仅 LLM 调用携带）。IAM 项目 ID 只用作 AOM 的 `projectid` 头，不作为指标 Label 上报
- 空闲周期只为 `genai_call_count` 补值为 0 的心跳序列（区分「无数据」与「调用量为零」）；其余指标只在周期内出现对应调用时上报
- 不上报 CPU / 内存使用率等状态类指标；探针自身的导出计数只在 `health.json` 与日志摘要中查看
- `conversation_id` / `user_id` 有基数上限，超限归并为 `other`
- 完整口径、`error_type` 映射与配置见 [docs/指标上报说明.md](docs/指标上报说明.md)

### 项目维度属性

从运行沙箱的环境变量读取，写入每个上报 span 的 `agentarts.*` 属性：

| 环境变量 | span 属性 | 读取时机 |
|---|---|---|
| `AGENT_VERSION` | `agentarts.agent.version` | 初始化一次（进程级常量） |
| `AGENTARTS_AGENT_PROJECT_ID` | `agentarts.project.id` | 每轮开始 |
| `AGENTARTS_WORKSPACE_ID` | `agentarts.workspace.id` | 每轮开始 |
| `AGENTARTS_USER_ID` | `agentarts.user.id` | 每轮开始 |
| `AGENTARTS_CHANNEL_ID` | `agentarts.channel.id` | 每轮开始 |

- 请求级变量（后 4 个）每轮开始时重新读取，只用于该轮的根 span、各级子 span 与该会话之后的独立 `memory.*` span；本轮缺失的变量不沿用其他轮
- `agentarts.project.id` 是**智能体项目 ID**：沙箱未注入 `AGENTARTS_AGENT_PROJECT_ID` 时取配置项 `otel.agentarts_agent_project_id`（也是指标选填 Label `agentarts_agent_project_id` 的取值）
- 配置项 `otel.agentarts_project_id`（**IAM 项目 ID**）是 AOM 的 `projectid` 头并写入 span 属性 `gen_ai.project.id`（不作为指标 Label 上报），与 `agentarts.project.id` 是两个独立属性
- 未设置的变量不写空属性；日志只记录属性键名与缺失的变量名，不记录取值

## 运行配置

`~/.dsh/plugins/agentarts-instrumentation-dsh/config.json`（支持 `//` 注释）。字段模板与注释见 [config.example.json](config.example.json)。要点：

| 配置 | 说明 |
|---|---|
| `enabled` | 总开关（false 时不采集） |
| `otel.*` | APM / AOM 端点与凭据；`agentarts_agentops_otel_agent_apm_enable` / `agentarts_agentops_otel_agent_aom_enable` 控制两条通道 |
| `features.captureMessageContent` | 是否采集消息内容（**默认开启**，详见「隐私与数据外发」） |
| `features.debug` | 写 DEBUG 明细日志 |
| `features.logRetentionDays` | 日志按天保留，超期自动删除（默认 14，0 关闭） |
| `features.maxContentChars` | 每个内容属性的字符预算（默认 200000，0 不限，热生效） |
| `features.memory.enabled` | 记忆观测开关（默认 true，热生效） |
| `metrics.exportIntervalSeconds` | 上报周期（秒，默认 60，边界与 UTC 整分对齐） |
| `metrics.maxConversationCardinality` / `maxUserCardinality` | `conversation_id` / `user_id` 基数上限（默认 10000 / 100） |
| `metrics.maxSeriesPerWindow` | 单周期序列总数上限（默认 2000） |
| `metrics.legacyMetrics` | 过渡期双发旧的累计型指标（默认 false） |

**AOM 必填项**：`agentarts_agentops_aom_access_code`、`agentarts_agentops_aom_exporter_endpoint`、`agentarts_agentops_aom_prometheus_id`、`agentarts_project_id`（IAM 项目 ID）、`agent_resource_id`；`agentarts_agent_project_id` 选填。

**热重载**：`features.*`（debug / captureMessageContent / linkSubagentTrace / logRetentionDays / maxContentChars / memory.enabled）与 `agent_name` 即时生效；`otel`、`metrics`、`enabled`、`outputDir`、`user.id` 的变更需重启 DSH。解析失败时保持当前配置并告警；编辑器原子保存或删除重建 config.json 后仍可继续跟踪。

**启动校验**：加载时校验 config.json，问题以 `[agentarts-dsh] config warning [字段]: ...` 输出到 DSH 主日志与文件日志（未知键给拼写建议、必填项缺失、已废弃的 `resource_version`、类型错误等）。均为告警级，不阻止运行。

**故障隔离**：探针异常不影响 DSH 会话；初始化失败时保持惰性并在主日志给出原因；同一进程出现第二个探针实例时先让旧实例停止上报；关闭 DSH 时最终导出预算限制在 3 秒内。

**自监控**：`<outputDir>/health.json` 记录两条通道的入队 / 导出 / 失败 / 重试 / 丢弃 / 队列深度与最近一次成功与失败原因，以及探针异常计数和基数折叠次数；字段说明见接入指导「健康自检」。导出失败不会立即丢失：指标失败块保留原始时间范围逐块补发（连续失败超过 50 个单元才丢弃）；调用链失败批次进入内存缓冲（默认 4096 条 / 32 MiB / 30 分钟），网络恢复后补报。只有 `dropped` 增长才表示数据丢失。

**升级注意**（相对 1.0.x）：已开启 AOM 的用户需补配 `agentarts_project_id`（IAM 项目 ID）与 `agent_resource_id`（均为必填）；`agentarts_agent_project_id` 选填；`resource_type` 缺省值由 `agent` 改为 `api`；AGENT 不再产出 TTFT；`agentarts_probe_export_*` 自监控指标不再上报；旧的累计型指标默认不再上报；`metrics.stateMetrics` / `stateScope` 已废弃。详见接入指导「从旧版本升级」。

**版本兼容**：项目维度属性是 1.0.2 之后的版本才具备的能力；1.0.2 及更早版本不携带 `agentarts.*` 属性。平台侧按项目维度过滤时须容忍这些属性缺失；旧版本 span 可按 `service.name` / `gen_ai.resource.id` 归属资源，或按 `gen_ai.conversation.id` 过滤。

## 隐私与数据外发（重要）

本插件会把 DSH 运行时数据发送到远端 AgentArts 平台。**请在启用前确认这些内容可以外发**。

| 类别 | 具体字段 | 说明 |
|---|---|---|
| 会话内容 | `gen_ai.input.messages`、`gen_ai.output.messages` | 用户消息与助手回复的文本 |
| 系统提示词 | `gen_ai.system_instructions` | 会话使用的 system prompt，可能含内部指令 |
| 工具调用 | `gen_ai.tool.call.arguments`、`gen_ai.tool.call.result` | 工具参数与返回结果原文 |
| 记忆调用 | `gen_ai.memory.input.messages`、`gen_ai.memory.output.messages` | 记忆数据面请求 / 响应正文（受 `captureMessageContent` 与 `maxContentChars` 约束） |
| 设备标识 | `user.id` | 未配置时取主机名 |
| 会话标识 | `gen_ai.session.id` | 会话 ID |
| 项目维度标识 | `agentarts.user.id`、`agentarts.project.id`、`agentarts.workspace.id`、`agentarts.channel.id` | 来自沙箱环境变量 `AGENTARTS_*`（未设置则不上报；`agentarts.project.id` 在沙箱未注入时取配置项 `otel.agentarts_agent_project_id`） |
| 指标 Label | `user_id`、`conversation_id`、`agentarts_agent_project_id` | 指标（AOM）同样携带用户标识与会话 ID（高基数，设有基数上限）与智能体项目 ID；IAM 项目 ID 只用作 AOM 的 `projectid` 头，不作为 Label 上报 |

此外还会上报 span 结构、耗时、token 用量、模型名等运行指标——这些不含内容文本。

关闭内容采集**不影响**指标：调用量、错误分类、耗时、TTFT、Token 用量与会话 ID、用户标识仍会作为指标上报。

**如果会话中可能出现敏感信息**（源码、内部文档、临时粘贴的凭据），请在 `config.json` 中关闭内容采集：

```json
{ "features": { "captureMessageContent": false } }
```

关闭后仍上报 trace 结构与性能指标，只是不含上述消息、提示词、工具参数与结果文本。该开关支持热重载，改完即生效，无需重启。

建议同时显式设置 `user.id`（不配置时取主机名，会造成主机名外发）并避免在会话中粘贴真实凭据。

**凭据处理**：配置脚本写入 `config.json` 后会自动收紧文件权限（Windows 仅保留当前用户 / SYSTEM / Administrators；Linux / macOS `chmod 600`），历史备份同样处理并只保留最近 5 份（备份同样含明文凭据）。凭据也可通过环境变量 `DSH_AGENTARTS_APM_TOKEN` 提供，避免出现在命令行。安全审查范围与残余风险见 [SECURITY-NOTES.md](SECURITY-NOTES.md)。

## 数据流

```
DSH 运行时 ── session/created|event|disposed、llm/stream ──▶ coordinator
                                                              │ EventRecord（gen_ai.* 规范字段）
                                                              ▼
                                                         otel-reporter
                                                         ├─ APM（trace，OTLP gRPC）
                                                         │    invoke_agent
                                                         │      └─ react step
                                                         │            ├─ chat <model>
                                                         │            ├─ execute_tool <tool>
                                                         │            │     └─ memory.*
                                                         │            └─ memory.*
                                                         └─ AOM（metric，OTLP gRPC）
                                                              周期增量 Gauge（见「Metric」）
```

## 仓库结构

```
├── src/
│   ├── plugin.ts                  # 插件入口：订阅 session 事件 + 拦截 llm/stream，装配 fetch 补丁
│   ├── coordinator.ts             # 事件协调器：session/turn/step/LLM/tool/memory 生命周期 → EventRecord
│   ├── otel-reporter.ts           # OTel 上报层入口（再导出 src/otel/ 的对外符号）
│   ├── otel/                      # 上报层：trace.ts / spans.ts / metrics.ts / shutdown.ts / pipeline.ts
│   ├── metrics/                   # 指标聚合：aggregator / error-type / producer / types
│   ├── memory/                    # 记忆观测：operations（URL 映射）、fetch-patch（globalThis.fetch 补丁）
│   ├── project-attributes.ts      # 项目维度 span 属性（进程级 + 请求级）
│   ├── content-limit.ts           # span 内容属性长度上限
│   ├── health.ts                  # 探针自监控（health.json）
│   ├── export-resend.ts           # trace 导出失败的内存缓冲
│   ├── mapping.ts                 # DSH 消息 → gen_ai 规范字段映射
│   ├── config.ts                  # 配置加载 / 校验 / 环境变量覆盖
│   ├── logger.ts                  # 按日日志、凭据脱敏、告警限频
│   ├── probe-version.generated.ts # 版本号（构建注入）
│   └── test/                      # 单元测试（node --test）
├── configure/                     # 配置脚本（dsh-agentarts-plugin.ps1 / .sh）
├── scripts/                       # pack / e2e-smoke / e2e-harness / release / publish-market-pages
├── docs/                          # 接入指导、指标上报说明、指标定义、告警最佳实践、DFX checklist
├── market/index.json              # 插件市场索引
├── build.mjs                      # 版本注入 + esbuild 打包
├── cordis.patch.yml               # DSH bundle 补丁
├── config.example.json            # 运行配置模板（JSONC）
├── CHANGELOG.md                   # 变更日志
└── dist/plugin.mjs                # 构建产物（单文件 ESM bundle，发布内容）
```

## 开发与验证

```sh
npm install        # 安装开发依赖（运行时依赖全部内联进 dist/plugin.mjs）
npm run build      # tsc + esbuild：编译测试并重新生成 dist/plugin.mjs（入库的分发产物，改了 src 必须重新构建）
npm test           # 单元测试（node --test）
npm run e2e        # 端到端冒烟：本地 OTLP gRPC 接收端 + 隔离 HOME 的子进程
npm run e2e:live   # 平台侧回查：用账号 AK/SK 调 AgentArts 观测接口确认调用链已入库（需凭据，缺失时自动跳过）
```

`npm run e2e` 不需要任何凭据，也不访问真实网络：它启动一个本地 OTLP gRPC 接收端，在临时目录作为 HOME 的子进程里加载 `dist/plugin.mjs`，把 APM / AOM 指向本地接收端，模拟一轮对话（LLM 流式调用 + 工具调用，期间向本地「记忆数据面」发起 memory 调用）后卸载插件，断言调用链层级、span 属性、指标名与取值、鉴权 metadata、`health.json` 计数、卸载后 `globalThis.fetch` 已还原，以及日志里没有凭据。它验证「数据按 OTLP 协议发出且结构正确」；真实平台的入库由 `npm run e2e:live` 回查（见下）。

`npm run e2e:live` 用账号 AK/SK 回查真实平台，替代「到观测页打开 span 详情逐个核对属性、到 AOM 控制台确认指标」的手工步骤。默认 verify 模式只回查：在真实 DSH 里完成一轮对话后，把该会话 ID 传进去（`npm run e2e:live -- --session=<会话ID>`），脚本先调 AgentArts 观测接口（`ListOpsTrace` / `ShowOpsTrace`）找到这次会话的根 span、拉整棵调用链，断言 span 类型、`invoke_agent` 根 span、`gen_ai.conversation.id` 等属性与层级完整性；再以会话 ID 过滤 AOM Prometheus 实例里的 `genai_call_count` / `genai_token_usage_count`，断言 `span_kind` 集合、`resource_id` Label、`model_name` 只出现在 LLM 序列上、Token 指标只出现在 LLM 上且 `usage_type` 限于 `input` / `output` / `cache_read` / `cache_creation`；最后写出 `e2e-live-result.json` 供联调报告引用。`--mode=harness` 先用 `e2e-harness.mjs` 向真实网关发一轮模拟对话再回查，验证「探针 → 平台 → 回查」闭环：数据来自当前构建的探针，所以仍携带 `agentarts_project_id` Label 即判失败，并逐项核对 Token 取值与模拟用量一致（verify 模式回查的会话来自真实宿主里安装的探针，旧版本仍携带该 Label 时只提示）。AK/SK 只从环境变量 `HUAWEICLOUD_SDK_AK` / `HUAWEICLOUD_SDK_SK` 读取，与探针的上报凭证无关；AOM 查询以账号在该区域的 IAM 项目为准，脚本通过 IAM 自动解析；缺少凭据或未安装 SDK 时打印 skip 并以 0 退出，普通 CI 不受影响。

`npm run release` 走发布流水线：构建 → 产物漂移校验 → 测试 → 打包清单校验 → 生成插件市场索引。
