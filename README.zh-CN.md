<div align="center">

# Zero

**自主可控的桌面端 AI Agent 工作台**

[English](./README.md) · **简体中文**

[![Electron](https://img.shields.io/badge/Electron-35-2b2b2e?style=flat-square&logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-19-2b2b2e?style=flat-square&logo=react&logoColor=61dafb)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-2b2b2e?style=flat-square&logo=typescript&logoColor=3178c6)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP%20%7C%20SSE%20%7C%20Stdio-2b2b2e?style=flat-square)](https://modelcontextprotocol.io/)

</div>

---

**Zero** 是一款基于 Electron、React 与 TypeScript 构建的桌面端 AI Agent 工作台。围绕**永不压缩的核心上下文架构**设计，面向长链路自主任务执行，完整集成了多层级子 Agent 编排、原生 MCP 服务接入、三层渐进式 Skill、断点快照自动续跑，以及 WebView 与 Headless 共享同一套 Cookie/缓存的内置浏览器引擎。

## 核心特性

- **永不压缩的核心上下文 + 智能压缩** — 每轮模型调用固定保留核心模块且**永不参与压缩**：*用户原始问题*、*明确硬性约束*、*当前执行 Plan*、*精简核心 Tools*、*渐进式 Skill* 与 *MCP 服务目录*。当上下文逼近用户配置的窗口上限（最高支持 **1M tokens**）时，仅调用模型对中间工作历史进行摘要压缩。
- **无人工步数上限的自主循环** — 不硬性截断单轮循环步数，由模型结合 `plan` 工具动态调整计划并自主决定何时结束；同时支持随时一键手动停止（`■ 停止`），即时中止推理、命令、MCP 与子 Agent。
- **子 Agent 编排与右侧实时对话面板** — 主 Agent 可显式配置 5 大核心模块来派发隔离的子 Agent，支持阻塞等待或异步回调回当前会话；所有子 Agent 的思考、工具调用与汇报在右侧边栏以完整对话流实时展示。
- **20 分钟长任务巡检与重新挂载** — 耗时终端命令与 MCP 调用不会卡死也不会被粗暴强杀；运行满 20 分钟自动触发巡检回调（附带实时 `stdoutTail`、`stderrTail` 与空闲时间 `idleMs`），模型可判断进展后通过 `wait` 继续挂载等待，或主动终止。
- **断点快照续跑与崩溃恢复** — 严格区分**用户主动暂停**（保持暂停，点击「继续执行」恢复）与**进程异常关闭/重启**（重启应用后自动续跑），直接基于持久化快照静默续跑，不伪造、不额外插入用户消息。
- **原生 MCP 服务支持** — 完整实现 JSON-RPC 2.0 协议，原生支持 **Streamable HTTP**、**HTTP + SSE** 与 **Stdio**。可在设置中导入或直接在对话中粘贴 `{ "mcpServers": { ... } }` 配置，已连接工具自动挂载为原生工具（`mcp__<server>__<tool>`），核心上下文仅保留服务名与简短描述。
- **三层渐进式 Skill 体系** — 通过自然语言提示词即可让模型总结并注册新 Skill（仅在创建 Skill 的会话中动态加载编写规范）：
  - **第一层（Domain）**：领域索引（Skill 数量 `> 30` 时仅加载领域列表）
  - **第二层（Summary）**：极简摘要（Skill 数量 `<= 30` 时直接加载摘要）
  - **第三层（Content）**：完整 Skill 正文，仅在模型按需调用 `skill.read` 时加载
- **共享会话内置浏览器（WebView + Headless）** — 右侧可视 WebView 与后台 Headless Chromium 共享同一套持久化会话分区（`persist:zero-browser`），同一套 Cookie 与缓存，人工登录一次后模型即可无头接管自动化操作。
- **多供应商、Session 级独立模型与思考模式** — 自由添加 OpenAI 兼容、Anthropic、Gemini、Ollama 供应商并在线拉取模型列表；**每个 Session 独立绑定模型**，在单个会话切换模型不影响其他会话；原生支持多协议深度思考模式（`低 / 中 / 高 / 关闭`）。
- **多项目管理与克制高效的交互体验** — 以项目文件夹为维度组织对话（支持默认工作空间），支持**完整权限 / 工作区自动审批 / 手动审批**三档策略，多轮对话左侧边缘提供快捷圆点导航与悬停自动滚屏。

## 架构概览

```mermaid
flowchart LR
  subgraph Renderer["渲染进程 (React 19 + Zustand + Tailwind v4)"]
    UI["对话主舞台与输入框"]
    Nav["左侧多项目与会话栏"]
    Pane["右侧工作面板\n子 Agent · 浏览器 · 文件 · 日志"]
  end

  subgraph Main["Electron 主进程"]
    Bridge["AgentBridge (IPC 调度层)"]
    Loop["AgentLoopEngine\n自主循环与子 Agent 引擎"]
    Ctx["ContextManager\n固定核心模块 + LLM 智能压缩"]
    Tools["10 大核心工具 + 原生 MCP 调度"]
    Tasks["TaskManager\n20 分钟巡检与异步回调"]
    Store["SessionStore · SkillStore · ConfigStore"]
    Browser["BrowserEngine\npersist:zero-browser\nWebView ⇄ Headless 共享会话"]
  end

  subgraph External["外部服务"]
    LLM["模型供应商\nOpenAI · Anthropic · Gemini · Ollama"]
    MCP["MCP 服务\nHTTP · SSE · Stdio"]
  end

  UI <--> Bridge
  Pane <--> Bridge
  Bridge --> Loop
  Loop --> Ctx
  Loop --> Tools
  Loop --> Tasks
  Loop --> Store
  Loop <--> LLM
  Tools <--> Browser
  Tools <--> MCP
```

### 上下文模块编排

| 模块层级 | 内容 | 是否压缩 | 说明 |
| --- | --- | :---: | --- |
| **固定模块 1** | 用户原始问题 | 永不压缩 | 始终锚定最初目标，防止长对话跑偏 |
| **固定模块 2** | 明确硬性约束 | 永不压缩 | 自定义硬约束 + 当前权限与审批策略 |
| **固定模块 3** | 当前执行 Plan | 永不压缩 | 由模型通过 `plan` 工具动态维护 |
| **固定模块 4** | 核心 Tools 与原生 MCP | 永不压缩 | 精简核心工具 Schema + 已连接 MCP 工具 |
| **固定模块 5** | 渐进式 Skill 模块 | 永不压缩 | `<= 30` 加载第二层摘要 · `> 30` 仅加载第一层领域 |
| **固定模块 6** | MCP 服务目录 | 永不压缩 | 仅保留服务名称与一行简短描述 |
| **条件加载** | Skill 编写协议 | 按需加载 | 仅在触发新增 Skill 动作的当前会话注入 |
| **动态区** | 历史压缩摘要 + 中间执行记录 | **自动摘要压缩** | 达到阈值时调用模型压缩（最高 1M 窗口） |

### 内置核心工具（10 个）

| 工具名 | 能力说明 |
| --- | --- |
| `browser` | 完整操控内置 Chromium（`navigate`、`snapshot`、`click`、`type`、`scroll`、`evaluate`、`screenshot`、`cookies`、`network`、`console` 及 WebView/Headless 标签页管理） |
| `fs` | 文件读写与检索（`list`、`read`、`write`、`edit`、`search`、`mkdir`、`delete`） |
| `exec` | 进程组托管的命令执行，支持流式输出、后台运行与 20 分钟巡检回调 |
| `computer` | 本机系统操作（系统信息、剪贴板读写、应用切换/启动、系统通知、截屏、按键） |
| `plan` | 动态维护固定执行计划（`set`、`update`、`add`、`remove`、`clear`） |
| `skill` | 三层渐进式 Skill 管理（`list`、`read`、`begin_create`、`save`、`delete`） |
| `subagent` | 配置 5 大核心模块派发隔离的子 Agent，支持阻塞等待与异步回调 |
| `wait` | 阻塞等待或重新挂载正在运行的命令、MCP 任务与子 Agent（`all` / `any`） |
| `session` | 跨会话查看与检索（`list`、`read`、`search`），支持查看主会话与子 Agent 会话 |
| `mcp` | 管理并调用 Streamable HTTP / SSE / Stdio MCP 服务，支持 JSON 一键导入 |

## 快速开始

### 环境要求

- **Node.js** `>= 20`（推荐 `22.x`）
- **npm** `>= 10`
- 支持 macOS / Windows / Linux

### 安装与启动

```bash
git clone https://github.com/bestspear/Zero.git
cd Zero
npm install
```

开发模式启动（Vite 热更新 + Electron 桌面端）：

```bash
npm run electron:dev
```

编译并以生产模式启动桌面端：

```bash
npm run electron:start
```

### 首次使用配置

1. 按 **`⌘,`**（macOS）/ **`Ctrl+,`**（Windows/Linux）打开 **设置 → 模型供应商**。
2. 添加模型供应商（支持 **OpenAI 兼容**、**Anthropic**、**Gemini** 或本地 **Ollama**），填入 Base URL 与 API Key，点击 **拉取模型** 或手动添加模型 ID。
3. 按需调整 **上下文窗口**（支持 `32K` / `64K` / `100K` / `128K` / `200K` / `400K` / `512K` / `1M`）、**思考模式** 与 **MCP 服务**。
4. 即可开始对话——每个会话均可在底部输入框独立切换模型，互不干扰。

## 快捷键与斜杠命令

| 快捷键 | 功能 |
| --- | --- |
| `⌘K` / `Ctrl+K` | 打开命令面板 |
| `⌘N` / `Ctrl+N` | 新建对话 |
| `⌘B` / `Ctrl+B` | 展开 / 收起左侧边栏 |
| `⌘\` / `Ctrl+\` | 展开 / 收起右侧工作面板 |
| `⌘,` / `Ctrl+,` | 打开设置 |

| 斜杠命令 | 功能 |
| --- | --- |
| `/plan <目标>` | 以显式规划模式开始复杂任务 |
| `/skill <描述>` | 触发三层 Skill 编写规范，由模型总结并保存新 Skill |
| `/compact` | 立即对中间历史执行一次摘要压缩（保留全部核心模块） |
| `/clear` | 在当前项目下开启全新对话 |

## 目录结构

```text
zero/
├── electron/
│   ├── main.ts                 # Electron 主窗口、IPC 注册与退出保护
│   ├── preload.ts              # 沙箱安全的 contextBridge 暴露层
│   ├── agentBridge.ts          # IPC 桥接、异步回调路由与自动续跑控制
│   ├── browserEngine.ts        # WebView + Headless 共享会话浏览器引擎
│   ├── workspaceService.ts     # 工作区与本机文件系统服务
│   └── agent/
│       ├── agentLoop.ts        # 自主循环引擎、快照恢复与子 Agent 调度
│       ├── contextManager.ts   # 核心上下文编译、Token 估算与 LLM 摘要压缩
│       ├── coreTools.ts        # 10 大精简核心工具与原生 MCP 分发器
│       ├── llmClient.ts        # 多协议流式模型客户端与思考模式适配
│       ├── mcpManager.ts       # Streamable HTTP / SSE / Stdio MCP 客户端
│       ├── taskManager.ts      # 长任务追踪、20 分钟巡检与会话回调
│       ├── sessionStore.ts     # 原子化会话快照持久化存储
│       ├── skillStore.ts       # 三层渐进式 Skill 存储
│       ├── configStore.ts      # 多供应商与模型配置存储
│       └── providerFetcher.ts  # 主进程无 CORS 在线模型拉取
├── src/
│   ├── components/             # ChatStage、Composer、Sidebar、SidePane、SettingsModal 等
│   ├── store/useAppStore.ts    # Zustand 状态管理（多项目、独立会话模型、实时事件流）
│   ├── runtime/                # 渲染进程 ElectronAgentRuntime 适配层
│   ├── services/               # 桌面端 IPC 调用封装
│   └── i18n/                   # 中英文完整国际化文案
└── scripts/                    # 构建、开发与桌面端启动脚本
```

## 技术栈

- **桌面端框架**：Electron 35
- **前端栈**：React 19、TypeScript 5.8、Vite 6、Tailwind CSS v4、Zustand 5
- **构建工具**：esbuild（主进程 / 预加载脚本）+ Vite（渲染进程）
- **国际化**：完整中英文双语界面

## 开源协议

MIT
