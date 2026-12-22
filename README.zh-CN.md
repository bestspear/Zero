<div align="center">

<img src="./build/icons/128x128.png" width="88" height="88" alt="Zero 标志" />

# Zero

**自主可控的桌面端 AI Agent 工作台**

[English](./README.md) · **简体中文**

[![Release](https://img.shields.io/github/v/release/bestspear/Zero?style=flat-square&color=10b981&label=%E4%B8%8B%E8%BD%BD%E5%AE%89%E8%A3%85%E5%8C%85)](https://github.com/bestspear/Zero/releases/latest)
[![Electron](https://img.shields.io/badge/Electron-35-2b2b2e?style=flat-square&logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-19-2b2b2e?style=flat-square&logo=react&logoColor=61dafb)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-2b2b2e?style=flat-square&logo=typescript&logoColor=3178c6)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP%20%7C%20SSE%20%7C%20Stdio-2b2b2e?style=flat-square)](https://modelcontextprotocol.io/)

</div>

---

**Zero** 是一款基于 Electron、React 和 TypeScript 的桌面端 AI Agent 工作台。你可以同时运行多个子 Agent，查看命令进度、预览文件，并随时补充指令。Zero 将目标、规则和计划锚定在每次请求的尾部，仅压缩中间工作历史。

## 界面预览

![Zero 深色主题下的项目会话、工具结果和运行与产物面板](./docs/images/zero-workspace.webp)

*用示例发布任务展示命令结果、文件变更和已保存的报告。*

![Zero 浅色主题下，Markdown 文件与对话并排显示](./docs/images/zero-preview.webp)

*在独立标签页预览发布说明，同时保留对话。*

## 核心特性

- **上下文压缩** — 在「设置 → 上下文与约束」中设置默认窗口及触发比例，或直接填写当前模型的触发 token 数来调整共用比例。单独设置过窗口的模型使用自己的窗口。模型明确报告上下文超限时会单独标记应急压缩。
- **会话仪表盘** — 悬停在右上角的仪表盘图标上可查看本次主 Agent 的循环轮次、当前上下文占用、压缩触发值，以及本会话累计的 token 用量、调用次数、流量和预估费用。点击图标可固定显示，按 Esc 收起。选择「上下文详情」或「计费与流量」可查看明细。
- **会话产物** — 右侧卡片汇总当前会话及子任务的文档和文件。点击文档可读正文、查看源码或复制，点击文件在独立预览页打开。悬停在已完成的回复上可选择「保存为产物」。文档和已保存的回复保存在本机会话中，文件预览读取磁盘上的当前版本。对话里的链接会优先打开原路径。如果回复只写了文件名或部分目录，Zero 会在当前项目中查找，有多个匹配时可按路径选择。
- **对话模式** — 新会话默认使用「自动」，可按需切换为「规划」或「快速」。会话会记住选择。`/plan` 只对当前一条消息启用规划。
- **图片和附件** — 按 `⌘V` 或 `Ctrl+V` 粘贴截图或复制的文件，也可以拖入附件，或用 `@` 引用项目文件。普通文件以路径引用，发送图片需选择支持图片的模型。输入框上方会显示附件和缩略图，点击可预览，点 × 可移除。支持单独发图、图文混发、排队和插队。每条消息最多 8 张，每张最多 10 MB。模型请求最多携带 8 张图片，优先保留本次提交的图片。
- **尾部锚定固定上下文** — 每轮按需构建硬约束、原始目标、当前计划、技能目录、MCP 目录和在途任务信息。更新计划时保持历史前缀稳定。实际缓存命中率取决于供应商和请求内容。
- **输入排队发送 & 运行中插队上下文串联** — Agent 运行期间可随时继续输入：按 `Enter` 自动加入当前会话的 FIFO 待发队列（支持一键**插队 / 编辑 / 删除**，任务结束后自动顺次发送）；按 `⌘↵` 或点击**「插队」**可直接将新指令在协议安全边界注入正在运行的 Loop，自动串联历史上下文并同步钉入尾部 `<pinned_core_context>`，由 Agent 自主决定继续调整、替换或清空当前 Plan。
- **动态调整计划** — 每次收到工具结果、子任务反馈或新指令，Agent 都会结合你的目标和约束重新判断下一步。发现更好的路径时，它可以把依据写到对应步骤下，插入核验步骤、调整顺序或替换计划。目标只显示在输入框上方，全部完成或跳过后自动收起。主 Agent 在本轮结束前会集中复查一次仍然失败的步骤，尝试其他方法并核验结果。仍受阻的步骤会保留在目标栏。批量修改中有一项无效时，整批保留原状。
- **子 Agent 编排与右侧实时对话面板** — 主 Agent 可显式配置 5 大核心模块来派发隔离的子 Agent，支持阻塞等待或异步回调回当前会话；所有子 Agent 的思考、工具调用与汇报在右侧边栏以完整对话流实时展示。
- **子 Agent 失败处理** — 父会话收到失败原因、最后操作、阶段输出和计划状态。子任务失败时 `wait(all)` 提前返回，其他任务继续执行。即使设置了 `autoCallback: false` 或直接上级已经结束，失败仍会上报给最近的运行中上级或主会话。手动停止不会触发失败恢复。
- **并行任务与断线重连** — 主任务会在模型回复后、工具批次结束后或重连前合并后台结果和最新指令。尚未输出内容时，网络连接失败最多重试 8 次。模型服务繁忙、超时或已输出部分内容时最多重试 3 次。等待响应头或流式输出连续 120 秒没有进展才会超时。
- **恢复进度** — 对话里会显示重连倒计时。网络恢复后可提前重连，也能点击“立即重连”。服务端要求等待时会隐藏该按钮。停止会取消重试并保留草稿和待发队列。修复连接或更换模型后，点击“继续执行”即可恢复原任务。
- **20 分钟长任务巡检与重新挂载** — 耗时终端命令与 MCP 调用不会卡死也不会被粗暴强杀；运行满 20 分钟自动触发巡检回调（附带实时 `stdoutTail`、`stderrTail` 与空闲时间 `idleMs`），模型可判断进展后通过 `wait` 继续挂载等待，或主动终止。
- **退出与恢复** — 手动停止后，点击「继续执行」可从快照恢复。重启时会自动恢复意外中断的主流程，待审批操作仍需重新确认。如果主流程已经结束，只有后台命令或 MCP 任务等待回传，正常退出后会显示中断提示，由用户确认是否继续。远端服务收到取消请求后可能仍在运行，重试前请先检查进度。
- **会话标记** — 右键点击侧栏的会话，在「标记」中选择颜色来突出显示会话标题。点击「默认」可清除标记。标记保存在本机，置顶和重命名后仍保留，新分支不带标记。
- **会话分支** — 右键点击侧栏的会话，选择「创建分支」。运行中也可创建，原会话继续执行。分支继承当时的历史、已输出的正文、模型、计划、压缩摘要和已返回的工具结果，等待你发送下一条消息。草稿、队列、审批和后台任务留在原会话。分支中的文档可以独立修改，两个会话共用同一项目文件夹。
- **项目与会话** — 右键点击会话可置顶、重命名或删除。要删除项目或默认空间，请右键点击它的名称。删除最后一个项目后，仍可在默认目录中使用独立对话。从其他目录启动时，旧对话的文件树、`@` 引用和工具仍使用原工作目录。删除对话或移除项目需要确认，关联草稿、队列和会话内产物也会删除，磁盘上的项目文件会保留。
- **计费与流量** — 在设置中查看按模型或会话汇总的估算费用，设置汇率、预算和模型单价。调用明细显示最近 60 条，CSV 和 JSON 导出所选时间内的所有已保留记录，本机最多保留 10,000 条。
- **三层渐进式 MCP** — 在对话中接入 **Streamable HTTP**、**HTTP + SSE** 和 **Stdio** 服务。Agent 按需获取工具摘要与参数 Schema，再通过 `mcp` 调用工具。
- **三层渐进式 Skill 体系** — 通过自然语言提示词即可让模型总结并注册新 Skill（仅在创建 Skill 的会话中动态加载编写规范）：
  - **第一层（Domain）**：领域索引（Skill 数量 `> 30` 时仅加载领域列表）
  - **第二层（Summary）**：极简摘要（Skill 数量 `<= 30` 时直接加载摘要）
  - **第三层（Content）**：完整 Skill 正文，仅在模型按需调用 `skill.read` 时加载
- **共享会话内置浏览器（WebView + Headless）** — 右侧可视 WebView 与后台 Headless Chromium 共享同一套持久化会话分区（`persist:zero-browser`），同一套 Cookie 与缓存，人工登录一次后模型即可无头接管自动化操作。当前对话的模型打开网页时，右侧浏览器会在加载开始时自动展开。后台对话和明确指定的无头操作不会弹出侧栏。
- **多供应商、Session 级独立模型与阶梯降级思考模式** — 自由添加 OpenAI 兼容、Anthropic、Gemini、Ollama 供应商，支持在线拉取与一键全选模型；**每个 Session 独立绑定模型**，互不干扰；思考强度支持 `低 / 中 / 高 / 最大 / 关闭`，当模型不支持最高档时自动阶梯降级到该模型实际支持的最高档并按模型记忆。
- **右上角实时状态卡片、右侧 `+` 动态标签与浏览器全图视角** — 右上角固定通道卡片实时展示并发命令、多子 Agent 与代码变更（收起展开零位移）；点击条目或右侧栏 `+` 按需以可关闭标签页打开模块，浏览器支持一键切换全图视角并随时切回 Session。
- **多项目管理与克制高效的交互体验** — 以项目文件夹为维度组织对话（支持默认工作空间），支持**完整权限 / 工作区自动审批 / 手动审批**三档策略，多轮对话左侧边缘提供快捷圆点导航与悬停自动滚屏。

## 架构概览

[工程架构](docs/architecture.md) · [测试指南](tests/README.md) · [贡献指南](CONTRIBUTING.md) · [安全反馈](SECURITY.md)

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
    Ctx["ContextManager\n尾部锚定核心模块\n+ LLM 智能压缩"]
    Tools["11 个核心工具（含 MCP）"]
    Tasks["TaskManager\n20 分钟巡检与异步回调"]
    Store["SessionStore · SkillStore · ConfigStore"]
    Browser["BrowserEngine\npersist:zero-browser\nWebView ⇄ Headless 共享会话"]
  end

  subgraph External["外部服务"]
    LLM["模型供应商\nOpenAI · Anthropic · Gemini · Ollama"]
    MCP["MCP 服务\nHTTP · SSE · Stdio"]
  end

  UI <--> API["preload + shared/contracts"]
  Pane <--> API
  Nav <--> API
  API <--> IPC["electron/ipc"]
  IPC <--> Bridge
  IPC <--> Browser
  Bridge --> Loop
  Loop --> Ctx
  Loop --> Tools
  Loop --> Tasks
  Loop --> Store
  Loop <--> LLM
  Tools <--> Browser
  Tools <--> MCP
```

### 尾部锚定与压缩

每发出一次模型请求，Zero 都会根据当前会话重新编译 `<pinned_core_context>`。临时锚定内容不会作为新消息重复写入 `middleMessages`。历史摘要、保留的工作记录和最新一轮消息与锚定内容一起发送。模型窗口可配置至 1,000,000 tokens，实际容量由所选模型决定。

### 上下文模块编排

| 位置 | 模块内容 | 是否压缩 | 说明 |
| --- | --- | :---: | --- |
| **头部（静态）** | 身份声明 + 核心工具 Schema | 永不压缩 | 约 13 token 的固定身份声明，以及包括 `mcp` 在内的核心工具 Schema |
| **中段（纯追加）** | 历史压缩摘要 + 中间执行记录 | **自动摘要压缩** | 达到阈值时调用模型摘要压缩（最高 1M 窗口） |
| **尾部 · 模块 1** | 明确硬性约束 | 永不压缩 | 自定义硬约束 + 当前权限与审批策略 |
| **尾部 · 模块 2** | 用户原始问题 | 永不压缩 | 始终紧贴尾部锚定最初目标，长对话不跑偏 |
| **尾部 · 模块 3** | 当前执行 Plan | 永不压缩 | 跨轮隔离生命周期、底部常驻展示、受 Plan Completion Gate 强约束 |
| **尾部 · 模块 4** | 渐进式 Skill 模块 | 永不压缩 | `<= 30` 加载第 2 层摘要 · `> 30` 仅加载第 1 层领域 |
| **尾部 · 模块 5** | MCP 服务目录 | 永不压缩 | 会话可用服务不超过 12 个时展示领域和服务摘要，超过 12 个时仅展示各领域的服务数量 |
| **尾部 · 模块 6** | 核心调度能力 + 在途并发任务态 | 永不压缩 | 约 80 tokens 极简并发/多 Agent 调度提示（按权限裁剪）+ 运行中命令/子 Agent 实时快照，防止长链路单线程惯性与重复派发 |
| **尾部 · 条件加载** | Skill 编写协议 / Loop 推进提示 | 临时按需 | 仅在新增 Skill、断点恢复、多步未建 Plan 时动态拼接 |

### 内置核心工具（11 个）

| 工具名 | 能力说明 |
| --- | --- |
| `browser` | 完整操控内置 Chromium（`navigate`、`snapshot`、`click`、`type`、`scroll`、`evaluate`、`screenshot`、`cookies`、`network`、`console` 及 WebView/Headless 标签页管理） |
| `fs` | 文件读写与检索（`list`、`read`、`write`、`edit`、`search`、`mkdir`、`delete`） |
| `artifact` | 在会话内创建或更新计划、报告、说明文档和代码，单篇正文最多 512 KiB |
| `exec` | 进程组托管的命令执行，支持流式输出、后台运行与 20 分钟巡检回调 |
| `computer` | 本机系统操作（系统信息、剪贴板读写、应用切换/启动、系统通知、截屏、按键） |
| `plan` | 设置、增删、移动或批量更新步骤。用 `anchor` 记录来源或待核实的线索，用 `reason` 说明为何调整路线。 |
| `skill` | 三层渐进式 Skill 管理（`list`、`read`、`begin_create`、`save`、`delete`） |
| `subagent` | 配置 5 大核心模块派发隔离的子 Agent，支持阻塞等待与异步回调 |
| `wait` | 阻塞等待或重新挂载正在运行的命令、MCP 任务与子 Agent（`all` / `any`） |
| `session` | 跨会话查看与检索（`list`、`read`、`search`），支持查看主会话与子 Agent 会话 |
| `mcp` | 注册和管理服务，按需查找工具摘要（`list_tools`）、加载参数 Schema（`describe_tool`）并调用工具（`call`） |

## 快速开始

### 环境要求

- **Node.js** 推荐使用 `24.x`，与 CI 保持一致
- **npm** `>= 10`
- 支持 macOS / Windows / Linux

### 安装与启动

```bash
git clone https://github.com/bestspear/Zero.git
cd Zero
npm ci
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
3. 按需调整 **上下文窗口**（支持 `32K` / `64K` / `100K` / `128K` / `200K` / `400K` / `512K` / `1M`）和 **思考模式**。
4. 即可开始对话——每个会话均可在底部输入框独立切换模型，互不干扰。
5. 如需接入 MCP 服务，可在对话中输入 `/mcp` 并附上服务地址或启动命令，也可以用自然语言请 Agent 接入，或直接粘贴 `{ "mcpServers": { ... } }` 配置。在 **设置 → MCP 服务** 中可查看和管理已注册的服务，或点击 **去对话添加 MCP (/mcp)** 开始接入。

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
| `/mcp <服务信息>` | 让 Agent 注册并连接 MCP 服务 |
| `/compact` | 立即对中间历史执行一次摘要压缩（保留全部核心模块） |
| `/clear` | 在当前项目下开启全新对话 |

## 目录结构

```text
zero/
├── electron/
│   ├── main.ts                 # Electron 主窗口、IPC 注册与退出保护
│   ├── ipc/                    # 工作区、会话、设置与浏览器通信入口
│   ├── preload.ts              # 沙箱安全的 contextBridge 暴露层
│   ├── agentBridge.ts          # IPC 桥接、异步回调路由与自动续跑控制
│   ├── browserEngine.ts        # WebView + Headless 共享会话浏览器引擎
│   ├── workspaceService.ts     # 工作区与本机文件系统服务
│   └── agent/
│       ├── agentLoop.ts        # 自主循环引擎、快照恢复与子 Agent 调度
│       ├── contextManager.ts   # 核心上下文编译、Token 估算与 LLM 摘要压缩
│       ├── coreTools.ts        # 核心工具注册与分发
│       ├── tools/              # 每个工具的参数定义、执行逻辑与共享接口
│       ├── llmClient.ts        # 多协议流式模型客户端与思考模式适配
│       ├── mcpManager.ts       # Streamable HTTP / SSE / Stdio MCP 客户端
│       ├── taskManager.ts      # 长任务追踪、20 分钟巡检与会话回调
│       ├── sessionStore.ts     # 原子化会话快照持久化存储
│       ├── skillStore.ts       # 三层渐进式 Skill 存储
│       ├── configStore.ts      # 多供应商与模型配置存储
│       └── providerFetcher.ts  # 主进程无 CORS 在线模型拉取
├── shared/                     # 类型契约、事件、压缩阈值与模型输入限制
├── src/
│   ├── components/             # ChatStage、Composer、Sidebar、SidePane、SettingsModal 等
│   ├── components/timeline/    # 消息、思考、工具卡片与图标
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
