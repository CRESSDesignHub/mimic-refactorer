---
name: stateless-testgen
description: "Read .stateless/stateless-analysis-data.json and real source code, detect existing test framework, generate test plan & baseline tests for stateless transformation, produce structured JSON artifacts with stable schema. Use this skill to create transformation-specific test coverage before refactoring."
allowed-tools: Read, Write, Edit, MultiEdit, Glob, Grep, Bash, Task, TodoWrite, WebFetch, WebSearch
---

# Stateless Test Generation (stateless-testgen)

为 stateless-refactor skill 提供改造前测试基线：读取 `.stateless/stateless-analysis-data.json` 与实际源码，识别并复用项目原有测试框架，生成覆盖全部 analysis items 的测试计划与基线测试，执行基线测试并记录结果。

## Core Principle

本 skill 产出的是改造前基线，不是改造后验证。价值在于：
1. 改造前捕获"已有失败"：改造前就失败的测试不归咎于改造。
2. 建立"改造前预期失败 / 改造后必须通过"的区分标记。
3. 为 stateless-refactor 提供回滚判断依据：基线全部通过才说明改造未引入回归。
4. 全部产物写入磁盘，子代理只返回精简回执。

禁止伪造覆盖率数据、执行结果、源码内容或测试命令；每一行测试代码必须基于真实读取的源码。

## Input

在目标项目根目录的`.stateless` 目录下必须存在：

1. `stateless-analysis-data.json`：分析工单，`items[]` 定义待测范围；缺失则返回"输入缺失：stateless-analysis-data.json 不存在"。
2. 项目实际源码（以工单的 `project.language` / `project.framework` 为准）。
3. 构建文件（`package.json` / `pom.xml` / `build.gradle` / `Cargo.toml` / `go.mod` 等）。

## Output

`.stateless` 下产出：

| 产物 | 说明 |
|---|---|
| `stateless-test-plan.json` | 测试计划：覆盖维度、命令、cases 与 items 映射 |
| `stateless-test-baseline.json` | 基线执行结果：每个 case 的通过/失败/跳过/阻塞、失败指纹 |
| 测试文件 | 生成在项目惯例测试目录的实际测试代码 |
| `stateless-testgen.log` | 完整执行日志 |

### stateless-test-plan.json Schema

顶层结构：

```json
{
  "meta": {
    "generated_at": "2026-07-20 12:00:00",
    "project_language": "go",
    "project_framework": "gin",
    "test_framework": "go test",
    "test_dir": "./internal/...",
    "test_command": "go test ./...",
    "coverage_command": "go test -coverprofile=.stateless/stateless-test-coverage.out ./...",
    "total_items": 5,
    "total_cases": 12
  },
  "dimensions": [
    {
      "name": "source_coverage",
      "description": "源码文件级覆盖——每个包含 analysis items 的源码文件至少有一个测试访问"
    },
    {
      "name": "entry_points",
      "description": "公开入口覆盖——公开 API / 消息处理器 / 定时任务入口"
    },
    {
      "name": "business_main_path",
      "description": "业务主路径覆盖——核心业务流程的正向路径"
    },
    {
      "name": "state_read_write",
      "description": "状态读写路径覆盖——analysis items 中标记的状态变量的读写路径"
    },
    {
      "name": "analysis_items",
      "description": "Analysis items 全覆盖——每个 item 至少映射一个回归 case"
    }
  ],
  "cases": [
    {
      "id": "TC-0001",
      "description": "对 CreateSession 创建会话的基本路径测试",
      "item_ids": ["0001", "0002"],
      "dimensions": ["source_coverage", "entry_points", "business_main_path", "state_read_write", "analysis_items"],
      "file": "internal/session/session_test.go",
      "function": "TestCreateSessionBasic",
      "expected": "pass",
      "pre_refactor_only": false,
      "tags": ["regression", "baseline"]
    }
  ],
  "item_case_map": {
    "0001": ["TC-0001", "TC-0002"],
    "0002": ["TC-0001", "TC-0003"]
  }
}
```

字段说明：
- meta：元数据
  - `generated_at`：生成时间，格式 `YYYY-MM-DD HH:MM:SS`
  - `project_language` / `project_framework`：来源于实际探测，不得编造
  - `test_framework`：项目实际使用的测试框架（如 `go test`、`jest`、`pytest`、`mocha` 等）
  - `test_dir`：项目惯例测试目录
  - `test_command`：运行测试的命令
  - `coverage_command`：运行覆盖率测试的命令（如果项目有覆盖率工具）
  - `total_items`：analysis-data.json 中 items 总数
  - `total_cases`：本测试计划生成的 case 总数
- `dimensions[]`：覆盖维度列表——5 个核心维度为固定契约，必须原样包含（见下方"核心维度契约"）；其后可选追加额外维度（须有 `reason` 依据，非必须不加）；每个维度至少映射一个 case
- `cases[]`：测试用例列表
  - `id`：测试用例唯一编号，格式 `TC-XXXX`
  - `description`：用例描述，说明测试什么
  - `item_ids`：关联的 analysis items 的 id 列表（至少一个）
  - `dimensions`：覆盖的维度列表（至少一个）
  - `file`：生成的测试文件路径（项目相对路径）
  - `function`：测试函数名
  - `expected`：预期结果，`"pass"` 表示预期通过，`"fail"` 表示预期失败（如改造前已知失败）
  - `pre_refactor_only`：`true` 表示仅改造前运行（改造后可能不适用），`false` 表示改造前后均运行
  - `tags`：标签列表，用于分类
- `item_case_map`：item 到 case 的映射，确保每个 item 至少被一个 case 覆盖

#### 核心维度契约（固定，不可变更）

以下 5 个维度是固定契约：`name` 与 `description` 必须逐字原样保留，不得改名、删除、合并、拆分、调序或改写描述，也不得以近似名替代。`dimensions[]` 中必须始终包含这 5 个（通常放在前 5 位），完成自检与落盘前必须逐条核对：

1. `source_coverage`：源码文件级覆盖——每个包含 analysis items 的源码文件至少有一个测试访问
2. `entry_points`：公开入口覆盖——公开 API / 消息处理器 / 定时任务入口
3. `business_main_path`：业务主路径覆盖——核心业务流程的正向路径
4. `state_read_write`：状态读写路径覆盖——analysis items 中标记的状态变量的读写路径
5. `analysis_items`：Analysis items 全覆盖——每个 item 至少映射一个回归 case

#### 额外维度（可选，非必须）

核心维度之外的额外维度不是必选：只有项目存在核心维度覆盖不到、且确需测试的具体特征时才追加，追加必须给出理由。每个额外维度需带 `reason` 字段，说明"为什么本项目需要它"。没有充分依据就不要追加，宁可只有 5 个核心维度；不得为凑数或体现"思考"而随意添加。

### stateless-test-baseline.json Schema

顶层结构：

```json
{
  "meta": {
    "generated_at": "2026-07-20 12:00:00",
    "executed_at": "2026-07-20 12:30:00",
    "test_command": "go test ./internal/... -v",
    "coverage_command": "go test -coverprofile=.stateless/stateless-test-coverage.out ./...",
    "coverage_output": ".stateless/stateless-test-coverage.out",
    "total_cases": 12,
    "passed": 10,
    "failed": 1,
    "skipped": 1,
    "blocked": 0,
    "duration_seconds": 45.2
  },
  "results": [
    {
      "case_id": "TC-0001",
      "status": "passed",
      "failure_reason": null,
      "failure_fingerprint": null,
      "is_preexisting": false,
      "duration_ms": 1200,
      "stdout": "...",
      "stderr": ""
    }
  ],
  "coverage": {
    "overall_percent": 62.5,
    "per_file": {
      "internal/session/session.go": 78.3,
      "internal/handler/handler.go": 45.0
    }
  },
  "failure_fingerprints": [
    {
      "case_id": "TC-0002",
      "status": "failed",
      "failure_reason": "expected ABC but got XYZ",
      "failure_fingerprint": "sha256:...",
      "is_preexisting": true,
      "verdict": "pre_refactor_expected",
      "recommendation": "改造前已存在的失败，改造后需验证是否修复"
    }
  ]
}
```

字段说明：

- `meta`：元数据
  - `executed_at`：实际执行时间
  - `test_command`：实际执行的命令
  - `coverage_command`：覆盖率命令（如果执行了）
  - `coverage_output`：覆盖率报告文件路径
  - `total_cases` / `passed` / `failed` / `skipped` / `blocked`：统计计数
  - `duration_seconds`：总执行耗时（秒）
- `results[]`：每个 case 的执行结果
  - `case_id`：对应测试计划中的 case id
  - `status`：`"passed"` / `"failed"` / `"skipped"` / `"blocked"`
  - `failure_reason`：失败原因（`null` 如果通过）
  - `failure_fingerprint`：失败指纹（`null` 如果通过），用于判断同一失败是否在后续运行中复现
  - `is_preexisting`：是否为改造前已存在的失败（通过对比已知项目问题判断）
  - `duration_ms`：执行耗时（毫秒）
  - `stdout` / `stderr`：标准输出/错误（可选，截断至合理长度）
- `coverage`：覆盖率信息（可选，仅当项目有覆盖率工具时）
- `failure_fingerprints[]`：失败指纹摘要（仅失败 case）
  - `failure_fingerprint`：失败指纹，使用 `sha256:...` 格式，基于失败输出计算
  - `is_preexisting`：是否改造前已存在
  - `verdict`：`"pre_refactor_expected"`（改造前预期失败）/ `"test_generation_issue"`（测试生成问题）/ `"environment_blocker"`（环境阻塞）
  - `recommendation`：对 stateless-refactor skill 的建议

### Test File Generation Rules

按语言惯例目录生成：

| 语言/框架 | 惯例测试目录 | 测试文件命名 |
|---|---|---|
| Go | 与源码同目录或 `*_test.go` | `*_test.go` |
| JavaScript/Node.js | `__tests__/` 或 `test/` | `*.test.js` 或 `*.spec.js` |
| Python | `tests/` 或与源码同目录 | `test_*.py` |
| Java | `src/test/java/` | `*Test.java` |
| Rust | 与源码同目录或 `tests/` | `*_test.rs` |

要求：
1. 复用项目原有测试框架与风格（探测已装测试库，如 Jest/Mocha/pytest/JUnit/go test）。
2. 只新增测试文件，不修改已有测试。
3. 优先覆盖 `items[]` 涉及的源码文件，再覆盖公开入口、业务主路径、状态读写路径。
4. 每个测试文件可独立运行，不依赖其他测试状态；失败时输出清晰错误信息；不依赖外部网络（除非项目本身依赖）；用临时目录隔离文件系统操作。
5. 复用项目已有 mock/stub 模式，否则用最轻量方式。

## Execution Pipeline

### Phase 1: Input Validation & Environment Probe

1. 检查目标项目根目录的 `.stateless` 子目录是否存在 `.stateless/stateless-analysis-data.json`；不存在则立即返回错误
2. 读取 `.stateless/stateless-analysis-data.json`，解析 `project`、`items[]`
3. 探测项目语言和框架：
   - 读取 `package.json` → Node.js / JavaScript
   - 读取 `Cargo.toml` → Rust
   - 读取 `go.mod` → Go
   - 读取 `pom.xml` / `build.gradle` → Java
   - 读取 `requirements.txt` / `pyproject.toml` / `setup.py` → Python
4. 探测项目已有测试框架：
   - 读取 `package.json` 的 `devDependencies` 检查 Jest、Mocha、Ava、Vitest 等
   - 读取 `go.mod` 检查 testify、ginkgo 等
   - 读取 `Cargo.toml` 检查测试依赖
   - 读取 `pom.xml` / `build.gradle` 检查 JUnit、TestNG 等
   - 检查 `conftest.py` 等 pytest 配置
5. 探测项目已有测试目录和测试文件：
   - 列出 `test/`、`__tests__/`、`tests/`、`spec/`、`src/test/` 等目录
   - 检查已有 `*_test.go`、`*.test.js`、`*_test.rs` 等文件
   - 统计已有测试数量，判断项目测试成熟度
6. 探测项目可用的测试运行命令：
   - 检查 `package.json` 的 `scripts.test`
   - 检查 `Makefile` 的 test target
   - 检查 `justfile` 的 test recipe
7. 记录所有探测结果到 `.stateless/stateless-testgen.log`

### Phase 2: Test Planning

1. 读取所有 `items[]` 涉及的源码文件（`where.file` 路径），逐文件读取关键代码段
2. 识别每个 item 的状态变量、读写路径、外部依赖
3. 为每个 item 设计至少一个回归 case，确保：
   - `verdict = keep` 的 item：测试其状态读写不变性
   - `verdict = externalize` 的 item：测试其当前状态存储行为
   - `verdict = remove` 的 item：测试其无状态等价性
   - `verdict = downscope` 的 item：测试其请求作用域边界
   - `verdict = rebuild` 的 item：测试其可重建性（回源/重建逻辑）
4. 识别项目的公开入口点（HTTP handlers、gRPC methods、消息消费者、定时任务等），设计入口覆盖测试
5. 识别核心业务主路径，设计端到端或集成测试
6. 标记每个 case 的预期结果：
   - `"pass"`：预期通过
   - `"fail"`：改造前预期失败（如 `is_preexisting = true` 的项目已有失败）
   - 凡是断言"当前/旧实现行为"、而该行为正是改造要消除的缺陷（可碰撞序号、非原子播种、内存态非外置等）的用例，标注 `pre_refactor_only: true` 且 `expected: "fail"`，并注明"固定改造前缺陷基线"——不得把待消除的缺陷行为写死成必须保持的回归契约。
7. 确定覆盖维度：5 个核心维度按"核心维度契约"原样包含（逐字保留名称与描述，不修改）；再评估项目是否存在核心维度覆盖不到、且确需测试的具体特征，仅在有必要时追加额外维度并给每个追加维度写 `reason` 字段；没有充分依据就不追加。每个维度至少映射一个 case，并给各 case 的 `dimensions[]` 字段打标。
8. 生成 `.stateless/stateless-test-plan.json`

### Phase 3: Test Code Generation

1. 根据测试计划，在项目惯例测试目录中生成测试文件
2. 每个测试文件添加必要的 import/require 语句
3. 测试代码风格与项目已有测试保持一致：
   - 使用相同的断言库（如 Jest 的 `expect`、Mocha 的 `assert`、Go 的 `testify/assert`）
   - 使用相同的 mock 模式
   - 使用相同的目录结构约定
4. 每个测试函数必须：
   - 有明确的 Arrange/Act/Assert 结构（或 AAA 模式）
   - 测试失败时输出清晰的错误信息
   - 不依赖外部网络服务（除非项目本身依赖）
   - 使用 `t.TempDir()` 或等效的临时目录机制隔离文件系统操作
5. 对于 `pre_refactor_only = true` 的 case，在测试函数名或注释中标记 `PRE-REFACTOR ONLY`
6. 对于 `expected = "fail"` 的 case，在测试函数名或注释中标记 `EXPECTED FAILURE`
7. 对 `verdict = externalize` 的 item，生成"当前存储行为"的测试，记录当前状态持久化方式
8. 记录所有生成的测试文件路径到 `.stateless/stateless-testgen.log`

### Phase 4: Baseline Test Execution

1. 由 Claude 子代理在目标项目根目录执行测试命令：
   - 优先使用 `meta.test_command`
   - 如果测试命令不存在，根据项目框架推断（如 `npm test`、`go test ./...`、`cargo test`、`pytest`、`mvn test`）
2. 收集执行结果：
   - 每个 case 的 passed/failed/skipped/blocked 状态
   - 失败时的 stdout/stderr 输出
   - 执行耗时（毫秒）
3. 对于失败的 case，计算失败指纹：
   - 对失败输出（stderr + stdout）取 SHA256 哈希值
   - 格式：`sha256:<hex>`
4. 区分失败类型：
   - is_preexisting = true：改造前已存在的失败（项目已有测试中同样失败，或已知问题）
   - test_generation_issue：测试生成代码本身有问题（如错误的 import、不存在的 API）
   - environment_blocker：环境依赖缺失（如数据库未启动、环境变量未设置）
   - pre_refactor_expected：改造前预期失败（测试计划中标记为 `expected = "fail"`）
5. 记录完整的执行日志到 `.stateless/stateless-testgen.log`，包括：
   - 执行的命令和参数
   - 每个 case 的详细输出
   - 失败指纹
   - 执行耗时

### Phase 5: Baseline Result Generation

1. 汇总 Phase 4 的执行结果，生成 `.stateless/stateless-test-baseline.json`
2. 确保每个 case 都有对应的 `results[]` 条目
3. 对于失败的 case，填写 `failure_fingerprint` 和 `is_preexisting`
4. 检查覆盖率（如果项目有覆盖率工具）：写入 `coverage` 字段，如有覆盖率 profile 写入 `.stateless/stateless-test-coverage.out`
5. 对 `.stateless/stateless-test-plan.json` 和 `.stateless/stateless-test-baseline.json` 进行自检：
   - JSON 可被标准解析器解析（无注释、无尾随逗号、UTF-8）
   - 所有字段类型正确
   - `item_case_map` 覆盖所有 items
   - `results[]` 覆盖所有 cases
   - 所有 `failure_fingerprint` 为 `sha256:...` 格式
   - `dimensions[]` 中 5 个核心维度的 `name` 与 `description` 逐字原样存在（未改名/删除/合并/拆分/调序/改写）；追加维度均有 `reason` 字段且依据充分，无依据不得追加
6. 记录最终统计到 `.stateless/stateless-testgen.log`

## Failure Classification & Handling

| 失败类型 | 标识 | 对 stateless-refactor 的影响 | 处理策略 |
|---|---|---|---|
| 前已存在失败 | `is_preexisting = true` | 改造前已存在，不归咎于改造 | 在 baseline 中标记，refactor 阶段跳过此类 case 的回归判断 |
| 测试生成问题 | `verdict = "test_generation_issue"` | 测试代码有 bug，需修复测试 | 记录问题详情，回退到 Phase 3 修复测试代码后重新执行 |
| 环境阻塞 | `verdict = "environment_blocker"` | 环境不满足测试运行条件 | 记录缺失的依赖，建议人工安装后重试；refactor 阶段跳过此类 case |
| 改造前预期失败 | `verdict = "pre_refactor_expected"` | 改造前预期失败，改造后必须通过 | 在 baseline 中标记 `expected = "fail"`，refactor 阶段验证此类 case 是否变为通过 |

## Quality Checklist

在生成最终产物前，逐项检查：

- [ ] `.stateless/stateless-analysis-data.json` 已读取，且 `items[]` 非空
- [ ] 项目语言和框架基于实际探测结果，未编造
- [ ] 测试框架基于实际探测结果，未编造
- [ ] 测试文件生成在项目惯例测试目录中
- [ ] 测试代码使用项目原有的测试框架和风格
- [ ] 未修改任何已有测试文件
- [ ] 每个 analysis item 至少被一个 case 覆盖
- [ ] 5 个核心维度 `name`/`description` 逐字原样存在（未改名/删除/合并/调序）；追加维度均有 `reason` 依据、非必须未追加；每个 dimension 至少映射一个 case
- [ ] `.stateless/stateless-test-plan.json` 中所有 `cases[].file` 指向真实生成的测试文件
- [ ] `.stateless/stateless-test-baseline.json` 中 `results[]` 覆盖所有 cases
- [ ] 所有失败 case 均有 `failure_fingerprint`（格式 `sha256:...`）
- [ ] 所有失败 case 均有 `is_preexisting` 和 `verdict` 分类
- [ ] 未伪造任何测试执行结果
- [ ] 未伪造任何覆盖率数据
- [ ] 完整日志已写入 `.stateless/stateless-testgen.log`
- [ ] 两个 JSON 产物均可被标准解析器解析（无注释、无尾随逗号、UTF-8）

## Blocking Strategy

以下情况视为阻塞，子代理应停止执行并返回清晰阻塞信息：

| 阻塞条件 | 阻塞信息 | 建议操作 |
|---|---|---|
| `.stateless/stateless-analysis-data.json` 不存在 | 输入缺失 | 先运行 stateless-analysis skill |
| 项目语言无法探测 | 环境探测失败 | 人工确认项目语言 |
| 测试框架无法探测 | 环境探测失败 | 人工确认测试框架，或安装测试依赖 |
| 运行测试命令失败（命令不存在） | 命令执行失败 | 检查测试环境配置，安装依赖 |
| 编译错误导致所有测试无法运行 | 编译失败 | 检查项目依赖是否完整安装 |
| 无法在项目根目录（含 `.stateless` 子目录）创建文件 | 权限不足 | 检查目录权限 |

## Integration with stateless-refactor

- stateless-testgen：负责生成改造前测试基线，包括测试计划、测试代码、基线执行结果。不涉及任何代码改造。
- stateless-refactor：读取本 skill 产出的 `.stateless/stateless-test-plan.json` 和 `.stateless/stateless-test-baseline.json`，在改造后运行针对性测试与基线对比判断回归。
- 两者通过 `.stateless/stateless-test-plan.json` 的 `cases[].expected` 和 `.stateless/stateless-test-baseline.json` 的 `failure_fingerprints[]` 衔接。
- `pre_refactor_only = true` 的 case 在改造后不再运行；`pre_refactor_only = false` 的 case 在改造后必须保持通过（或从预期失败变为通过）。

## Logging Requirements

完整的执行日志写入 `.stateless/stateless-testgen.log`，格式为每行 `[timestamp] [LEVEL] message`。

日志必须包含：

- 每个 Phase 的开始和结束
- 探测到的项目信息（语言、框架、测试框架、测试目录）
- 读取的每个源码文件路径
- 生成的每个测试文件路径
- 执行的每个测试命令及输出摘要
- 每个 case 的执行结果
- 最终统计

日志级别：`INFO` / `WARN` / `ERROR`。`ERROR` 用于阻塞条件和意外错误。

日志文件必须保留在目标项目根目录的 `.stateless` 子目录，不随回执返回主对话。