# agentarts-instrumentation-dsh

DSH（DeepSeek Harness）可观测插件：采集 DSH 运行时的 **trace**（会话/turn/step、LLM 调用、工具调用、子 agent 串联）与 **metric**（调用量、错误、耗时、TTFT、Token 等周期增量指标），经 OTLP gRPC 上报华为云 **AgentArts** 平台的 **APM** 与 **AOM**。

> 面向最终用户的完整接入流程（获取参数 → 安装 → 配置 → 重启 → 验证 → 常见问题）见
> [docs/接入指导.md](docs/接入指导.md)；其中「AI 辅助接入」章节内嵌了按操作系统区分的
> 提示词，可整段粘贴给 AI 代为完成接入。本文档偏工程实现与仓库说明。
> 各版本的变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 仓库结构

```
├── src/                        # TypeScript 源码（运行时代码全部内联打包，依赖仅 devDependencies）
│   ├── plugin.ts               # 插件入口：服务类默认导出，订阅 session 事件 + 拦截 llm/stream
│   ├── coordinator.ts          # 事件协调器：session/turn/step/LLM/tool 生命周期 → AgentArts EventRecord
│   ├── otel-reporter.ts        # OTel 上报层入口：initOtel 编排 APM / AOM 两条通道，并再导出 src/otel/ 的对外符号
│   ├── otel/                   # 上报层实现（按 trace / 指标 / 关闭流程拆分）
│   │   ├── pipeline.ts         #   两条通道与关闭流程共用：管线类型与共享状态、导出包装（有界重试、取消在途导出）、健康快照
│   │   ├── trace.ts            #   调用链通道（APM）：导出器、按字节分批、失败批次内存缓冲补报、处理器链
│   │   ├── spans.ts            #   EventRecord → span 层级（invoke_agent / react step / chat / execute_tool）
│   │   ├── metrics.ts          #   指标通道（AOM）：导出器、失败数据块补发、周期增量指标、旧的累计型指标
│   │   └── shutdown.ts         #   关闭流程：宿主关闭预算、最终导出、最终健康快照
│   ├── memory/                 # 记忆观测：fetch 补丁识别记忆插件发往 AgentArts memory 数据面的 REST 调用
│   │   ├── operations.ts       #   URL 路径 → memory.* operation 映射、失败分类
│   │   └── fetch-patch.ts      #   globalThis.fetch 补丁（非 memory 请求原样透传；内容采集；卸载还原）
│   ├── project-attributes.ts   # 项目维度 span 属性：沙箱环境变量 → agentarts.* 属性，注入每一个 span
│   ├── metrics/                # 指标聚合：周期增量累加器、error_type 映射、自定义 MetricProducer、状态指标采样
│   ├── health.ts               # 探针自监控：通道计数与健康快照（health.json / 日志摘要）
│   ├── export-resend.ts        # 调用链导出失败的内存缓冲：有界队列、退避补报、关闭时尽力清空
│   ├── mapping.ts              # DSH 消息结构 → AgentArts gen_ai 规范字段映射
│   ├── config.ts               # 运行配置加载（~/.dsh/plugins/<插件包名>/config.json，支持 JSONC）
│   ├── logger.ts               # 按日切分的文件日志（<outputDir>/logs/plugin-YYYY-MM-DD.log），凭据脱敏与告警限频
│   ├── probe-version.generated.ts  # 探针版本号（build.mjs 从 package.json 注入，勿手改）
│   └── test/                   # 单元测试（node --test；含 DFX 相关的脱敏、限频、失败窗口保留、缓冲补报、投影回退用例）
├── configure/                  # 配置脚本（只写 config.json，不安装插件）
│   ├── dsh-agentarts-plugin.ps1   # Windows
│   └── dsh-agentarts-plugin.sh     # Linux / macOS / WSL
├── scripts/pack.mjs            # npm pack 后归一化 tgz 文件名
├── scripts/e2e-smoke.mjs       # 端到端冒烟：本地 OTLP gRPC 接收端 + 隔离子进程（npm run e2e；含沙箱环境变量场景）
├── scripts/e2e-harness.mjs     # 冒烟子进程：加载 dist/plugin.mjs，用仿 DSH 上下文模拟一轮对话（含记忆数据面调用）
├── build.mjs                   # 版本注入 + esbuild 打包
├── cordis.patch.yml            # DSH bundle 补丁：插入插件行
├── locale/{en,zh}.json         # 插件管理器显示元数据（meta.title / meta.description）
├── icon.svg                    # 插件图标
├── config.example.json         # 运行配置模板（带注释的 JSONC）
├── CHANGELOG.md                # 变更日志（各版本的变更、指标契约变化与验证状态）
└── dist/plugin.mjs             # 构建产物：单文件 ESM bundle（发布内容）
```

## 数据流

```
DSH 运行时 ── session/created|event|disposed、llm/stream ──▶ coordinator
                                                              │ 聚合为 EventRecord（gen_ai.* 规范字段）
                                                              ▼
                                                        otel-reporter
                                                              │
                                                              ▼
                                                    APM（trace，OTLP gRPC）
                                                     span：invoke_agent
                                                           └─ react step
                                                                 ├─ chat <model>
                                                                 ├─ execute_tool <tool>
                                                                 │     └─ memory.search_memories   ← 记忆工具执行过程中发起的数据面调用
                                                                 └─ memory.add_messages           ← recall 检索 / 写入路径（会话销毁后的写入是独立根 span）
                                                               │  调用结束时即时累计指标事件
                                                               ▼
                                                     AOM（metric，OTLP gRPC）
                                                     周期增量 Gauge：genai_call_count、genai_call_errors_count、
                                                       genai_call_duration_seconds_*、genai_time_to_first_token_seconds_*、
                                                       genai_token_usage_count、agent_*
```

- **trace 结构**：每个 turn 一个 `invoke_agent` root span，其下按 step 组织 `react step`，包含 `chat <model>`（LLM 调用）与 `execute_tool <tool>`（工具调用）；`features.linkSubagentTrace` 开启时，子 agent 的 root span 以父 trace 为 parent。
  安装记忆插件（`dsh-agentarts-memory`）后，探针识别它发往 AgentArts memory 数据面的 REST 调用并生成 `memory.*` 子 span
  （`gen_ai.span.kind=MEMORY`），按发起位置挂在 `execute_tool` / `react step` / 根 span 之下；会话销毁后推送的调用是独立根 span。
  由 `features.memory.enabled` 控制（默认开启）。

- **指标**：LLM / 工具 / 步骤 / turn 每次结束都即时累计，每个上报周期（默认 60 秒，周期边界与 UTC 整分对齐）以**周期增量 Gauge** 导出
  `genai_call_count`、`genai_call_errors_count`（`error_type`）、`genai_call_duration_seconds_{sum,bucket}`、
  `genai_time_to_first_token_seconds_{sum,bucket}`（仅 LLM）、`genai_token_usage_count`（`usage_type`，仅 LLM；经确认 AGENT 不上报回合累计 Token）。
  探针只上报这 7 个指标：不上报 CPU / 内存使用率等状态类指标（与 openjiuwen 保持一致），自身的导出次数与导出失败次数也只在
  本机 `health.json` 与日志中查看（`agentarts_probe_export_*` 自监控指标已下线）。
  记忆数据面调用同样计入 `span_kind=MEMORY` 的序列（失败归 `memory_error`）。
  公共 Label 为 Span 属性的去点号投影（`resource_id`、`resource_type`（缺省 `api`）、`user_id`、`conversation_id`、
  `agentarts_project_id`（IAM 项目 ID）、`agentarts_agent_project_id`（智能体项目 ID，选填）、`probe_version`），并用 `span_kind` 区分 `AGENT` / `LLM` / `TOOL` / `STEP` / `MEMORY`。
  空闲周期只为 `genai_call_count` 上报值为 0 的心跳序列（区分「无数据」与「调用量为零」）；错误数、耗时、TTFT 与 Token 只在周期内出现对应调用时上报，
  不补 0。`conversation_id` / `user_id` 有基数上限。指标随 AOM 通道上报，
  完整口径、`error_type` 映射与配置见 [docs/指标上报说明.md](docs/指标上报说明.md)。

#### 子 agent trace 串联的边界

子 agent 的 root span 以**父 turn 正在进行中的 root span** 为 parent。父 turn 结束后，它注册的父子关联即被释放，因此：

- **父 turn 进行中启动的子 agent** → 与父 trace 同链路，层级正确。
- **父 turn 结束后才启动的子 agent**（例如父委派后立即返回、子 agent 在后台继续长跑）→ **不会串联**，子 agent 形成独立 trace。

这是当前实现的有意取舍：串联只依赖父 turn 存活期间建立的关联，不做跨 turn 缓冲。

无论是否串联，子 agent 的 span 都会带 `dsh.session.parent_id` 属性，因此**仍可按父会话 ID 过滤或聚合子 span**——即使它们落在不同 trace 中。

**span 命名**：子 agent 收到 `subagent/catalog` 名称时用该名称（如 `invoke_agent researcher`）；拿不到名称时统一兜底为 `invoke_agent subagent`，不会回退成父 agent 的名字——否则父子 span 同名，在 APM 列表里无法区分。

若场景中存在"父 turn 结束后子 agent 才启动"的异步委派，分析时请以 `dsh.session.parent_id` 为准，而非仅看 trace 层级。

## 运行配置

运行时读取 `~/.dsh/plugins/agentarts-instrumentation-dsh/config.json`（支持 `//` 注释），字段说明见 [config.example.json](config.example.json)。要点：

- `enabled`：总开关（false 时不采集）。
- `otel.*`：APM / AOM 端点、认证信息与 AgentArts 控制台参数；`agentarts_agentops_otel_agent_apm_enable` 控制 trace 上报，
  `agentarts_agentops_otel_agent_aom_enable` 控制指标上报（AOM 还需要接入码、Prometheus 实例 ID、`agentarts_project_id`（IAM 项目 ID）与 `agent_resource_id`；
  `agentarts_agent_project_id`（智能体项目 ID）为选填，运行在 AgentArts 沙箱时由平台注入的环境变量 `AGENTARTS_AGENT_PROJECT_ID` 提供）。
- `metrics.*`：指标上报周期（边界与 UTC 整分对齐）、`conversation_id` / `user_id` 基数上限、
  旧指标过渡期双发开关（`legacyMetrics`，默认关闭）。修改后需重启 DSH。
- **升级注意**：已开启 AOM（指标）的用户升级后需补配 `agentarts_project_id`（IAM 项目 ID）与 `agent_resource_id`（均为必填）；
  `agentarts_agent_project_id`（智能体项目 ID）为选填，未配置时该 Label 按空值上报；
  `resource_type` 的缺省值由 `agent` 改为 `api`，需要沿用旧取值的用户请显式配置 `otel.resource_type: "agent"`；
  AGENT 不再产出 TTFT 指标（Token 仍只对 LLM 上报）；探针自监控指标 `agentarts_probe_export_*` 不再上报，依赖它的看板与告警需要移除；
  旧的累计型指标默认不再上报；详见 [docs/接入指导.md](docs/接入指导.md) 的「从旧版本升级」。
- `features.captureMessageContent`：是否采集消息内容（关闭后不上报 `gen_ai.input/output.messages`、工具参数/结果文本等）。配置脚本可直接切换：`-NoMessageContent` / `--no-message-content`（关闭）、`-CaptureMessageContent $true` / `--capture-message-content true`（开启）。关闭时 `skill` 工具仍会上报**仅含技能名**的参数，用于技能维度识别。
- `features.debug`：开启后写 DEBUG 明细日志。
- `features.logRetentionDays`：按天保留 `data/logs` 日志，超期自动删除（默认 14，`0` 关闭清理）。
- `features.maxContentChars`：每个内容属性（输入 / 输出消息、工具参数与结果）的字符预算，默认 200000，`0` 不限制，热生效。超出时优先保留最新的内容，较早的内容被截断（末尾带标记）或省略，避免超大上下文或工具结果让单个 span 超过服务端接收上限；截断与省略的次数见 `health.json` 的 `content` 字段。
- `features.memory.enabled`：记忆观测开关，默认 `true`。开启时探针包装 `globalThis.fetch`，按 URL 路径 `/v1/core/spaces/` 识别记忆插件发往 AgentArts memory 数据面的调用（其余请求原样透传），上报 `memory.*` 子 span 与 `MEMORY` 指标；关闭（或插件卸载）时还原原始 `fetch`。热生效；请求 / 响应体内容受 `captureMessageContent` 与 `maxContentChars` 约束。探针不新增任何数据面配置（端点与密钥由记忆插件管理）。

**启动校验**：插件加载时对 config.json 做字段校验，问题以 `[agentarts-dsh] config warning [字段]: ...` 形式输出到 DSH 主日志与文件日志：未知键给出最近键拼写建议（如 `agent_nam` → `agent_name`）、APM 开启但必填项缺失、已废弃的 `resource_version`（资源版本统一取 DSH 版本，配置里写了会被忽略）、`features` 字段类型错误等。均为告警级，不阻止运行。

**热重载**：运行期修改 config.json 后（300ms 防抖），`features.*`（debug / captureMessageContent / linkSubagentTrace / logRetentionDays / maxContentChars / memory.enabled）与 `agent_name` 即时生效，无需重启；`otel`、`metrics`、`enabled`、`outputDir`、`user.id` 的变更只提示「需重启 DSH 生效」（OTel 管线、指标设置与 userId 在构造期绑定）。解析失败时保持当前配置并告警。编辑器原子保存（临时文件 rename 覆盖）或先删除再重建 config.json 都能继续跟踪；文件长时间不存在时会提示热重载已失效，需重启 DSH。

**故障隔离**：探针的任何异常都不会影响 DSH 会话——事件处理、span 构建、指标记录各自捕获异常；初始化失败时插件保持惰性并在 DSH 主日志给出原因；同一进程内若出现第二个探针实例，新实例会先让旧实例停止上报，避免双倍数据。关闭 DSH 时宿主只给插件 5 秒时间卸载，探针据此把最终导出的预算限制在 3 秒内，不会拖住退出。

**自监控**：运行期间把健康快照写到 `<outputDir>/health.json`（每次导出后更新），内容包括两条通道各自「入队 / 已导出 / 导出成功与失败次数 / 重试次数 / 丢弃数 / 队列深度 / 最近一次成功与失败时间及原因」，以及探针自身的异常计数和指标基数折叠次数；字段说明见 [docs/接入指导.md](docs/接入指导.md) 的「健康自检」。导出失败不会立即丢失：指标导出失败的数据块保留原始时间范围，在下一次导出前逐块单独补发（分块部分成功时只补发未成功的块），连续失败的导出累积超过 50 个单元才丢弃；被后端永久拒绝的数据（如 AOM 只接受时间戳递增的样本，补发时返回 `out of order sample`）不重试，直接丢弃并计入 `dropped`；调用链重试耗尽的批次进入内存缓冲（默认最多 4096 条 / 32 MiB，缓存 30 分钟），网络恢复后按先进先出补报。两者都只有 `dropped` 增长才表示有数据丢失。

探针的 DFX（可靠性、可观测性、安全、性能、兼容性、可测试性、可维护性、可运维性）逐项评估与证据见 [docs/probe-dfx-checklist.md](docs/probe-dfx-checklist.md)。

**项目维度属性**：从运行沙箱的环境变量读取 `AGENT_VERSION`、`AGENTARTS_AGENT_PROJECT_ID`、`AGENTARTS_WORKSPACE_ID`、`AGENTARTS_USER_ID`、`AGENTARTS_CHANNEL_ID`，写入每一个上报 span 的 attributes（`agentarts.agent.version`、`agentarts.project.id`、`agentarts.workspace.id`、`agentarts.user.id`、`agentarts.channel.id`），根 span 与各级子 span 全部携带；未设置的变量不写空属性。其中 `AGENT_VERSION` 是进程级常量，插件初始化时读取一次；其余 4 个是请求级变量，**每轮对话开始时重新读取**并只用于该轮的根 span、各级子 span 与该会话之后的独立 `memory.*` span（托管运行时复用同一个 DSH 进程逐轮切换用户 / 渠道时，各轮带上自己的取值，本轮缺失的变量不沿用其他轮）。其中 `agentarts.project.id` 是**智能体项目 ID**，沙箱未注入 `AGENTARTS_AGENT_PROJECT_ID` 时取配置项 `otel.agentarts_agent_project_id`，同时也是指标选填 Label `agentarts_agent_project_id` 的取值（两者都没有时该 Label 按空值上报）。配置项 `otel.agentarts_project_id`（**IAM 项目 ID**）另外写入 span 属性 `gen_ai.project.id`（指标 Label `agentarts_project_id` 对应的 span 属性），它与 `agentarts.project.id` 是两个独立属性，取值不同。详见接入指导「项目维度属性」。

**版本兼容**：项目维度属性是 **1.0.2 之后的版本**才具备的能力，**1.0.2 及更早的已发布版本不携带 `agentarts.*` 属性**（即使沙箱已设置环境变量）。平台侧按项目维度过滤、聚合时须容忍这些属性缺失；旧版本插件的 span 可按 `service.name` / `gen_ai.resource.id` 归属资源，或按会话标识 `gen_ai.conversation.id` 过滤。插件日志中的 `project span attributes:` 行只记录已读到的属性键名与缺失的变量名，不记录环境变量的值。

配置由安装脚本从命令行参数生成/合并（保留无关字段，写入前备份）；也可手工维护。

**凭据处理**：脚本写入 `config.json` 后会自动收紧文件权限（Windows 下移除继承，仅保留当前用户、SYSTEM、Administrators；Linux/macOS 下 `chmod 600`），历史备份同样处理，并只保留最近 5 份备份——备份同样含明文凭据。凭据也可以通过环境变量 `DSH_AGENTARTS_APM_TOKEN` 提供，避免出现在命令行（会被 shell 历史与进程列表记录）。

安全审查的范围、已修复问题与残余风险见 [SECURITY-NOTES.md](SECURITY-NOTES.md)。

## 开发与验证

```sh
npm install        # 安装开发依赖（运行时依赖全部内联进 dist/plugin.mjs）
npm run build      # tsc + esbuild：编译测试并重新生成 dist/plugin.mjs（入库的分发产物，改了 src 必须重新构建）
npm test           # 单元测试（node --test）
npm run e2e        # 端到端冒烟：本地 OTLP gRPC 接收端 + 隔离 HOME 的子进程，验证真实产物的双通道导出
```

`npm run e2e` 不需要任何凭据，也不访问真实网络：它启动一个本地 OTLP gRPC 接收端，在临时目录作为 HOME 的
全新子进程里加载 `dist/plugin.mjs`，用环境变量把 APM / AOM 两路指向本地接收端，模拟一轮对话
（LLM 流式调用 + 工具调用，期间向本地「记忆数据面」发起三次 memory 调用）后卸载插件，然后断言调用链层级
（`invoke_agent → react step → chat / execute_tool`，以及 `memory.*` 子 span 挂在 `execute_tool` / `react step` 之下、
会话销毁后的调用为独立根 span）、span 属性、指标名与取值（含 `span_kind=MEMORY`）、鉴权 metadata、`health.json` 的计数、
卸载后 `globalThis.fetch` 已还原，以及日志里没有凭据。它验证的是「数据按 OTLP
协议发出且结构正确」；对真实 AgentArts 平台的入库仍按接入指导手工验证一次。

冒烟的第二轮按 AgentArts 平台注入运行沙箱的方式设置 5 个项目维度环境变量（`AGENT_VERSION`、`AGENTARTS_*`），
断言每一个导出的 span（根 span 与各级子 span）都带 `agentarts.*` 属性且取值与环境变量一致、`agentarts.project.id`
与配置项产生的 `gen_ai.project.id` 互不覆盖、AOM 的 `projectid` 头仍取自配置项、插件日志不记录环境变量的值；
两轮都断言每个指标数据点同时带 `agentarts_project_id`（IAM 项目 ID，必填）与 `agentarts_agent_project_id`（智能体项目 ID，选填）两个公共 Label（后者沙箱变量优先于配置项）；
第一轮不注入这些变量，断言 span 上只出现由配置项回填的 `agentarts.project.id`。这覆盖的是「沙箱环境变量 → 项目维度属性」的
本地产物级验证；真实沙箱中的验证步骤见接入指导「项目维度属性」。

## 隐私与数据外发（重要）

本插件会把 DSH 运行时数据发送到远端 AgentArts 平台。**请在启用前确认这些内容可以外发**。

**默认会上报的内容**：

| 类别 | 具体字段 | 说明 |
|---|---|---|
| 会话内容 | `gen_ai.input.messages`、`gen_ai.output.messages` | 用户消息与助手回复的文本 |
| 系统提示词 | `gen_ai.system_instructions` | 会话使用的 system prompt，可能含内部指令 |
| 工具调用 | `gen_ai.tool.call.arguments`、`gen_ai.tool.call.result` | 工具参数与返回结果原文 |
| 设备标识 | `user.id` | 未配置时取主机名 |
| 会话标识 | `gen_ai.session.id` | 会话 ID |
| 项目维度标识 | `agentarts.user.id`、`agentarts.project.id`、`agentarts.workspace.id`、`agentarts.channel.id` | 来自沙箱环境变量 `AGENTARTS_*` 的用户/项目/工作空间/渠道标识（未设置则不上报；`agentarts.project.id` 在沙箱未注入时取配置项 `otel.agentarts_agent_project_id`） |
| 指标 Label | `user_id`、`conversation_id`、`agentarts_project_id`、`agentarts_agent_project_id` | 指标（AOM）同样携带用户标识与会话 ID（高基数，设有基数上限），以及 IAM 项目 ID 与智能体项目 ID |

此外还会上报 span 结构、耗时、token 用量、模型名等运行指标——这些不含内容文本。
关闭内容采集**不影响**指标：调用量、错误分类、耗时、TTFT、Token 用量与会话 ID、用户标识仍会作为指标上报。

**如果会话中可能出现敏感信息**（源码、内部文档、临时粘贴的凭据），请在
`config.json` 中关闭内容采集：

```json
{ "features": { "captureMessageContent": false } }
```

关闭后仍上报 trace 结构与性能指标，只是不含上述消息、提示词、工具参数与结果文本。
该开关支持热重载，改完即生效，无需重启。

建议同时显式设置 `user.id`（不配置时取主机名，会造成主机名外发；配置方法见接入指导「建议配置用户标识」）并避免在会话中粘贴真实凭据。

## 安装与配置

### 从 npm 安装（推荐）

也可在 DSH 插件市场安装：**Plugins → Discover → Add index source**，填入
`https://huaweicloud.github.io/agentarts-instrumentation-js/market/index.json`。

```bash
# web 形态
dsh plugin --profile web add agentarts-instrumentation-dsh

# 预发布通道（如需 rc 版本）
dsh plugin --profile web add agentarts-instrumentation-dsh@rc
```

```powershell
# Windows 同理
dsh plugin --profile web add agentarts-instrumentation-dsh
```

desktop profile 由客户端独占管理，请在 **Plugins → Add plugin** 中安装。

### 从发布产物 / Git 仓库安装

见 [接入指导](docs/接入指导.md) 的「步骤一：安装插件」。

### 配置

安装后运行包内配置脚本写入接入信息：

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

配置完成后**重启 DSH** 生效；容器场景也可完全用环境变量提供配置，见接入指导「容器化部署」。
