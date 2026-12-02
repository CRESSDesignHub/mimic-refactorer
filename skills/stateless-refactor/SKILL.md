---
name: stateless-refactor
description: "Read reviewed .stateless/stateless-analysis-data.json, test plan & baseline, perform stateless transformation in small batches with file-level rollback snapshots, execute targeted tests, rollback on failure, and produce .stateless/stateless-refactor-state.json. Use this skill to execute stateless transformation with safe rollback and verification."
allowed-tools: Read, Write, Edit, MultiEdit, Glob, Grep, Bash, Task, TodoWrite, WebFetch, WebSearch
---

# Stateless Refactoring (stateless-refactor)

读取经人工审核的 `.stateless/stateless-analysis-data.json`（`reviewed=true` 的 items），结合 `.stateless/stateless-test-plan.json` 与 `.stateless/stateless-test-baseline.json`，以小批量方式执行无状态改造：每轮创建文件级回滚快照、执行针对性测试、失败回滚重试，产出 `.stateless/stateless-refactor-state.json`。

改造不得引入新增无状态问题：全部改造项完成后进入完成门禁——默认（`--delta on`）做全量 delta 复核（基线非 keep 项完整落地 + 无非 keep 新增项 + keep 类项验证无遗留）并通过完整测试，才允许置 `meta.status="completed"`（`meta.delta_verified=true`），详见 Phase 7；`--delta off`（供 stateless 编排默认使用）跳过 delta 静态分析，完成门禁以完整回归测试通过为准，`meta.status="completed"` 即为完成、`meta.delta_verified` 不构成完成条件。

## Core Principle

1. 不编造源码：每一行修改必须基于真实读取的源码。
2. 不编造命令或结果：测试结果必须来自真实运行。
3. 不覆盖流水线外修改：写文件前对照快照/修改记录检查，文件被外部改过则跳过并警告。
4. 每轮结束立即落盘 `stateless-refactor-state.json`（该轮 items 状态、`rounds[]`、`meta.round`、`meta.updated_at`、`summary`），无论成功、失败还是回滚，进入下一轮前必须落盘，不能留到最后统一写。
5. 改造不得引入新增无状态问题：完成门禁默认做 delta 复核（基线非 keep 项完整落地 + 无新增项）且完整测试通过才能宣告完成（流程见 Phase 7）；`--delta off` 时跳过 delta 复核，以完整回归测试通过为完成条件。
6. 移除必须带替代：删除既有能力（清理/维护/错误处理/回退机制的移除）须在本轮补齐等价替代，严禁“先删后补”留缺口（细节见硬性要求 5 / `remove` / `rebuild`）。
7. verdict 必须忠实执行、按 `verify` 验收：`externalize` 的完成标准是“读写双侧一致外置 + 运行期生效”，不是“删掉旧代码”；任一 `verify` 未达成不得标记完成（细节见硬性要求 4-8）。
8. 改造源码不引入注释噪音：不在源码中写与 item / 改造项 / 测试用例 / 改造批次 / 流水线流程相关的注释（不要出现如“item 0003”、“TC-0003”、“本轮改造”等）；改造尽量不新增任何注释，确有必要时新增的少量注释须遵循原代码风格与语言、保持最小化，且只描述业务/实现本身，禁止把工单、验收标准、回执等流程信息写进源码。
9. 成果导向与完整修改权：源码、测试计划、测试代码都是本次任务的可修改产物，拥有对它们的完整修改权。目标是完成改造且不引入新增无状态问题；规则、用例、实现三者的冲突以"正确性优先、自主裁决"解决（改实现或改用例，取决于哪边错误），不允许仅因用例互斥、指标不达标或流程细节就进入 blocked 等待人工——人工介入是万不得已的兜底，不是常规出口。

## Usage

```
/stateless-refactor [path] [--delta <on|off>]
```

- `path`：目标微服务项目根目录；省略时分析当前工作目录。
- `--delta <on|off>`：完成门禁是否执行全量 delta 静态分析（stateless-analysis `--mode delta`）。默认 `on`（完整 delta 复核，见 Phase 7）；`off` 时跳过 delta 分析，完成门禁只以完整回归测试通过为准。取值由调用方（stateless 编排）显式传入；恢复/继续模式下沿用首次运行记录的 `meta.delta_mode`。

## Input

`.stateless` 下必须存在：

| 文件 | 说明 |
|---|---|
| `stateless-analysis-data.json` | 审核后的改造工单，`reviewed=true` 的 items 为改造范围；缺失则返回"输入缺失：stateless-analysis-data.json 不存在" |
| `stateless-test-plan.json` / `stateless-test-baseline.json` | 测试计划与基线；缺失则返回"输入缺失：测试基线不完整，请先运行 stateless-testgen skill" |
| `stateless-refactor-state.json` | 可选；上次改造状态，用于恢复/继续 |

## Output

`.stateless` 下产出：

| 产物 | 说明 |
|---|---|
| `stateless-refactor-state.json` | 改造状态：每轮进度、items 状态、文件变更、汇总 |
| `.snapshots/round-NNN/` | 每轮文件级回滚快照 |
| 修改后的源码 | 实际修改的文件 |
| `stateless-refactor.log` | 完整执行日志 |

### stateless-refactor-state.json Schema

```json
{
  "meta": {
    "project": "my-service",
    "project_root": "/path/to/project",
    "started_at": "2026-07-20 12:00:00",
    "updated_at": "2026-07-20 14:00:00",
    "round": 3,
    "total_rounds": 5,
    "status": "running",
    "delta_mode": "on",
    "delta_verified": false
  },
  "items": {
    "0001": {
      "status": "done",
      "verdict": "externalize",
      "round": 1,
      "files_changed": ["internal/session/session.go", "internal/session/store.go"],
      "change_type": "modify",
      "test_result": "passed",
      "retry_count": 0,
      "origin": "analysis",
      "note": ""
    },
    "0002": {
      "status": "failed",
      "verdict": "externalize",
      "round": 2,
      "files_changed": ["internal/handler/handler.go"],
      "change_type": "modify",
      "test_result": "failed",
      "retry_count": 2,
      "origin": "analysis",
      "note": "两次回滚后仍失败，需人工介入"
    },
    "0011": {
      "status": "done",
      "verdict": "externalize",
      "round": 4,
      "files_changed": ["internal/context/management_data.go", "internal/sbi/producer/nf_management.go"],
      "change_type": "modify",
      "test_result": "passed",
      "retry_count": 0,
      "origin": "delta",
      "introduced_by_round": 2,
      "where": {"file": "internal/context/management_data.go", "line_range": [45, 52], "symbol": "SetsubscriptionId"},
      "what": "外部存储失败时 SetsubscriptionId 静默返回空串并落库",
      "verify": ["MongoDB 序列不可用时创建订阅返回 5xx 且不落空 subscriptionId"],
      "note": "第 2 轮 delta 分析发现的新增项：外部存储失败时静默返回空 id 并落库，已在本轮修复"
    }
  },
  "rounds": [
    {
      "round": 1,
      "kind": "refactor",
      "item_ids": ["0001"],
      "snapshot_dir": ".stateless/.snapshots/round-001",
      "snapshot_type": "file_copy",
      "files_added": ["internal/session/store.go"],
      "files_modified": ["internal/session/session.go"],
      "files_deleted": [],
      "test_command": "go test ./internal/session/... -v -run TestSession",
      "test_scope": "impacted",
      "test_passed": 3,
      "test_failed": 0,
      "test_failed_expected": 0,
      "test_skipped": 0,
      "test_blocked": 0,
      "test_duration_seconds": 12.5,
      "rolled_back": false,
      "rollback_reason": null,
      "status": "success"
    }
  ],
  "pending_items": ["0003", "0004"],
  "blocked_items": ["0002"],
  "summary": {
    "total_items": 5,
    "done": 1,
    "failed": 1,
    "skipped": 0,
    "pending": 2,
    "blocked": 1,
    "overall_status": "running"
  }
}
```

字段说明：
- `meta`：`project`/`project_root` 项目信息；
  - `started_at`/`updated_at` 时间戳；
  - `round` 当前轮次；
  - `total_rounds` 估计轮次；
  - `status` = running/completed/blocked；
  - `delta_mode`：本次改造采用的 delta 模式（`"on"` / `"off"`），首次运行即固定；
  - `delta_verified` 布尔，仅 `delta_mode="on"` 时有意义：全量 delta 收敛（基线项复核通过 + 0 新增项）且完整测试通过后置 true，与 completed 同时成立；`delta_mode="off"` 时保持 false、不构成完成条件。
- `items`：每个 item 的改造状态
  - `status`：pending / running / done / failed / skipped
  - `verdict`：来自工单（新增项来自 delta）
  - `round`：处理轮次；`files_changed`：涉及文件；`change_type`：modify/add/delete
  - `test_result`：passed/failed/not_run/blocked；`retry_count`：重试次数；`note`：中文备注
  - `origin`：`analysis`（原始项） / `delta`（delta 新增项）
  - `introduced_by_round`：仅 delta 项填写，记录引入轮次
  - `where`/`what`/`verify`：仅 delta 项必须保留（供后续轮次定位修复与验收）；原始项这些信息在工单中，不复制
- `rounds[]`：每轮记录
  - `round` 轮次号；`kind`：`refactor`（改造轮）/ `regression_fix`（回归修复轮）
  - `item_ids`；`snapshot_dir`（无文件变更时不填写）；`snapshot_type` = `file_copy`；`files_added`/`files_modified`/`files_deleted`
  - `test_command`；
  - `test_scope`：targeted/impacted/full；
  - `test_passed`/`test_failed`/`test_skipped`/`test_blocked`
  - `test_failed_expected`：`test_failed` 中失败指纹命中基线 `failure_fingerprints[]` 的"前已存在/符合预期"数，真实回归数 = `test_failed - test_failed_expected`
  - `test_duration_seconds`；`rolled_back`；`rollback_reason`
  - `delta_analysis`：可选，回归修复轮的增量分析记录：`{ scope_files[], new_items[] }`；`new_items` 为需要修复的收敛问题项 id（新增项 `origin="delta"` 与未完成基线项 `origin="baseline_unmet"` 并集，供前端展示），对应项分别追加/重开进 `pending_items` 修复；delta 判定的 keep 项不进 `new_items`——由 analysis 直接追加进 `stateless-analysis-data.json`（`is_delta=true`、`verdict="keep"`），不再视为新增；收敛判定 = `new_items` 无 `delta`/`baseline_unmet` 项（非 keep 为 0）且 keep 类项全部验证完毕（通过保留 / 失败已转新增修复）
  - `status`：success / failed / rolled_back
- `pending_items`：待处理（含新增项）；`blocked_items`：阻塞项；`summary`：汇总计数，含 `total_items`/`done`/`failed`/`skipped`/`pending`/`blocked`（跳过项必须计入），`overall_status` 取 running/completed/blocked

### Snapshot Mechanism

独立于 Git 的文件级回滚快照，保证无 Git 也能回滚。仅当本轮实际变更了文件（`files_added`/`files_modified`/`files_deleted` 任一非空）才创建 `.stateless/.snapshots/round-NNN/` 目录，内含 `snapshot-manifest.json` 与按相对路径保存的原始文件副本。无文件变更的轮次（如新增项判定 `keep` 且确认无需改动的确认轮）不创建目录。

`snapshot-manifest.json`：

```json
{
  "round": 1,
  "created_at": "2026-07-20 12:00:00",
  "files": [
    {
      "original_path": "internal/session/session.go",
      "snapshot_path": "internal/session/session.go",
      "checksum_sha256": "abc123...",
      "size_bytes": 2048
    }
  ]
}
```

回滚流程：读 manifest → 逐文件复制回原路径 → 校验 SHA256 → 删除本轮新增文件 → 记 `rolled_back=true` 与原因 → 跑基线测试确认失败指纹与基线一致（不一致输出警告）。

## Responsibilities

| Skill | 职责 | 产物 |
|---|---|---|
| stateless-analysis | 分析无状态性，产出报告与工单 | `stateless-analysis-report.html`、`stateless-analysis-data.json` |
| stateless-testgen | 生成改造前测试基线与测试文件 | `stateless-test-plan.json`、`stateless-test-baseline.json`、测试文件 |
| stateless-refactor（本 skill） | 执行改造 + 验证 + 收敛自检 | `stateless-refactor-state.json`、快照、修改后源码 |

## Execution Pipeline

### Phase 0: Pre-flight Check

1. 检查 `.stateless` 下三个输入文件存在（缺失按 Input 返回）。
2. 读取工单，筛选 `reviewed=true` 的 items；为空则返回"无待改造 items，请先完成人工审核"。
3. 初始化 `items` 时必须包含全部已审核 items（含 `verdict="keep"` 的保留项），不得遗漏或丢弃：
   - `verdict="keep"` 的保留项：无需改动，不进入任何改造轮、不产生快照与代码改动，初始化即标记 `status="skipped"`、`test_result="not_run"`、`round=0`、note 写"保留项，无需改动"，计入 `summary.skipped`。
   - 只有非 keep 项（`externalize` / `downscope` / `remove` / `rebuild`）与 delta 新增项才进入轮次规划。
4. 若 `stateless-refactor-state.json` 存在则恢复：跳过 `done`，重试 `failed`（最多 3 次），继续 `pending`；`skipped` 的保留项保持不动。
5. 创建 `.snapshots/` 目录（如不存在）。
6. 记录 Pre-flight 结果到日志。

### Phase 1: Batch Planning

分批目标：每一轮应是"自洽的改动单元"——改完即可编译、文件间保持一致。按以下原则（优先级从高到低）分批：

1. 按依赖/引用关系分簇：把存在引用、调用、数据依赖或同属一个包/模块的文件（及其 items）聚成"改动簇"，同一簇尽量放同一轮，避免跨轮中间态不一致。
2. 同文件必同轮：修改同一文件的 items 必须放同一轮（防止同文件被多轮交叉改）。
3. 风险优先：`risk_level=high` 优先；新增项（`origin="delta"`）中的 high/medium 优先。
4. 同 `verdict` 尽量同轮：策略一致。
5. 轮规模自适应（软上限）：以改动簇为单位，簇内 items 一般控制在 5 个左右；若一个依赖簇天然更大、拆开会产生中间不一致态，允许整簇一轮（硬上限约 10 个）；超大簇按文件/依赖子图拆成多轮，拆出的子簇仍保持依赖自洽。

随后按当前优先级最高的改动簇规划本轮修改的文件列表，记录计划到日志。

### Phase 2: Snapshot Creation

1. 确定本轮要修改的文件列表。
2. 若本轮无任何文件变更（如新增项判定 `keep` 且确认无需改动的确认轮）：跳过本 Phase，直接进入 Phase 4 验证。
3. 检查文件是否被外部修改（对照已有快照/修改记录），被外部改过则跳过该文件并警告。
4. 在 `.snapshots/round-NNN/` 创建目录，复制每个要修改的文件（保持相对路径）。
5. 计算 SHA256 校验和，生成 `snapshot-manifest.json`。

### Phase 3: Code Transformation

1. 读取本轮 items 涉及的源码文件。
2. 按 `verdict` 改造：
   - `externalize`：
   1. 识别状态变量，创建外部存储接口，用 `project.selected_store` 实现存储层（审核阶段已选定）。
   2. 将状态读写替换为接口调用，通过 `project.store_ref` 配置。
   3. 硬性要求：
      1. 存储可初始化：自带存储复用已有连接；非自带存储须声明依赖、提供连接初始化（连接串/池/超时/重试）并在启动装配阶段完成，无法引入则返回阻塞，不写无法运行的代码。
      2. `store_ref` 真实可用：指向存在、运行期可解析、类型匹配的配置键；不存在时复用项目已有键或注册新键并给默认值；禁止虚构。
      3. 存放位置合理：key/集合/表命名遵循项目规范、稳定唯一；若改造前已有同语义外部数据须兼容读取。
      4. 忠实执行 + 按 `verify` 验收：把状态迁移到外部存储并管理完整生命周期（初始化/读写/恢复/清理/淘汰），逐条满足工单该 item 的 `verify` 验收标准；任一 `verify` 未达成不得标记完成（继续修复或回滚）。完成标准含两条：
         - 读写双侧一致外置：改造后用 Grep 对状态符号做全量引用核对，确认所有读点与写点均已走外部权威源（或经失效/刷新与外部源保持一致，运行期变更对所有实例即时可见、无需重启）；残留任何一处进程内缓存读取/本地副本写入、或仅"写入已外置"的单侧完成即视为未完成，窄测试通过不算。
         - 运行期生效：核对存储连接初始化先于该状态所有读写的装配/启动顺序；存在防御性降级（空值检查、回退本地缓存）时确认真实装配下外置确实执行而非静默跳过，不得让降级掩盖未生效。
      5. 移除须带替代："删掉旧代码"不等于外置；移除既有清理/维护机制（TTL 索引 / 心跳续期 / 监督扫描）时，须同步补齐外部权威替代路径，避免"失效数据再无清理路径"的新增缺口。
      6. 保持状态的原生语义与数据模型（外置不得改变状态语义）：
         - 消费核对：枚举该状态全部消费点，判断“不同实例持有不同值时消费是否走不同行为路径”（写不同集合/选不同对端/产不同裁决）；为真的差异化状态须按实例身份各存一条记录，不得合并为所有实例共用的同一条记录（或反向拆分）；仅当全部消费对所有实例一视同仁时才允许全局单例。
         - `verify` 措辞：差异化状态的验收写成“正向共存”（如“两个实例可同时稳定持有不同角色”），防止被单一全局值字面满足。
         - 播种原子性：单一权威值/单例状态的创建必须原子（原子 upsert、唯一索引/主键兜底），禁止“先查后插”；`verify` 含并发首写/首切判据（并发创建后仅一份、各实例读到同值）。
      7. 错误/降级回退不得与权威值分叉（含读路径）：存储不可用/加载失败时，回退值（临时 id、本地默认等）不得继续承担正确性关键职责（重启身份、权威记录、签发）——要么阻止启动并告警，要么恢复后显式回写一致。读路径同样适用：getter 读失败回退本地缓存/最后已知值/默认值且该值参与决策的，须消除（返回明确错误/标记降级并停止承担职责，恢复后立即收敛）。回退分支按“存在性”判定：凡存在“未配置/未连接即生成临时值兜底并继续承担关键职责”的分支即应消除，不得以“标准路径不可达”保留。
      8. 配套运行时验证用例（把静态推断改为可执行验证）：为 `verify` 的可执行断言生成可复现用例并纳入测试计划——存储故障注入（外部存储不可用/加载失败 → 回退行为符合第 7 条）、多实例差异化（身份/角色按身份键各自持久化、可同时稳定共存）、重启恢复（真实启动装配下从外部源恢复到权威值）、派生一致性（主数据过期/变更后派生数据同步清理/重建）。用例须真实可运行、结果有客观判据；缺用例或用例失败不得标记完成。
   - `downscope`：把进程级状态下沉到请求作用域（context / 请求级 DI），不破坏请求边界。
   - `remove`：消除对无状态确有影响、应彻底删除的进程内状态（冗余重复的进程内副本 / 无存在必要）；删除后确认编译通过、调用方无残留引用。被移除机制覆盖的完整功能面须有等价替代：除主数据外，其派生数据（发现索引、聚合、联动集合）也须有等价清理或重建路径且与主数据生命周期对齐，不得留“主数据清理了、派生数据失联残留”缺口。
   - `rebuild`：为缺回源/重建路径的可重建缓存补齐回源/重建路径，补齐后确认可回填；不迁移到外部共享存储。重建/回源路径须与主数据生命周期对齐：派生数据随主数据过期/变更同步重建或清理（如发现索引随 TTL 过期的主数据同步移除），不得出现派生数据与主数据长期不一致。

3. 每次修改后验证语法/编译（编译型跑编译，解释型跑语法检查）。
4. 记录修改文件与类型（modify/add/delete）。

### Phase 4: Per-Round Test Execution

1. 每轮自行决定本轮 `test_scope` 的取值，默认 `impacted`，并据此构造本轮实际执行的命令 `test_command`：
   - `targeted`：仅运行本轮 items 关联的 cases（`item_case_map`），用测试框架的过滤参数（如 `-run`/`--test` 等）把目标缩小到关联用例与关联单元。
   - `impacted`（默认）：覆盖本轮修改文件所在单元及其直接依赖单元（包/模块/文件），必须把范围真正缩小到受影响单元，不得用"全量"冒充 impacted；若无法可靠确定缩小范围，则运行全量测试并把本轮 `test_scope` 记为 `full`。
   - `full`：完整测试套件。
2. 过滤 `pre_refactor_only=true` 的 cases；执行构造出的命令，收集每个 case 的 passed/failed/skipped/blocked 状态与失败输出。
3. 记录一致性（强制）：`rounds[].test_command` 必须是实际执行过、可原样复跑的真实命令原文，禁止占位符或描述性文字；`rounds[].test_scope` 必须与命令严格一致：命令缩小了才记 `targeted`/`impacted`，命令运行的是全量范围时必须记 `full`。
4. 对比基线：
   - 基线 `passed` 的 case 必须仍 passed；`pre_refactor_expected` 的失败应变为 passed；`is_preexisting` 不要求通过但记录状态。
   - 新失败指纹 = 回归；基线已有指纹 = 前已存在，不归咎改造；预期失败变通过 = 成功。
5. 记录 `test_failed_expected`（失败指纹命中基线 `failure_fingerprints[]`/`is_preexisting` 的数量）；真实回归数 = `test_failed - test_failed_expected`，只有真实回归按"失败"处理。

### Phase 5: Rollback or Commit

每轮落盘强制要求：本轮结果（成功/失败/回滚）必须在进入下一轮前立即写入 `stateless-refactor-state.json`（items 状态、`rounds[]` 追加、`meta.round` 递增、`updated_at` 刷新、`summary` 重算），不能留到最后。

测试全部通过（或仅复现基线失败）：
1. 验收核验（verify gate）：逐条核对本轮各 item 的 `verify` 验收标准（来自 analysis 工单 / delta 项），按 Phase 3 硬性要求 4-8 核验——外置须“读写双侧一致 + 运行期生效”（禁单侧外置/删代码冒充）；键/粒度不改变状态语义（消费核对：差异化状态按实例身份各存一条）；错误/降级回退不得分叉（含读路径）；`remove`/`rebuild` 替代路径覆盖完整功能面；运行时验证用例（故障注入/多实例差异化/重启恢复/派生一致性）真实执行且全部通过；播种原子性（并发首写/首切判据）已核对。任一 `verify` 未达成 → 继续修复或回滚，不得标记成功。
2. 标记本轮 `status="success"`，本轮 items 置 `done`，记录 `test_result` 与统计，从 `pending_items` 移除本轮已完成的 items。
3. 记录总结到日志。

出现新失败/回归：
0. 先自治，不得直接回滚或进入 blocked：失败用例的断言若固定的是本次改造正要消除的旧行为/缺陷行为（或与改造目标互斥），视为过时契约，自行将该 case 重分类为 `pre_refactor_only`/`expected_failure`（或按新行为改写断言），同步更新测试计划与测试源码后重跑；用例与源码同为可修改产物。仅当业务语义要求该行为必须保留时才走回滚。
1. 标记 `rolled_back`，按快照机制回滚（恢复文件 → 校验 → 删新增文件 → 确认回到基线）。
2. 本轮 items 置 `failed`，`retry_count+1`，记录 `rollback_reason`。
3. `retry_count < 3`：换策略重试（缩小到 1 个 item / 换实现 / 拆分修改）。
4. `retry_count >= 3`：items 置 `blocked`，移入 `blocked_items`。

### Phase 6: State Update & Next Round

1. 更新 `meta.round`（+1）、`meta.updated_at`、`summary`（`summary` 必须按 `items` 实际状态重新统计 `done`/`failed`/`skipped`/`pending`/`blocked`，不得手写或沿用旧值）。
2. 仍有 `pending_items`：保持 `running`，回到 Phase 1 规划下一批（`risk_level=high/medium` 优先）。
3. `pending_items` 为空：不得直接置 `completed`，进入 Phase 7 完成门禁。

### Phase 7: Completion Gate

`pending_items` 为空时进入；按 `meta.delta_mode`（`--delta` 参数首次运行固定）走对应门禁，可能跨越多个轮次。

> 轮次类型：进入 Phase 7 后产生的所有轮次（新增项修复轮、回归修复轮）都是回归修复轮，`rounds[]` 中这些轮的 `kind` 必须记为 `"regression_fix"`，不得记为 `"refactor"`。只有 Phase 1–6 的普通改造轮才是 `kind="refactor"`。

`delta_mode="off"`（跳过 delta 静态分析，只做测试）：

1. 完整回归测试：运行测试计划的完整 `test_command`（如 `go test ./...`），记 `test_scope=full`；`pre_refactor_only` 用例的失败按"预期行为转变"计入 `test_failed_expected`。本回归须独立记为 `rounds[]` 中一条新的 `kind="regression_fix"` 轮（即使无代码改动也真实重跑，不得复用之前的全量结果）。
2. 通过 → 收敛落盘：`meta.status="completed"`、`meta.delta_mode` 保持 `"off"`（`delta_verified` 保持 false），完整测试结论记录到日志。出现新失败（回归）→ 从失败用例定位并最小化修复（快照 + 修复 + 复验，记 `kind="regression_fix"`），修复完成后回到第 1 步重跑完整回归，重试与阻塞沿用 Phase 5。合规缺口（改造未完全落地、新增风险）不在此门禁拦截，交由 post 全量分析阶段发现。

`delta_mode="on"`（默认，完整 delta 复核门禁）：

以下循环直到收敛（delta 基线项复核通过 + 0 新增项 且 完整测试通过）：

1. 全量 delta 分析：调用 stateless-analysis skill 的 `--mode delta`，`--scope` 覆盖本次改造全部变更文件+关联文件；标准与 post 一致（检测新增项 + 复核基线非 keep 项完整落地 + 输出 keep 需运行验证项）。回执统一为 `new_items[]`，按 `origin` 三类处理：
   - `origin: "delta"`（新增项）：追加进 `stateless-analysis-data.json`（`is_delta: true`、`reviewed=true`、不改 `stateless_score`），并登记进 `items`/`pending_items` 修复。
   - `origin: "baseline_unmet"`（未完成基线项）：按原 `id` 重新打开回 `pending_items`（保留 `verify`）修复。
   - `origin: "keep_verify"`（判定 keep 但静态无法确认）：该 keep 项由分析侧直接追加进 `stateless-analysis-data.json`（`is_delta: true`、`verdict="keep"`），此后 post/delta 不再把它视为新增项；本侧不改代码、不进 `pending_items`，按其 `verify` 生成并运行对应用例（故障注入/多实例差异化/重启恢复/派生一致性，纳入本轮完整回归）：全部通过 → 保持 keep 放行；任一条失败 → 该项并非 keep，在 `stateless-analysis-data.json` 中改判为非 keep 新增项并登记进 `pending_items` 修复。
   - `kind` 约束：凡追加/改判进 `stateless-analysis-data.json` 的项（`origin: "delta"` 新增项、由 `keep_verify` 转非 keep 的项），其 `kind` 必须取 analysis 的合法枚举（`global_state` / `handler` / `background` / `config` / `cache` / `io`），禁止填写 `delta` / `baseline_unmet` / `keep_verify` 等 `origin` 流程词；无法自行判定类别时，沿用其来源项（基线项）的 `kind`。
   - 收敛条件：无非 keep 新增项（无 `delta` 与 `baseline_unmet`）且 `keep_verify` 全部验证无遗留（通过保留 / 失败已转修复）。`delta_analysis.new_items` 只记录需要修复的项（`delta`+`baseline_unmet` 并集，供前端展示）。
2. 完整回归测试：运行测试计划的完整 `test_command`（如 `go test ./...`），记 `test_scope=full`；`pre_refactor_only` 用例的失败按"预期行为转变"计入 `test_failed_expected`。本回归须独立记为 `rounds[]` 中一条新的 `kind="regression_fix"` 轮（即使无代码改动也真实重跑，不得复用之前的全量结果）。通过 → 进入第 4 步；出现新失败（回归）→ 从失败用例定位并最小化修复（快照 + 修复 + 复验，记 `kind="regression_fix"`），修复可能引入新项则回到第 1 步重跑 delta 复验，重试与阻塞沿用 Phase 5。
3. 未收敛项改造：对新增项与未达标的基线项按正常轮次改造（Phase 2–6），记 `kind="regression_fix"`；判为 `keep` 且无需改动的项不建快照、不改文件，记录判定依据。改造完成后回到第 1 步重跑 delta，收敛后进入第 2 步。
4. 收敛落盘：`meta.status="completed"`、`meta.delta_verified=true`，完整测试结论与最终 delta 结果记录到日志。

## Quality Checklist

每轮结束时逐项检查：

- [ ] 全部已审核项已纳入 `items`（含 `verdict="keep"` 标记 `skipped` 计入 `summary`），无遗漏
- [ ] 有文件变更的轮次已快照并可校验；未修改流水线外文件；每轮结果即时落盘，`summary` 与 `items` 实际状态一致
- [ ] 改造未新增注释噪音；新增存储接口可初始化、`store_ref` 真实可用、命名稳定且兼容旧数据；编译/语法通过（硬性要求 1-3）
- [ ] 本轮 items 已按 `verify` 验收：读写双侧一致外置 + 运行期生效、回退不分叉（含读路径）、`remove`/`rebuild` 替代覆盖完整功能面、播种原子性已核对；运行时验证用例真实执行且全部通过（硬性要求 4-8）
- [ ] `delta_mode="off"`：完成门禁已独立跑完整回归轮（`kind="regression_fix"` 且 `test_scope="full"`）并全数通过后才落盘 `completed`（`delta_verified` 保持 false）；`delta_mode="on"`：无非 keep 新增项（无 `delta`/`baseline_unmet`）且 `keep_verify` 全部验证无遗留后才落盘 `completed` 且 `delta_verified=true`
- [ ] `delta_mode="on"` 时 delta 新增项与新建 keep 项均已更新进 `stateless-analysis-data.json`；`keep_verify` 项验证通过保留 / 失败已转新增修复；所有回滚已确认回到基线

## Blocking Strategy

| 阻塞条件 | 阻塞信息 | 建议操作 |
|---|---|---|
| `stateless-analysis-data.json` 缺失 | 输入缺失 | 先运行 stateless-analysis skill |
| `stateless-test-plan.json`/`stateless-test-baseline.json` 缺失 | 输入缺失 | 先运行 stateless-testgen skill |
| 无 `reviewed=true` 且 `verdict!=keep` 的 items | 无待改造项 | 先完成人工审核 |
| `selected_store` 非自带且无法引入/初始化 | 外置存储不可用 | 更换存储或提供存储服务后再跑 |
| `store_ref` 配置键不存在且无法注册 | 配置缺失 | 改用已有键或补充配置后再跑 |
| 快照目录无法创建 | 磁盘/权限问题 | 修复磁盘与权限后再跑 |
| 回滚后无法回到基线 | 快照机制失效 | 检查快照完整性后重试；仍不可恢复则暂停并上报 |
| 目标文件被外部修改 | 文件冲突 | 跳过该文件并告警（核心原则 3），不覆盖外部修改 |
| 同一 item / 同一回归多次重试仍失败 | 改造或回归未收敛 | 按 Phase 5 继续自治：换实现、缩小范围、按原则 9 仲裁用例，不设人工介入出口 |

## Logging Requirements

写入 `.stateless/stateless-refactor.log`，每行 `[timestamp] [LEVEL] message`。需包含：各 Phase 起止、本轮 items、快照清单、修改文件与摘要、测试命令与结果、完成门禁全量 delta 结果与完整测试结论（含 `delta_verified`）、回滚原因、重试策略、最终汇总。级别 `INFO`/`WARN`/`ERROR`，`ERROR` 用于阻塞与意外错误。日志保留在 `.stateless` 下，不随回执返回。

## Safety Principles

1. 不覆盖流水线外修改：改文件前对照快照/修改记录检查。
2. 不执行破坏性仓库操作：只用文件级快照回滚，不碰 Git。
3. 不编造凭证/密钥：外部存储配置沿用项目既有模式，不硬编码。
4. 不删除未备份的文件：删除前确保已在快照中。
5. 修改测试文件（含 `stateless-testgen` 产物）时，须同步更新测试计划与基线，保持三者一致。
