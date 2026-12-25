# Zero 工程架构 · Architecture

Zero uses a desktop shell, a session runtime, a tool registry and a React renderer. The core loop owns model requests. Tools receive scoped services and cancellation signals. The renderer receives events and never imports the Node runtime. See [Contributing](../CONTRIBUTING.md) for setup and [Tests](../tests/README.md) for isolated and live checks.

## 一条消息如何执行

```mermaid
flowchart TB
  UI["ChatStage · Composer · Timeline"] <--> Store["useAppStore"]
  Store <--> Adapter["ElectronAgentRuntime · desktopBridge"]
  Adapter <--> Preload["zeroDesktop · shared/contracts"]
  Preload <--> IPC["electron/ipc"]
  IPC --> Workspace["Workspace · Preview"]
  IPC --> Browser["BrowserEngine"]
  IPC --> Bridge["AgentBridge"]
  Bridge --> Loop["AgentLoopEngine"]
  Bridge --> Sessions["SessionStore · ConfigStore · UsageStore"]
  Loop --> Context["ContextManager · shared/compaction"]
  Loop <--> Provider["LLM Client"]
  Loop <--> Registry["coreTools"]
  Registry --> Tools["tools/ · 11 built-ins"]
  Registry --> MCP["McpManager"]
  Tools --> Browser
  Tools --> Tasks["TaskManager"]
  Tasks --> Bridge
  Bridge --> Events["shared/desktopEvents"]
  Events --> Preload
```

1. 输入框把草稿、附件和本轮模式交给 [会话状态](../src/store/useAppStore.ts)。发送、排队和插队保留会话归属。工具卡片只展示已有事件。
2. [预加载层](../electron/preload.ts) 暴露固定的方法和订阅，向页面回传事件内容。请求通过 [IPC 注册入口](../electron/ipc/index.ts) 分发。主窗口重建时，处理器通过服务访问器获取当前窗口、浏览器和 Agent 实例。
3. [AgentBridge](../electron/agentBridge.ts) 处理审批、重连、任务回调和退出。[AgentLoopEngine](../electron/agent/agentLoop.ts) 编译请求、调用模型、执行工具、接收结果并判断是否继续。子 Agent 使用独立会话。回调按会话路由，在当前轮安全边界合并。
4. [内置工具注册表](../electron/agent/coreTools.ts) 统一检查停止与插队，然后分发到原生 MCP 或内置实现。工具通过 [ToolExecutionContext](../electron/agent/tools/contracts.ts) 使用会话、任务、审批及浏览器等服务。
5. [消息组件](../src/components/timeline/) 分开渲染用户消息、流式思考、命令、工具结果和错误。[应用入口](../src/App.tsx) 按需加载设置、浏览器、侧栏和独立预览。命令面板随主界面加载，方便通过键盘立即搜索。面板渲染失败时，用户可以关闭该面板。

## 执行中调整计划

[计划工具](../electron/agent/tools/plan.ts) 在副本上校验整批修改，成功后保存并发送一次完整的 `steps_updated`。`action` 指定动作，除 `clear` 外单步和批量都用 `steps` 数组。`set` 替换完整计划，`add` 按标题新增，`update`、`move`、`remove` 按 `id` 更新、移动或删除。插入和移动时用 `before` 或 `after` 指定参照步骤 ID。步骤的 `anchor` 保存依据或线索，顶层 `reason` 说明变更。替换时保留同一 ID 和标题可沿用原状态和线索。

渲染进程将 `steps_updated` 写到所属会话的 `currentPlan` 或子 Agent 的 `plan`。未解决的目标显示在输入框上方，子 Agent 的目标显示在各自的详情底部。消息列表过滤旧版步骤快照和计划工具卡片。模型的工具调用和结果仍成对保存在会话中。

主 Agent 准备结束本轮且没有后台任务时，若当前任务还有失败步骤且可以编辑计划，会收到一次内部复查请求。请求列出失败项和已有线索，要求保留已核验的结果，尝试可行的替代方案并再次验证。替代方案经核验已满足同一目标时，应将旧路径标为跳过并保留原有依据。缺少资料时应保留失败状态和原因。复查前的临时答复从聊天撤回，模型仍能参考它。明确拒绝审批后，本轮不再触发自动复查。用户的新消息或插话不会自动重跑旧计划，Agent 可以按新指示继续修改，用户也可以从暂停的任务恢复执行。

若计划编辑失败，执行循环保留原计划，给模型返回可用 ID，并为同一批尚未执行的调用补齐跳过回执，等待模型纠正。工具结果和子任务回报只作为证据，目标和约束由用户决定。新路线沿用原有计划固定区和压缩规则。参见[编辑测试](../tests/plan.test.mjs)和[桌面回归](../tests/desktop/plan.mjs)。

## 会话分支

右键选择「创建分支」后，[执行循环](../electron/agent/agentLoop.ts) 读取当前流式正文、工具批次中已经返回的结果和已到达的回调。[会话存储](../electron/agent/sessionStore.ts) 复制独立的主会话，保留原始目标、计划、压缩摘要、模型校准信息和带签名的历史。未完成的工具调用只在副本中标为结果未知，原会话继续执行并接收后续回调。分支不会自动发出模型请求。

[前端分支逻辑](../src/store/conversationFork.ts) 为消息和产物重新分配引用，移除待审批操作。分支与原会话共用项目文件夹。保存工作区失败时撤销新增会话。相关检查见[快照单测](../tests/fork.test.mjs)、[桌面分支测试](../tests/desktop/fork.mjs)和[并发测试](../tests/desktop/concurrent.mjs)。

## 模型请求恢复

[llmClient](../electron/agent/llmClient.ts) 区分网络异常、响应超时、限流、服务端临时错误和需要修改配置的错误。重试只重发当前模型请求。协议解析器收到完整的工具调用后才会将其交给执行循环。流式回复中途断开时，界面撤回本次尝试的正文和思考，保留之前的命令及其结果。用户停止或本次重试失败时，界面可以单独查看撤回的未完成正文。该片段不会写入模型历史。

每个模型请求默认最多重试 10 次，含首次请求共 11 次。即使故障类型变化或已输出部分内容，重试次数也会累计。退避时间从 5 秒开始逐次翻倍，加上 ±15% 的随机抖动后最长等待 60 秒。服务端返回 `Retry-After` 时，默认按服务端指定的时间等待，至少等 5 秒，超过五分钟则结束自动重试，供用户稍后继续。

[ModelRetryGate](../electron/agent/modelRetry.ts) 在主进程中为每次等待分配独立 ID。点击“立即重连”只会提前结束这一次等待。重复点击、已停止的请求和过期 ID 都不会发出新请求。网络恢复事件只唤醒网络故障对应的等待。限流和服务端指定的等待不会被提前结束。页面重载会重新获取当前状态和截止时间。

[会话模型选择](../shared/modelSelection.ts) 同时使用供应商 ID 和模型 ID。修改已拉取过模型的供应商地址、协议或密钥后，保存配置会重新拉取列表。该供应商的新请求等刷新结束再发送。运行中移除供应商会暂停请求，避免把会话内容转给其他供应商的同名模型。

连接配置变更后，首次成功拉取的列表只包含新接口返回的模型。相同 ID 使用最新名称，保留启用状态和用户设置的上下文窗口。连接配置未变时，刷新还会保留明确手动添加的别名。拉取失败会保留原列表，重启后再次拉取仍按上述规则替换。

重连前，执行循环重新核对所选模型、供应商地址和凭据，同时接收已经完成的后台任务。主进程发送终态事件并注销运行记录后，再通知界面刷新可继续的会话。相关检查见 [协议测试](../tests/stream-integrity.test.mjs)、[重试测试](../tests/provider.test.mjs) 和 [桌面网络测试](../tests/desktop/network.mjs)。

## 上下文行为约定

| 位置 | 保留的职责 | 回归检查 |
| --- | --- | --- |
| [contextManager.ts](../electron/agent/contextManager.ts) | 编译尾部固定内容、校准用量、摘要中间历史。固定内容随请求重新构建。 | [压缩测试](../tests/compaction.test.mjs) |
| [compaction.ts](../shared/compaction.ts) | 统一触发值计算。普通自动压缩比较当轮上下文用量与有效模型窗口对应的阈值。 | [设置精度](../tests/context-settings.test.mjs) |
| [agentLoop.ts](../electron/agent/agentLoop.ts) | 控制摘要时机、阈值变化、上游明确超限及手动压缩。 | [桌面边界](../tests/desktop/compaction.mjs) |
| [coreTools.ts](../electron/agent/coreTools.ts) | 以固定注册顺序提供工具定义，字段、描述或顺序变化会改变模型输入。 | [序列化与分发](../tests/tool-registry.test.mjs) |

以 512,000 的有效窗口和 90% 比例为例，自动压缩触发值为 460,800。顶栏累计计费用量与当轮上下文用量分开统计。用户主动请求压缩和模型明确返回上下文溢出各有独立处理路径。

## 从哪里扩展

- **新增工具**　参考 [fs.ts](../electron/agent/tools/fs.ts) 在同一模块定义参数和执行函数，在注册表显式登记。审批之后、产生副作用之前重新检查取消状态。补充成功、拒绝、停止和失败用例。只有明确接受模型输入变化时才同步更新序列化测试基准。
- **新增桌面方法**　先定义 [ZeroDesktopAPI](../shared/contracts/desktop.ts)，随后更新预加载列表与对应领域的 IPC 处理器。新订阅使用 [共享事件名](../shared/desktopEvents.ts)，返回取消订阅函数。文件打开和预览共用工作区授权逻辑。
- **新增界面**　展示逻辑使用类型和事件。高开销面板在打开时加载。用临时项目验证两种主题、键盘、窄窗口和重启恢复。
- **新增测试**　纯逻辑使用 `tests/*.test.mjs`。桌面场景加入 [run.mjs](../tests/desktop/run.mjs) 的 `fixtures` 列表。需要真实模型和额度的场景单独加入 `relay`。

## 验证与发布边界

`npm run test:contracts` 检查运行时依赖方向、IPC 方法配对、注册表、审批及压缩行为。`npm test` 运行类型检查、单元测试、生产构建和桌面回归。桌面测试使用隔离目录与本地响应服务。`npm run test:relay:all` 会发送真实模型请求，适合单独联调。

[CI](../.github/workflows/ci.yml) 在 Linux 上运行类型检查、单元测试和构建，再在 macOS 上运行 Electron 场景。工作流只读仓库，无发布步骤。对外分发需按目标平台另行验证安装、签名、升级和系统权限。

## 设计参考

执行循环与工具分工参考 [How Claude Code works](https://code.claude.com/docs/en/how-claude-code-works)。扩展能力与子任务的职责划分参考 [Extend Claude Code](https://code.claude.com/docs/en/features-overview) 和 [Create custom subagents](https://code.claude.com/docs/en/sub-agents)。上图和目录描述 Zero 自身实现，保留 Zero 的尾部锚定和压缩算法。
