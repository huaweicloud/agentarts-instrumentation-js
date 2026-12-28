# AgentArts 指标 AOM 告警配置最佳实践

更新时间：2026-12-22

本文面向使用 AgentArts 指标的用户，说明如何在 AOM（应用运维管理）上把 `genai_*` / `agentarts_*` 指标配置成可用、可维护的告警。指标名称与维度见《智能体观测指标字段映射》，看板图表与指标的对应见《智能体观测指标应用说明》；告警用的统计口径与 PromQL 统一放在本文第 4 章。

AOM 侧的操作与参数以[《创建AOM指标告警规则》](https://support.huaweicloud.com/usermanual-aom2/mon_01_0008.html#section2)为准，本文只给出与本套指标匹配的取值建议与可直接复制的 PromQL。

---

## 1. 适用范围与前置条件

| 项目 | 要求 |
|---|---|
| 指标来源 | AgentArts 探针按周期上报的 `genai_call_count`、`genai_call_errors_count`、`genai_call_duration_seconds_*`、`genai_time_to_first_token_seconds_*`、`genai_token_usage_count`（CPU / 内存使用率等状态类指标不在其列，见 4.6 的说明） |
| AOM 侧入口 | [AOM 2.0 控制台](https://console.huaweicloud.com/aom2) → 告警中心 > 告警规则（详见 1.1） |
| 指标配置方式 | **语法模式（PromQL）**。本套告警几乎全是“分子/分母比值”“分位数”“样本数门槛”，交互模式无法表达 |
| 承载指标的实例 | AOM 中名为 `AgentArts` 的 Prometheus 实例。AgentArts 接入观测后默认自动创建，创建规则时直接选择，**不要手工新建实例** |
| 上报周期 | 30 秒或 60 秒，且与采集侧抓取周期一致 |
| 规则数量 | AOM 指标/事件/应用性能监控告警规则默认合计上限 3000 条，按“项目级规则 + 分组”设计，不要按会话建规则 |

### 1.1 默认实例与常用链接

AgentArts 接入观测后，会在 AOM 中自动创建一个名为 `AgentArts` 的 Prometheus 实例，`genai_*` / `agentarts_*` 指标都存放在这个实例里。配置告警时选它即可，不需要自己建 Prometheus 实例，也不要把规则建在别的实例上。

| 用途 | 入口 |
|---|---|
| AOM 2.0 控制台 | [console.huaweicloud.com/aom2](https://console.huaweicloud.com/aom2) |
| 创建告警规则 | 控制台 → 告警中心 > 告警规则 → “Prometheus监控”页签 → 创建告警规则 |
| 查询指标 | 控制台 → 指标浏览，实例选 `AgentArts` |
| 确认实例存在 | 控制台 → Prometheus监控 > 实例列表，实例名 `AgentArts` |
| 官方文档：创建AOM指标告警规则 | https://support.huaweicloud.com/usermanual-aom2/mon_01_0008.html |
| 官方文档：AOM告警监控概述 | https://support.huaweicloud.com/usermanual-aom2/mon_01_0005.html |
| 官方文档：普罗语句说明（PromQL 语法） | https://support.huaweicloud.com/usermanual-aom2/mon_01_0043.html |
| 官方文档：创建AOM告警通知规则 | https://support.huaweicloud.com/usermanual-aom2/mon_01_0015.html |
| 官方文档：告警分组 / 抑制 / 静默规则 | [分组](https://support.huaweicloud.com/usermanual-aom2/mon_01_0019.html) / [抑制](https://support.huaweicloud.com/usermanual-aom2/mon_01_0020.html) / [静默](https://support.huaweicloud.com/usermanual-aom2/mon_01_0021.html) |
| 官方文档：管理Prometheus实例 | [mon_01_0072](https://support.huaweicloud.com/usermanual-aom2/mon_01_0072.html) |
| 官方文档：查看AOM告警或事件 | https://support.huaweicloud.com/usermanual-aom2/mon_01_0011.html|

如果实例下拉列表中看不到 `AgentArts`，依次检查：AgentArts 侧观测接入是否完成并产生过数据；控制台 region 是否与 AgentArts 实例所在 region 一致；当前账号是否具备 AOM 的查看/编辑权限。

---

## 2. 配置前必须确认的 4 件事

### 2.1 指标是周期增量 Gauge，不是计数器

每 30 秒（或 60 秒）重新从零累计，因此：

- 一律用 `sum_over_time(...[窗口])` 求窗口总量；
- **禁止** `rate()`、`increase()`、`irate()`——对 Gauge 求速率会得到 0、NaN 或无意义的值；
- 分位数必须用 `histogram_quantile` 配合 `sum_over_time(..._bucket[窗口])`，且聚合时保留 `le`。

### 2.2 检查频率与上报周期对齐

| 上报周期 | 建议检查频率 | 说明 |
|---|---|---|
| 30 秒 | 30 秒（或 15 秒） | 检查频率比上报周期更密不会提高分辨率，只会重复计算同一份数据 |
| 60 秒 | 60 秒 | 秒级监控能力受上报周期限制，最快也就是“周期 + 持续时间 + 通知耗时” |

AOM 支持 15/30 秒的固定间隔检查，但**告警时效的下限由指标上报周期决定**，不要用 15 秒检查去掩盖 60 秒的数据间隔。

### 2.3 零值上报与“无数据”语义

配置前要确认探针是否在**没有调用时也上报 0 值序列**，这决定“无数据”代表什么：

| 采集行为 | `absent_over_time` 的含义 | 规则怎么写 |
|---|---|---|
| 每周期必报（含 0） | 无数据 = 采集异常 | 可用 `absent_over_time` 判断中断，零调用用 `== 0` |
| 无调用就不报 | 无数据 = 空闲或异常，无法区分 | 不要用 `absent_over_time`，零调用类规则也不启用 |

本指南的规则统一按“有数据才计算”设计：窗口内没有数据时表达式返回空集、不会触发。探针或沙箱是否存活由平台侧存活监控负责，不要用业务指标的“无数据”替代。

### 2.4 AOM 能力边界

- **自然日累计不可直接表达**：PromQL 只能做滚动窗口，`[24h]` 是“近 24 小时”，不是“自然日 00:00 起”。预算类告警请明确标注“滚动 24 小时”，自然日口径用仪表盘的整点时间窗口查看。
- **无数据处理**：PromQL 模式的规则在无数据时表达式返回空集，不会误触发；基础指标规则的“数据不足事件”建议保持关闭，避免把空闲当成故障，也不要靠它兼职业务告警。
- **规则原始名称创建后不可修改**，先定命名规范再建。
- **标签/标注要与分组规则匹配**，否则降噪分组不生效。

---

## 3. 在 AOM 上创建一条告警规则

操作步骤与各字段含义以官方文档[《创建AOM指标告警规则》](https://support.huaweicloud.com/usermanual-aom2/mon_01_0008.html)为准；本节只给出针对本套指标的取值和一条完整示例。

### 3.1 参数映射

| AOM 参数 | 本方案取值 | 说明 |
|---|---|---|
| 规则类型 | 指标告警规则 | — |
| 指标配置方式 | 语法模式（PromQL） | 见 2.2 |
| Prometheus 实例 | `AgentArts`（AgentArts 接入后默认创建） | 不要手工新建；创建前先在“可观测指标浏览”中确认该实例能查到 `genai_call_count` |
| 默认规则 | 自定义输入本文 PromQL | 阈值比较必须写在表达式里（如 `... > 0.05`） |
| 告警级别 | 紧急 / 重要 / 次要 / 提示 | 分级见 4.1 |
| 维度变量 | 自动生成，只保留 `resource_id`、`model_name`、`span_kind` | 不要引入 `conversation_id`、`user_id` 等高基数维度 |
| 持续时间 | P1：2～5 分钟；P2：3～5 分钟；P3/P4：10 分钟 | 与“检查频率”配合，等价于“连续 N 个周期满足”；A2 例外，用 30 分钟 |
| 检查频率（高级设置） | 30 秒（上报 30 秒）或 60 秒（上报 60 秒） | 见 2.2 |
| 告警规则标签 | `service=agentarts`、`agent_id=<resource_id>`、`severity=P1` | 同步 TMS，用于搜索与分组 |
| 告警规则标注 | `runbook=<处置链接>`、`dashboard=<看板链接>` | 不同步 TMS，可在通知模板中引用 |
| 通知场景 | 告警触发时 + 告警恢复时 | 恢复通知必须开，否则无法确认恢复 |
| 告警方式 | 紧急/重要：直接告警；其余：告警降噪（分组规则） | 见第 6 章 |
| 通知模板 | 含规则名称、`${resource_id}`、当前值、Runbook | 变量名以 AOM 实际提供的为准 |

### 3.2 完整填写示例（AGENT 错误率）

| 字段 | 填写内容 |
|---|---|
| 规则原始名称 | `AgentArts-cs-bot-AGENT-error-rate-P1` |
| 规则显示名称 | `智能体客服-端到端错误率过高` |
| 描述 | 5 分钟内 AGENT 错误率 > 5% 且调用量 ≥ 20，持续 3 分钟 |
| 规则类型 | 指标告警规则 |
| 指标配置方式 | 语法模式（PromQL） |
| Prometheus 实例 | `AgentArts` |
| 默认规则 | 见 4.3 B1 的 PromQL |
| 告警级别 | 重要 |
| 持续时间 | 3 分钟 |
| 检查频率 | 30 秒 |
| 标签 | `service=agentarts`、`severity=P2`、`agent_id=<resource_id>` |
| 标注 | `runbook=<链接>` |

创建后到“告警中心 > 告警列表”确认规则状态为“生效中”。

---

## 4. 告警规则清单与可复制 PromQL

### 4.1 分级与响应时限

| 级别 | 适用场景 | 响应时限 | 通知方式 |
|---|---|---|---|
| 紧急 | 导出持续失败、端到端不可用 | 5 分钟 | 短信/语音/WeLink + 邮件 |
| 重要 | 端到端或模型错误率超阈值、P95 时延超 SLA、TTFT 恶化 | 30 分钟 | WeLink/邮件 |
| 次要 | 工具/记忆错误率、限流、Token 突增、滚动 24h 预算 | 4 小时 | 群通知/邮件 |
| 提示 | 资源水位、单次 Token 异常 | 次日处理 | 日报汇总 |

命名规范：`AgentArts-<资源名>-<场景>-<级别>`，序号见下表。规则原始名称不可改，先定规范。

### 4.2 P1 可用性

| 编号 | 告警项 | 指标 | 窗口 | 级别 | 持续时间 | 说明 |
|---|---|---|---|---|---|---|
| A1 | 数据导出持续失败 | `agentarts_probe_export_failure_count` | 5 分钟 | 紧急 | 2 分钟 | 重试耗尽即数据丢失 |
| A2 | 全链路零调用（可选） | `genai_call_count` | 30 分钟 | 次要 | 30 分钟 | 仅 7×24 生产智能体启用；空闲型智能体不要配 |

**A1 数据导出持续失败**

```promql
sum by (resource_id, channel) (
  sum_over_time(
    agentarts_probe_export_failure_count{
      resource_id="<agent-resource-id>"
    }[5m]
  )
) > 0
```

失败计数保留 `channel`，通知里能直接看出是调用链还是指标通道；窗口内出现重试耗尽的失败即视为数据丢失，需以探针本地缓冲为准核对补发。

**A2 全链路零调用（可选）**

```promql
sum by (resource_id) (
  sum_over_time(
    genai_call_count{
      resource_id="<agent-resource-id>",
      span_kind="AGENT"
    }[30m]
  )
) == 0
```

注意：只有探针每周期上报 0 值时，`== 0` 才稳定成立；否则该规则在无数据时不会触发，不要启用，存活判断交给平台侧监控。

### 4.3 P2 错误率

统一要求：**分母加 `clamp_min(...,1)` 防止除零，分子分母按同一组维度聚合，并用 `and` 加最小样本数**。

| 编号 | 告警项 | 窗口 | 起步阈值 | 最小样本 | 级别 | 持续时间 |
|---|---|---|---|---|---|---|
| B1 | AGENT 错误率 | 5 分钟 | > 5% | 20 次 | 重要 | 3 分钟 |
| B2 | LLM 错误率 | 5 分钟 | > 3% | 50 次 | 重要 | 3 分钟 |
| B3 | LLM 限流率 | 5 分钟 | > 1% | 50 次 | 次要 | 5 分钟 |
| B4 | TOOL 错误率 | 5 分钟 | > 10% | 20 次 | 次要 | 5 分钟 |
| B5 | MEMORY 错误率 | 5 分钟 | > 5% | 20 次 | 提示 | 10 分钟 |

**B1 端到端错误率**

```promql
(
  sum by (resource_id) (
    sum_over_time(
      genai_call_errors_count{span_kind="AGENT"}[5m]
    )
  )
  /
  clamp_min(
    sum by (resource_id) (
      sum_over_time(
        genai_call_count{span_kind="AGENT"}[5m]
      )
    ),
    1
  )
) > 0.05
and
sum by (resource_id) (
  sum_over_time(
    genai_call_count{span_kind="AGENT"}[5m]
  )
) >= 20
```

**B2 模型错误率**

```promql
(
  sum by (resource_id, model_name) (
    sum_over_time(
      genai_call_errors_count{span_kind="LLM"}[5m]
    )
  )
  /
  clamp_min(
    sum by (resource_id, model_name) (
      sum_over_time(
        genai_call_count{span_kind="LLM"}[5m]
      )
    ),
    1
  )
) > 0.03
and
sum by (resource_id, model_name) (
  sum_over_time(
    genai_call_count{span_kind="LLM"}[5m]
  )
) >= 50
```

**B3 限流率**

```promql
(
  sum by (resource_id, model_name) (
    sum_over_time(
      genai_call_errors_count{
        span_kind="LLM",
        error_type="rate_limit"
      }[5m]
    )
  )
  /
  clamp_min(
    sum by (resource_id, model_name) (
      sum_over_time(
        genai_call_count{span_kind="LLM"}[5m]
      )
    ),
    1
  )
) > 0.01
and
sum by (resource_id, model_name) (
  sum_over_time(
    genai_call_count{span_kind="LLM"}[5m]
  )
) >= 50
```

**B4 工具错误率**

```promql
(
  sum by (resource_id) (
    sum_over_time(
      genai_call_errors_count{span_kind="TOOL"}[5m]
    )
  )
  /
  clamp_min(
    sum by (resource_id) (
      sum_over_time(
        genai_call_count{span_kind="TOOL"}[5m]
      )
    ),
    1
  )
) > 0.10
and
sum by (resource_id) (
  sum_over_time(
    genai_call_count{span_kind="TOOL"}[5m]
  )
) >= 20
```

**B5 记忆错误率**：把 B4 两处 `span_kind="TOOL"` 改为 `span_kind="MEMORY"`，阈值改 `> 0.05`。

### 4.4 P2 时延

| 编号 | 告警项 | 窗口 | 交互式起点 | 任务型起点 | 最小样本 | 级别 | 持续时间 |
|---|---|---|---|---|---|---|---|
| C1 | AGENT P95 耗时 | 10 分钟 | 15 秒 | 60 秒 | 20 次 | 重要 | 5 分钟 |
| C2 | LLM P95 耗时 | 10 分钟 | 10 秒 | 30 秒 | 50 次 | 重要 | 5 分钟 |
| C3 | TTFT P95 | 10 分钟 | 2 秒 | 5 秒 | 20 次 | 重要 | 5 分钟 |
| C4 | 平均 TTFT | 10 分钟 | 1.5 秒 | 3 秒 | 20 次 | 次要 | 10 分钟 |

P95 窗口用 10 分钟（不低于 3 倍上报周期），不要用 1 分钟窗口算分位数——桶样本太少，P95 会剧烈跳动。

**C1 端到端 P95**

```promql
histogram_quantile(
  0.95,
  sum by (resource_id, le) (
    sum_over_time(
      genai_call_duration_seconds_bucket{span_kind="AGENT"}[10m]
    )
  )
) > 15
and
sum by (resource_id) (
  sum_over_time(
    genai_call_count{span_kind="AGENT"}[10m]
  )
) >= 20
```

**C2 模型 P95**：把 `span_kind` 改为 `LLM`，`by` 中加入 `model_name`，阈值按 4.4 表；`and` 侧的样本门槛同比加 `model_name`。

**C3 TTFT P95**

```promql
histogram_quantile(
  0.95,
  sum by (resource_id, model_name, le) (
    sum_over_time(
      genai_time_to_first_token_seconds_bucket{
        span_kind=~"AGENT|LLM"
      }[10m]
    )
  )
) > 2
and
sum by (resource_id, model_name) (
  sum_over_time(
    genai_time_to_first_token_seconds_bucket{
      span_kind=~"AGENT|LLM",
      le="+Inf"
    }[10m]
  )
) >= 20
```

**C4 平均 TTFT**

```promql
(
  sum by (resource_id, model_name) (
    sum_over_time(
      genai_time_to_first_token_seconds_sum{span_kind="LLM"}[10m]
    )
  )
  /
  clamp_min(
    sum by (resource_id, model_name) (
      sum_over_time(
        genai_time_to_first_token_seconds_bucket{
          span_kind="LLM",
          le="+Inf"
        }[10m]
      )
    ),
    1
  )
) > 1.5
and
sum by (resource_id, model_name) (
  sum_over_time(
    genai_time_to_first_token_seconds_bucket{
      span_kind="LLM",
      le="+Inf"
    }[10m]
  )
) >= 20
```

平均 TTFT 的分母必须是 `le="+Inf"` 桶（只统计实际产生首 Token 的流式调用），不能用 `genai_call_count`，否则非流式调用会把平均值拉低。

### 4.5 P3 成本

| 编号 | 告警项 | 起步条件 | 级别 | 持续时间 | 说明 |
|---|---|---|---|---|---|
| D1 | TPM 突增 | 当前 5 分钟 TPM > 3 × 近 1 小时 TPM 均值，且基线 ≥ 100 TPM | 次要 | 5 分钟 | 防止“空闲后恢复”误报；规则上线 1 小时内基线不完整，暂不启用 |
| D2 | 单次调用平均 Token 异常 | 当前 5 分钟均值 > 2 × 近 1 小时均值，且调用量 ≥ 20 | 提示 | 10 分钟 | 提示上下文膨胀或工具回灌 |
| D3 | 滚动 24h Token 超预算 | 近 24 小时 Token > 预算值 | 次要 | 10 分钟 | **滚动窗口，不是自然日** |

**D1 TPM 突增**

```promql
(
  sum by (resource_id, model_name) (
    sum_over_time(
      genai_token_usage_count{
        span_kind="LLM",
        usage_type=~"input|output"
      }[5m]
    )
  ) / 5
)
>
3 * (
  sum by (resource_id, model_name) (
    sum_over_time(
      genai_token_usage_count{
        span_kind="LLM",
        usage_type=~"input|output"
      }[1h]
    )
  ) / 60
)
and
(
  sum by (resource_id, model_name) (
    sum_over_time(
      genai_token_usage_count{
        span_kind="LLM",
        usage_type=~"input|output"
      }[1h]
    )
  ) / 60
) >= 100
```

两边都换算成 TPM（5 分钟总量 `/5`、1 小时总量 `/60`）再比较；`>= 100` 是基线门槛，单位为 TPM，用于避免低流量或“空闲后恢复”时误报。规则上线 1 小时内，1 小时窗口数据不完整、基线偏低，建议先观察流量再启用。

**D2 单次调用平均 Token**

```promql
(
  sum by (resource_id, model_name) (
    sum_over_time(
      genai_token_usage_count{
        span_kind="LLM",
        usage_type=~"input|output"
      }[5m]
    )
  )
  /
  clamp_min(
    sum by (resource_id, model_name) (
      sum_over_time(
        genai_call_count{span_kind="LLM"}[5m]
      )
    ),
    1
  )
)
>
2 * (
  sum by (resource_id, model_name) (
    sum_over_time(
      genai_token_usage_count{
        span_kind="LLM",
        usage_type=~"input|output"
      }[1h]
    )
  )
  /
  clamp_min(
    sum by (resource_id, model_name) (
      sum_over_time(
        genai_call_count{span_kind="LLM"}[1h]
      )
    ),
    1
  )
)
and
sum by (resource_id, model_name) (
  sum_over_time(
    genai_call_count{span_kind="LLM"}[5m]
  )
) >= 20
```

**D3 滚动 24 小时 Token 预算**

```promql
sum by (resource_id) (
  sum_over_time(
    genai_token_usage_count{
      span_kind="LLM",
      usage_type=~"input|output"
    }[24h]
  )
) > 500000000
```

`500000000` 按实际预算替换。要得到自然日累计，用 AOM 仪表盘的“整点时间”窗口，或按天导出后计算；不要把这个规则命名成“自然日”。

### 4.6 P4 资源水位（可选）

> DSH 探针（`agentarts-instrumentation-dsh`）为与 openjiuwen 保持一致，不再上报 `agent_cpu_utilization_ratio` 与
> `agent_memory_utilization_ratio`。下面两条规则对 DSH 探针不适用，只适用于仍上报这两项指标的探针。

| 编号 | 告警项 | 起步阈值 | 级别 | 持续时间 |
|---|---|---|---|---|
| E1 | CPU 使用率过高 | 10 分钟最大值 > 0.85 | 提示 | 10 分钟 |
| E2 | 内存使用率过高 | 10 分钟最大值 > 0.90 | 提示 | 10 分钟 |

**E1 CPU**

```promql
max by (resource_id) (
  max_over_time(
    agent_cpu_utilization_ratio{
      resource_id="<agent-resource-id>"
    }[10m]
  )
) > 0.85
```

E2 把指标换成 `agent_memory_utilization_ratio`，阈值 `0.90`。

前提：智能体不是以容器方式运行。若每个会话就是一个容器沙箱，CPU/内存直接用容器或 cgroup 指标，探针这套比率指标可以整体停用，避免两套口径。

### 4.7 一个建议不做的告警

**不要按会话或用户配置告警**（`by (conversation_id)` / `by (user_id)`）。每新增一个会话就新增一条时间序列，规则会变成“每次会话一个告警实例”，既噪声大又可能触碰 3000 条规则与序列基数上限。会话级异常用看板下钻排查，不进入告警通道。

---

## 5. 阈值与时间参数怎么定

### 5.1 起步值 → 校准值

| 规则类型 | 起步值 | 校准方法 |
|---|---|---|
| 错误率 | 3% / 5% / 10%（按 4.3） | 取上线后 7 天错误率的 P95 × 2，且不低于 1% |
| 时延 | 4.4 表中的交互式/任务型起点 | 取 7 天 P95 × 1.5，或业务 SLA 的 80% |
| Token 突增 | 3 × 1 小时均值 | 业务有明细预算时改用预算占比 |
| 资源 | CPU 85%、内存 90% | 按实际扩缩容水位调整 |

首次校正在上线第 2 周，之后按月复核。阈值写进规则描述，方便下一个人知道为什么是这个数。

### 5.2 持续时间与检查频率的组合

| 上报周期 | 检查频率 | P1 持续 | P2 持续 | P3/P4 持续 |
|---|---|---|---|---|
| 30 秒 | 30 秒 | 5 分钟（10 个点） | 3 分钟（6 个点） | 10 分钟（20 个点） |
| 60 秒 | 60 秒 | 10 分钟 | 5 分钟 | 10 分钟 |

原则：**持续时间 ≥ 3 × 上报周期**，否则单次抖动就会触发；**统计窗口 ≥ 3 × 上报周期**，分位数窗口建议 10 分钟。

### 5.3 最小样本数

没有样本门槛的比率告警是最常见的误报来源：一次失败除以一次调用就是 100%。

- AGENT / TOOL / MEMORY：窗口内 ≥ 20 次
- LLM：窗口内 ≥ 50 次（模型调用频次高，门槛可以提高）
- TTFT：窗口内 ≥ 20 次流式调用

低流量智能体不要为了“能配上”而降低门槛：只保留 A1 与按需启用的 A2，业务指标看日报。

---

## 6. 降噪、分组与通知

### 6.1 分级通知

| 级别 | 通知方式 | 通知频率 | 恢复通知 |
|---|---|---|---|
| 紧急 | 短信/语音/WeLink + 邮件 | 5 分钟一次（通知频率选项） | 开启 |
| 重要 | WeLink/邮件 | 15 分钟一次或聚合后发送 | 开启 |
| 次要 | 群通知/邮件 | 聚合后每小时一次 | 开启 |
| 提示 | 日报 | 不实时发送 | — |

通知规则与通知模板的创建见[创建AOM告警通知规则](https://support.huaweicloud.com/usermanual-aom2/mon_01_0015.html)。

### 6.2 分组规则

按 `resource_id` + 告警场景分组，让同一智能体同一类问题只发一条；标签必须与规则里的 `service`、`agent_id`、`severity` 对齐，否则分组规则不生效（AOM 官方约束）。创建方法见[创建AOM告警分组规则](https://support.huaweicloud.com/usermanual-aom2/mon_01_0019.html)。

### 6.3 抑制规则

- A1 导出持续失败 → 抑制该 `resource_id` 下的 B/C/D 全部规则（数据已不可信，业务告警只会制造噪声）；
- B1 端到端错误率 → 抑制同一智能体的 B2/B4（根因在上游时避免连锁告警）；
- 同一规则 5 分钟内重复触发只保留首条。

创建方法见[创建AOM告警抑制规则](https://support.huaweicloud.com/usermanual-aom2/mon_01_0020.html)。

### 6.4 静默规则

发版、压测、模型切换窗口提前配置静默，避免变更期间的已知抖动进入值班通道；静默必须设置结束时间，不做永久静默。创建方法见[创建AOM告警静默规则](https://support.huaweicloud.com/usermanual-aom2/mon_01_0021.html)。

### 6.5 通知模板要素

一条可用的告警通知至少包含：规则名称、级别、`resource_id`、当前值与阈值、首次触发时间、Runbook 链接。变量写法以 AOM 当前提供的维度变量为准，`${维度}` 形式对应 PromQL 聚合后的标签。

---

## 7. 上线验收与维护

### 7.1 上线前检查清单

- [ ] 告警规则创建在 `AgentArts` 默认实例下（实例选错会查不到指标，规则永不触发）
- [ ] 在“可观测指标浏览”中用 1 小时窗口跑通每条 PromQL，返回值符合预期
- [ ] 每条规则返回的序列数 ≤ 20（序列数异常说明维度没聚合干净）
- [ ] 用近 7 天数据回放，误报次数 ≤ 2 次
- [ ] 确认探针是否满足 2.3 的零值上报约定，A2 规则依赖它
- [ ] 触发后 1 分钟内收到通知，恢复通知可达
- [ ] 规则标签/标注与分组、抑制规则匹配

### 7.2 故障演练

断网或让导出持续失败，确认 A1 在 2 分钟内触发；停掉一个探针，确认 B/C 类规则不会因无数据误报，恢复后 1 个上报周期内告警自动恢复。演练不通过就不要上线。

### 7.3 日常维护

每月复盘：告警总量 Top5、误报率、最长未处理时长；清理长期静默和无主规则；阈值校准结果回写到规则描述。规则数量多时用告警模板或 API 批量创建/更新，不要手工逐条维护；规则总数接近 3000 时，优先合并为项目级规则（按 `resource_id` 分组），而不是直接删除告警项。

---

## 8. 常见错误对照

| 错误做法 | 现象 | 正确做法 |
|---|---|---|
| 用 `rate()` / `increase()` 求调用量 | 恒为 0 或 NaN，告警从不触发 | `sum_over_time(...[窗口])` |
| 分母不加 `clamp_min` | 无调用时出现 inf/NaN，或告警闪烁 | `clamp_min(分母, 1)` |
| 不设最小样本数 | 一次失败即 100% 错误率 | 用 `and` 附加样本门槛 |
| 统计窗口只有 1 分钟 | 分位数与错误率剧烈抖动 | 窗口 ≥ 3 倍上报周期，分位数用 10 分钟 |
| 按 `conversation_id` 告警 | 序列爆炸、告警实例激增 | 只按 `resource_id`/`model_name` 聚合，会话异常下钻看板 |
| 分位数聚合时去掉 `le` | `histogram_quantile` 直接报错 | 保留 `le`，算完再去掉 |
| 错误率的分母带 `error_type`/`model_name` 细分 | 分母被拆小，错误率被放大 | 分子分母用同一组维度 |
| 把“无数据”当成 0 调用 | 停机不告警，或空闲误告警 | 区分 `absent_over_time` 与 `== 0`，见 2.3 |
| 同时配成功率和错误率 | 同一故障两条告警 | 只配错误率，成功率 = 1 − 错误率 |
| 用 `[24h]` 当自然日预算 | 口径错误，跨天对不上账 | 明确标注“滚动 24 小时”，自然日看整点窗口 |
| 检查频率设 15 秒以为能秒级告警 | 告警仍然滞后一个上报周期 | 时效由上报周期决定，见 2.2 |
| 在错误的 Prometheus 实例下建规则 | 查询为空、规则永不触发 | 统一选 `AgentArts` 默认实例，见 1.1 |
| 规则名随手起 | 原始名称不可改，后续无法检索 | 先定 `AgentArts-<资源>-<场景>-<级别>` 规范 |

```mermaid
flowchart LR
  A["探针按 30/60s 上报<br/>周期增量 Gauge"] --> B["AOM PromQL 规则<br/>检查频率 30/60s<br/>持续时间 3~10m"]
  B --> C["告警降噪<br/>分组 / 抑制 / 静默"]
  C --> D["通知<br/>短信 / WeLink / 邮件"]
  B --> E["告警列表与恢复"]
  E --> F["月度复盘<br/>阈值校准"]
  F --> B
```
