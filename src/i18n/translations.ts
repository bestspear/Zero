import type { ConversationTitleColor } from "../types/agent";

export type Locale = "zh-CN" | "en-US";

export interface Messages {
  appTitle: string;
  common: {
    copy: string;
    copied: string;
    copyFailed: string;
    open: string;
    clear: string;
    close: string;
    cancel: string;
    create: string;
    now: string;
    minutesAgo: (n: number) => string;
    hoursAgo: (n: number) => string;
    daysAgo: (n: number) => string;
  };
  sidebar: {
    collapse: string;
    newConversation: string;
    commandPalette: string;
    pinned: string;
    projects: string;
    addProject: string;
    defaultProjectBadge: string;
    newConversationInProject: string;
    collapseProject: string;
    expandProject: string;
    sessionLimit: string;
    allSessions: string;
    compactSessions: string;
    restoreSessions: string;
    removeProject: string;
    removeDefault: string;
    pinnedCountInProject: (n: number) => string;
    emptyProjectHint: string;
    unpin: string;
    pin: string;
    unreadCompletion: string;
    rename: string;
    conversationLabel: string;
    titleColors: Record<ConversationTitleColor | "default", string>;
    delete: string;
    settings: string;
    switchToLight: string;
    switchToDark: string;
  };
  addProject: {
    title: string;
    nameLabel: string;
    namePlaceholder: string;
    folderLabel: string;
    folderPlaceholder: string;
    chooseFolder: string;
    useDefaultFolder: string;
    defaultFolderHint: (path: string) => string;
    submit: string;
  };
  topBar: {
    expandSidebar: string;
    newConversation: string;
    browser: string;
    artifacts: string;
    changes: string;
    openBrowser: string;
    openArtifacts: string;
    openChanges: string;
    toggleSidePane: string;
  };
  chat: {
    welcomeTitle: string;
    preparing: string;
    stoppedByUser: string;
    genericError: string;
    copyResponse: string;
    jumpToLatest: string;
    starters: {
      exploreStructure: { title: string; subtitle: string; prompt: string };
      planFeature: { title: string; subtitle: string; prompt: string };
      reviewCode: { title: string; subtitle: string; prompt: string };
      explainModule: { title: string; subtitle: string; prompt: string };
    };
  };
  composer: {
    placeholder: string;
    commandsHeader: string;
    mentionHeader: string;
    noMatchingFiles: string;
    modelSlotHeader: string;
    running: string;
    enterHint: string;
    stopRun: string;
    sendMessage: string;
    modes: {
      planning: { label: string; desc: string };
      fast: { label: string; desc: string };
      auto: { label: string; desc: string };
    };
    slash: {
      plan: { title: string; desc: string };
      review: { title: string; desc: string };
      explain: { title: string; desc: string };
      clear: { title: string; desc: string };
    };
    models: {
      customLabel: string;
      customProvider: string;
      customTag: string;
      planningTag: string;
      codingTag: string;
      generalTag: string;
      localLabel: string;
      localProvider: string;
      localTag: string;
    };
  };
  timeline: {
    thinking: string;
    thoughtFor: (sec: string) => string;
    thought: string;
    executionPlan: string;
    arguments: string;
    output: string;
    inspectDiff: string;
    approved: string;
    rejected: string;
    reject: string;
    proceed: string;
    risk: {
      low: string;
      medium: string;
      high: string;
    };
    artifactKinds: {
      plan: string;
      report: string;
      walkthrough: string;
      code: string;
    };
  };
  markdown: {
    alerts: {
      NOTE: string;
      TIP: string;
      IMPORTANT: string;
      WARNING: string;
      CAUTION: string;
    };
  };
  sidePane: {
    tabs: {
      preview: string;
      commands: string;
      browser: string;
      subagents: string;
      artifacts: string;
      files: string;
      changes: string;
      trace: string;
    };
    closePane: string;
    browser: {
      newWebviewTab: string;
      newHeadlessTab: string;
      addressPlaceholder: string;
      back: string;
      forward: string;
      reload: string;
      devTools: string;
      sessionBtn: string;
      toolsBtn: string;
      sharedSessionTitle: string;
      partitionLabel: string;
      cookiesLabel: string;
      cacheLabel: string;
      clearCache: string;
      clearCookies: string;
      headlessBadge: string;
      headlessHint: string;
      capturePreview: string;
      openInWebview: string;
      noTabsTitle: string;
      noTabsDesc: string;
      openWebviewBtn: string;
      openHeadlessBtn: string;
      webPreviewNotice: string;
      webPreviewHint: string;
      toolsDrawerTitle: (count: number) => string;
      runTool: string;
      toolTargetActive: string;
      toolTargetHeadless: string;
      toolTargetWebview: string;
      toolOutputEmpty: string;
    };
    artifacts: {
      emptyTitle: string;
      emptyDesc: string;
      renderedPreview: string;
      rawMarkdown: string;
      copyMarkdown: string;
      planApproved: string;
      reviewBeforeExec: string;
      approved: string;
      proceed: string;
    };
    files: {
      refreshTree: string;
      emptyDir: string;
      attachToComposer: string;
      mention: string;
      readingFile: string;
      binaryNotice: (size: number) => string;
    };
    changes: {
      emptyTitle: string;
      emptyDesc: string;
    };
    trace: {
      title: (count: number) => string;
      emptyTitle: string;
      emptyDesc: string;
    };
  };
  palette: {
    placeholder: string;
    empty: string;
    groups: {
      actions: string;
      projects: string;
      sidePane: string;
      conversations: string;
    };
    actions: {
      newConv: string;
      addProject: string;
      switchToLight: string;
      switchToDark: string;
      switchLanguage: string;
      openSettings: string;
      showPreview: string;
      showBrowser: string;
      showArtifacts: string;
      showFiles: string;
      showChanges: string;
      showTrace: string;
      pinnedHint: string;
    };
  };
  settings: {
    title: string;
    closeAria: string;
    nav: {
      runtime: string;
      general: string;
      mcp: string;
    };
    headers: {
      runtime: string;
      general: string;
      mcp: string;
    };
    runtime: {
      hostEnv: string;
      hostDesktop: string;
      hostWeb: string;
      badgeDesktop: string;
      badgeWeb: string;
      activeAdapter: string;
      hookTitle: string;
      hookDesc: string;
      hookBackend: string;
      hookTs: string;
      electronName: string;
      electronDesc: string;
    };
    general: {
      language: string;
      theme: string;
      darkLabel: string;
      lightLabel: string;
      density: string;
      comfortable: string;
      compact: string;
      shortcutsTitle: string;
      shortcuts: {
        newConv: string;
        palette: string;
        sidebar: string;
        sidePane: string;
        settings: string;
      };
    };
    mcp: {
      desc: string;
      toolsUnit: (count: number) => string;
    };
  };
  store: {
    defaultProjectName: string;
    newConversationTitle: string;
    initializingLoop: string;
    cancelledByUser: string;
    desktopRequiredError: string;
    failedStartRun: (err: string) => string;
  };
}

export const TRANSLATIONS: Record<Locale, Messages> = {
  "zh-CN": {
    appTitle: "Zero",
    common: {
      copy: "复制",
      copied: "已复制",
      copyFailed: "复制失败，请重试",
      open: "打开",
      clear: "清空",
      close: "关闭",
      cancel: "取消",
      create: "创建",
      now: "刚刚",
      minutesAgo: (n) => `${n}分钟`,
      hoursAgo: (n) => `${n}小时`,
      daysAgo: (n) => `${n}天`,
    },
    sidebar: {
      collapse: "收起侧边栏 (⌘B)",
      newConversation: "新建对话",
      commandPalette: "搜索与命令 (⌘K)",
      pinned: "置顶",
      projects: "项目",
      addProject: "添加项目",
      defaultProjectBadge: "默认",
      newConversationInProject: "在此项目下新建对话",
      collapseProject: "收起项目",
      expandProject: "展开项目",
      sessionLimit: "显示对话数量",
      allSessions: "全部",
      compactSessions: "只显示运行中的对话和最近两条对话",
      restoreSessions: "恢复原来的对话列表",
      removeProject: "删除项目",
      removeDefault: "删除默认空间",
      pinnedCountInProject: (n) => `${n} 条置顶对话`,
      emptyProjectHint: "暂无对话",
      unpin: "取消置顶",
      pin: "置顶",
      unreadCompletion: "任务已完成，尚未查看",
      rename: "重命名",
      conversationLabel: "标记",
      titleColors: {
        default: "默认", red: "红色", orange: "橙色", green: "绿色", teal: "青色",
        blue: "蓝色", violet: "紫色", pink: "粉色",
      },
      delete: "删除",
      settings: "设置",
      switchToLight: "切换浅色主题",
      switchToDark: "切换深色主题",
    },
    addProject: {
      title: "添加项目",
      nameLabel: "项目名称",
      namePlaceholder: "留空则使用文件夹名称",
      folderLabel: "项目目录",
      folderPlaceholder: "输入或选择本地文件夹路径",
      chooseFolder: "选择文件夹",
      useDefaultFolder: "不选择文件夹，使用默认目录",
      defaultFolderHint: (path) => `默认目录：${path}`,
      submit: "添加到侧边栏",
    },
    topBar: {
      expandSidebar: "展开侧边栏 (⌘B)",
      newConversation: "新建对话 (⌘N)",
      browser: "浏览器",
      artifacts: "产物",
      changes: "变更",
      openBrowser: "打开内置浏览器",
      openArtifacts: "打开产物面板",
      openChanges: "打开文件变更",
      toggleSidePane: "切换右侧面板 (⌘\\)",
    },
    chat: {
      welcomeTitle: "今天想做点什么？",
      preparing: "正在准备回复...",
      stoppedByUser: "已停止生成",
      genericError: "执行过程中发生错误。",
      copyResponse: "复制",
      jumpToLatest: "回到底部",
      starters: {
        exploreStructure: {
          title: "梳理项目结构",
          subtitle: "扫描当前项目目录并列出核心模块与入口文件",
          prompt: "检查当前项目目录结构并梳理核心模块入口",
        },
        planFeature: {
          title: "制定实现方案",
          subtitle: "先输出执行步骤与方案文档，确认后再开始改动",
          prompt: "/plan 为当前项目制定下一步模块实现计划",
        },
        reviewCode: {
          title: "检查关键代码",
          subtitle: "阅读主要源码并定位可优化点或潜在问题",
          prompt: "/review 审查当前项目关键代码结构并给出建议",
        },
        explainModule: {
          title: "解读运行时接口",
          subtitle: "查看前后端桥接协议与事件定义方式",
          prompt: "梳理当前项目前后端接口与事件流转方式",
        },
      },
    },
    composer: {
      placeholder: "输入消息或粘贴图片、文件，/ 调出命令，@ 引用文件…",
      commandsHeader: "命令",
      mentionHeader: "引用文件",
      noMatchingFiles: "未找到匹配文件",
      modelSlotHeader: "模型",
      running: "运行中",
      enterHint: "Enter ↵",
      stopRun: "停止",
      sendMessage: "发送",
      modes: {
        planning: {
          label: "规划",
          desc: "先拆分步骤并确认方案后再执行",
        },
        fast: {
          label: "快速",
          desc: "直接执行并给出简洁结果",
        },
        auto: {
          label: "自动",
          desc: "根据任务复杂度自动选择节奏",
        },
      },
      slash: {
        plan: {
          title: "制定计划",
          desc: "先规划步骤并输出方案文档",
        },
        review: {
          title: "代码审查",
          desc: "检查当前项目代码并输出评审意见",
        },
        explain: {
          title: "模块解读",
          desc: "结合源码解释当前模块实现原理",
        },
        clear: {
          title: "新建对话",
          desc: "在当前项目下开启新对话",
        },
      },
      models: {
        customLabel: "默认模型",
        customProvider: "待接入 Agent Loop",
        customTag: "默认",
        planningTag: "规划",
        codingTag: "代码",
        generalTag: "通用",
        localLabel: "本地模型 (Ollama)",
        localProvider: "本地",
        localTag: "本地",
      },
    },
    timeline: {
      thinking: "正在思考...",
      thoughtFor: (sec) => `已思考 ${sec} 秒`,
      thought: "思考过程",
      executionPlan: "执行步骤",
      arguments: "参数",
      output: "输出",
      inspectDiff: "查看变更",
      approved: "已批准",
      rejected: "已拒绝",
      reject: "拒绝",
      proceed: "继续",
      risk: {
        low: "低风险",
        medium: "中风险",
        high: "高风险",
      },
      artifactKinds: {
        plan: "计划",
        report: "报告",
        walkthrough: "文档",
        code: "代码",
      },
    },
    markdown: {
      alerts: {
        NOTE: "说明",
        TIP: "提示",
        IMPORTANT: "重要",
        WARNING: "警告",
        CAUTION: "注意",
      },
    },
    sidePane: {
      tabs: {
        preview: "预览",
        commands: "进行中命令",
        browser: "浏览器",
        subagents: "子 Agent",
        artifacts: "产物",
        files: "文件",
        changes: "变更",
        trace: "日志",
      },
      closePane: "关闭右侧面板 (⌘\\)",
      browser: {
        newWebviewTab: "新建浏览器标签页",
        newHeadlessTab: "新建 Headless 后台标签",
        addressPlaceholder: "输入网址或搜索内容...",
        back: "后退",
        forward: "前进",
        reload: "刷新",
        devTools: "开发者工具",
        sessionBtn: "共享缓存/Cookie",
        toolsBtn: "Tools 调试",
        sharedSessionTitle: "共享会话存储（WebView 与 Headless 互通）",
        partitionLabel: "Session 分区",
        cookiesLabel: "共享 Cookie",
        cacheLabel: "共享缓存大小",
        clearCache: "清空缓存",
        clearCookies: "清空 Cookie 与站点数据",
        headlessBadge: "Headless",
        headlessHint: "后台无头渲染中，与右侧 WebView 共享同一套 Cookie 与缓存",
        capturePreview: "抓取画面",
        openInWebview: "在右侧 WebView 打开",
        noTabsTitle: "内置浏览器就绪",
        noTabsDesc: "右侧 WebView 与内置 Headless 浏览器共享同一套 Cookie 与缓存，并支持模型通过 CDP Tools 完整操控。",
        openWebviewBtn: "打开浏览器标签",
        openHeadlessBtn: "启动 Headless 标签",
        webPreviewNotice: "当前处于纯浏览器预览模式",
        webPreviewHint: "运行 `npm run electron:dev` 启动 Electron 桌面端，即可使用右侧原生 Chromium WebView、同 Session Headless 浏览器以及全部 22 个 CDP Browser Tools。",
        toolsDrawerTitle: (count) => `模型 Browser Tools (${count})`,
        runTool: "执行",
        toolTargetActive: "当前标签",
        toolTargetHeadless: "Headless 浏览器",
        toolTargetWebview: "右侧 WebView",
        toolOutputEmpty: "点击上方任意 Tool 测试操控当前 WebView 或 Headless 浏览器。",
      },
      artifacts: {
        emptyTitle: "暂无文档产物",
        emptyDesc: "计划、报告与说明文档会显示在这里。",
        renderedPreview: "预览",
        rawMarkdown: "源码",
        copyMarkdown: "复制 Markdown",
        planApproved: "已确认方案",
        reviewBeforeExec: "确认后继续执行",
        approved: "已确认",
        proceed: "继续执行",
      },
      files: {
        refreshTree: "刷新目录",
        emptyDir: "目录为空",
        attachToComposer: "引用到输入框",
        mention: "引用",
        readingFile: "正在读取...",
        binaryNotice: (size) => `二进制文件（${size} 字节），暂不支持预览。`,
      },
      changes: {
        emptyTitle: "暂无变更",
        emptyDesc: "文件修改差异会汇总显示在这里。",
      },
      trace: {
        title: (count) => `事件日志 (${count})`,
        emptyTitle: "暂无事件记录",
        emptyDesc: "运行对话后，这里会记录每一条 AgentEvent 帧。",
      },
    },
    palette: {
      placeholder: "搜索对话、项目或命令...",
      empty: "没有匹配结果",
      groups: {
        actions: "操作",
        projects: "切换项目",
        sidePane: "右侧面板",
        conversations: "对话",
      },
      actions: {
        newConv: "新建对话",
        addProject: "添加项目...",
        switchToLight: "切换浅色主题",
        switchToDark: "切换深色主题",
        switchLanguage: "切换语言（简体中文 / English）",
        openSettings: "打开设置",
        showPreview: "打开右侧独立预览窗口",
        showBrowser: "打开内置浏览器面板",
        showArtifacts: "打开产物面板",
        showFiles: "打开文件浏览器",
        showChanges: "打开文件变更",
        showTrace: "打开事件日志",
        pinnedHint: "置顶",
      },
    },
    settings: {
      title: "设置",
      closeAria: "关闭设置",
      nav: {
        runtime: "运行时",
        general: "通用",
        mcp: "MCP 与工具",
      },
      headers: {
        runtime: "Agent 运行时与接入桥接",
        general: "外观、语言与快捷键",
        mcp: "MCP 服务与工具",
      },
      runtime: {
        hostEnv: "运行环境",
        hostDesktop: "Electron 桌面端（原生 WebContentsView + 同 Session Headless）",
        hostWeb: "浏览器预览模式（执行 `npm run electron:dev` 启动桌面端）",
        badgeDesktop: "桌面端",
        badgeWeb: "浏览器",
        activeAdapter: "当前运行时",
        hookTitle: "Agent Loop 接入位置",
        hookDesc: "前端仅订阅 AgentEvent 事件流，内置浏览器与工作区工具已在主进程就绪，可直接接入：",
        hookBackend: "• electron/agentBridge.ts（主进程 IPC + 同进程 22 个 Browser Tools）",
        hookTs: "• src/runtime/AgentRuntime.ts（前端 TypeScript Runtime 接口）",
        electronName: "Electron 主进程 IPC 桥接",
        electronDesc: "订阅 electron/agentBridge.ts 实时事件流，直接调度内置浏览器与本地工作区。",
      },
      general: {
        language: "界面语言",
        theme: "主题",
        darkLabel: "深色",
        lightLabel: "浅色",
        density: "列表密度",
        comfortable: "舒适",
        compact: "紧凑",
        shortcutsTitle: "快捷键",
        shortcuts: {
          newConv: "新建对话",
          palette: "命令面板",
          sidebar: "收起/展开左侧栏",
          sidePane: "收起/展开右侧面板",
          settings: "设置",
        },
      },
      mcp: {
        desc: "配置可由 Agent Loop 调度的 MCP 服务与本地工具。",
        toolsUnit: (count) => `${count} 个工具`,
      },
    },
    store: {
      defaultProjectName: "默认空间",
      newConversationTitle: "新对话",
      initializingLoop: "正在初始化...",
      cancelledByUser: "已取消",
      desktopRequiredError:
        "Electron IPC 桥接需在桌面端运行（`npm run electron:dev`）。浏览器模式请在设置中切换为「本地预览运行时」。",
      failedStartRun: (err) => `启动运行失败：${err}`,
    },
  },

  "en-US": {
    appTitle: "Zero",
    common: {
      copy: "Copy",
      copied: "Copied",
      copyFailed: "Copy failed. Try again",
      open: "Open",
      clear: "Clear",
      close: "Close",
      cancel: "Cancel",
      create: "Create",
      now: "now",
      minutesAgo: (n) => `${n}m`,
      hoursAgo: (n) => `${n}h`,
      daysAgo: (n) => `${n}d`,
    },
    sidebar: {
      collapse: "Collapse Sidebar (⌘B)",
      newConversation: "New Conversation",
      commandPalette: "Search & Commands (⌘K)",
      pinned: "Pinned",
      projects: "Projects",
      addProject: "Add Project",
      defaultProjectBadge: "Default",
      newConversationInProject: "New conversation in this project",
      collapseProject: "Collapse project",
      expandProject: "Expand project",
      sessionLimit: "Conversations shown",
      allSessions: "All",
      compactSessions: "Show active conversations and the two most recent others",
      restoreSessions: "Restore previous conversation list",
      removeProject: "Delete project",
      removeDefault: "Delete default workspace",
      pinnedCountInProject: (n) =>
        n === 1 ? "1 pinned conversation" : `${n} pinned conversations`,
      emptyProjectHint: "No conversations",
      unpin: "Unpin",
      pin: "Pin",
      unreadCompletion: "Task completed, unread",
      rename: "Rename",
      conversationLabel: "Label",
      titleColors: {
        default: "Default", red: "Red", orange: "Orange", green: "Green", teal: "Teal",
        blue: "Blue", violet: "Purple", pink: "Pink",
      },
      delete: "Delete",
      settings: "Settings",
      switchToLight: "Switch to Light mode",
      switchToDark: "Switch to Dark mode",
    },
    addProject: {
      title: "Add Project",
      nameLabel: "Project Name",
      namePlaceholder: "Optional — defaults to folder name",
      folderLabel: "Folder",
      folderPlaceholder: "Enter or select a local folder path",
      chooseFolder: "Choose Folder",
      useDefaultFolder: "Use default folder (no selection required)",
      defaultFolderHint: (path) => `Default folder: ${path}`,
      submit: "Add Project",
    },
    topBar: {
      expandSidebar: "Expand Sidebar (⌘B)",
      newConversation: "New Conversation (⌘N)",
      browser: "Browser",
      artifacts: "Artifacts",
      changes: "Changes",
      openBrowser: "Open Built-in Browser",
      openArtifacts: "Open Artifacts",
      openChanges: "Open Changes",
      toggleSidePane: "Toggle Side Pane (⌘\\)",
    },
    chat: {
      welcomeTitle: "What are we working on?",
      preparing: "Preparing response...",
      stoppedByUser: "Stopped by user",
      genericError: "An error occurred during execution.",
      copyResponse: "Copy",
      jumpToLatest: "Jump to latest",
      starters: {
        exploreStructure: {
          title: "Inspect project structure",
          subtitle: "Scan directories and map out key entry points",
          prompt: "Inspect the current project directory structure and key files",
        },
        planFeature: {
          title: "Plan next implementation",
          subtitle: "Draft ordered steps and an executable plan first",
          prompt: "/plan Draft an implementation plan for the next module",
        },
        reviewCode: {
          title: "Review core files",
          subtitle: "Read source files and flag structural improvements",
          prompt: "/review Review the main codebase structure and suggest improvements",
        },
        explainModule: {
          title: "Explain runtime bridge",
          subtitle: "Walk through frontend/backend IPC contracts",
          prompt: "Explain how the frontend runtime and backend bridge connect",
        },
      },
    },
    composer: {
      placeholder: "Message Zero or paste images and files…  / for commands, @ for files",
      commandsHeader: "Commands",
      mentionHeader: "Reference File",
      noMatchingFiles: "No matching files",
      modelSlotHeader: "Model",
      running: "Running",
      enterHint: "Enter ↵",
      stopRun: "Stop",
      sendMessage: "Send",
      modes: {
        planning: {
          label: "Planning",
          desc: "Draft a plan and confirm before acting",
        },
        fast: {
          label: "Fast",
          desc: "Execute directly with concise output",
        },
        auto: {
          label: "Auto",
          desc: "Adapt planning depth to task complexity",
        },
      },
      slash: {
        plan: {
          title: "Plan",
          desc: "Create a structured plan before executing",
        },
        review: {
          title: "Review",
          desc: "Inspect project code and summarize findings",
        },
        explain: {
          title: "Explain",
          desc: "Walk through how a module works",
        },
        clear: {
          title: "New Conversation",
          desc: "Start a fresh conversation in this project",
        },
      },
      models: {
        customLabel: "Default Model",
        customProvider: "Agent Loop Slot",
        customTag: "Default",
        planningTag: "Planning",
        codingTag: "Coding",
        generalTag: "General",
        localLabel: "Local Model (Ollama)",
        localProvider: "Local",
        localTag: "Local",
      },
    },
    timeline: {
      thinking: "Thinking...",
      thoughtFor: (sec) => `Thought for ${sec}s`,
      thought: "Thought",
      executionPlan: "Steps",
      arguments: "Arguments",
      output: "Output",
      inspectDiff: "Inspect diff",
      approved: "Approved",
      rejected: "Rejected",
      reject: "Reject",
      proceed: "Proceed",
      risk: {
        low: "low risk",
        medium: "medium risk",
        high: "high risk",
      },
      artifactKinds: {
        plan: "Plan",
        report: "Report",
        walkthrough: "Doc",
        code: "Code",
      },
    },
    markdown: {
      alerts: {
        NOTE: "Note",
        TIP: "Tip",
        IMPORTANT: "Important",
        WARNING: "Warning",
        CAUTION: "Caution",
      },
    },
    sidePane: {
      tabs: {
        preview: "Preview",
        commands: "Commands",
        browser: "Browser",
        subagents: "Subagents",
        artifacts: "Artifacts",
        files: "Files",
        changes: "Changes",
        trace: "Logs",
      },
      closePane: "Close Side Pane (⌘\\)",
      browser: {
        newWebviewTab: "New WebView tab",
        newHeadlessTab: "New Headless tab",
        addressPlaceholder: "Enter URL or search...",
        back: "Back",
        forward: "Forward",
        reload: "Reload",
        devTools: "DevTools",
        sessionBtn: "Shared Cache/Cookies",
        toolsBtn: "Tools Console",
        sharedSessionTitle: "Shared Session Storage (WebView & Headless)",
        partitionLabel: "Session Partition",
        cookiesLabel: "Shared Cookies",
        cacheLabel: "Shared Cache Size",
        clearCache: "Clear Cache",
        clearCookies: "Clear Cookies & Storage",
        headlessBadge: "Headless",
        headlessHint: "Running offscreen with the exact same cookies & cache as the right-pane WebView",
        capturePreview: "Capture Frame",
        openInWebview: "Open in WebView",
        noTabsTitle: "Built-in Browser Ready",
        noTabsDesc: "Visible WebView and built-in Headless browser share one Chromium session and expose full CDP model tools.",
        openWebviewBtn: "Open WebView Tab",
        openHeadlessBtn: "Launch Headless Tab",
        webPreviewNotice: "Running in standalone browser preview",
        webPreviewHint: "Run `npm run electron:dev` to launch the Electron desktop app with native WebContentsView, shared-session Headless browser, and all 22 CDP Browser Tools.",
        toolsDrawerTitle: (count) => `Model Browser Tools (${count})`,
        runTool: "Run",
        toolTargetActive: "Active Tab",
        toolTargetHeadless: "Headless Browser",
        toolTargetWebview: "Right WebView",
        toolOutputEmpty: "Run any browser tool above to inspect live CDP execution.",
      },
      artifacts: {
        emptyTitle: "No Artifacts",
        emptyDesc: "Plans, reports, and generated docs appear here.",
        renderedPreview: "Preview",
        rawMarkdown: "Source",
        copyMarkdown: "Copy Markdown",
        planApproved: "Plan approved",
        reviewBeforeExec: "Review before proceeding",
        approved: "Approved",
        proceed: "Proceed",
      },
      files: {
        refreshTree: "Refresh",
        emptyDir: "Empty directory",
        attachToComposer: "Reference in composer",
        mention: "Mention",
        readingFile: "Reading...",
        binaryNotice: (size) => `Binary file (${size} bytes) — preview unavailable.`,
      },
      changes: {
        emptyTitle: "No Changes",
        emptyDesc: "Unified diffs from file edits appear here.",
      },
      trace: {
        title: (count) => `Event Logs (${count})`,
        emptyTitle: "No Events",
        emptyDesc: "AgentEvent frames emitted during runs are logged here.",
      },
    },
    palette: {
      placeholder: "Search conversations, projects, or commands...",
      empty: "No matching results",
      groups: {
        actions: "Actions",
        projects: "Projects",
        sidePane: "Side Pane",
        conversations: "Conversations",
      },
      actions: {
        newConv: "New Conversation",
        addProject: "Add Project...",
        switchToLight: "Switch to Light Theme",
        switchToDark: "Switch to Dark Theme",
        switchLanguage: "Switch Language (简体中文 / English)",
        openSettings: "Open Settings",
        showPreview: "Show Side Preview Pane",
        showBrowser: "Show Built-in Browser",
        showArtifacts: "Show Artifacts",
        showFiles: "Show Files",
        showChanges: "Show Changes",
        showTrace: "Show Logs",
        pinnedHint: "Pinned",
      },
    },
    settings: {
      title: "Settings",
      closeAria: "Close settings",
      nav: {
        runtime: "Runtime",
        general: "General",
        mcp: "MCP & Tools",
      },
      headers: {
        runtime: "Agent Runtime & IPC Bridge",
        general: "Appearance, Language & Shortcuts",
        mcp: "MCP Servers & Tools",
      },
      runtime: {
        hostEnv: "Host Environment",
        hostDesktop: "Electron Desktop (Native WebContentsView + Shared-Session Headless)",
        hostWeb: "Browser Preview (`npm run electron:dev` for desktop)",
        badgeDesktop: "Desktop",
        badgeWeb: "Browser",
        activeAdapter: "Active Runtime",
        hookTitle: "Agent Loop Integration Points",
        hookDesc: "The UI subscribes strictly to AgentEvent frames. Workspace & 22 Browser Tools are wired in-process:",
        hookBackend: "• electron/agentBridge.ts (Main IPC + 22 shared-session CDP Browser Tools)",
        hookTs: "• src/runtime/AgentRuntime.ts (TypeScript Runtime contract)",
        electronName: "Electron Main IPC Bridge",
        electronDesc: "Subscribes to live events from electron/agentBridge.ts with native browser control.",
      },
      general: {
        language: "Language",
        theme: "Theme",
        darkLabel: "Dark",
        lightLabel: "Light",
        density: "Density",
        comfortable: "Comfortable",
        compact: "Compact",
        shortcutsTitle: "Keyboard Shortcuts",
        shortcuts: {
          newConv: "New Conversation",
          palette: "Command Palette",
          sidebar: "Toggle Sidebar",
          sidePane: "Toggle Side Pane",
          settings: "Settings",
        },
      },
      mcp: {
        desc: "Configure MCP servers and tools exposed to your Agent Loop.",
        toolsUnit: (count) => `${count} tools`,
      },
    },
    store: {
      defaultProjectName: "Default Workspace",
      newConversationTitle: "New Conversation",
      initializingLoop: "Initializing...",
      cancelledByUser: "Cancelled",
      desktopRequiredError:
        "Electron IPC Bridge requires the desktop app (`npm run electron:dev`). Switch to Local Preview Runtime in Settings for browser mode.",
      failedStartRun: (err) => `Failed to start run: ${err}`,
    },
  },
};
