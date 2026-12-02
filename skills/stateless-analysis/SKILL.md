---
name: stateless-analysis
description: "Analyze any microservice project in any programming language for stateless architecture compliance and generate a styled HTML report. Use this skill when checking stateless design, stateful risks, handler statelessness, restart recovery, or stateless transformation feasibility."
allowed-tools: Read, Write, Edit, MultiEdit, Glob, Grep, Bash, Task, TodoWrite, WebFetch, WebSearch
---

## Core Principle

不要把分析变成"填 JSON 表单"式的任务。分析深度取决于真实阅读代码并收集证据，而不是先搭结构再填内容。
产物生成顺序：先写 `.stateless/stateless-analysis-data.json`（findings 的唯一权威源，即"人工审核 → 改造 LLM 执行"链路的改造工单），再依据该 JSON 的 `items[]` 与 Phase 2 收集的证据渲染 `.stateless/stateless-analysis-report.html`。二者不可互换：JSON 不携带证据与评分叙事，HTML 不驱动改造。
HTML 中与 `items[]` 一一对应的结构化内容（finding 序号、位置、kind/verdict/risk 徽章、整体得分）必须直接取自 JSON 对应 item，禁止二次手写导致两端漂移；JSON 中不含的证据性内容（代码片段、读写调用链、评分说明）仍须基于真实阅读的源码撰写，禁止凭空编造或为凑 JSON 反推伪造。
只把 `references/report-template.html` 当作 HTML 的视觉与结构参考。不要用 Python/Jinja2 渲染，也不要为 HTML 渲染创造第三份中间态文件。

## Required References

生成报告前，先阅读本 SKILL 的以下章节：

1. `### Phase 4: Transformation JSON Generation`（先生成 JSON 工单）与 `### Phase 5: Direct HTML Report Generation`（依据 JSON 与证据渲染 HTML）—— 产物生成顺序与要求
2. `## Artifact Validation（产物自检）` 与 `references/validate_artifacts.py` —— 保存后的统一自检入口
3. `references/report-template.html` —— 视觉布局与 HTML 结构参考

## Usage

```
/stateless-analysis [path] [--mode pre|post|delta] [--html <on|off|auto>] [--json <on|off>] [--scope <file1,file2,...>] [--render-html]
```
- `path`：微服务项目路径；省略时分析当前工作目录。
- `mode`：
  - `pre`（默认）：改造前分析；产出 `.stateless/stateless-analysis-data.json` 与 `.stateless/stateless-analysis-report.html`
  - `post`：改造后分析；产出 `.stateless/stateless-analysis-post-data.json`，并依据本轮结果决定是否产出 `.stateless/stateless-analysis-post-report.html`，以改造前产物为基线对比
  - `delta`：小范围无状态分析（用于改造阶段完成门禁收敛自检）；需 `--scope <file1,file2,...>`（变更文件）；对变更文件及其关联文件执行与 pre/post 相同的无状态分析，只缩小扫描范围、不改变分析方法，通过回执返回新增项。见下方 "Delta Mode（小范围无状态分析）"。
- `--html <on|off|auto>`：是否生成 HTML 报告。仅对 `pre` / `post` 生效；`delta` 模式下本开关不生效。默认值统一为 `on`（始终渲染）。
  - `auto`（供 stateless 编排的收敛循环显式传入）：先写出 JSON，再依据分析结果决定是否渲染 HTML——本轮存在待改造项（`verdict != "keep"`，含残留问题与新增风险）时不渲染 `stateless-analysis-post-report.html`；无可改造项时才渲染。显式 `on` / `off` 可覆盖。
- `--json <on|off>`：是否生成 / 更新 JSON 工单文件。仅对 `pre` / `post` 生效，默认 `on`；`delta` 模式下本开关不生效。
- `--render-html`：单独生成html报告，跳过 Phase 1–4 分析，仅依据项目 `.stateless` 下已有的对应 `mode` 的 JSON 工单渲染 HTML 报告；对应 JSON 不存在时报错退出。
- 开关均可单独省略或显式覆盖；未指定时一律取该 mode 的默认值。

## Related Concepts

### Stateless Service

无状态服务不会在服务实例内部保留请求上下文或正确性关键的业务状态。每个请求要么自带所需信息，要么从数据库、缓存、队列或控制面服务等外部系统加载状态。

重要：不是每个有状态系统都应盲目改造。网络功能、调度器、网关、流处理器、控制面服务可能是有意保持有状态的。报告必须区分"领域可接受的有状态"（domain-acceptable statefulness，指该领域业务语义上本就允许、可合理保留的有状态，如证书/密钥/身份、控制面运行时表、只读配置等）与"云原生无状态缺口"。下文出现的 "domain-acceptable statefulness" 均指此概念。

### Characteristics of Stateless Services
- 请求独立性：每个请求包含完成其处理所需的全部信息。
- 水平扩展性：可自由增删实例而不影响服务。
- 高容错性：单实例故障不影响其他实例。
- 易维护性：避免本地状态管理带来的复杂性。

### Stateless Transformation
无状态改造是把有状态服务转换为无状态服务的过程，核心目标是：
- 把状态信息从服务实例中移出，存入外部系统。
- 确保每个请求携带全部必要信息。
- 使用外部存储（如 Redis、MongoDB、PostgreSQL）持久化状态。
- 采用分布式会话管理（如 JWT、Session Store）。

## Heterogeneous Twin Architecture（异构孪生架构）
微服务无状态改造的目的是将服务适配到异构孪生架构。异构孪生架构是我们基于拟态安全理论自研的一个具备一定普适性的安全架构。业务上功能等价的两个异构微服务执行体互为主备，对外仅暴露主执行体，发往主执行体的流量经代理模块复制后转发给备执行体，裁决模块周期性对主备执行体的处理结果(一般是存储在持久化数据库的数据)进行比较裁决，若裁决不一致则判定当前主执行体遭受攻击，并通知轮换模块进行主备服务上下线切换，将新主执行体的状态/数据增量或全量同步至原主执行体，使其作为干净备体待命，从而在业务不中断的情况下完成执行体重置/净化，提升了微服务应用的安全性。

## Output

根据 `mode` 参数，在项目根目录的 `.stateless` 子目录（不存在则创建）产出对应产物（JSON 先生成，HTML 后渲染）：

- `pre` mode（默认）：
  1. `.stateless/stateless-analysis-data.json` —— 供下一阶段"无状态改造 LLM"使用的结构化输入（findings 唯一权威源，先生成；人工审核后驱动改造）
  2. `.stateless/stateless-analysis-report.html` —— 面向人的综合分析报告（依据 data.json 的 items 与 Phase 2 证据渲染）

- `post` mode：
  1. `.stateless/stateless-analysis-post-data.json` —— 改造后分析数据，仅包含残留问题与新增风险（先生成）
  2. `.stateless/stateless-analysis-post-report.html` —— 改造后分析报告（依据 post-data.json 的 items 渲染）；按 `--html` 取值决定是否产出：默认 `on`（始终渲染），显式传 `auto` 时存在待改造项不渲染、无可改造项时渲染，`off` 不渲染

- `delta` mode：产出方式与 pre/post 不同 —— 不产出 HTML、不新建 JSON，只把新增项追加进 `.stateless/stateless-analysis-data.json` 的 `items[]`，并通过回执返回（见下方 "Delta Mode（小范围无状态分析）"）。

### HTML Output Requirements

根据 `mode` 写出对应 HTML 文件：

- `pre` 模式：`.stateless/stateless-analysis-report.html`
- `post` 模式：`.stateless/stateless-analysis-post-report.html`

最终 HTML 必须自包含：
- 内嵌 `<style>`，从锚定文件原样复制
- 内嵌 `<script>`，从锚定文件原样复制
- 无外部构建步骤
- 无 Python/Jinja2 渲染步骤
- 无未解析的模板语法，如 `{{ ... }}` 或 `{% ... %}`
- 标题与正文内容尽量用中文，专有名词与缩写除外

### JSON Output Requirements

根据 `mode` 写出对应 JSON 文件：

- `pre` 模式：`.stateless/stateless-analysis-data.json`
- `post` 模式：`.stateless/stateless-analysis-post-data.json`

最终 JSON 必须满足：
- JSON 结构必须严格遵循下方"Transformation JSON Schema"。
- 每条 `items[]` 项对应 HTML 报告中的一条 finding；`where` 字段的 `file:line-range` 必须与报告中位置一致。
- 只携带决策与指令，不带证据代码、读写调用链、评分等 HTML 报告中的分析细节。
- `verdict` 必须显式给出，包括判定为 `keep`（领域可接受的有状态、无需改造）的项，防止下游误改造。
- `reviewed` 初值为 `false`，仅在进入下一阶段前经人工或自动审核后置为 `true`。
- 语言应与 HTML 报告一致（尽量中文，专有名词与缩写除外）。

#### Transformation JSON Schema

顶层结构：

```json
{
  "project":     { "language": "...", "framework": "...", "version": "...", "default_stores": ["mongodb", "redis"], "selected_store": "mongodb", "store_ref": "config.mongodb.url", "date": "2026-01-01", "stateless_score": 78 },
  "items":       [ /* 见下 */ ]
}
```

字段说明：

- `project.language` / `framework` / `version`：项目基础信息，来源于实际探测结果，不得编造。
- `project.default_stores`：数组，项目自带的全部外部存储（如 `["mongodb", "redis"]`），来源于真实探测（依赖、配置、连接初始化代码），不得编造；未发现自带存储时置为 `[]`。
- `project.selected_store`：必填。分析阶段由 LLM 选择的外置存储：有自带存储时，从 `default_stores` 数组中选取与项目技术栈最匹配的一个；未自带时自行决定一个合适的通用存储（mongodb / redis / postgresql / mysql / sqlite / etcd / kafka 等）。
- `project.store_ref`：默认存储的配置引用路径（如 `config.mongodb.url`），必须指向语义正确、运行期可解析的配置键，且配置内容与 `selected_store` 的存储类型匹配。
- `project.date`：分析日期，格式为 `YYYY-MM-DD`，用于记录分析日期。
- `project.stateless_score`：必填。整体无状态得分，0–100 整数，取值必须等于对应 HTML 报告评分卡"整体无状态"的显示得分，不要重复计算。

`items[]` 每一项：

| 字段 | 必填 | 枚举/类型 | 说明 |
|---|---|---|---|
| `id` | 是 | 字符串（如 `"0001"`） | 稳定唯一编号，人工审阅时用于引用 |
| `kind` | 是 | `global_state` / `handler` / `background` / `config` / `cache` / `io` | 问题所属维度，对应 HTML 报告章节 |
| `where` | 是 | 对象 `{ "file": string, "line_range": [start, end], "symbol": string }` | 精确定位问题代码；`file` 为项目相对路径，`line_range` 为闭区间的起止行号，`symbol` 为对应结构体/函数/变量名。使用结构化对象便于后续脚本或改造 LLM 直接读取和编辑 |
| `what` | 是 | 字符串 | 一句话说明这段代码在做什么/持有什么状态 |
| `verdict` | 是 | `keep` / `externalize` / `downscope` / `remove` / `rebuild` | 改造决策动词 |
| `reason` | 是 | 字符串 | 为什么给出该 verdict，必须基于证据 |
| `confidence` | 是 | 0.0–1.0 | 分析置信度 |
| `verify` | 否 | 字符串数组 | 改造完成的验收标准；`verdict != keep` 时必填（至少一条） |
| `risk_level` | 是 | `low` / `medium` / `high` | 若维持现状会带来的风险等级 |
| `reviewed` | 是 | 布尔 | 人工审核标记，初值必须为 `false` |
| `is_delta` | 是 | 布尔 | 是否为新增项：pre 模式分析项为 `false`；delta 模式分析追加进本文件的项为 `true` |
| `note` | 是 | 字符串 | 人工备注占位，初值为 `""` |
| `post_findings` | 否 | 对象数组 `[{ "round": number, "verdict": string, "reason": string }]` | 阶段四 post 收敛循环对"id 已存在"残留项逐轮追加的发现记录；`round` 对应 `pipeline.convergence_round`，`verdict`/`reason` 为当轮 post 给出的决策与理由。仅 stateless 编排在 Phase 4 步骤 4b 第一条分支写入，pre/delta/post 分析自身不产出；前端审核列表在数组非空时折叠回溯显示。 |

`verdict` 语义：

- `keep`：合理有状态、需显式标注以防下游误改造的组件（对应"domain-acceptable statefulness"），如证书/密钥/身份、控制面运行时表、只读配置等；`keep` 是唯一"无需改动"的保留项，其余 verdict 均为改造项。仅"领域可接受的有状态"才判 `keep`；明显符合无状态、无报告价值的代码不判 `keep`，也不生成 finding、不入 `items[]`。
- `externalize`：需跨重启保留或跨实例共享的正确性关键状态，迁移到外部持久存储（DB/缓存/KV），保证重启可恢复与多实例一致。
- `downscope`：本应属于单次请求、却被错误放到进程级的状态，下沉到请求作用域（请求结束即释放）。
- `remove`：适用于对无状态合规确有影响的进程内状态，其正确做法是彻底消除而非外置或保留、或存在即带来无状态风险而无存在必要的状态。无读者、无实际作用的"死状态/死代码"不构成无状态问题，不是改造对象，不得判 `remove`（无害代码无需删除，删除反而有隐藏依赖风险）。
- `rebuild`：可丢弃/可重建缓存但缺回源路径的状态，需补充回源/重建路径使其可从外部源重建。`rebuild` 是改造项，必须补上回源/重建路径，补齐后即合规。若状态已有完整回源/重建路径、无需改动，判 `keep`。

`verdict` 聚焦无状态：只判断"这段状态重启后能否恢复、要不要多个副本共享、状态该去该留"，不把并发安全作为判定维度。是否线程安全、加不加锁等并发问题，由改造执行时结合具体语言/框架自然处理，不在 verdict 中表达。

`kind` 语义：

- `global_state`：进程级/包级的长生命周期状态（全局变量、单例、包级 map/slice 等），跨请求共享。
- `handler`：请求/消息处理器自身携带的状态（挂在 handler 实例、结构体接收者上的可变字段）。
- `background`：异步执行体（goroutine/线程/定时器/worker 池/actor 循环）维护的状态。
- `config`：启动加载、相对静态的配置态（配置、证书、feature flag、环境变量）。
- `cache`：出于性能保留、可重建/可丢失的内存状态（或外部缓存依赖）。
- `io`：进程内 I/O 资源及其运行状态（数据库/缓存/队列/下游服务的连接、客户端/连接池、池的容量与空闲管理等）。

`kind` 与 HTML 章节的对应关系：

- `global_state` → 章节 3 全局状态分析
- `handler` → 章节 4 请求/消息处理器无状态性
- `background` → 章节 6 并发与后台任务
- `config` → 章节 3 或章节 7 视情况归类
- `cache` → 章节 5 外部存储依赖
- `io` → 章节 5（连接/客户端/连接池）或章节 3 视情况归类

#### Hard Rules for JSON Generation

- 不要把 HTML 报告里的代码片段、评分、12-Factor 标签、读写者调用链塞进 JSON。
- 不要发明源码中不存在的文件、结构体或字段。
- 对于本项目属于"合理有状态"的组件（如网络功能的证书/身份、控制面运行时表），必须显式给出 `verdict: "keep"` 而非省略，让下游改造 LLM 明确"跳过"。
- 明显符合无状态、无报告价值的状态不生成 finding、不入 `items[]`：如仅经外部存储读写、每请求自包含、无实例级可变状态的处理器，仅持有外部存储连接/连接池的 I/O 客户端，以及启动后只读、无跨请求影响的普通配置。判定"无需改动"≠ 判 `keep`：`keep` 只用于"领域可接受的有状态"（需防下游误改造）；纯粹无状态不入审核列表，避免清单被明显无问题的项污染。
- `verify` 对差异化/共存类状态写正向共存验收，避免否定式被字面满足：如"两个实例可同时、稳定地持有不同角色（一 active 一 standby 并存）"，而非"不出现两个 active 或两个 standby"（单一全局值可字面满足后者却违背本意）。
- 每个 item 必须带 `is_delta` 布尔字段：pre 模式一律写 `false`（delta 模式追加项使用 `true`）。
- 输出的 JSON 必须是可被标准解析器直接解析的 UTF-8 文本，不含注释、不含尾随逗号。示例中的 `//` 注释仅用于本文档说明。

#### Example（single item）

```json
{
  "project":     { "language": "go", "framework": "gin", "version": "go 1.20", "default_stores": ["mongodb", "redis"], "selected_store": "mongodb", "store_ref": "config.mongodb.url", "date": "2026-01-01", "stateless_score": 78 },
  "items": [
    {
      "id": "0001",
      "kind": "global_state",
      "where": {"file": "internal/context/context.go", "line_range": [25, 60], "symbol": "NRFContext"},
      "what": "启动期加载证书/密钥/InstanceId，运行期只读",
      "verdict": "keep",
      "reason": "启动后不可变，等价于配置态；非会话数据",
      "confidence": 0.92,
      "verify": ["重启后 GetSelf 返回一致 InstanceId"],
      "risk_level": "medium",
      "reviewed": false,
      "is_delta": false,
      "note": ""
    }
  ]
}
```

## Delta Mode（改造回归无状态核查）

供改造阶段完成门禁收敛自检：以改造前工单与全部变更文件为输入，对变更文件、其关联文件及变更引入/修改的外部化状态执行与 pre/post 完全相同的无状态分析。delta 不只看"新增项"，还必须复核基线非 keep 项的完整落地与新增外置代码的异常/边界行为，保证 post 全量分析不再出现残留问题或新增项。

### 与 pre/post 的关系

- 分析方法完全一致：delta 与 pre/post 共享同一套分析逻辑（含"运行期生效""错误/降级分支""读写双侧外置"判定），不因范围缩小而放宽或改变标准。
- 唯一区别是扫描范围：delta 深度分析 `--scope` 变更文件及其关联文件，并对变更符号做全项目引用核对；范围缩小不降低分析深度。
- 收敛标准（三项同时成立才算收敛）：
  1. 基线非 keep 项逐项复核通过（对应工单 `verify` 全部达成，含读写点全量、运行期生效、错误/降级分支）；
  2. 未发现新增项（无 `origin: "delta"` 项）与未完成基线项（无 `origin: "baseline_unmet"` 项）；
  3. "keep 需运行验证"项（`origin: "keep_verify"`，见 Output）已全部由 refactor 完成门禁运行对应用例确认（通过保留 / 失败已转新增项修复），无遗留。
- 判定保证：delta 收敛 ⇒ 对这些文件，post 全量分析不再报告残留问题或新增项；delta 未收敛 ⇒ post 可能报告，必须先行修复。

### Input

- `--scope`：本轮变更文件列表（必填，逗号分隔）：`files_added` / `files_modified`；被删文件的本体无需分析，其残留引用随关联文件确认。
- 基线 `.stateless/stateless-analysis-data.json`（改造前工单，含 `items[]`、各非 keep 项的 `verify` 与最大 `id`）。
- 可选 `.stateless/stateless-refactor-state.json`（各轮变更记录）。

### Scope

以 `--scope` 文件为分析对象，按以下维度扩展并深度分析（不限于文件清单与既有 item）：

1. 变更符号的全项目引用：对 `--scope` 内新增/改动的符号（函数、结构体、包级变量、存储读写点）做全项目引用核对，覆盖直接与间接调用方（传递闭包）、被引用符号的读写方与跨包引用，不限于同文件/同包。
2. 初始化/装配/启动顺序：main、bootstrap、路由注册、配置装载、存储连接建立；核对新增外置代码的调用时机相对存储初始化的先后，确认运行期确实生效。
3. 同包、同功能域且语义耦合的文件，以及变更引入的存储/基础设施交互点：写入、读取、清理、重试、心跳、过期淘汰、回源/重建路径。
4. 异常与边界条件：外部存储不可用、瞬态错误、并发、重启恢复、数据缺失等场景下的行为。

只对以上范围做深度分析，不做无关模块的全项目扫描；范围扩展为的是保证与 post 全量分析在这些文件上的结论一致。

### Rules

- `verdict` 与主规范一致（keep/externalize/downscope/remove/rebuild），只关注无状态合规；"不把并发安全作为判定维度"仅限纯请求内并发（进程内数据竞争/锁），共享单例文档的播种/写入原子性不属"并发安全"排除项——身份/角色等按单例语义共享的状态，其持久化播种必须是原子的（唯一索引/原子 upsert/findOneAndUpdate/$setOnInsert），保证并发首启时只产生一份且多实例读到同一值，否则判为 `externalize` 未完成/新增项。
- 单一权威值状态的播种原子性（check 项）：对以"单一权威值/单例"语义共享的状态（唯一身份、主备/领导者角色、全局唯一编号等），枚举其全部外置写入点，逐点核查创建/播种路径——必须由数据库原生原子操作完成（原子 upsert、对同一存储键的直接覆盖写等）或集合已有唯一约束（唯一索引/主键）兜底；凡是"先查询存在性再插入 / 先取空值再写入"的非原子播种点，在并发首写/首切窗口会产生重复权威文档，读回收敛（写后再读）在严格并发下无法保证所有实例读到唯一值——判为 `externalize` 未完成/新增项；不得以"写后重读/读回收敛"放行无唯一约束保障的播种点。多实例一致性验收须含并发首写/首切判据（并发创建后外部存储仅一份文档、各实例读到同一值）。
- 复核基线非 keep 项：对每个基线 `verdict != keep` 的 item，按主规范各维度逐项独立重判（工单 `verify` 达成只是最低门槛，不得作为复核通过依据），每个维度给出结论与代码证据（引用消费点/读写点/装配点源码位置）；任一维度未满足即视为该基线项未完成（`baseline_unmet`）：
  - 读写双侧外置：对状态符号做全量引用核对，读点与写点均已走外部权威源（或经失效/刷新与外部源保持一致，运行期变更对所有实例即时可见、无需重启）。
  - 运行期生效：外置存储连接（初始化）先于该状态的所有读写建立（装配/启动顺序正确）。
  - 错误/降级分支：外部存储不可用或瞬态错误时，不得覆盖、破坏已持久化的正确性关键状态（重启身份、主键、权威记录等），也不得静默跳过使外置失效；必须区分"无记录（首启，应写入新值）"与"真实错误（应记日志、保留当前内存值、不覆盖）"。回退/降级值不得与外部权威值分叉后继续承担正确性关键职责（重启身份、权威记录、签发等）：加载失败回退临时 id/本地默认值时，要么阻止启动并告警，要么存储恢复后显式回写与权威源一致，不得以仅本生命周期有效的临时值静默继续该职责（否则外置身份在该窗口失效、重启可恢复性被降级掩盖）。该约束同时覆盖读路径：存储不可用/文档缺失时回退本地缓存、最后已知值或默认值，若该返回值参与决策或承担正确性关键职责，同样是"与权威值分叉后继续承担职责"——判为不合规；合规读路径为返回明确错误/标记降级并停止承担该职责（拒绝该决策或告警阻塞），恢复后立即收敛到权威值。
  - 语义与数据模型一致：外置不得改变状态的原生语义。判定前须做状态语义消费核对——先枚举该状态的全部消费点（读值参与决策、仲裁或分支选择的位置），再判断"不同实例持有不同值时，消费逻辑是否走向不同行为路径"（如写不同集合、选不同对端、产不同裁决）。若答案为是（即"值决定行为路径"），该状态按实例/租户/节点差异化，外置必须为每个实例各存一条记录（以实例身份标识）、保留各自的值；若所有实例共用同一条记录，各实例原本独立的值被并入其中、彼此读到相同值，判为破坏语义（未完成/新增风险）。识别信号：多集合分组读写、主备/主从仲裁、权威写入方轮换、按实例身份分区路由等。仅当全部消费对所有实例一视同仁（只需单一协调值）时，全局单例才合法。
  - verify 措辞约束：差异化状态的验收必须写成"正向共存"而非否定式——如"两个实例可同时、稳定地持有不同角色（一 active 一 standby 并存）"，不得写成"不出现两个 active 或两个 standby"之类的否定式；防止单一全局值在字面上满足验收。
  - 移除/替代完整性（对 `remove`/`rebuild` 基线项复核）：被移除/被替代机制的完整功能面须有等价替代——主数据与其派生数据（发现索引、聚合、联动集合、回源缓存）都须有等价清理、重建或恢复路径，且派生数据的清理/重建与主数据生命周期对齐；发现"主数据已清理/已过期、派生数据失联残留"（如 NfProfile 被 TTL 删除但发现索引仍返回已过期实例）即判为新增缺口/替代未完成。
- 统一输出：新增项、未完成基线项与"keep 需运行验证"项并入同一个 `new_items` 列表返回，用 `origin` 区分三类：
  - `origin: "delta"` 为新增项；
  - `origin: "baseline_unmet"` 为未完成基线项（用原 `id`，不追加进 `stateless-analysis-data.json`）；
  - `origin: "keep_verify"` 为判定 `keep` 但静态无法确认该行为、须运行用例验证后才能放行的项（`id` 新续编、`verdict="keep"`、`verify` 给出可运行判据，作为 keep 项追加进 `stateless-analysis-data.json`，使后续 post/delta 不再把它视为新增项）。
- 判定新增项：改造引入的新的无状态合规问题，`id` 从基线最大 `id` 的下一个号续编（如基线到 `"0010"`，新增从 `"0011"` 起），禁止复用已消失项的 id；每个新增项给出 `kind`/`where`/`what`/`verdict`/`reason`/`confidence`/`risk_level`/`verify`。
- 判 `externalize` 须验证"运行期生效"而非仅"代码就位"：核对新外置代码的调用时机相对存储初始化（连接建立等）的先后，确认读取/写入该状态时外部存储确已可用；存在防御性降级（空值检查、回退本地缓存、静默返回）时，确认降级仅在外部存储真实不可用（而非初始化未完成）时触发，且不得因降级掩盖"外置未生效"。
- 静态核查边界：本模式是静态分析，无法运行时确认的行为（存储故障瞬间的降级行为、多实例并发下的差异化共存、历史数据存在与否的迁移路径、派生数据随时间漂移的清理）不得以"推断合理"放行——此类项要求在 `verify` 中给出可运行的判据（故障注入/多实例/重启恢复/派生一致性用例），由 refactor/回归门禁执行验证；静态看不到、又无法给出可运行判据的行为，判为未完成。
- 防御性回退分支的判定立场（与 post 一致，按"存在性"而非"可达性"）：承担正确性关键职责（重启身份、权威记录、签发、主备选择等）的静默回退分支——即使因配置校验/前置拦截在标准路径不可达——只要代码中存在"未配置/未连接即生成临时值兜底并继续承担该职责"，即判为需消除（`remove`：配置校验不通过时拒绝启动并返回明确错误），不得以"标准路径不可达"放行；防御性分支的存在本身就是"降级掩盖外置未生效/身份失效"的表征。

### Output（minimal artifacts）

- 不产出 HTML 报告或独立 JSON 文件。
- 统一输出到同一个 `new_items` 列表，用 `origin` 区分三类：
  - `origin: "delta"`（新增项）：由本模式自行追加进 `.stateless/stateless-analysis-data.json` 的 `items[]`：id 从现有最大号续编；字段与判定规则一致；`is_delta: true`、`reviewed: true`、`note` 中文注明"阶段三 delta 分析新增，改造过程中处理"；不得修改 `project.stateless_score`。
  - `origin: "baseline_unmet"`（未完成基线项）：使用原 `id`，不追加进 `stateless-analysis-data.json`（其已存在于工单），在 `note`/`gap` 注明未达成的 verify 与具体缺口。
  - `origin: "keep_verify"`（keep 需运行验证项）：使用新续编 `id`、`verdict="keep"`、`is_delta: true`、`reviewed: true`，像新增项一样追加进 `stateless-analysis-data.json`（keep 项不产生改造工单、不进 refactor 的 `pending_items`，但入库后后续 post/delta 不再把它视为新增）；`verify` 给出可运行判据清单（故障注入/多实例差异化/重启恢复/派生一致性），`note` 中文注明"静态无法确认该行为，须由 refactor 完成门禁运行用例验证后放行；验证失败应改判为非 keep 新增项修复"。
- 通过回执返回结果供调用方镜像登记：

```
delta_analysis:
  scope_files: [file1, file2]
  new_items_count: 0|N
  new_items: [
    { "id": "0011", "origin": "delta", "kind": "background", "where": {"file": "...", "line_range": [a, b], "symbol": "..."},
      "what": "...", "verdict": "externalize", "reason": "...", "confidence": 0.85,
      "risk_level": "medium", "verify": ["..."] },
    { "id": "0004", "origin": "baseline_unmet", "note": "基线项未完整外置，缺口：..." },
    { "id": "0012", "origin": "keep_verify", "verdict": "keep", "where": {...},
      "reason": "静态无法确认降级行为，须运行用例验证", "verify": ["故障注入：...", "多实例：..."] }
  ]
```

- 收敛判定：`new_items` 中无 `origin: "delta"`、无 `origin: "baseline_unmet"`（非 keep 新增为 0），且 `origin: "keep_verify"` 各项已由 refactor 门禁运行用例确认（通过保留 / 失败已转新增项修复，无遗留），才收敛。
- 调用方（stateless-refactor）把 `new_items` 中 `delta` 与 `baseline_unmet` 两类项的 id 镜像进它自己的 `stateless-refactor-state.json` 的 `delta_analysis.new_items`（需要修复的收敛问题项，供前端展示），并按 `origin` 处理：`delta` 项登记进 `items`/`pending_items` 作为新增项；`baseline_unmet` 项按原 `id` 重新打开对应基线项回 `pending_items` 修复。`keep_verify` 项的 id 不进 `new_items`（其 keep 判定不产生改造工单），refactor 不将其放入 `pending_items`，只按其 `verify` 判据生成并运行对应用例：全部通过 → 保持 keep（无需改动）；任一项失败 → 该 keep 判定不成立，改判为非 keep 新增项登记进 `pending_items` 修复，并同步改写 `stateless-analysis-data.json` 中该项的 `verdict`。本模式只追加新增项（含 keep 类），不改写基线项。

## Execution Pipeline

### Phase 1: Project Discovery

分析前，根据 `mode` 决定工作流：

- pre 模式：直接开始项目探测。
- post 模式：先读取 `.stateless/stateless-analysis-data.json` 作为改造前基线，再读取 `.stateless/stateless-analysis-report.html` 作为 HTML 风格/结构模板，然后开始项目探测。
- delta 模式：跳过全项目探测；读取 `--scope` 文件与基线 `.stateless/stateless-analysis-data.json`（必要时读取 `.stateless/stateless-refactor-state.json`），按 "Delta Mode（改造回归无状态核查）" 章节执行：与 pre/post 相同的分析逻辑，只是深度分析对象限定在 scope 文件及其关联文件（间接调用方、入口/装配、同域耦合、存储与基础设施交互点）；不生成和修改 HTML 报告，不做无关模块的全项目扫描。

在评判之前先摸清项目：

- 目录结构与模块/包
- 入口点与启动/关闭生命周期
- 请求/消息处理器注册方式
- 全局变量、单例、包/模块级状态
- 内存 map/列表/缓存/队列
- 数据库/缓存/消息队列/客户端初始化
- 定时器、后台任务、goroutine/线程/任务
- 锁、原子量、channel、actor 循环、事件循环
- 配置加载与环境变量使用
- 身份/会话/节点/租户 ID
- 重启、恢复、清理与优雅关闭路径
- 适用时外部内核/系统/设备状态

某类不适用时，在对应章节说明即可，不要假装存在。

分析作用域：只分析生产代码，不分析单元测试文件。 遇到测试文件一律跳过：

- 按后缀/路径特征排除：`*_test.go`、`*_test.py`、`*.test.ts/.test.js`、`*.spec.ts/.spec.js`、`test/`、`tests/`、`__tests__/`、`__mocks__/`、`fixtures/`、`.test.*`、`.spec.*` 等。
- 测试代码中的 state/mock/单例不构成生产运行时的状态，不计入 findings，也不进入 `items[]`、不参与评分。
- 生产代码中明显符合无状态、无报告价值的项同样不计入 findings、不进入 `items[]`、不参与评分：如仅经外部存储读写、每请求自包含、无实例级可变状态的处理器，仅持有外部存储连接/连接池的 I/O 客户端，以及启动后只读、无跨请求影响的普通配置。只有存在无状态合规问题、或属"领域可接受的有状态"需显式 `keep` 防下游误改的组件，才作为 finding 报告。
- 若某状态变量的"读取/写入方"包含测试文件，忽略这些测试引用，只判断生产代码里的读写路径。
- 其它非生产目录（如 `examples/`、`docs/`、`vendored` 三方库源码）默认也不在改造范围内；如确需纳入，在报告中说明理由。

### Phase 2: Deep Code Analysis

阅读真实源码文件。对每条重要 finding，收集：

- 精确的文件路径与行范围
- 精确代码片段，最好 5–20 行
- 谁在读写该状态
- 访问是否受互斥锁、原子量、channel 串行化、actor 循环或不可变初始化保护
- 状态是正确性关键还是仅为性能缓存
- 状态重启后是否存活
- 多服务实例能否安全共享

不要仅凭名字推断，要通过阅读调用链验证。

### Phase 3: Stateless Evaluation

评估以下维度。post 模式额外要求：

- 以改造前 `.stateless/stateless-analysis-data.json` 的 `items[]` 为基线，按 `id` 匹配。
- 已成功改造（外置 / 删除 / 下沉到请求作用域等）的项不得出现在输出中。
- 只输出改造后的残留状态问题与新增风险作为输出项。
- `verdict = "keep"` 仅用于改造后仍属合理有状态的状态；不要把已解决的状态重新标为 `keep`。
- 保留项必须原样保留 `reviewed` 与 `is_delta`值。
- 只有真正的新增项（post 模式新发现的项）才允许设置 `is_delta: true`、`reviewed: false`。
- 新增风险项的 `id` 必须从改造前最大 id 继续递增；禁止复用已消失项的 id。

评估以下维度：

#### Request/Message Handler Statelessness

以下情况处理器为有状态：
- 请求处理期间读写模块/包级可变状态
- 将会话/请求数据存放在进程本地集合
- 依赖跨请求存活的线程/任务本地状态
- 需要粘性路由才能正确工作

以下情况处理器为无状态：
- 仅使用请求参数、头、体或消息载荷
- 每个请求从外部存储加载所需状态
- 不修改进程内正确性关键状态

使用项目真实的协议/领域名，不要把所有东西都硬套成 HTTP。示例：HTTP 处理器、gRPC 方法、PFCP 处理器、队列消费者、定时任务、CLI 命令。

#### Global State Safety

从无状态视角对全局量分类（这段状态要不要重启可恢复、要不要多副本共享）：

- 启动后不可变的配置/只读状态：通常 `keep`
- 进程内可变、但必须重启可恢复或需多实例共享的正确性关键状态：`externalize`
- 仅进程内需要、丢失无碍、可重建的状态：已有完整回源/重建路径判 `keep`，缺回源/重建路径判 `rebuild`
- 本属单次请求却被错误放到全局的瞬时状态：`downscope`

不要把所有全局 map 都当作危险，先判断它是否跨重启/跨实例的正确性关键状态。

#### Storage Externalization

以下情况状态已外置：
- 正确性关键的变更写入数据库、缓存、队列、KV 存储、控制面或其他可恢复的外部系统
- 服务重启可恢复所需状态
- 多实例可安全共享或重建状态

以下情况状态未外置：
- 关键数据仅存在于内存
- 重启丢失会话/注册/规则/任务
- 内存缓存是为正确性而非性能
- 外置代码就位但运行期不生效：存储连接（初始化）未先于该状态的读写建立（装配/启动顺序错），或防御性降级（nil 检查、回退本地缓存、静默返回）掩盖外置失效，实际仍每次重启丢失/不持久化——判为未外置
- 外置键/粒度改变了状态的原生语义：把按实例/租户/节点差异化的状态合并为所有实例共用的同一条记录（或反向拆分），破坏依赖差异化的领域逻辑（主备/双集合仲裁、权威写入方）——判为外置不合规
- 外置粒度未经状态语义消费核对：未枚举状态消费点即选定粒度，将"值决定行为路径"的状态（不同实例持不同值时消费走向不同分支：写不同集合/选不同对端/产不同裁决）存为所有实例共用的同一份记录，各实例原本独立的值被并入其中、彼此读到相同值——判为外置不合规/新增风险；仅当全部消费对所有实例一视同仁（只需单一协调值）时，全局单例才合法
- 错误/降级回退与权威值分叉：外部存储不可用或加载失败时回退临时/本地方案，且该回退值继续承担正确性关键职责（重启身份、权威记录、签发），不与权威源保持一致（不阻止启动、恢复后不回写）——判为外置不合规/未完成；含读路径：获取失败回退本地缓存/最后已知值/默认值且该值参与决策，同样判为不合规（应返回明确错误/标记降级并停止承担该职责）
- 单一权威值以非原子方式播种、无唯一约束兜底：共享单例状态（唯一身份/主备角色/全局编号）的创建路径是"先查后插"而非原子 upsert/唯一索引，并发首写窗口会插入重复权威文档、多实例读到不同值，读回收敛无法消除——判为外置不合规/未完成
- 替代路径只覆盖主数据、派生数据失联：移除/替代只补齐主数据清理，派生的发现索引/聚合/联动集合无等价清理或重建路径，或与主数据生命周期不对齐（如主数据 TTL 过期、派生索引仍返回已过期条目）——判为替代缺口

#### Background Task State

后台任务（goroutine/线程/定时器/worker 池）可能持有只存在于内存、重启即丢失或不跨实例共享的正确性关键状态，重点分析其可恢复性与共享性：

- 后台任务在内存中维护的正确性关键状态（重启会丢）
- retry/transaction 映射等重启即丢失的中间状态
- 多实例部署下的定时清理/后台作业及其协调方式
- 重启时的关闭顺序与清理路径

#### Core Business Data Arbitration Analysis

从业务角度识别最关键的数据字段，分析其在分布式/多实例部署下的裁决需求与攻击面。

关注点：
- 承载核心业务流程的状态字段（如会话状态、用户状态、事务状态、规则配置）
- 影响计费、结算、安全策略与访问控制的数据
- 用于系统间协调的权威数据（如主键、序列号、版本号、时间戳）
- 被篡改或不一致会导致业务错误、安全漏洞或数据丢失的字段

每个字段的分析维度：
- 业务含义：该字段在业务逻辑中的作用及其关键性原因
- 代码位置：精确文件路径与结构体/变量名
- 裁决规则：实例不一致时如何裁决（如"最新时间戳优先"、"主实例优先"、"必须严格一致"、"按并集合并"）
- 攻击面/不一致风险：字段跨实例不一致或被恶意篡改的后果（如计费错误、会话劫持、策略绕过、数据丢失）
- 现有保护：是否已有分布式锁、事务、共识机制或校验和保障该字段一致性

不要虚构字段，只列出源码中真实存在、承载业务关键状态的字段。若项目无分布式部署场景或无与裁决相关的业务数据，明确说明。

### Phase 4: Transformation JSON Generation

基于 Phase 2/3 的分析结果，先生成改造工单 JSON，作为 findings 的唯一权威源：

- pre 模式：生成 `.stateless/stateless-analysis-data.json`
- post 模式：生成 `.stateless/stateless-analysis-post-data.json`（只含"残留问题"与"新增风险"）

遍历全部 findings，为每条生成一个 `items[]` 元素：

- `id` 从 `"0001"` 开始顺序递增；`where.file` 与 `where.line_range` 必须精确定位源码，`where.symbol` 必须是对应的结构体/函数/变量名。
- 根据分析结论选择合适 `verdict`；对已判定为领域可接受有状态的组件，必须显式写 `verdict: "keep"`。
- post 模式：残留问题保留改造前的 `id`；新增风险 `id` 从改造前最大 id 继续递增；严格禁止把已解决的项重新写入输出；保留项原样继承基线的 `reviewed` 与 `is_delta`，不得修改；仅新增项写 `is_delta: true`、`reviewed: false`。

通用要求：

- `confidence` 反映证据完整性：完整核对读写路径时 ≥0.9；抽样核对时 0.7–0.85；有推断成分时 <0.7。
- `verify` 必须包含至少一条可执行、可观测的验收标准（重启后行为、多实例一致性、并发不变量等）。
- 对单一权威值/单例共享状态，`verify` 须含"并发首写/首切"验收并以正向共存措辞表述：如"并发冷启动（存储为空）后，两实例收敛到同一个身份值且外部存储仅存在一条记录""并发首个角色切换后，存储仅一条文档且两实例读到同一角色值（active / standby 共存）"；不得仅写"不出现不一致"式否定措辞。
- 所有 `reviewed` 初值为 `false`；`note` 初值为 `""`（post 模式保留项继承基线原值，不重置）。
- 每条 item 的 `where.file` 必须能在源码中定位；`where.line_range` 是长度为 2 的整数数组且 `start <= end`；`where.symbol` 非空；不得有虚构文件或符号。
- `kind` / `verdict` / `risk_level` 必须在允许的枚举内；`confidence` 在 0–1 之间。
- `project.default_stores` 必须是数组（可为 `[]`）；`project.selected_store` 必须是非空字符串：有自带存储时取 `default_stores` 之一，未自带时取通用存储（mongodb / redis / postgresql / mysql / sqlite / etcd / kafka 等）中与项目技术栈匹配者。
- `project.stateless_score` 在 pre 与 post JSON 中都必须存在，为 0–100 整数；此处先定值，Phase 5 渲染 HTML 评分卡"整体无状态"时直接采用同一数值（保持一致，不重复计算）。
- 当 `verdict != keep` 时，`verify` 必须至少有一条。
- 可能包含 HTML 的 JSON 字段（如 `description`、`recommendation`）必须正确转义引号与换行，不含未转义的破坏 JSON 的字符，且不含 `<script>` 标签。

JSON 生成后立即运行 `validate_artifacts.py` 自检（见 `## Artifact Validation（产物自检）`），schema 通过后再进入 Phase 5 渲染 HTML；切忌在 JSON 未校验通过时先行渲染 HTML，避免把错误带进两份产物。

### Phase 5: Direct HTML Report Generation

在 Phase 4 的 JSON 校验通过后，依据 JSON `items[]` 与 Phase 2 收集的证据，直接渲染最终 HTML（本阶段对工单 JSON 纯读取，禁止改写 / 重新写回该文件）：

- pre 模式：`.stateless/stateless-analysis-report.html`，以 `references/report-template.html` 为风格/布局参考，但把所有模板占位符与循环替换为具体内容。
- post 模式：`.stateless/stateless-analysis-post-report.html`，以现有 `.stateless/stateless-analysis-report.html` 为风格/布局模板，保持所有 CSS、字体、边距、颜色、章节结构与标题层级完全一致，只替换 findings 章节内的内容；在顶部新增"改造前后对比摘要"章节，并把 findings 拆分为"残留问题"与"新增风险"两个独立章节。
- post 模式在显式传入 `--html auto`（stateless 编排收敛循环使用；默认仍为 `on`）：先检查 post-data.json 中是否存在 `verdict != "keep"` 的 items（残留问题或新增风险）。存在则跳过 HTML 渲染（本轮只需 JSON，供编排侧回到改造阶段继续收敛）；不存在（无可改造项）才渲染 `stateless-analysis-post-report.html`。
- 两种模式都必须原样保留 `<head>` 里的完整 `<style>` 与主题脚本（`data-theme`/`data-theme-host` 解析逻辑、`#report-theme-toggle` 切换按钮 CSS 等），只替换正文内容；不得删除、精简或改写 `<head>` 中的主题相关代码，否则浅色/暗色跟随会失效。

HTML 与 JSON 的一致性（禁止漂移）：

- "详细 findings 与建议"章节（post 模式为"残留问题"与"新增风险"两个章节）按 `items[]` 的 `id` 升序逐一渲染，且只渲染 JSON 中存在的 finding。
- 每条 finding 卡片的 `finding-no`、`finding-location`（文件与行区间须与对应 item 的 `where` 一致；允许 HTML 用单行号、多区间或并列注记表达同一区域）、`kind`/`verdict`/`risk_level` 徽章的值必须直接取自对应 item，禁止手写重述或改动。
- 评分总览"整体无状态"卡的显示得分必须等于 JSON `project.stateless_score`，直接采用同一数值，不重新计算。
- JSON 中不存在的 finding 不得列入 HTML；HTML 中不存在的 finding 不得列入 JSON。

最终报告不得包含：

- `{{ ... }}`
- `{% ... %}`
- 占位行
- 伪造文件
- 虚构处理器
- 虚构存储
- 只有注释的代码片段

证据性内容（代码片段、读写调用链、评分说明、核心业务数据仲裁分析）来自 Phase 2/3 真实阅读结果，不得为凑 JSON 而凭空编造。

保存后用 `validate_artifacts.py` 自检（见 `## Artifact Validation（产物自检）`）；不再全文重新读取 HTML 逐段核对。

## Artifact Validation（产物自检）

产物保存后，用随本 SKILL 分发的通用脚本 `validate_artifacts.py` 自检；禁止为校验自行生成任何临时脚本（一次性内联命令也算）。
产物保存后立即校验该文件：

```
python3 validate_artifacts.py --json stateless-analysis-data.json
python3 validate_artifacts.py --html stateless-analysis-report.html
```

脚本职责：

- JSON：标准解析（无 `//` 注释、无尾随逗号、UTF-8）+ Transformation JSON Schema 合规（`project` 字段、每条 item 的必填字段与枚举、`confidence` 0–1、`where.line_range` 起止行号、`verdict != keep` 时 `verify` 至少一条、`id` 唯一等）。
- HTML：非空、无未替换的 `{{ ... }}` / `{% ... %}` 占位符、`<head>` 主题代码（`<style>` / `data-theme` / `report-theme-toggle`）完整保留。

退出码：`0` 全部通过；`1` 存在错误；`2` 参数错误。脚本报错时，按输出指出的字段/行号修复后重跑，直到 `0` 再收尾。`--project` 会扫描 `.stateless` 下存在的全部产物；delta 模式只改 `stateless-analysis-data.json` 时同样适用。

## Required Report Sections

最终报告必须按顺序包含以下章节：

1. 评分总览（一行 6 张卡）
2. 执行摘要
3. 全局状态分析
4. 请求/消息处理器无状态性分析
5. 外部存储依赖分析
6. 后台任务状态分析
7. 状态持久化/重启恢复分析
8. 详细 findings 与建议
9. 无状态清单 / 12-Factor 清单
10. 核心业务数据裁决分析
11. 总结与优先级建议

## Report Content Quality Rules

### Evidence Rules

每一条重要结论都必须有真实阅读过的代码支撑。

好的示例：
- `SessionManager.sessions` is a process-local map written by `CreateSession` and read by `GetSession`.

坏的示例：
- 服务应该用 Redis，因为 Redis 很常见。

### Code Snippet Rules

展示现有代码时：

- 片段必须来自 finding 位置标注的精确文件/范围
- 使用有意义的代码，通常 5–20 行
- 不要只展示注释
- 不要过度简化导致与真实文件不符
- 可行时用现有 `.keyword`、`.type`、`.variable`、`.function`、`.string`、`.comment` 类做语法高亮

### Fixed Code Rules

`fixed_code`（"fixed code"）可选，仅在它是对当前片段的直接局部修改时提供。

允许：
- 给上方展示的同一结构体加互斥锁并锁住同一方法
- 在同一函数里把直接的 map 访问替换为 store 接口调用（若周边接口存在或已连贯展示）

禁止：
- 现有代码是结构体，修复代码却是无关的 Redis 初始化
- 修复代码只是 `// TODO: use Redis`
- 修复代码是冒充源码的伪代码
- 修复需要多个文件却只展示一个误导性片段

若修复属架构级或跨文件，省略 fixed code，在建议中说明。

### Recommendation Rules

每条建议必须说明：

- 针对哪个状态或代码路径
- 在哪里改
- 是满足无状态必需还是仅加固
- 是否依赖具体领域

避免"优化架构"、"使用分布式缓存"这类不点名状态与接入点的笼统建议。

## Scoring Guidance

评分必须由 `items[]` 统计计算得出，不是主观打分；同输入必同输出，保证稳定可复现。6 张卡在同一行展示，使用中文。

计算口径（仅供内部计算，禁止写进卡片说明）：

- 问题点数 `sev_i`：仅非 keep 项参与评分，按 `risk_level` 计点——`high` 计 `3` 点、`medium` 计 `2` 点、`low` 计 `1` 点。`keep` 项计 `0`（不参与）。
- 某卡原始分 = `round(100 × max(0.1, 1 − Σ(该维度 sev_i) / 40))`，得到 10–100 的数值。问题点数越多分越低，但下限 10 分。
- 显示分：
  - `55 ≤ 原始分 ≤ 95` 时，显示分 = 原始分（完全公式化，可复现）。
  - 原始分 < 55 时，不再机械垫高到 55，由分析 LLM 依据该维度 items 自行评估给出一个合理的显示分（取值 0–54）：既避免"item 很少的维度（后台任务、处理器等）打出 0/25 这类观感极差的极端分"，又保留红色档（<55）与改造前后对比的真实性。遵循"LLM 低分评估约束"。
  - 原始分 > 95 时，不再机械给 100，由分析 LLM 依据该维度 items 评估给出一个合理的显示分，避免"100 = 无状态改造完美"的误导。遵循"LLM 高分评估约束"。

6 张卡：

1. 整体无状态：全部非 keep item 的 sev（keep 项不参与）。
2. 处理器无状态：仅 `kind = handler` 的非 keep item 的 sev。
3. 全局状态：仅 `kind ∈ {global_state, io}` 的非 keep item 的 sev。
4. 后台任务状态：仅 `kind = background` 的非 keep item 的 sev。
5. 重启可恢复：全部 item，判定 = `verdict ∈ {externalize, keep}`（可恢复或丢失可容忍；`rebuild` 缺回源路径暂不可恢复）。
6. 水平扩展：全部 item，判定 = `verdict == "keep"`（可直接共享或进程内可容忍；`rebuild` 缺回源未达标）。

写入 JSON 的 `project.stateless_score`：

- 第 1 张卡"整体无状态"的显示分（原始分 = `round(100 × max(0.1, 1 − Σsev_i / 40))`；`55 ≤ 原始分 ≤ 95` 直接采用，原始分 < 55 或 > 95 由 LLM 评估给出合理显示分）必须先写入 JSON 的 `project.stateless_score`（pre 与 post 模式的 JSON 都要写），再在 Phase 5 渲染 HTML 时采用同一数值。
- 该字段与 HTML 评分卡“整体无状态”数值一致，不重新计算。

评分卡颜色（红黄蓝绿四档）：
- 90–100：绿（`score-excellent`）
- 70–89：蓝（`score-good`）
- 55–69：黄（`score-warning`）
- < 55：红（`score-danger`，LLM 评估分可落入该档）

LLM 低分评估约束（仅用于原始分 < 55 的卡）：

- 显示分必须取 0–54 的整数，仍须与问题点数单调一致：问题点数越多分越低，禁止与 items 矛盾（如大量高风险待改造却给 50+）。
- 必须在卡片说明中交代评估依据：列出拉低该维度的具体 item、说明为何把分定在此数值（如"样本仅 2 项、属可快速外置的冷启动状态，评 40，而非机械的 0"）。
- `55 ≤ 原始分 ≤ 95` 的卡不得走 LLM 评估，保持公式化、同输入必同输出。

LLM 高分评估约束（仅用于原始分 > 95 的卡）：

- 显示分取值 0–100，通常落在 90–99：除确有十足把握外不得给 100，避免"满分 = 无状态改造完美"的误导。
- 六张卡必须逐一独立评估并各自交代依据，禁止给出完全一致的机械分（如六卡全 95）；各卡依据不同维度 items，结果本应存在差异。
- 必须在卡片说明中说明"为何不是满分 / 仍有哪些可改进或待加固项"；确要给 100 时必须给出扎实理由（逐维度核对确实无可改进项），禁止笼统写"全部达标"。
- 显示分须与原始分同向，不得因评估反而给出明显偏低的离谱分（如原始 100 却给 30）。
- `55 ≤ 原始分 ≤ 95` 的卡不得走 LLM 评估，保持公式化、同输入必同输出。

每张卡的说明必须（重点）：

- 用一句话人话总结该维度现状，并说明得分依据（哪些状态已达标 / 哪些待改造项拉低）。
- 禁止出现任何公式与计算细节：不允许写 `N`、`coverage`、`Σ`、`w_i`、`sev_i`、`verdict∈{...}`、`±区间`、`子集`等叫法。
- 必须与分数一致：分高就列"哪些已达标"，分低就列"哪些待改造/风险项"；与分数对不上即为错误。
- 某维度样本过少（如该维度 item ≤ 1）时，在说明末尾加"（样本少，仅供参考）"，不要写数值区间。

说明写法示例（仅供参考，不要照搬数字）：

- 处理器无状态 55："部分处理器无状态且经外部存储读写，但订阅 id 生成（0-99）存在跨实例碰撞、判定需改造，拉低该维度。"
- 后台任务状态 55："唯一后台执行体在关闭期 Drop 共享集合、判定需改造，后台状态偏弱。（样本少，仅供参考）"
- 整体无状态 70："7 处状态已达标，仅订阅 id 碰撞与关闭期 Drop 共享集合 3 处待改造，整体相对健康。"

为什么用问题点数平滑折减、keep 不参与评分：

- keep 项只是"领域可接受的有状态"、本身不是问题，也代表不了合规率；它的数量取决于分析时如何圈定，是干扰变量——若把它算进平均分，会出现"几十个改造项配几十个 keep 反而高分、几个改造项无 keep 反而低分"的倒挂。因此 keep 项完全退出评分（计 0），分数只由非 keep 问题项决定。
- 分数要同时满足"问题越少越高""少量问题（几个）不该归零""几十个问题才很低"三个直觉：用问题点数 `sev_i`（high 3 / medium 2 / low 1）累计，再经平滑折减映射到 10–100——`round(100 × max(0.1, 1 − Σsev_i / 40))`。
- 示例：3 个待改造（中风险，6 点）→ 85；5 个高风险（15 点）→ 63（不会归零）；10 个高风险（30 点）→ 25；20 个中风险（40 点）→ 10（下限）。是否有 keep、多少个 keep 都不影响这些结果。
- 只按 verdict / risk_level 决定，不受 confidence 影响；confidence 与风险等级仍逐条记录在 item 上（改造卡片会展示），但不影响分数。分数稳定、可复现、同输入必同输出。
- 第 5 / 6 张卡（重启可恢复 / 水平扩展）语义不同，仍按 verdict 布尔判定（可恢复性 / 可共享性），不套用点数折减。
- 两端极端值（原始分 < 55 或 > 95）由 LLM 依据该维度 items 评估给出合理显示分兜底：既避免小样本维度打出观感差的极端低分，也避免满分（100）被误读为"改造完美"；中间区间（55–95）保持公式化，不在公式里放大。

对有意保持有状态的系统，需同时说明：
- 它们按云原生无状态原则得分如何
- 该领域为何可接受其有状态性

## HTML Finding Card Pattern

在"详细 findings 与建议"章节中按 `id` 升序列出 findings，不要包含代码片段。每条 finding 渲染一个序号，并在标题后以徽章展示 `kind` / `verdict` / `risk_level`：

```html
<div class="finding-card danger">
    <div class="finding-title">
        <span class="finding-no">0001</span>
        Specific issue title
        <span class="tag-badge risk-high">high</span>
        <span class="tag-badge kind">global_state</span>
        <span class="tag-badge verdict-externalize">externalize</span>
    </div>
    <div class="finding-location">path/to/file.go:10-25</div>
    <div class="finding-description">Concrete explanation based on the code.</div>
    <div class="recommendation">
        <strong>Recommendation:</strong> Concrete, actionable, location-specific recommendation.
    </div>
</div>
```

- `finding-no` 必须与 finding 的 `id`（`0001`、`0002`……）一致并按升序出现。
- `tag-badge kind` 使用原始 kind 值；`tag-badge verdict-<value>` 与 `tag-badge risk-<value>` 把值用在类名中。
- 不要在本章节粘贴 `code` / `fixed_code` 代码块。

## Checklist Items

按顺序使用以下检查项：

1. 代码与配置分离
2. 依赖显式声明且隔离
3. 配置存储于代码之外或可被环境覆盖
4. 后端服务作为附加资源
5. 进程以无状态/状态外部化执行
6. 端口绑定/协议端点暴露
7. 并发模型支持安全水平扩展
8. 可抛弃性：快速启动与优雅停机
9. 开发/生产环境一致
10. 日志作为事件流
11. 管理/维护任务作为一次性进程
12. 请求/会话的正确性状态不只保存在单个实例
