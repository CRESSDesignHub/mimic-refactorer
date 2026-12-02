---
name: stateless
description: "One-click stateless transformation full pipeline: orchestrates stateless-analysis (pre), stateless-testgen, stateless-refactor and stateless-analysis (post convergence loop) in sequence, updates per-stage status in status file, auto-reviews items by default, optionally pauses at analysis for human review with resume, supports stage-based retry (--from analysis/testgen/refactor/test), and only generates the post HTML report once convergence is reached. Use this skill when the user asks to run the whole stateless refactoring flow automatically in one shot, with a manual review gate after analysis, or to retry from a specific stage."
allowed-tools: Read, Write, Edit, MultiEdit, Glob, Grep, Bash, Task, TodoWrite, WebFetch, WebSearch
---

# Stateless 无状态改造全流程（stateless）

## Core Principle

一键执行无状态改造全流程，四个阶段自动推进：

1. 阶段一（analysis）：调用 stateless-analysis skill（pre 模式），产出分析报告与改造工单。
2. 阶段二（testgen）：调用 stateless-testgen skill，产出测试计划与基线。
3. 阶段三（refactor）：调用 stateless-refactor skill，按工单执行改造（显式传 --delta（本次调用取值））。
4. 阶段四（test）：调用 stateless-analysis skill（post 模式）做改造后全量复核；若发现需改造项，不生成 HTML 报告，回到阶段三继续改造，直到收敛后再生成改造后 HTML 报告。

两种审核模式（通过 `--review` 切换）：

- 默认 `--review off`（一键自动）：阶段一完成后自动把工单全部 items 置为 `reviewed=true`，全程无人介入。
- `--review on`（阶段一人工审核）：阶段一分析完成后暂停，不自动审核；人工在 `stateless-analysis-data.json` 中确认（置 `reviewed=true`，可只审核部分项）后，再次调用本 skill，存在已审核项即从断点继续（未审核项忽略，不进入改造范围）。

约束：

- 本 skill 是编排器，不代替三个子 skill 工作：每个阶段把完整上下文交给对应子 skill 执行（委托子代理加载并完整遵循其 SKILL.md），主流程只做自动审核、状态更新与收敛判定。
- 每个阶段完成后必须更新项目根目录 `.stateless/stateless-pipeline-status.json` 中对应阶段的状态。
- 流水线断点记录在 `.stateless/stateless-pipeline-status.json` 的 `pipeline` 字段：每次调用从"目标阶段"执行到收敛——目标阶段 = 显式 `--from <stage>`（重跑该阶段及后续）或断点 `pipeline.current_stage`（缺省续跑，全新启动为 `analysis`）；详见"执行起点（--from）"。
- 阶段四收敛循环中不生成 HTML 报告；只有收敛（post 无可改造项）才生成 `.stateless/stateless-analysis-post-report.html`。
- 自动审核模式（`--review off`）下，阶段一分析至 JSON 工单产出并自检通过时，主会话随即自动审核并更新状态文件 `.stateless/stateless-pipeline-status.json` 进入阶段二；此时阶段一生成HTML报告，与阶段二子代理并行。
- 不修改、不弱化三个子 skill 的任何产物规范；阶段四合并工单只做追加与重开，不改写已正确保存的历史信息。

## Usage

```
/stateless [path] [--review on|off] [--delta on|off] [--from <stage>]
```

- `path`：目标微服务项目根目录；省略时分析当前工作目录。
- `--review`：`on` 开启阶段一人工审核（分析完成后暂停等待）；`off`（默认）一键自动推进。
- `--delta`：阶段三 refactor 完成门禁开关，默认 `on`（delta 静态分析收敛复核 + 完整回归测试，见 stateless-refactor SKILL Phase 7）；`off` 跳过 delta 分析，完成门禁仅以完整回归测试通过为准。
- `--from <stage>`：执行起点阶段，取值 `analysis` / `testgen` / `refactor` / `test`，从该阶段开始执行其及后续直至收敛完成——断点续跑与按阶段重试统一于此参数：
  - 缺省（不带 `--from`）= 断点续跑：起点取断点 `pipeline.current_stage`（全新启动为 `analysis`），进行中的阶段接续执行、已完成阶段不重复执行；断点为 `completed`（收尾态）时不再执行任何阶段，直接打印完成汇总并结束。
  - 显式指定 = 按阶段重试：把断点持久重置为该阶段并以它为起点，该阶段及其后续一律重跑（哪怕该阶段已完成），旧产物备份到 `.stateless/.retry-backup-<时间戳>/`。
  - `review` 以首次启动记录为准，不随 `--from` 改变。详见"执行起点（--from）"。
- 如需彻底重新开始：删除项目 `.stateless/stateless-pipeline-status.json`（或仅删除其中的 `pipeline` 字段）后再调用。
- 术语与字段定义（verdict、kind、delta、post 等）与 stateless-analysis / stateless-refactor 两个 skill 完全一致。

## Status File Convention

`.stateless/stateless-pipeline-status.json` 同时承载四阶段终态与流水线断点，结构如下：

```json
{
  "analysis": { "status": "passed" },
  "testgen":  { "status": "passed" },
  "refactor": { "status": "passed" },
  "test":     { "status": "blocked", "error": "post 收敛循环达到最大轮次（8）仍未收敛" },
  "pipeline": {
    "review": "off",
    "current_stage": "test",
    "convergence_round": 8
  }
}
```

四阶段字段：

- 与后端流水线约定一致：`status` 取值 `passed` / `failed` / `blocked`（收敛循环进行中可临时写 `running`，完成后改写终态）。
- 为 `failed` / `blocked` 时，同一对象内必须加 `"error"` 字段说明原因。
- 只更新当前阶段字段，保留其他阶段字段。
- 审核暂停期间，`analysis` 写 `passed`（产物已产出并通过自检）；等待审核由 `pipeline.current_stage="analysis"` 且 `review="on"` 表达。

`pipeline` 字段（本 skill 排他管理，其余阶段可忽略）：

- `review`：`on` / `off`，与 `--review` 参数一致（`off`=自动推进，`on`=阶段一人工审核）。首次启动时记录，之后固定。
- `current_stage`：当前应执行/等待的阶段，取值 `analysis` / `testgen` / `refactor` / `test` / `completed`；未携带 `--from` 调用时的执行起点（X）。
  - `analysis` 表示阶段一（或其人工审核）未完成；`review=on` 时停留在 `analysis` 表示正在等待人工审核。
  - `test` 表示阶段四收敛循环进行中或未收敛；`completed` 为收尾态，表示流水线已收敛完成。
- `convergence_round`：阶段四收敛循环已执行轮数（每完成一轮 post 分析 +1）。
- 每完成一个阶段、`review=on` 进入等待审核、每轮收敛循环结束，都必须写回 `pipeline` 字段（落盘）。

说明：

- 兼容性：后端只读取四个阶段键的 `status`，`pipeline` 字段不影响既有后端对状态文件的解析；无 `pipeline` 字段的文件视为全新启动。

日志写入 `.stateless/stateless.log`，每行 `[timestamp] [LEVEL] message`，记录各阶段起止、状态切换、审核暂停/恢复与收敛轮次；错误用 `ERROR`。

## 子代理策略（分工边界）

- 隔离规则：子代理的中间产物（源码阅读详情、HTML 报告、完整工单、快照）不回流主会话，只返回精简回执。
- 分工边界：
  - 源密集型阶段——阶段一 analysis、阶段二 testgen、阶段三 refactor、阶段四 post 分析，全部由子代理完成；主会话不直接读取源码、不修改源码、不运行测试命令。
  - 编排操作——自动审核、状态文件更新、工单合并与 refactor-state 重开、收敛判定，由主会话直接执行；这些操作只读写 `.stateless` 下的小型 JSON 工件，不涉及源码。
- 回执纪律：子代理只返回精简回执（300 行以内，问题数/keep 数/需改造数、通过/失败统计、产物路径），不在回执中粘贴 JSON、源码或日志全文；完整产物写入磁盘。

## 执行起点（--from）

流水线只有一个执行入口："从目标阶段 X 执行到收敛完成"。断点续跑与按阶段重试都是它的两种取值，调用组织统一：

- 不带 `--from`（断点续跑）：X = 断点 `pipeline.current_stage`（无断点的全新启动为 `analysis`）。X 处于进行中/等待/从未执行时接续执行，已完成阶段不被重跑；X=completed（收尾态）时不执行任何阶段，直接打印完成汇总并结束——**不会重新从头跑**。
- 带 `--from <stage>`（按阶段重试）：X = `<stage>`，把断点持久重置到 X 后以它为起点；X 及其后续阶段一律重跑（即使 X 已完成），X 之前的阶段与产物保留。适用于测试基线不可信需重新生成、改造结果需重做、post 需重新复核等场景，也支持对已完工流水线（`current_stage=completed`）重跑某段——从头重跑须显式 `--from analysis`，缺省调用不会从头执行。

两者共用同一份断点（`.stateless/stateless-pipeline-status.json` 的 `pipeline` 字段）与同一条推进逻辑：每完成一个阶段照常落盘 `current_stage`，后续调用（带或不带 `--from`）都从当时的断点继续，不存在单独的"临时状态"。`review` 不随 `--from` 改变（沿用首次启动记录）。

规则：

- 取值非法（非 `analysis` / `testgen` / `refactor` / `test`）时：报错退出，不改动任何状态文件与产物。
- `--from analysis` 且 `review=on` 时，重跑完成后再次进入人工审核等待。
- 全新启动（无断点）场景 `--from` 应为 `analysis`（缺省同）；指定其后阶段且对应输入产物缺失时按 Blocking Strategy 处理。

重跑（显式 `--from`）时的重置动作：

| `--from` | 备份并移除（重跑会重建） | 保留不动 | 效果 |
|---|---|---|---|
| `analysis` | 阶段一工单与 HTML、testgen plan/baseline、refactor-state 与 `.snapshots/`、post data/HTML | — | 阶段一重新分析并覆盖工单（`review=on` 需重新审核），后续阶段全部重跑 |
| `testgen` | testgen plan/baseline、refactor-state 与 `.snapshots/`、post data/HTML | 阶段一工单与 HTML（含人工审核结果） | 阶段一结果保留，阶段二起全部重跑 |
| `refactor` | refactor-state 与 `.snapshots/`、post data/HTML | 阶段一工单、阶段二 plan/baseline | 阶段三全量重做改造，阶段四重跑 |
| `test` | post data/HTML（`convergence_round` 归零） | 阶段一/二/三产物与已改造源码 | 只重跑阶段四 post 收敛循环，不改动源码 |

重跑要点：

- 重跑阶段三前必须让 stateless-refactor 以全新状态初始化：备份并移除 `stateless-refactor-state.json` 与 `.snapshots/`。其恢复模式会跳过 `done` 项，保留旧状态会导致旧完成项不被重做。移除后 stateless-refactor 从工单全部已审核非 keep 项重新规划改造轮（全量重做）；`--delta` 以本次调用为准。
- 重跑阶段四时已改造源码保留（不重新改造），仅重新做 post 全量分析并走收敛循环直至收尾。
- 与全新启动的区别：`--from` 不重新记录 `review`，也不丢弃此前已完成阶段的人工审核结果（`--from analysis` 因重新生成工单而除外）。

## Execution Pipeline

### Phase 0: Pre-flight

1. 确认目标项目根目录存在（`path` 或当前工作目录）；确认 `.stateless` 子目录可写（不存在则创建）。
2. 读取 `.stateless/stateless-pipeline-status.json`，确定本次目标阶段 X：
   - 文件不存在或无 `pipeline` 字段：全新启动，`review` 取本次 `--review` 参数（默认 `off`）、X 取 `--from`（默认 `analysis`）、`convergence_round=0`，写入 status 文件（含 `pipeline` 字段）。
   - 存在且含 `pipeline` 字段：`review` / `convergence_round` 以文件中记录为准恢复（忽略本次 `--review`）：
     - 未携带 `--from`：X = `pipeline.current_stage`；若 X=completed，直接打印完成汇总并结束，不执行任何阶段（**不会重新从头跑**）。
     - 携带 `--from <stage>`：校验取值（非法则报错退出，不改动状态与产物）；执行重跑重置——把将被覆盖的旧产物备份到 `.stateless/.retry-backup-<时间戳>/`、X 及后续阶段 status 置 `{"status": "running"}`、`pipeline.current_stage=X`、`convergence_round=0`，与正常断点推进同等落盘，写日志"重跑：--from <stage>"；重试断点即为新断点。若 X 未完成（恰为断点进行中阶段）则按接续执行，不重置轮数。
3. 记录开始信息到 `.stateless/stateless.log`。

### Phase 1: 阶段一 analysis（无状态分析）

1. 调用 stateless-analysis skill，mode 为 `pre`：委托子代理加载 `stateless-analysis/SKILL.md` 并完整遵循其规范执行；源码阅读、工单 JSON 生成、HTML 报告渲染、`validate_artifacts.py` 自检均由该 skill 完成，内部执行顺序不变（JSON 先生成并自检，HTML 后渲染）。`--review off` 时要求子代理在 JSON 工单生成且自检通过后先向主会话返回回执，再继续完成 HTML 渲染。
2. 校验产物存在：`.stateless/stateless-analysis-data.json`（`items` 非空）。自动模式下 `.stateless/stateless-analysis-report.html` 尚由子代理继续生成中，不作为本阶段门禁（`--review on` 时须已生成）。
3. 统计可改造项数量（`verdict != "keep"` 的 items）：为 0（全部为保留项）时记录日志，阶段三按 Phase 3 步骤 1 跳过改造；大于 0 正常推进。
4. 按模式分流：
   - `--review off`（自动）：读取工单，把全部 items 的 `reviewed` 置为 `true`（保留原 verdict / verify / note / is_delta），写回；更新 status 文件：`analysis` 为 `{"status": "passed"}`，`pipeline.current_stage=testgen`（`review` 保持不变）落盘；继续 Phase 2（阶段一 HTML 报告仍由该子代理继续生成，与阶段二并行）。
   - `--review on`（人工审核）：不做自动审核，也不得修改工单 items 的任何字段（特别是不得把已存在的 `reviewed=true` 复位为 `false`——它可能已是人工审核结果）。更新 status 文件：`analysis` 为 `{"status": "passed"}`；`pipeline` 保持 `current_stage=analysis`（`review=on`）落盘；打印回执与人工审核指引，结束本次执行，等待人工审核后再次调用（见 Phase 1.5）。
5. 记录回执与日志：问题总数、keep 数、需改造数、产物路径。

> 工单 JSON 冻结（硬性约束，禁止违反）：`.stateless/stateless-analysis-data.json` 首次生成即冻结，阶段一收尾阶段不得再修改，因为阶段一尚未完成时人工审核就可能已发生（items 的 `reviewed` 置为 `true`），因此主会话和子代理不得再修改该文件（尤其是把 items 的 `reviewed` 改回 `false`）。禁止以任何理由把 items 的 `reviewed` 从 `true` 复位为 `false`，已存在的 `reviewed=true` 一律视为人工审核结果、是权威标记，恢复续跑时按 Phase 1.5 统计推进，绝不回退为待审核。唯一允许修改该文件的情形：本 Phase 步骤 4 自动审核写回（`--review off`）、人工审核时后端写回（`--review on`）、阶段四 post/delta 的新增项追加（保留既有 `reviewed`/`is_delta`）。

### Phase 1.5: review 模式的人工审核等待与恢复

仅 `--review on` 模式：

1. 暂停期间：主流程打印以下指引并停止执行——
   - 说明待审核文件 `.stateless/stateless-analysis-data.json` 的 `items[]`：人工可逐项把 `reviewed` 置为 `true`，可调整 `verdict` / `verify` / `note`；允许只审核部分项——未审核项会被忽略、不进入改造范围。确认后再次调用 `/stateless [path] --review on` 继续。
   - 提醒：`verdict` 改为 `keep` 的项在阶段三会被自动跳过（记入保留项），其余 verdict 按人工调整后的新值执行。
2. 恢复（再次调用且 `pipeline.review=on`、`pipeline.current_stage=analysis`）：
   - 统计工单中 `reviewed=true` 的 items。**已存在的 `reviewed=true` 是人工审核结果（权威标记），绝不允许复位为 `false`，也不允许把阶段退回为待审核。**
   - 存在已审核项：直接推进。未审核项被忽略——不纳入阶段三改造范围（保持原样，不阻塞、不自动审核）；更新 status 文件 `pipeline.current_stage=testgen`（`review` 保持不变）落盘；继续 Phase 2。
   - 不存在任何已审核项：按 Blocking Strategy 处理（Agent 自动审核全部 items 后自动推进）。
   - 注意：本恢复路径下无论工单中 `reviewed` 现状如何，都不得修改工单 items（不得"修正/复位"任何 `reviewed` 标记）；疑似子代理误写的标记只能通过重新生成工单（`--from analysis`）处理，且重跑完成后仍按人工审核等待，绝不就地改回 `false`。

### Phase 2: 阶段二 testgen（测试基线生成）

1. 调用 stateless-testgen skill：委托子代理加载 `stateless-testgen/SKILL.md` 并完整遵循其规范执行；输入为阶段一工单（`stateless-analysis-data.json`）与项目源码。发起本子代理时阶段一 HTML 报告可能仍在渲染中，两者并行；主会话不等待 HTML，也不重复发起 HTML 渲染。
2. 校验产物存在：`.stateless/stateless-test-plan.json` 与 `.stateless/stateless-test-baseline.json`。
3. 更新 status 文件：`testgen` 为 `{"status": "passed"}`；`pipeline.current_stage=refactor` 落盘。
4. 记录回执与日志：测试用例数、通过/失败/跳过统计、产物路径。

### Phase 3: 阶段三 refactor（无状态改造）

1. 若当前工单中 `verdict != "keep"` 的 items 为空（全部为保留项）：不调用 stateless-refactor skill；更新 status 文件：`refactor` 为 `{"status": "passed"}`，并把"全部为保留项，无需改造"写入日志与 status 的 note 说明；`pipeline.current_stage=test` 落盘；仍继续进入阶段四验证。
2. 否则调用 stateless-refactor skill：委托子代理加载 `stateless-refactor/SKILL.md` 并完整遵循其规范执行，显式传 `--delta`（本次调用取值）；输入为阶段一工单（已审核，含 review 模式人工调整结果）与阶段二测试基线；其内部完成小批量改造与文件级回滚快照。
3. 校验产物：`.stateless/stateless-refactor-state.json` 存在。改造收敛以 `meta.status="completed"` 为准（`--delta on` 时另须 `meta.delta_verified=true`）。若回执为 blocked（store_ref 缺失等），按 Blocking Strategy 处理。
4. 更新 status 文件：`refactor` 为 `{"status": "passed"}`；`pipeline.current_stage=test` 落盘。
5. 记录回执与日志：改造项数、成功/失败/回滚统计、完成门禁结论（`--delta` 取值）。

### Phase 4: 阶段四 test（改造后分析 + 收敛循环）

收敛循环，最大 8 轮；`pipeline.current_stage` 保持 `test`，`pipeline.convergence_round` 逐轮递增。每轮执行以下步骤：

1. 调用 stateless-analysis skill，mode 为 `post`，显式传 `--html auto`（stateless 流程固定使用该取值）：委托子代理加载 `stateless-analysis/SKILL.md`，按 post 模式规范执行，产出 `.stateless/stateless-analysis-post-data.json`；本轮存在待改造项时不会生成 `stateless-analysis-post-report.html`，无可改造项时自动生成。每轮只执行这一次 post，不再重复执行。
2. 读取 post 数据，取 `items[]` 中 `verdict != "keep"` 的项作为本轮待改造项（含残留问题与新增风险；`keep` 项视为达标，不计入）。
3. 判定：
   - 待改造项为空（`items` 为空或全部为 keep）：已收敛，执行收敛收尾（步骤 5）。
   - 待改造项非空：`convergence_round+1` 写回 status 文件 `pipeline` 字段落盘，执行步骤 4 合并回工单并回到阶段三。
4. 合并回工单并继续改造（不生成 HTML）：
   a. 读取 `.stateless/stateless-analysis-data.json` 与 `.stateless/stateless-refactor-state.json`（后者缺失则只更新工单，直接重跑阶段三）。
   b. 对待改造项逐项合并进工单 `items[]`：
      - id 已存在（残留问题）：更新该项的 `reviewed=true`、`verdict`、`verify`、`note`（在 note 中注明"阶段四发现未完成，继续改造"），不改写其他历史字段；同时把本轮 post 的 `{round, verdict, reason}` 追加进该项的 `post_findings[]`（数组缺失则新建，`round` 取本轮 `pipeline.convergence_round`），保留每轮发现历史供前端审核列表折叠回溯。
      - id 为新编号（新增风险）：追加进 `items[]`，置 `reviewed=true`、`is_delta=true`、`note` 注明"阶段四 post 分析新增，改造过程中处理"；`project.stateless_score` 保持不变。
   c. 若 refactor-state.json 存在，把待改造项登记/重开为待处理：
      - 该 id 已在 `items`：置 `status="pending"`、`test_result="not_run"`，清除完成标记（保留文件变更/快照历史与 `rounds[]` 记录）；
      - 该 id 不在 `items`：新增条目，`status="pending"`、`origin` 按 `is_delta` 记 `delta`，保留 `where`/`what`/`verify`；
      - 把 id 加入 `pending_items`（去重）；置 `meta.status="running"`、`meta.delta_verified=false`。
   d. 更新 status 文件：`refactor` 与 `test` 均置为 `{"status": "running"}`（清空 error）。
   e. 回到 Phase 3 重新执行阶段三（stateless-refactor 恢复模式，从 `pending_items` 继续改造）；阶段三完成后再次进入本轮 Phase 4 步骤 1。
5. 收敛收尾（本轮已收敛）：
   a. 验收入口产物：`stateless-analysis-post-report.html` 必须已由本轮 post 自动生成（`--html auto` 在无可改造项时渲染）；若缺失，先按 Blocking Strategy 核对原因并修复（产物误删、JSON 与渲染条件不一致等），修复后继续收敛收尾；不得通过重复执行 post 补齐 HTML。
   b. 更新 status 文件：`test` 为 `{"status": "passed"}`；`pipeline.current_stage=completed` 落盘。
   c. 收敛结束，输出最终汇总（各阶段产物路径、改造统计、post 收敛结论、整体无状态得分对比）。

## Convergence Rules

- 收敛判定：某轮 post 分析 `.stateless/stateless-analysis-post-data.json` 中不存在 `verdict != "keep"` 的 items。
- 最大 8 轮：连续 8 轮仍未收敛是"需干预的信号"而非终局——先按 Blocking Strategy 诊断不收敛根因（工单合并遗漏、post 误报、改造未真实落地）并修复；修复后判断收敛可期时重置/延长轮数继续循环。确认无法收敛时才更新 status 文件 `test` 为 `{"status": "blocked", "error": "post 收敛循环达到最大轮次（8）仍未收敛"}`，不生成最终 HTML 报告，转人工。
- 每轮收敛循环的 post 分析都必须真实重新执行（不允许复用上一轮结论）；回到阶段三的改造也必须是 stateless-refactor 的真实恢复执行。
- 每轮 post 只执行一次，均显式传 `--html auto`（stateless 固定取值）：存在待改造项的轮次不渲染 `stateless-analysis-post-report.html`，收敛轮自动渲染；全程不因 HTML 生成而额外重复执行 post。

## Output（最终产物）

目标项目根目录 `.stateless` 下：

| 产物 | 说明 |
|---|---|
| `stateless-analysis-report.html` / `stateless-analysis-data.json` | 阶段一分析报告与工单（自动模式 reviewed=true；review 模式以人工审核结果为准） |
| `stateless-test-plan.json` / `stateless-test-baseline.json` | 阶段二测试计划与基线 |
| `stateless-refactor-state.json` / `.snapshots/` / 修改后的源码 | 阶段三改造状态、文件级回滚快照、源码变更 |
| `stateless-analysis-post-data.json` | 阶段四改造后分析数据（最终收敛轮） |
| `stateless-analysis-post-report.html` | 阶段四收敛轮 post 自动生成（`--html auto`：无可改造项时渲染） |
| `stateless-pipeline-status.json` | 四阶段终态 + `pipeline` 断点（review / current_stage / convergence_round） |
| `.retry-backup-<时间戳>/` | 重跑前的旧产物备份（仅显式 `--from` 重跑已完成阶段时产生；安全留存，不参与恢复） |
| `stateless.log` | 编排流程日志 |

## Blocking Strategy（修复优先）

原则：Agent 拥有充分自由度，流水线不因单点问题轻易中断。任何条件都先进入自动修复路径——诊断根因、重建/复用产物、修正状态文件、重跑失败环节、补齐输入；只有经过明确修复尝试（记入 `stateless.log`）仍无法解决时，才把对应阶段置 `failed` / `blocked` 停止并输出 blocker 说明。

| 条件 | 自动修复（先做） | 修复无效的兜底 |
|---|---|---|
| 阶段一 JSON 工单缺失或 `validate_artifacts.py` 自检失败（`--review on` 时含 HTML 缺失） | 定位缺失/不合规原因，并尝试修复问题 | 阶段 `analysis` failed |
| `review` 模式恢复时不存在已审核 items | Agent 自动审核 | 自动推进 |
| 阶段二测试基线不完整（plan/baseline 缺失） | 基于工单与源码重建缺失产物并自检 | 阶段 `testgen` failed |
| 阶段三 refactor 阻塞（store_ref 缺失、回滚无法恢复等） | 修复根因：补全/修正 store_ref 配置、恢复快照回滚、重跑失败小批量，按 refactor 规范解除阻塞 | 阶段 `refactor` blocked，转人工 |
| 阶段四 post 产物缺失 | 修复根因后重建 post 产物 | 阶段 `test` failed |
| 阶段四收敛轮 HTML 缺失（`--html auto` 未生效） | 核对原因（产物误删、JSON 与渲染条件不一致等）修复后继续收敛收尾；不得通过重复执行 post 补齐 | 阶段 `test` failed |
| 收敛循环连续 8 轮未收敛 | 诊断不收敛根因（工单合并遗漏、post 误报、改造未真实落地）并修复；修复后重置/延长轮数继续循环 | 阶段 `test` blocked，转人工 |
| 断点恢复时当前阶段所需输入产物缺失 | 依据日志与既有产物安全重建缺失输入（不覆盖人工审核结果） | 阻塞并提示数据不完整 |
| 阶段状态异常（failed / blocked 记录冲突等） | 核对日志与产物，修正状态文件后恢复推进 | 输出 blocker 说明，停止 |

任一阶段 `failed` / `blocked` 后：不再自动推进后续阶段，输出 blocker 说明；人工修复后再次调用本 skill 从断点恢复。

## Quality Checklist

完成后逐项自检：

- [ ] 四个阶段依次执行，每阶段完成已更新 `stateless-pipeline-status.json` 对应阶段字段，且 `pipeline.current_stage` 同步推进并落盘
- [ ] 自动模式下阶段一后工单全部 items `reviewed=true`，无人工介入
- [ ] `review` 模式下阶段一后未自动审核、已暂停并给出审核指引；恢复时存在已审核项即可推进且未审核项被忽略（无任何已审核项时由 Agent 自动审核后推进）
- [ ] 阶段三 refactor 完成：`meta.status="completed"` 且完成门禁通过（`--delta on` 时另含 `delta_verified=true`）
- [ ] 阶段四每轮 post 均以显式 `--html auto` 执行且只执行一次：存在待改造项的轮次不生成 HTML，收敛轮自动生成 `stateless-analysis-post-report.html`，无需额外重复执行 post
- [ ] 收敛循环中通过工单合并与 refactor-state 重开正确回灌待改造项，未改写历史快照/轮次记录
- [ ] 收敛后 `stateless-analysis-post-report.html` 已生成且 `test` 状态为 passed、`pipeline.current_stage=completed`
- [ ] 每次调用均从目标阶段 X（`--from` 显式值或断点 `pipeline.current_stage`）执行到收敛：续跑未重复执行已完成阶段、未覆盖人工审核结果；`--from` 重跑已备份旧产物、把断点持久重置到目标阶段（与正常断点推进同等落盘），目标阶段及后续重置后正常重跑直至收敛
- [ ] 源密集型阶段均由子代理完成，主会话未读源码/改源码/跑测试，子代理回执保持精简
- [ ] 未修改三个子 skill 的产物规范与现有文件
- [ ] `.stateless/stateless.log` 记录了各阶段、审核暂停/恢复与收敛轮次