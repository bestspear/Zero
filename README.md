<div align="center">

<img src="./build/icons/128x128.png" width="88" height="88" alt="Zero logo" />

# Zero

**An Autonomous Desktop AI Agent Workspace**

**English** · [简体中文](./README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/bestspear/Zero?style=flat-square&color=10b981&label=Download)](https://github.com/bestspear/Zero/releases/latest)
[![Electron](https://img.shields.io/badge/Electron-35-2b2b2e?style=flat-square&logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-19-2b2b2e?style=flat-square&logo=react&logoColor=61dafb)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-2b2b2e?style=flat-square&logo=typescript&logoColor=3178c6)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP%20%7C%20SSE%20%7C%20Stdio-2b2b2e?style=flat-square)](https://modelcontextprotocol.io/)

</div>

---

**Zero** is a desktop AI agent workspace built with Electron, React and TypeScript. Run parallel subagents, inspect commands and files, and steer work in progress. Zero anchors the goal, rules and plan at the tail of each request and summarizes only the middle working history.

## Product UI

![Zero in dark mode with project conversations, tool results and the activity panel](./docs/images/zero-workspace.webp)

*A sample release review with command output, changed files, and a saved report.*

![Zero in light mode with a Markdown file open alongside the chat](./docs/images/zero-preview.webp)

*The release notes open in a dedicated preview tab while the conversation stays visible.*

## Highlights

- **Context compaction** — Set the default window and shared trigger ratio in **Settings → Context & Rules**. Entering a token count sets the shared ratio using the current model's effective window. Individual model windows take precedence. Explicit upstream context overflows are labeled separately.
- **Session dashboard** — Hover over the gauge in the top right to see the primary agent’s loop round, context usage and compaction trigger, plus the session’s total tokens, calls, traffic and estimated cost. Click the gauge to keep the panel open. Press Esc to close it. Select **Context details** or **Usage & billing** for a breakdown.
- **Session artifacts** — The right-hand card lists documents and files from the current conversation and its subagents. Open a document to read or copy its source, or open a file in its own preview tab. Hover over a completed reply to choose **Save as artifact**. Documents and saved replies stay in local session storage. File previews read the current copy on disk. Chat links use the original path first. For a short filename or partial path, Zero checks the current project and lets you choose among multiple matches.
- **Conversation modes** — New chats start in **Auto**. Switch to **Planning** or **Fast** to save a preference for that chat. Use `/plan` for a single planning turn.
- **Images and attachments** — Paste screenshots or copied files with `⌘V` or `Ctrl+V`, drop attachments into the composer or use `@` to select project files. Files are referenced by path. Choose a vision model to send images. Click a file or thumbnail above the input to preview it, or use × to remove it. Send images alone or with text, queue them, or steer a running task. Each message accepts up to 8 images of up to 10 MB each. Model requests include up to 8 images, prioritizing the current turn.
- **Tail-anchored pinned context** — Each turn includes constraints, the original goal, the current plan, skill and MCP catalogs, and in-flight tasks. Updating a plan keeps the earlier history prefix stable. Actual cache reuse depends on the provider and request.
- **Input Queueing & Mid-Run Interjection with Context Continuity** — Keep typing while an agent is running: press `Enter` to queue follow-up prompts FIFO (with one-click **Steer / Edit / Remove** controls in the queue tray and automatic dispatch on completion), or press `⌘↵` / click **Steer** to interject directly into the active run at the next protocol-safe turn boundary. Interjections chain seamlessly into both working history and tail-pinned `<pinned_core_context>`, letting the **Agent** decide whether to update, replace, or clear the active plan.
- **Adaptive plans** — The agent can change course when a tool result, a worker report or a new instruction reveals a better way to meet your goal. It can attach evidence to a step, insert a check, reorder work or replace the plan. The checklist stays above the input and disappears when every step is done or skipped. Before finishing, the main agent reviews unresolved failures together once per turn, checks for alternatives and keeps any remaining blockers visible. A rejected batch leaves the prior plan intact.
- **Scoped Subagents & Live Inspector** — Primary agents spawn child subagents by configuring their 5 pinned core modules explicitly, choosing blocking wait or async session-scoped callbacks. Every subagent streams live in a chat-like view inside the right-hand side pane.
- **Subagent failures** — The parent receives the cause, last action, partial output and plan. A failure releases `wait(all)` early and leaves healthy workers running. Late failures reach the nearest active ancestor or the main conversation even with `autoCallback: false`. Stopping a worker does not trigger recovery.
- **Concurrent replies and retries** — Background results join the active conversation after the current model response or tool batch, or just before a reconnect. New instructions take effect alongside those results. Zero retries connection failures up to eight times before output begins. Overload, timeouts and failures after partial output allow up to three retries. The timeout for response headers or stalled streaming progress is 120 seconds.
- **Recovering a turn** — The chat shows a countdown. Restoring the network or selecting *Reconnect now* can end a connection delay early. Provider cooldowns keep their deadline. *Stop* cancels retries and keeps the draft and queue. After fixing the connection or switching models, select *Resume* to continue the task.
- **20-Minute Watchdog Checkpoints & Re-Attach** — Long-running shell commands and MCP calls never silently hang or get prematurely killed. At 20 minutes, Zero emits a live checkpoint (`stdoutTail`, `stderrTail`, `idleMs`) so the agent can inspect progress, re-attach via `wait`, keep running asynchronously, or terminate cleanly.
- **Exit and recovery** — Manually stopped runs wait for *Resume*. An interrupted main run resumes from its snapshot, with fresh approval for pending actions. If only background commands or MCP tasks with callbacks were still running at exit, the chat shows an interruption notice and waits for your decision. Check remote progress before retrying, as the remote service may continue after cancellation.
- **Conversation labels** — Right-click a chat in the sidebar and choose a color under **Label** to highlight its title. Select **Default** to clear the label. Labels are saved locally and survive renaming and pinning. New forks start without a label.
- **Fork a conversation** — Right-click a chat in the sidebar and choose **Fork conversation**, even while a reply is streaming. The fork keeps the history, text received so far, model, plan, compacted summary and available tool results. It waits for your next message. The original continues with its drafts, queue, approvals and background tasks. Each chat has its own saved documents. Both use the same project folder.
- **Projects and chats** — Right-click a chat to pin, rename or delete it. To delete a project or the default workspace, right-click its name. You can still use standalone chats in the default folder after deleting the last project. Existing chats keep their original folder for the file tree, `@` mentions and tools even if you launch from a different location. Deleting a chat or removing a project asks for confirmation and removes its drafts, queue and saved artifacts. Project files remain on disk.
- **Usage and billing** — View estimated costs by model or session, change rates and budgets, or export CSV and JSON reports. The on-screen ledger shows 60 recent calls. Reports include all retained calls in the selected period, up to 10,000 local records.
- **Progressive 3-layer MCP** — Connect **Streamable HTTP**, **HTTP + SSE**, and **Stdio** servers through chat. The agent discovers tool summaries and parameter schemas on demand before invoking a tool through `mcp`.
- **Progressive 3-Layer Skills** — Create reusable skills through natural language prompts:
  - **Layer 1**: Domain index (loaded when `> 30` skills exist)
  - **Layer 2**: Ultra-concise summaries (loaded when `<= 30` skills exist)
  - **Layer 3**: Full skill body loaded strictly on demand via `skill.read`
- **Built-In Shared-Session Browser** — Right-pane Chromium WebView and background Headless Chromium share a single persistent session partition (`persist:zero-browser`) — log in once visually and let the agent automate headlessly with identical cookies and cache. When the agent opens a page in the active chat, the browser pane appears as loading starts. Background chats and explicit headless operations leave the pane alone.
- **Multi-Provider, Per-Session Models & Stepped Extended Thinking** — Connect OpenAI-compatible, Anthropic, Gemini, and Ollama providers with live model discovery and one-click Select All. Each session pins its own model independently, and extended thinking (`low` / `medium` / `high` / `max`) automatically steps down to each model's highest supported tier and remembers capabilities per model.
- **Claude-Code-Style Activity Card, Dynamic `+` Side Tabs & Full-View Browser** — A dedicated fixed-width top-right card monitors concurrent commands, parallel subagents, and file changes live without shifting chat layout. Click any item or `+` in the right pane to open closable tabs on demand (or expand the built-in browser to Full View with one-click switchback to the session).
- **Project-Centric Workspace & Calm UI** — Organize conversations by project folders (or default workspace), switch between **Full Access**, **Workspace Auto-Approve**, and **Manual Approval**, and jump across long conversations via the left-edge dot navigator.

## Architecture

[Architecture guide](docs/architecture.md) · [Tests](tests/README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

```mermaid
flowchart LR
  subgraph Renderer["Renderer (React 19 + Zustand + Tailwind v4)"]
    UI["Chat Stage & Composer"]
    Nav["Left Sidebar & Projects"]
    Pane["Right Side Pane\nSubagents · Browser · Files · Trace"]
  end

  subgraph Main["Electron Main Process"]
    Bridge["AgentBridge (IPC)"]
    Loop["AgentLoopEngine\nUnlimited Loop + Subagents"]
    Ctx["ContextManager\nTail-Anchored Pinned Core\n+ LLM Compaction"]
    Tools["11 Core Tools, including MCP"]
    Tasks["TaskManager\n20-min Watchdog + Callbacks"]
    Store["SessionStore · SkillStore · ConfigStore"]
    Browser["BrowserEngine\npersist:zero-browser\nWebView ⇄ Headless"]
  end

  subgraph External["External Services"]
    LLM["LLM Providers\nOpenAI · Anthropic · Gemini · Ollama"]
    MCP["MCP Servers\nHTTP · SSE · Stdio"]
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

### Tail anchoring and compaction

Zero rebuilds `<pinned_core_context>` from the current session for each model request. The temporary block stays out of `middleMessages`. Requests include any existing summary, retained working history, the latest turn and the pinned content. The configurable window goes up to 1,000,000 tokens, subject to the selected model's capacity.

### Pinned Context Modules

| Position | Module | Compressed? | Notes |
| --- | --- | :---: | --- |
| **Head (Static)** | Identity Line + Core Tool Schemas | Never | ~13-token immutable identity + core tool schemas, including `mcp` |
| **Middle (Append-Only)** | Compacted Summary + Working History | **Auto-summarized** | Summarized by LLM when crossing threshold (up to 1M window) |
| **Tail · Core 1** | Hard Constraints | Never | User rules + active permission policy |
| **Tail · Core 2** | Original User Request | Never | Anchors every step to the session's root objective |
| **Tail · Core 3** | Current Execution Plan | Never | Per-turn isolated lifecycle, live-pinned above Composer, enforced by Plan Gate |
| **Tail · Core 4** | Progressive Skills | Never | `<= 30`: Layer 2 summaries · `> 30`: Layer 1 domains |
| **Tail · Core 5** | MCP Server Directory | Never | Domains and server summaries for up to 12 in-scope servers. Above 12, only domain counts. |
| **Tail · Core 6** | Core Orchestration & In-Flight Tasks | Never | ~80-token parallel/multi-agent capability reminder (scoped by allowed tools) + live running commands/subagents to eliminate serial tunnel vision |
| **Tail · Conditional** | Skill Authoring / Loop Cue | Ephemeral | Loaded strictly on demand (skill authoring, snapshot resume, multi-step reminder) |

### Core Tools

| Tool | Purpose |
| --- | --- |
| `browser` | Full control over built-in Chromium (`navigate`, `snapshot`, `click`, `type`, `scroll`, `evaluate`, `screenshot`, `cookies`, `network`, `console`, WebView/Headless tabs) |
| `fs` | File operations (`list`, `read`, `write`, `edit`, `search`, `mkdir`, `delete`) |
| `artifact` | Create or update a plan, report, walkthrough or code document in the session (up to 512 KiB per body) |
| `exec` | Tracked shell execution with process-group cleanup, live streaming output, background mode, and 20-minute watchdog checkpoints |
| `computer` | Local OS utilities (`info`, clipboard, active/open app, notifications, screenshot, keystroke) |
| `plan` | Replace, insert, reorder or update steps. Attach a source or lead with `anchor` and explain a route change with `reason`. |
| `skill` | 3-layer progressive skill management (`list`, `read`, `begin_create`, `save`, `delete`) |
| `subagent` | Spawn and manage scoped child agents with explicit 5-module configuration |
| `wait` | Blocking wait / re-attach to running commands, MCP tasks, or subagents (`all` / `any`) |
| `session` | Cross-session inspection (`list`, `read`, `search`) across primary & subagent sessions |
| `mcp` | Register and manage servers, find tool summaries (`list_tools`), load parameter schemas (`describe_tool`) and invoke tools (`call`) |

## Quick Start

### Prerequisites

- **Node.js** `24.x` recommended to match CI
- **npm** `>= 10`
- macOS, Windows, or Linux

### Install & Run

```bash
git clone https://github.com/bestspear/Zero.git
cd Zero
npm ci
```

Start the desktop app in development mode (Vite HMR + Electron):

```bash
npm run electron:dev
```

Or build and launch the production desktop bundle:

```bash
npm run electron:start
```

### First-Time Setup

1. Press **`⌘,`** (macOS) / **`Ctrl+,`** (Windows/Linux) to open **Settings → Model Providers**.
2. Add a provider (**OpenAI-compatible**, **Anthropic**, **Gemini**, or local **Ollama**), enter your Base URL / API Key, and click **Fetch Models** (or add model IDs manually).
3. Configure your preferred **Context Window** (`32K` / `64K` / `100K` / `128K` / `200K` / `400K` / `512K` / `1M`) and **Thinking Mode**.
4. Start a conversation — each session can switch models independently in the composer without affecting other sessions.
5. To add an MCP server, use `/mcp` with a server URL or launch command, ask the agent to add the server in plain language, or paste `{ "mcpServers": { ... } }` in chat. Use **Settings → MCP Servers** to view and manage registered servers or select **Add via Agent (/mcp)** to start setup in chat.

## Keyboard Shortcuts & Slash Commands

| Shortcut | Action |
| --- | --- |
| `⌘K` / `Ctrl+K` | Open Command Palette |
| `⌘N` / `Ctrl+N` | New Conversation |
| `⌘B` / `Ctrl+B` | Toggle Left Sidebar |
| `⌘\` / `Ctrl+\` | Toggle Right Inspector Pane |
| `⌘,` / `Ctrl+,` | Open Settings |

| Slash Command | Description |
| --- | --- |
| `/plan <goal>` | Start a task with explicit structured planning |
| `/skill <spec>` | Enter 3-layer Skill Authoring mode and register a new Skill |
| `/mcp <server details>` | Ask the agent to register and connect an MCP server |
| `/compact` | Manually summarize middle history while keeping all pinned core modules |
| `/clear` | Start a fresh conversation in the current project |

## Project Structure

```text
zero/
├── electron/
│   ├── main.ts                 # Electron main window, IPC registry & shutdown hooks
│   ├── ipc/                    # Workspace, agent, settings and browser handlers
│   ├── preload.ts              # Sandboxed contextBridge API
│   ├── agentBridge.ts          # IPC bridge, async callback router & auto-resume controller
│   ├── browserEngine.ts        # Shared-session WebView + Headless Chromium engine
│   ├── workspaceService.ts     # Workspace & full-access filesystem service
│   └── agent/
│       ├── agentLoop.ts        # Unlimited agent loop, snapshot resume & subagent runner
│       ├── contextManager.ts   # Pinned core compiler, token estimator & LLM compaction
│       ├── coreTools.ts        # Core tool registry and dispatch
│       ├── tools/              # Per-tool schemas, handlers and shared contracts
│       ├── llmClient.ts        # Multi-protocol streaming LLM client + thinking support
│       ├── mcpManager.ts       # Streamable HTTP / SSE / Stdio MCP JSON-RPC client
│       ├── taskManager.ts      # Long-task tracker, 20-min watchdog & session callbacks
│       ├── sessionStore.ts     # Atomic session snapshot & resume state store
│       ├── skillStore.ts       # 3-layer progressive skill store
│       ├── configStore.ts      # Multi-provider & model configuration store
│       └── providerFetcher.ts  # CORS-free live model discovery
├── shared/                     # Contracts, events, compaction and input limits
├── src/
│   ├── components/             # ChatStage, Composer, Sidebar, SidePane, SettingsModal, etc.
│   ├── components/timeline/    # Messages, thinking, tools and icons
│   ├── store/useAppStore.ts    # Zustand store (projects, per-session models, live timeline)
│   ├── runtime/                # Renderer-side ElectronAgentRuntime adapter
│   ├── services/               # Desktop IPC bridge wrapper
│   └── i18n/                   # English & Simplified Chinese localization
└── scripts/                    # Build, dev, and clean Electron launch scripts
```

## Tech Stack

- **Desktop Runtime**: Electron 35
- **Frontend**: React 19, TypeScript 5.8, Vite 6, Tailwind CSS v4, Zustand 5
- **Build Tooling**: esbuild (Electron main/preload) + Vite (Renderer)
- **Localization**: Full Bilingual UI (English & Simplified Chinese)

## License

MIT
