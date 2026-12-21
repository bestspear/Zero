<div align="center">

<img src="./build/icons/icon.png" width="88" height="88" alt="Zero Logo" />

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

**Zero** is a calm, production-grade desktop AI Agent workspace built with Electron, React, and TypeScript. Designed around a **Tail-Anchored, Never-Compressed Context Architecture**, Zero runs long-horizon autonomous workflows (up to **1M-token** context windows) with near-100% KV-cache reuse, maximum recency attention on every step, plan completion enforcement, scoped subagent orchestration, native MCP tool mounting, progressive-disclosure skills, snapshot crash recovery, and a built-in browser whose WebView and Headless Chromium share identical cookies and cache.

## Highlights

- **Context compaction** — Set the default window and shared trigger ratio in **Settings → Context & Rules**. Entering a token count sets the shared ratio using the current model's effective window. Individual model windows take precedence. Open **Context** in the header to see current usage and the trigger. **Total** shows cumulative billable usage. Explicit upstream context overflows are labeled separately.
- **Session artifacts** — The right-hand card lists documents and files from the current conversation and its subagents. Open a document to read or copy its source, or open a file in its own preview tab. Hover over a completed reply to choose **Save as artifact**. Documents and saved replies stay in local session storage. File previews read the current copy on disk.
- **Image input** — Choose a vision model and paste a screenshot with `⌘V` or `Ctrl+V`, drop images into the composer, or click **Attach images**. Thumbnails appear above the input. Click one to preview it or use × to remove it. Send images alone or with text, queue them, or steer a running task. Each message accepts up to 8 images of up to 10 MB each. Model requests include up to 8 images, prioritizing the current turn.
- **Tail-Anchored Pinned Context & ~99% KV Cache Reuse** — Instead of stuffing mutable plans and rules at token 0 (where 200K+ histories dilute attention and every plan edit invalidates the entire prefix cache), Zero keeps an immutable 13-token `systemPrompt` + append-only history prefix, and **ephemerally anchors all 5+1 never-compressed core modules right at the tail** on every loop iteration (*Hard Constraints*, *Original User Request*, *Current Plan*, *Progressive Skills*, *MCP Directory*, plus *Core Tools*). When context approaches the configured budget (up to **1M tokens**), only middle working history is summarized by the LLM.
- **Input Queueing & Mid-Run Interjection with Context Continuity** — Keep typing while an agent is running: press `Enter` to queue follow-up prompts FIFO (with one-click **Steer / Edit / Remove** controls in the queue tray and automatic dispatch on completion), or press `⌘↵` / click **Steer** to interject directly into the active run at the next protocol-safe turn boundary. Interjections chain seamlessly into both working history and tail-pinned `<pinned_core_context>`, letting the **Agent** decide whether to update, replace, or clear the active plan.
- **Unlimited Loop + Agent-Owned Plan Sync + Plan Completion Gate** — No artificial step caps. Existing plans stay preserved across queued turns and mid-run interjections so the agent explicitly owns plan direction (`plan.set` / `update` / `add` / `remove` / `clear`), backed by an engine-level **Plan Completion Gate** and a bottom goal dock whose progress, skipped/failed counts, and running/paused indicators stay strictly synced with backend state.
- **Scoped Subagents & Live Inspector** — Primary agents spawn child subagents by configuring their 5 pinned core modules explicitly, choosing blocking wait or async session-scoped callbacks. Every subagent streams live in a chat-like view inside the right-hand side pane.
- **Subagent failures** — The parent receives the cause, last action, partial output and plan. A failure releases `wait(all)` early and leaves healthy workers running. Late failures reach the nearest active ancestor or the main conversation even with `autoCallback: false`. Stopping a worker does not trigger recovery.
- **Concurrent replies and retries** — Background results join the active conversation after the current model response or tool batch, or just before a reconnect. A new steer keeps earlier findings and updates the active request. If response headers or streaming progress stall for 120 seconds, Zero retries transient failures up to three times. Stop cancels pending retries.
- **20-Minute Watchdog Checkpoints & Re-Attach** — Long-running shell commands and MCP calls never silently hang or get prematurely killed. At 20 minutes, Zero emits a live checkpoint (`stdoutTail`, `stderrTail`, `idleMs`) so the agent can inspect progress, re-attach via `wait`, keep running asynchronously, or terminate cleanly.
- **Exit and recovery** — Manually stopped runs wait for *Resume*. An interrupted main run resumes from its snapshot, with fresh approval for pending actions. If only background commands or MCP tasks with callbacks were still running at exit, the chat shows an interruption notice and waits for your decision. Check remote progress before retrying, as the remote service may continue after cancellation.
- **Projects and chats** — Existing chats keep their original folder for the file tree, `@` mentions and tools even if you launch from a different location. Deleting a chat or removing a project asks for confirmation and removes its drafts, queue and saved artifacts. Project files remain on disk.
- **Usage and billing** — View estimated costs by model or session, change rates and budgets, or export CSV and JSON reports. The on-screen ledger shows 60 recent calls. Reports include all retained calls in the selected period, up to 10,000 local records.
- **Native MCP Support** — Full JSON-RPC 2.0 support for **Streamable HTTP**, **HTTP + SSE**, and **Stdio** servers. Import `{ "mcpServers": { ... } }` in Settings or paste directly in chat; connected tools mount natively (`mcp__<server>__<tool>`).
- **Progressive 3-Layer Skills** — Create reusable skills through natural language prompts:
  - **Layer 1**: Domain index (loaded when `> 30` skills exist)
  - **Layer 2**: Ultra-concise summaries (loaded when `<= 30` skills exist)
  - **Layer 3**: Full skill body loaded strictly on demand via `skill.read`
- **Built-In Shared-Session Browser** — Right-pane Chromium WebView and background Headless Chromium share a single persistent session partition (`persist:zero-browser`) — log in once visually and let the agent automate headlessly with identical cookies and cache.
- **Multi-Provider, Per-Session Models & Stepped Extended Thinking** — Connect OpenAI-compatible, Anthropic, Gemini, and Ollama providers with live model discovery and one-click Select All. Each session pins its own model independently, and extended thinking (`low` / `medium` / `high` / `max`) automatically steps down to each model's highest supported tier and remembers capabilities per model.
- **Claude-Code-Style Activity Card, Dynamic `+` Side Tabs & Full-View Browser** — A dedicated fixed-width top-right card monitors concurrent commands, parallel subagents, and file changes live without shifting chat layout. Click any item or `+` in the right pane to open closable tabs on demand (or expand the built-in browser to Full View with one-click switchback to the session).
- **Project-Centric Workspace & Calm UI** — Organize conversations by project folders (or default workspace), switch between **Full Access**, **Workspace Auto-Approve**, and **Manual Approval**, and jump across long conversations via the left-edge dot navigator.

## Architecture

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
    Tools["Core Tools (11) + Native MCP"]
    Tasks["TaskManager\n20-min Watchdog + Callbacks"]
    Store["SessionStore · SkillStore · ConfigStore"]
    Browser["BrowserEngine\npersist:zero-browser\nWebView ⇄ Headless"]
  end

  subgraph External["External Services"]
    LLM["LLM Providers\nOpenAI · Anthropic · Gemini · Ollama"]
    MCP["MCP Servers\nHTTP · SSE · Stdio"]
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

### Why Tail-Anchored Pinned Context?

Traditional agent frameworks put all instructions, plans, and catalogs inside the top `systemPrompt`. Over long 100K–1M token sessions, that creates **two compounding bottlenecks**:

1. **Attention Decay (*Lost in the Middle* / Recency Bias)**: RoPE relative-distance decay and Softmax dilution push system instructions hundreds of thousands of tokens behind the latest tool outputs, causing models to forget constraints or abandon plans mid-run.
2. **Prefix / KV Cache Thrashing**: Whenever `Current Plan`, `Skills`, or `MCP` state changes inside `systemPrompt` (token 0), the entire 200K+ token prefix KV cache is invalidated on the very next turn—forcing full re-prefill, slower TTFT, and dramatically higher API cost.

Zero solves both simultaneously by splitting each LLM request into an **immutable cached prefix** and an **ephemeral tail-anchored control frame**:

```text
┌────────────────────────────────────────────────────────────────────────────┐
│  IMMUTABLE PREFIX  (100% Append-Only → ~99% KV / Prefix Cache Hit Rate)    │
│  1. Static Identity System Prompt (~13 tokens) + Tools Schema              │
│  2. [Compacted Middle History] + Middle Working History [0 .. N-2]         │
├────────────────────────────────────────────────────────────────────────────┤
│  EPHEMERAL TAIL FRAME  (Re-compiled Every Loop Step · < 500 tokens away)   │
│  3. <pinned_core_context>  ← Never compressed · Never persisted/duplicated │
│       • Hard Constraints & Active Permission Policy                        │
│       • Original User Request                                              │
│       • Current Execution Plan (live statuses + enforcement rules)         │
│       • Progressive Skills (<= 30: L2 summaries · > 30: L1 domains)        │
│       • MCP Server Directory (name + 1-line summary only)                  │
│       • Core Orchestration & Live In-Flight Tasks (~80 tokens)             │
│       • [On-demand] Skill Authoring Protocol                               │
│     </pinned_core_context>                                                 │
│  4. Latest User Prompt / Tool Result + Loop Step Cue (or Plan Reminder)    │
└────────────────────────────────────────────────────────────────────────────┘
```

| Dimension | Traditional Head-Pinned Prompt | Zero Tail-Anchored Pinned Context |
| --- | --- | --- |
| **Attention Distance at 200K–1M Tokens** | 200K+ tokens away (heavily diluted) | **< 500 tokens from generation** (peak recency attention) |
| **KV / Prefix Cache When Plan Updates** | **0% hit** (token-0 change invalidates entire cache) | **~99%+ hit** (prefix stays byte-identical) |
| **Context Bloat Across 100+ Loop Steps** | Static head or repeated reminders pollute history | **Zero duplication** (ephemeral injection, never saved in `middleMessages`) |
| **Survival Across LLM Compaction** | Preserved at head | **Never compressed** & freshly re-anchored after every compaction |
| **Multi-Protocol Safety** | Varies across gateways | **100% safe** on OpenAI, DeepSeek, MiniMax, Anthropic, Gemini, Ollama |

### Pinned Context Modules

| Position | Module | Compressed? | Notes |
| --- | --- | :---: | --- |
| **Head (Static)** | Identity Line + Tools Schema | Never | ~13-token immutable identity + lean core/MCP tool schemas |
| **Middle (Append-Only)** | Compacted Summary + Working History | **Auto-summarized** | Summarized by LLM when crossing threshold (up to 1M window) |
| **Tail · Core 1** | Hard Constraints | Never | User rules + active permission policy |
| **Tail · Core 2** | Original User Request | Never | Anchors every step to the session's root objective |
| **Tail · Core 3** | Current Execution Plan | Never | Per-turn isolated lifecycle, live-pinned above Composer, enforced by Plan Gate |
| **Tail · Core 4** | Progressive Skills | Never | `<= 30`: Layer 2 summaries · `> 30`: Layer 1 domains |
| **Tail · Core 5** | MCP Server Directory | Never | Server name + 1-line description only |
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
| `plan` | Dynamic execution plan updates (`set`, single/batch `update`, `add`, `remove`, `clear`) enforced by Plan Completion Gate |
| `skill` | 3-layer progressive skill management (`list`, `read`, `begin_create`, `save`, `delete`) |
| `subagent` | Spawn and manage scoped child agents with explicit 5-module configuration |
| `wait` | Blocking wait / re-attach to running commands, MCP tasks, or subagents (`all` / `any`) |
| `session` | Cross-session inspection (`list`, `read`, `search`) across primary & subagent sessions |
| `mcp` | Manage & invoke Streamable HTTP / SSE / Stdio MCP servers and import JSON configs |

## Quick Start

### Prerequisites

- **Node.js** `>= 20` (tested on Node `22.x`)
- **npm** `>= 10`
- macOS, Windows, or Linux

### Install & Run

```bash
git clone https://github.com/bestspear/Zero.git
cd Zero
npm install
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
3. Configure your preferred **Context Window** (`32K` / `64K` / `100K` / `128K` / `200K` / `400K` / `512K` / `1M`), **Thinking Mode**, and **MCP Servers** (optional).
4. Start a conversation — each session can switch models independently in the composer without affecting other sessions.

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
| `/compact` | Manually summarize middle history while keeping all pinned core modules |
| `/clear` | Start a fresh conversation in the current project |

## Project Structure

```text
zero/
├── electron/
│   ├── main.ts                 # Electron main window, IPC registry & shutdown hooks
│   ├── preload.ts              # Sandboxed contextBridge API
│   ├── agentBridge.ts          # IPC bridge, async callback router & auto-resume controller
│   ├── browserEngine.ts        # Shared-session WebView + Headless Chromium engine
│   ├── workspaceService.ts     # Workspace & full-access filesystem service
│   └── agent/
│       ├── agentLoop.ts        # Unlimited agent loop, snapshot resume & subagent runner
│       ├── contextManager.ts   # Pinned core compiler, token estimator & LLM compaction
│       ├── coreTools.ts        # 11 lean core tools + native MCP dispatcher
│       ├── llmClient.ts        # Multi-protocol streaming LLM client + thinking support
│       ├── mcpManager.ts       # Streamable HTTP / SSE / Stdio MCP JSON-RPC client
│       ├── taskManager.ts      # Long-task tracker, 20-min watchdog & session callbacks
│       ├── sessionStore.ts     # Atomic session snapshot & resume state store
│       ├── skillStore.ts       # 3-layer progressive skill store
│       ├── configStore.ts      # Multi-provider & model configuration store
│       └── providerFetcher.ts  # CORS-free live model discovery
├── src/
│   ├── components/             # ChatStage, Composer, Sidebar, SidePane, SettingsModal, etc.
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
