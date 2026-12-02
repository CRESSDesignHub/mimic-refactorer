![Mimic Refactorer](docs/banner.png)

# Mimic Refactorer · 拟态化改造智能体

>Mimic Refactorer 是面向微服务拟态化改造的工作台，以 AI Agent 为执行内核，驱动端到端改造流水线。

**简体中文** | [English](README.en.md)  [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

---

## 目录

- [简介](#简介)
- [功能](#功能)
- [架构](#架构)
- [快速开始](#快速开始)
- [部署指南](#部署指南)
- [使用指南](#使用指南)
- [配置说明](#配置说明)
- [常见问题](#常见问题)
- [License](#license)

---

## 简介

Mimic Refactorer 是一个以 AI Agent 为执行内核的微服务拟态化改造工作台，目标是提供统一、可控的工具支撑，覆盖从项目接入、流水线编排到代码落地的完整流程，全部操作在浏览器中完成。当前已支持无状态改造流水线，后续将支持异构化改造流水线。

---

## 功能

1. 端到端自动化流水线：分析 → 测试生成 → 改造 → 改造后分析，一键串联，支持暂停、恢复、停止及按阶段重试。
2. 可审核的工单机制：分析结果产出 HTML 报告与 JSON 工单，逐条审核后才落地改造，人机协同、过程可控。
3. 实时在线交互的 Agent 终端：适配 Claude/OpenCode/Qwen/Kimi 等多种 CLI，支持项目级会话管理与配置。
4. Skill 在线管理：支持 skill 的在线创建、导入、编辑、启用与停用。
5. 项目管理：支持本地目录（软链接）、Git 克隆、ZIP 上传三种导入方式，卡片化展示 Agent 连接与流水线状态。
6. 源码编辑器：支持在线查看、编辑源码及 Git 追踪。

---

## 架构

![项目架构](docs/architecture.png)

- `server/` — Node.js 后端（Express + node-pty + WebSocket），入口 `server/src/index.js`；`server/src/launcher.js` 是桌面版的进程启动器（定位便携数据目录、探空闲端口后加载 `index.js`）。
- `web/` — React + Vite 前端，构建产物 `web/dist` 由后端直接托管，无需额外静态服务器。
- `skills/`、`agents/` — AI Agent 的 skill 定义与默认配置模板。
- `deploy/` — Kubernetes 单文件部署清单；
- `workspace/`、`.pipelines/` — 运行时自动生成的数据（导入的项目、流水线状态）；本地配置 `.local-config.json` 位于 `.pipelines/` 下。

---

## 快速开始

### 依赖要求

- **Node.js** ≥ 22（`@anthropic-ai/claude-code` 从 v2.1.198 起要求 Node.js 22+；后端依赖 `node-pty`，Windows 上首次安装需要构建工具；建议在 WSL 或 Linux/macOS 下运行）

### 安装

```bash
# 在仓库根目录
npm run install:all
```

该命令会分别为 `server/` 与 `web/` 安装依赖；`server/` 安装过程中会顺带安装 `claude` 与 `opencode` 两个 CLI（分别下载 native binary，国内网络可能较慢）。

### 启动（开发）

分别在两个终端启动前后端：

```bash
# 启动后端（默认端口 5174）
npm run dev:server

# 启动前端（Vite dev server）
npm run dev:web
```

启动后访问 `http://127.0.0.1:5175`（前端，Vite 代理 `/api`、`/ws` 到 5174）或 `http://127.0.0.1:5174`（后端，生产模式托管构建产物）。开发模式前后端默认只监听 `127.0.0.1`；如需在远程开发机上访问 Vite，可改用 `npm run dev:web:host`（开放局域网访问），同时后端必须设置 `AUTH_TOKEN`（见下文[访问认证](#访问认证远程部署必设)）。下文 URL 统一写 `127.0.0.1`：它是确定的 IPv4 回环地址，而 `localhost` 在部分系统会解析为 IPv6 的 `::1`，与默认监听地址不匹配时可能连接失败。

### 启动（生产）

```bash
npm run build:web       # 构建前端 → web/dist
npm run start:server    # 启动后端（生产，默认 5174）
```

后端（`server/src/index.js`）检测到 `web/dist` 存在后用 `express.static` 直接托管前端，并对非 `/api`、`/ws` 的请求做 SPA 回退到 `index.html`；`/api` 与 `/ws`（WebSocket 终端）同源同端口，访问 `http://<host>:5174` 即可，**按需自行配置 nginx / 反代 / CORS 等**。

---

## 部署指南

### 本地部署（systemd，开机自启）

无需 Docker，在 Linux 本机直接以系统服务运行（生产模式，前后端同端口）：

```bash
sudo ./deploy/service.sh install            # 安装并启动，默认 0.0.0.0:5174，开机自启
sudo ./deploy/service.sh install 5175       # 指定端口（第二参数可指定 HOST）
./deploy/service.sh status | restart | logs # 状态 / 重启 / 日志
sudo ./deploy/service.sh uninstall          # 停止、移除自启并删除 service.env
```

- 无需手动构建前端：首次安装若 `web/dist` 缺失会自动执行 `npm run build:web`。
- 首次安装同时生成随机 `AUTH_TOKEN`（终端打印一次，并写入 `deploy/service.env`），配置后服务绑定 `0.0.0.0` 支持局域网访问。
- `HOST`、`PORT`、`AUTH_TOKEN`、模型凭据均在 `deploy/service.env`（权限 600，已 gitignore）；修改后执行 `service.sh restart`。
- 再次执行 `install` 不带参数时保留 env；带 `PORT HOST` 参数时仅覆盖这两项，`AUTH_TOKEN` 始终不变。

### Docker 部署（推荐）

```bash
# 必须先设置 AUTH_TOKEN，否则容器会因拒绝在 0.0.0.0 上无认证监听而退出
AUTH_TOKEN=<强随机令牌> docker compose up -d --build
```

- 构建镜像时在容器内执行 `npm run build:web`，前端产物随镜像打进后端容器，打开 `http://<host>:8080` 即可（宿主机端口可用 `PORT` 环境变量改）。
- 容器固定绑定 `0.0.0.0` 以支持端口映射，因此未设置 `AUTH_TOKEN` 时直接拒绝启动（fail-closed，见下文[访问认证](#访问认证远程部署必设)）；令牌可放在 `.env` 中。
- 模型凭据优先用环境变量传入（`ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL` / `OPENAI_*`，可在 `.env` 或宿主机环境里设置）；页面"设置"里写入的 `.local-config.json` 持久化在 volume 的 `.pipelines/` 下，重建容器不会丢失。
- `workspace/`（导入的项目）与 `.pipelines/`（流水线状态）持久化在 named volume `app-data`（镜像内 `/data`）。

### 访问认证（远程部署必设）

本服务的 API 可以驱动真实终端会话、在宿主机上读写任意文件，等同于 shell 级访问。因此：

- 未设置 `AUTH_TOKEN` 时为本地单机模式：不做任何认证，本地开发零配置；作为安全默认值，后端只绑定 `127.0.0.1`，网络上的其他机器无法访问，从根本上避免"忘记配置令牌即裸奔"。
- 部署到服务器并对外暴露（Docker 映射端口、K8s Service/Ingress 等）时，必须设置 `AUTH_TOKEN` 为一个强随机令牌：设置令牌后后端自动绑定 `0.0.0.0`；也可用 `HOST` 环境变量显式指定绑定地址（非回环地址 + 未设置令牌时进程拒绝启动）：

```bash
# 生成令牌（示例）
openssl rand -hex 32

# 直接用 npm / Node 部署（生产模式：后端同时托管 web/dist）
npm run build:web
AUTH_TOKEN=<令牌> npm run start:server

# 开发模式下需要远程访问 Vite 时：后端带令牌启动，前端用 :host 脚本开放监听
AUTH_TOKEN=<令牌> npm run dev:server   # 终端 1
npm run dev:web:host                   # 终端 2（Vite 绑 0.0.0.0:5175）

# Docker 运行
docker run -e AUTH_TOKEN=<令牌> -p 8080:5174 ...

# 或 docker compose：在宿主机环境 / .env 中设置 AUTH_TOKEN 后启动
AUTH_TOKEN=<令牌> docker compose up -d --build
```

设置令牌后后端自动绑定 `0.0.0.0`，直接通过 `http://<服务器IP>:5174`（生产模式）或 `:5175`（Vite 开发模式）即可访问。

设置后，浏览器首次打开页面会出现登录框，输入令牌后保存在浏览器 localStorage 中；REST 请求通过 `Authorization: Bearer <令牌>` 传递，EventSource / WebSocket / 下载链接因浏览器 API 限制通过 `?token=<令牌>` 查询参数传递。`/api/health`（健康检查）与 `/api/auth-status`（前端探测是否需要登录）始终放行。

### Kubernetes 单文件部署

`deploy/k8s.yaml` 一份清单即可完成部署：PVC + Deployment + Service（Ingress 以注释形式附上）。部署前先创建包含访问令牌的 Secret：

```bash
kubectl create secret generic mimic-refactorer-secret --from-literal=auth-token="$(openssl rand -hex 32)"
kubectl apply -f deploy/k8s.yaml
```

---

## 使用指南

### 页面视图

页面顶部 Tab 分为三个核心视图：**项目**、**源码**、**流水线**；右侧固定为 AI Agent 终端侧栏。

#### 项目（Projects Tab）

- **导入项目**：点击"+ 导入项目"，三种方式——
  - **本地目录**：填写项目名与本地绝对路径，后端以符号链接方式接入到 `workspace/` 下（目录浏览器默认从 `/` 出发，全盘可选；如要收窄，见 [配置说明](#配置说明) 的 `IMPORT_ALLOWED_ROOTS`）。
  - **Git 克隆**：填写仓库地址与分支，后端异步执行 `git clone`，页面通过 SSE 实时显示进度。
  - **ZIP 上传**：上传打包好的项目 ZIP，后端解压到 `workspace/`。
- **项目卡片**：展示项目名称、路径、AI Agent 连接状态（已连接 / 空闲 / 未连接）与当前流水线状态；点击卡片切换到该项目视角。
- **下载 / 移除**：可下载项目 ZIP 备份；移除时软链接项目只解除工作区链接，Git/ZIP 导入的副本会被删除。

#### 流水线（Pipeline Tab）

`PipelineWorkbench` 是驱动 AI Agent 执行改造的核心工作台：

- **改造类型**：内置多种流水线:
  - **无状态改造**（默认启用）：分析 → 测试用例生成 → 无状态改造 → 改造后分析。
  - **异构化改造**（暂未开放）：异构性分析 → 异构化改造 → 改造验证。
- **阶段轨道**：每个阶段显示状态（未开始 / 运行中 / 已暂停 / 待审核 / 通过 / 失败 / 阻塞），点击可查看详情。
- **流水线操作**：启动 / 继续、暂停、恢复、停止 / 重置，以及按阶段重试；非阻塞阶段可开"自动审核"自动推进。
- **右侧 AI Agent 终端**：内嵌 xterm.js 终端实时显示 CLI 输出，也可在底部 QuickInput 直接发送命令。
- **审核改造工单**：无状态分析的首个阶段进入"待审核"时，点击该阶段打开详情，查看分析指标（发现项、风险分布、保留 / 需改造数量）与可下载的 HTML 报告，在审核编辑器中逐条确认 `verdict`（`keep` / `externalize` / `downscope` / `remove` / `rebuild`）与 `action`，全部完成后点击"审核完成并继续"推进到下一阶段。

#### 源码（Source Tab）

内置的项目文件浏览器与轻量代码编辑器，目录展开状态、当前文件、视图模式等浏览状态按项目自动保存：

- **目录树**：左侧目录树懒加载，支持展开 / 折叠 / 全部展开 / 刷新，面板宽度可拖拽调整；文件与目录显示 Git 状态徽标（修改 / 新增 / 删除 / 重命名 / 未跟踪，目录状态自动聚合），顶部显示当前分支及相对远端的 ahead / behind 信息。
- **内容与 diff 视图**：可在文件内容与 Git diff 之间切换，有改动的文件默认打开 diff 视图，统一 diff 带双行号并统计新增 / 删除行数；编辑器行号槽中标注 Git 变更，点击标记可查看对应的新增 / 删除行。
- **在线编辑**：基于 CodeMirror 6，支持多种语言语法高亮、编辑 / 只读模式切换、撤销 / 重做、查找替换（Ctrl+F）、注释切换与自动换行，Ctrl+S 保存后自动刷新 Git 状态；切换或关闭存在未保存改动的文件时会弹出确认。
- **文件管理**：右键文件或目录可新建文件 / 目录、重命名、删除（带确认）、复制绝对 / 相对路径，以及下载单个文件或目录 ZIP；在目录树空白处右键可下载整个项目。
- **与流水线联动**：点击分析 finding 中的 `file:line-range` 可直接打开文件并高亮对应代码行；在编辑器中选中代码后，可通过右键菜单发送到右侧 AI Agent 会话。

### 全局设置

点击右上角"⚙ 设置"打开设置对话框，包含 **通用**、**模型**、**智能体**、**技能** 四个 Tab。

#### 通用

- **主题**：亮色 / 暗色 / 跟随系统。
- **语言**：简体中文 / English，切换后界面即时生效。

#### 模型

分别配置 Anthropic 与 OpenAI 两类兼容接口的提供商信息：

- **API Key**：密钥仅保存在后端，页面只显示是否已配置及掩码预览。
- **Base URL 与模型 ID**：可填写自定义端点与默认模型，方便接入兼容网关；通过环境变量配置的项会标注来源且不可在页面覆盖。
- **连通性检测**：保存前可先测试配置是否可用。

#### 智能体

- 勾选启用 / 禁用内置 CLI（Claude/OpenCode/Kimi/Qwen），至少保留一个；保存后侧边栏的 Agent 下拉列表同步更新。
- 可选范围受后端环境变量控制，未在后端放行的 Agent 不会出现在列表中；各 Agent 标注了其优先使用的模型提供商。

#### 技能

当前内置以下 skills：
- [stateless](skills/stateless/SKILL.md) —— 无状态改造编排器，调用以下三个子 skill：
  - [stateless-analysis](skills/stateless-analysis/SKILL.md) —— 无状态分析：探测项目、识别状态点、生成 HTML 报告与 JSON 工单。
  - [stateless-testgen](skills/stateless-testgen/SKILL.md) —— 测试生成：为改造后的代码生成验证用例。
  - [stateless-refactor](skills/stateless-refactor/SKILL.md) —— 无状态改造：按审核后的工单落地代码修改。

所有 skill 都会在项目导入或后端启动时自动同步到每个项目的 `.claude/skills/` 目录下。你也可以在页面"设置 → 技能"中：

- 启用 / 禁用已有 skill。
- 手动创建、编辑和删除自定义 skill（内置 skill 不可删除）。
- 上传 `.zip` 或 `.skill` 文件自动解析并导入 skill。

如果需要新增 skill，除了在 `skills/` 下新建子目录外，还需要在前端 [pipelineRegistry.js](web/src/pipelineRegistry.js) 中注册对应的流水线类型与阶段组件。

---

## 配置说明

### 环境变量

| 变量 | 默认值 | 作用 |
|---|---|---|
| `PORT` | `5174` | 后端监听端口 |
| `HOST` | 无令牌时 `127.0.0.1`，有令牌时 `0.0.0.0` | 后端绑定地址。设为非回环地址但未设置 `AUTH_TOKEN` 时进程拒绝启动；回环地址（`127.0.0.1` / `localhost` / `::1`）始终允许 |
| `AUTH_TOKEN` | 空（不认证） | 共享访问令牌。为空时为本地单机模式，不强制认证且只绑定回环地址；一旦设置，所有 `/api/*`（含 SSE）与 `/ws/*` 连接都必须携带该令牌，同时默认绑定 `0.0.0.0`。服务可被 localhost 之外访问时必须设置，详见下方[访问认证](#访问认证远程部署必设) |
| `WORKSPACE_ROOT` | `<repo>/workspace` | 所有导入项目的父目录，每个子目录一个项目 |
| `PIPELINE_STATE_ROOT` | `<repo>/.pipelines` | 流水线状态持久化目录，按项目/流水线类型存放运行状态；全局配置 `.local-config.json` 也存于此 |
| `IMPORT_ALLOWED_ROOTS` | — | 允许导入的本地目录白名单，多个路径用分号 `;` 分隔；未设置时读取 `.local-config.json` 的 `import.allowedRoots`，仍未配置则默认为 `/`（整个文件系统） |
| `CLAUDE_CMD` | `claude` | 启动 Claude CLI 的命令（默认使用 `server/node_modules/.bin/claude`；可覆盖为任意可执行文件的绝对路径） |
| `OPENCODE_CMD` | `opencode --auto` | 启动 OpenCode CLI 的命令（默认使用 `server/node_modules/.bin/opencode`；可覆盖为任意可执行文件的绝对路径） |
| `QWEN_CMD` | `qwen --yolo` | 启动 Qwen Code CLI 的命令（默认使用 `server/node_modules/.bin/qwen`；可覆盖为任意可执行文件的绝对路径） |
| `KIMI_CMD` | `kimi --auto` | 启动 Kimi Code CLI 的命令（默认使用 `server/node_modules/.bin/kimi`；可覆盖为任意可执行文件的绝对路径） |
| `DEFAULT_AGENT` | `claude` | 新导入项目 / 新会话默认使用的 Agent（`claude` / `opencode` / `qwen` / `kimi`） |
| `ENABLE_CLAUDE` / `ENABLE_OPENCODE` / `ENABLE_QWEN` / `ENABLE_KIMI` | 启用 | 每个智能体的启用开关（权威）。设为 `0` / `false` / `no` / `off` 即禁用。 |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL` | — | Anthropic 模型配置；也可通过页面"设置 → 模型"持久化到 `.local-config.json` |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` | — | OpenAI 模型配置；也可通过页面"设置 → 模型"持久化到 `.local-config.json` |

### 其他约定

- 项目名会被规范化：只保留 `[a-zA-Z0-9._-]`，其余字符替换为 `_`，最长 100 字符。
- 后端启动时会在每个导入项目的 `.claude/skills/` 下自动软链（失败则拷贝）`skills/` 中的每个 skill，因此在 AI Agent 中执行 `/stateless-analysis` 等命令即可使用。

---

## 常见问题

**Q：终端里提示 `claude: command not found`？**
A：正常情况下 `npm run install:all` 后 `server/node_modules/.bin/claude` 就会存在，后端启动时会自动把它前置到 `PATH`。如果仍找不到，请检查 `server/` 下依赖是否安装成功；也可通过 `CLAUDE_CMD=/absolute/path/to/claude npm run dev:server` 指定绝对路径。OpenCode 同理，可用 `OPENCODE_CMD` 覆盖。

**Q：Windows 下 `node-pty` 编译失败？**
A：建议在 WSL2 / Linux / macOS 中运行后端；如坚持在原生 Windows，需要安装 `windows-build-tools` 或对应版本的 MSVC + Python。

**Q：一次分析结果是否可以只更新其中一份产物？**
A：不可以。SKILL 明确要求 HTML 与 JSON 一次性产出，且 `where.file:line-range` 一一对应。只更新其一会破坏"人工审核 → 改造 LLM 执行"链路。

**Q：`workspace/` 下能不能手工放项目？**
A：可以，但推荐通过页面导入以便自动完成 skill 链接。手工放置的项目也会出现在下拉框中，只是没有 `.claude/skills/` 时需要自行链接或复制。

---

## License

本项目自身的源代码基于 [MIT License](LICENSE) 开源，Copyright (c) 2026 Purple Mountain Laboratories。

但运行时依赖的四个 Agent CLI（Claude/OpenCode/Kimi/Qwen）并非本项目的一部分，各自适用独立许可，详见 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)：

- 它们在 server 包中被声明为 optionalDependencies，默认安装（Docker 镜像）与桌面打包产物均不分发这些 CLI。
- 其中 @anthropic-ai/claude-code 为专有软件（非开源），受 Anthropic 商业条款约束，请在取得合法授权后自行安装使用；opencode-ai、@moonshot-ai/kimi-code 为 MIT，@qwen-code/qwen-code 为 Apache-2.0。
- 未安装任何 CLI 时服务与页面仍可正常启动，仅在发起对应 Agent 会话时提示未安装。

获取 CLI 的方式：

- Docker：默认镜像（`app` target）不含 CLI；如已确认拥有全部 CLI 的合法授权，可构建 `app-full` target（`docker build --target app-full`）将四个 CLI 一并装入镜像。
- 本机 / 运行时：自行 `npm i -g` 安装你有权使用的 CLI，或把可执行文件放到 PATH；也可用环境变量 `CLAUDE_CMD`、`OPENCODE_CMD`、`KIMI_CMD`、`QWEN_CMD` 指定命令路径。
- 本地开发若需要默认安装可选依赖，在 server 目录正常执行 `npm install` 即可（不要加 `--omit=optional`）。

商标声明：Claude / Anthropic、OpenCode、Kimi / Moonshot AI、Qwen / 阿里巴巴等名称、标识及 web/public/agents/ 下的 logo 均归各自所有者所有，为其各自的商标或注册商标，本项目仅为指代相应产品而使用。本项目与上述公司不存在任何隶属、关联或官方背书关系。