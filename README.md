<div align="center">

# Zero

**An Autonomous Desktop AI Agent Workspace**

**English** · [简体中文](./README.zh-CN.md)

[![Electron](https://img.shields.io/badge/Electron-35-2b2b2e?style=flat-square&logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-19-2b2b2e?style=flat-square&logo=react&logoColor=61dafb)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-2b2b2e?style=flat-square&logo=typescript&logoColor=3178c6)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP%20%7C%20SSE%20%7C%20Stdio-2b2b2e?style=flat-square)](https://modelcontextprotocol.io/)

</div>

---

**Zero** is a calm, production-grade desktop AI Agent workspace built with Electron, React, and TypeScript. Designed around a **never-compressed pinned context architecture**, Zero runs long-horizon autonomous workflows with subagent orchestration, native MCP tool mounting, progressive-disclosure skills, snapshot crash recovery, and a built-in browser whose interactive WebView and Headless Chromium share the exact same cookies and cache.

## Highlights

- **Pinned Core Context & Smart Compaction** — Every LLM call preserves 5+1 core modules verbatim and **never compresses** them: *Original User Request*, *Hard Constraints*, *Current Execution Plan*, *Ultra-Lean Core Tools*, *Progressive Skills*, and *MCP Server Directory*. When context approaches the configured budget (up to **1M tokens**), only the middle working history is summarized by the LLM.
- **Unlimited Autonomous Loop** — No artificial step limits; the agent dynamically adjusts its execution plan (`plan`) and decides when the task is complete, while supporting instant manual stop (`■ Stop`) at any moment.
- **Scoped Subagents & Live Inspector** — Primary agents spawn child subagents by configuring their 5 pinned core modules explicitly, choosing blocking wait or async session-scoped callbacks. Every subagent streams live in a chat-like view inside the right-hand side pane.
- **20-Minute Watchdog Checkpoints & Re-Attach** — Long-running shell commands and MCP calls never silently hang or get prematurely killed. At 20 minutes, Zero emits a live checkpoint (`stdoutTail`, `stderrTail`, `idleMs`) so the agent can inspect progress, re-attach via `wait`, keep running asynchronously, or terminate cleanly.
- **Snapshot Resume & Crash Recovery** — Cleanly distinguishes **user-paused** runs (stays paused until you click *Resume*) from **process shutdown / crash** interruptions (automatically resumes on relaunch) — resuming directly from the persisted session snapshot without injecting fake user messages.
- **Native MCP Support** — Full JSON-RPC 2.0 support for **Streamable HTTP**, **HTTP + SSE**, and **Stdio** servers. Import `{ "mcpServers": { ... } }` in Settings or paste directly in chat; connected tools mount natively (`mcp__<server>__<tool>`).
- **Progressive 3-Layer Skills** — Create reusable skills through natural language prompts:
  - **Layer 1**: Domain index (loaded when `> 30` skills exist)
  - **Layer 2**: Ultra-concise summaries (loaded when `<= 30` skills exist)
  - **Layer 3**: Full skill body loaded strictly on demand via `skill.read`
- **Built-In Shared-Session Browser** — Right-pane Chromium WebView and background Headless Chromium share a single persistent session partition (`persist:zero-browser`) — log in once visually and let the agent automate headlessly with identical cookies and cache.
- **Multi-Provider, Per-Session Models & Extended Thinking** — Connect OpenAI-compatible, Anthropic, Gemini, and Ollama providers with live model discovery. Each session pins its own model independently, and extended thinking (`low` / `medium` / `high`) works across reasoning protocols out of the box.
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
    Ctx["ContextManager\nPinned Core + LLM Compaction"]
    Tools["Core Tools (10) + Native MCP"]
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

### Pinned Context Layout

| Layer | Module | Compressed? | Notes |
| --- | --- | :---: | --- |
| **Core 1** | Original User Request | Never | Anchors the agent to the true objective |
| **Core 2** | Hard Constraints | Never | User rules + active permission policy |
| **Core 3** | Current Execution Plan | Never | Dynamically maintained via `plan` tool |
| **Core 4** | Core Tools & Native MCP | Never | Lean schemas + mounted MCP tools |
| **Core 5** | Progressive Skills | Never | `<= 30`: Layer 2 summaries · `> 30`: Layer 1 domains |
| **Core 6** | MCP Server Directory | Never | Server name + 1-line description only |
| **Conditional** | Skill Authoring Protocol | On-demand | Loaded only during skill creation turns |
| **Dynamic** | Compacted Summary + Middle History | **Auto-summarized** | Summarized by LLM when crossing threshold (up to 1M window) |

### Core Tools

| Tool | Purpose |
| --- | --- |
| `browser` | Full control over built-in Chromium (`navigate`, `snapshot`, `click`, `type`, `scroll`, `evaluate`, `screenshot`, `cookies`, `network`, `console`, WebView/Headless tabs) |
| `fs` | File operations (`list`, `read`, `write`, `edit`, `search`, `mkdir`, `delete`) |
| `exec` | Tracked shell execution with process-group cleanup, live streaming output, background mode, and 20-minute watchdog checkpoints |
| `computer` | Local OS utilities (`info`, clipboard, active/open app, notifications, screenshot, keystroke) |
| `plan` | Dynamic execution plan updates (`set`, `update`, `add`, `remove`, `clear`) |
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
│       ├── coreTools.ts        # 10 lean core tools + native MCP dispatcher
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
