<div align="center">

<img src="./build/icons/icon.png" width="88" height="88" alt="Zero Logo" />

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

**Zero** 是一款基于 Electron、React 与 TypeScript 构建的桌面端 AI Agent 工作台。围绕**尾部锚定、永不压缩的核心上下文架构**设计，面向超长链路（最高 **1M tokens**）自主任务执行，在保证近 100% KV Cache 前缀复用的同时让核心约束与执行计划始终处于模型注意力最敏锐的位置；完整集成了 Plan 完成卡点、多层级子 Agent 编排、原生 MCP 挂载、三层渐进式 Skill、断点快照自动续跑，以及 WebView 与 Headless 共享同一套 Cookie/缓存的内置浏览器引擎。

## 核心特性

- **上下文压缩** — 在「设置 → 上下文与约束」中设置默认窗口及触发比例，或直接填写当前模型的触发 token 数来调整共用比例。单独设置过窗口的模型使用自己的窗口。点击顶栏「上下文」查看当前用量与触发值，旁边的「累计」统计整个会话的计费用量。模型明确报告上下文超限时会单独标记应急压缩。
- **会话产物** — 右侧卡片汇总当前会话及子任务的文档和文件。点击文档可读正文、查看源码或复制，点击文件在独立预览页打开。悬停在已完成的回复上可选择「保存为产物」。文档和已保存的回复保存在本机会话中，文件预览读取磁盘上的当前版本。
- **图文输入** — 选择支持图片的模型后，按 `⌘V` 或 `Ctrl+V` 粘贴截图，也可以拖入图片或点击「添加图片」。输入框上方会立即显示缩略图，点击可放大，点 × 可移除。支持单独发图、图文混发、排队和插队。每条消息最多 8 张，每张最多 10 MB。模型请求最多携带 8 张图片，优先保留本次提交的图片。
- **尾部锚定固定上下文 + ~99% KV Cache 命中率** — 传统 Agent 把会动态变化的计划塞在开头 `systemPrompt`，在 200K+ 长会话中既容易被距离衰减稀释注意力，又会在每次更新 Plan 时打穿整条前缀缓存。Zero 将开头缩减为 13 token 绝对静态身份声明 + 纯追加历史前缀，每轮 Loop 将 5+1 永不压缩的核心模块**临时锚定拼接在序列最尾部**（*硬性约束*、*用户原始问题*、*当前执行 Plan*、*渐进式 Skill*、*MCP 目录* + *核心 Tools*），达到阈值（最高 **1M tokens**）时仅压缩中间工作历史。
- **输入排队发送 & 运行中插队上下文串联** — Agent 运行期间可随时继续输入：按 `Enter` 自动加入当前会话的 FIFO 待发队列（支持一键**插队 / 编辑 / 删除**，任务结束后自动顺次发送）；按 `⌘↵` 或点击**「插队」**可直接将新指令在协议安全边界注入正在运行的 Loop，自动串联历史上下文并同步钉入尾部 `<pinned_core_context>`，由 Agent 自主决定继续调整、替换或清空当前 Plan。
- **无步数上限自主循环 + Agent 主导计划演进 + 底部 Plan 精确同步** — 不硬性截断步数；新轮次与插队期间保留现有计划交由 Agent 自主决策方向（`plan.set` / `update` / `add` / `remove` / `clear`），结合引擎级 **Plan Completion Gate** 与底部常驻「当前目标」栏，精确区分运行中/已暂停/已完成/跳过/失败状态，彻底杜绝状态失真或假转圈。
- **子 Agent 编排与右侧实时对话面板** — 主 Agent 可显式配置 5 大核心模块来派发隔离的子 Agent，支持阻塞等待或异步回调回当前会话；所有子 Agent 的思考、工具调用与汇报在右侧边栏以完整对话流实时展示。
- **子 Agent 失败处理** — 父会话收到失败原因、最后操作、阶段输出和计划状态。子任务失败时 `wait(all)` 提前返回，其他任务继续执行。即使设置了 `autoCallback: false` 或直接上级已经结束，失败仍会上报给最近的运行中上级或主会话。手动停止不会触发失败恢复。
- **并行任务与断线重连** — 后台结果会在当前模型回复或工具批次结束后、或重连发出前，和主流程及最新插队指令一起处理。等待响应头或流式输出连续 120 秒无进展时会超时。临时错误最多自动重试 3 次，点击停止会取消待重试请求。
- **20 分钟长任务巡检与重新挂载** — 耗时终端命令与 MCP 调用不会卡死也不会被粗暴强杀；运行满 20 分钟自动触发巡检回调（附带实时 `stdoutTail`、`stderrTail` 与空闲时间 `idleMs`），模型可判断进展后通过 `wait` 继续挂载等待，或主动终止。
- **退出与恢复** — 手动停止后，点击「继续执行」可从快照恢复。重启时会自动恢复意外中断的主流程，待审批操作仍需重新确认。如果主流程已经结束，只有后台命令或 MCP 任务等待回传，正常退出后会显示中断提示，由用户确认是否继续。远端服务收到取消请求后可能仍在运行，重试前请先检查进度。
- **项目与会话** — 从其他目录启动时，旧对话的文件树、`@` 引用和工具仍使用原工作目录。删除对话或移除项目需要确认，关联草稿、队列和会话内产物也会删除，磁盘上的项目文件会保留。
- **计费与流量** — 在设置中查看按模型或会话汇总的估算费用，设置汇率、预算和模型单价。调用明细显示最近 60 条，CSV 和 JSON 导出所选时间内的所有已保留记录，本机最多保留 10,000 条。
- **原生 MCP 服务支持** — 完整实现 JSON-RPC 2.0 协议，原生支持 **Streamable HTTP**、**HTTP + SSE** 与 **Stdio**。可在设置中导入或直接在对话中粘贴 `{ "mcpServers": { ... } }` 配置，已连接工具自动挂载为原生工具（`mcp__<server>__<tool>`），核心上下文仅保留服务名与简短描述。
- **三层渐进式 Skill 体系** — 通过自然语言提示词即可让模型总结并注册新 Skill（仅在创建 Skill 的会话中动态加载编写规范）：
  - **第一层（Domain）**：领域索引（Skill 数量 `> 30` 时仅加载领域列表）
  - **第二层（Summary）**：极简摘要（Skill 数量 `<= 30` 时直接加载摘要）
  - **第三层（Content）**：完整 Skill 正文，仅在模型按需调用 `skill.read` 时加载
- **共享会话内置浏览器（WebView + Headless）** — 右侧可视 WebView 与后台 Headless Chromium 共享同一套持久化会话分区（`persist:zero-browser`），同一套 Cookie 与缓存，人工登录一次后模型即可无头接管自动化操作。
- **多供应商、Session 级独立模型与阶梯降级思考模式** — 自由添加 OpenAI 兼容、Anthropic、Gemini、Ollama 供应商，支持在线拉取与一键全选模型；**每个 Session 独立绑定模型**，互不干扰；思考强度支持 `低 / 中 / 高 / 最大 / 关闭`，当模型不支持最高档时自动阶梯降级到该模型实际支持的最高档并按模型记忆。
- **右上角实时状态卡片、右侧 `+` 动态标签与浏览器全图视角** — 右上角固定通道卡片实时展示并发命令、多子 Agent 与代码变更（收起展开零位移）；点击条目或右侧栏 `+` 按需以可关闭标签页打开模块，浏览器支持一键切换全图视角并随时切回 Session。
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
    Ctx["ContextManager\n尾部锚定核心模块\n+ LLM 智能压缩"]
    Tools["11 大核心工具 + 原生 MCP 调度"]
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

### 为什么采用「尾部锚定固定上下文」架构？

传统 Agent 框架通常把所有约束、当前计划与工具目录堆在最开头的 `systemPrompt` 里，在 100K–1M tokens 的长程任务中会同时暴露出 **两大系统瓶颈**：

1. **长距离注意力衰减（Recency Bias / Lost in the Middle）**：受 RoPE 相对位置衰减与 Softmax 归一化稀释影响，经过上百轮工具调用后，远在 20 万 token 之前的系统规则和执行计划权重极低，模型很容易忘记约束、跳步或偏离原目标。
2. **前缀 KV Cache 频繁失效**：只要 `Current Plan`、`Skills` 或 `MCP` 在 token 0 处的 `systemPrompt` 发生哪怕一个字符的改动，后续 200K+ tokens 的前缀 KV Cache 就会**彻底打穿**，导致每轮重算 Prefill、首字延迟暴增、成本飙升。

Zero 通过将每次请求拆分为 **「绝对不变的缓存前缀」+「每轮尾部临时锚定控制帧」**，同时解决两个核心难题：

```text
┌────────────────────────────────────────────────────────────────────────────┐
│  静态与纯追加前缀  (逐字节不变 → ~99%+ KV / Prefix Cache 命中率)             │
│  1. 静态身份 System Prompt (~13 tokens) + Tools Schema                     │
│  2. [历史压缩摘要] + 中间工作历史 messages[0 .. N-2]                         │
├────────────────────────────────────────────────────────────────────────────┤
│  尾部临时锚定帧  (每轮 Loop 实时编译拼接 · 距生成位置 < 500 tokens)          │
│  3. <pinned_core_context>  ← 永不压缩 · 永不写入历史 · 永不重复膨胀         │
│       • Hard Constraints（硬性约束 + 当前权限审批策略）                      │
│       • Original User Request（用户原始问题）                                │
│       • Current Plan（当前执行计划、模式与完成规则）                         │
│       • Progressive Skills（<= 30 加载 L2 摘要 · > 30 仅加载 L1 领域）      │
│       • MCP Servers（仅服务名称与一行简短描述）                              │
│       • Core Orchestration & 在途并发任务态（~80 tokens · 防单线程惯性）     │
│       • [按需加载] Skill Authoring Protocol（仅新增 Skill 会话注入）        │
│     </pinned_core_context>                                                 │
│  4. 最新用户 Prompt / 最新工具返回 + Loop 推进提示词（或自适应 Plan 提醒）   │
└────────────────────────────────────────────────────────────────────────────┘
```

| 维度 | 传统头部 System Prompt 方案 | Zero 尾部锚定核心上下文架构 |
| --- | --- | --- |
| **200K–1M 长会话注意力距离** | 距生成点 20 万+ tokens，严重稀释 | **始终 < 500 tokens**，稳居近端注意力最高区 |
| **更新 Plan 时的 KV Cache 命中率** | **0% 命中**（开头变更打穿整条前缀缓存） | **~99%+ 命中**（前缀完全不变，仅重算尾部 ~400 tokens） |
| **百轮循环后的历史膨胀** | 静态头部失效或反复写入污染历史 | **零冗余零污染**（临时拼接，永不落入 `middleMessages`） |
| **跨上下文压缩存活率** | 头部保留但远离尾部 | **永不参与压缩**，每次压缩后在尾部重新锚定 |
| **多协议兼容性** | 容易触发相邻角色报错 | **全协议兼容** OpenAI / DeepSeek / MiniMax / Anthropic / Gemini / Ollama |

### 上下文模块编排

| 位置 | 模块内容 | 是否压缩 | 说明 |
| --- | --- | :---: | --- |
| **头部（静态）** | 身份声明 + Core/MCP Tools | 永不压缩 | 13 token 固定身份 + 精简工具 Schema，保护前缀缓存 |
| **中段（纯追加）** | 历史压缩摘要 + 中间执行记录 | **自动摘要压缩** | 达到阈值时调用模型摘要压缩（最高 1M 窗口） |
| **尾部 · 模块 1** | 明确硬性约束 | 永不压缩 | 自定义硬约束 + 当前权限与审批策略 |
| **尾部 · 模块 2** | 用户原始问题 | 永不压缩 | 始终紧贴尾部锚定最初目标，长对话不跑偏 |
| **尾部 · 模块 3** | 当前执行 Plan | 永不压缩 | 跨轮隔离生命周期、底部常驻展示、受 Plan Completion Gate 强约束 |
| **尾部 · 模块 4** | 渐进式 Skill 模块 | 永不压缩 | `<= 30` 加载第 2 层摘要 · `> 30` 仅加载第 1 层领域 |
| **尾部 · 模块 5** | MCP 服务目录 | 永不压缩 | 仅保留服务名称与一行简短描述 |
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
| `plan` | 动态维护执行计划（`set`、单条/批量 `update`、`add`、`remove`、`clear`），配合 Plan Completion Gate 防止跳步提前结束 |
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
│       ├── coreTools.ts        # 11 大精简核心工具与原生 MCP 分发器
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
