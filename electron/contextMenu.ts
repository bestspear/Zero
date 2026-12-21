import {
  app,
  clipboard,
  Menu,
  shell,
  type BrowserWindow,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";

export type ContextMenuLocale = "zh-CN" | "en-US";

export interface ContextMenuActions {
  undo: () => void;
  redo: () => void;
  cut: () => void;
  copy: () => void;
  paste: () => void;
  pasteAndMatchStyle: () => void;
  delete: () => void;
  selectAll: () => void;
  replaceMisspelling?: (word: string) => void;
  addToDictionary?: (word: string) => void;
  showDefinitionForSelection?: () => void;
  copyText: (text: string) => void;
  openExternal: (url: string) => void;
  openInNewTab?: (url: string) => void;
  copyImageAt?: (x: number, y: number) => void;
  saveImageAs?: (url: string) => void;
  goBack?: () => void;
  goForward?: () => void;
  reload: () => void;
  inspectElement: (x: number, y: number) => void;
}

export interface BuildContextMenuOptions {
  locale: ContextMenuLocale;
  platform: NodeJS.Platform;
  isBrowserView?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  pageURL?: string;
  actions: ContextMenuActions;
}

export function isSafeExternalUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
  } catch {
    return false;
  }
}

export function isSafeWebUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function truncatePreview(text: string, maxLen = 20): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function appendSection(
  target: MenuItemConstructorOptions[],
  section: MenuItemConstructorOptions[]
) {
  if (section.length === 0) return;
  if (target.length > 0 && target[target.length - 1].type !== "separator") {
    target.push({ type: "separator" });
  }
  target.push(...section);
}

/**
 * Pure builder for native Electron right-click context menus across both the main
 * Zero desktop UI and embedded browser WebView tabs.
 */
export function buildContextMenuTemplate(
  params: Pick<
    ContextMenuParams,
    | "x"
    | "y"
    | "isEditable"
    | "selectionText"
    | "linkURL"
    | "srcURL"
    | "mediaType"
    | "misspelledWord"
    | "dictionarySuggestions"
    | "editFlags"
  >,
  opts: BuildContextMenuOptions
): MenuItemConstructorOptions[] {
  const isZh = opts.locale === "zh-CN";
  const isMac = opts.platform === "darwin";
  const selection = (params.selectionText || "").trim();
  const hasSelection = selection.length > 0;
  const editFlags = params.editFlags || {
    canUndo: false,
    canRedo: false,
    canCut: false,
    canCopy: false,
    canPaste: false,
    canDelete: false,
    canSelectAll: false,
    canEditRichly: false,
  };
  const { actions } = opts;
  const items: MenuItemConstructorOptions[] = [];

  // 1. Spellcheck suggestions inside editable inputs
  if (params.isEditable && params.misspelledWord) {
    const spellItems: MenuItemConstructorOptions[] = [];
    for (const suggestion of (params.dictionarySuggestions || []).slice(0, 5)) {
      spellItems.push({
        label: suggestion,
        click: () => actions.replaceMisspelling?.(suggestion),
      });
    }
    if (actions.addToDictionary) {
      spellItems.push({
        label: isZh ? "添加到词典" : "Add to Dictionary",
        click: () => actions.addToDictionary?.(params.misspelledWord),
      });
    }
    appendSection(items, spellItems);
  }

  // 2. Link actions (safe http/https/mailto URLs)
  if (params.linkURL) {
    const linkItems: MenuItemConstructorOptions[] = [];
    if (opts.isBrowserView && actions.openInNewTab && isSafeWebUrl(params.linkURL)) {
      linkItems.push({
        label: isZh ? "在新标签页中打开链接" : "Open Link in New Tab",
        click: () => actions.openInNewTab?.(params.linkURL),
      });
    }
    if (isSafeExternalUrl(params.linkURL)) {
      linkItems.push({
        label: isZh ? "在浏览器中打开链接" : "Open Link in Browser",
        click: () => actions.openExternal(params.linkURL),
      });
    }
    linkItems.push({
      label: isZh ? "复制链接地址" : "Copy Link Address",
      click: () => actions.copyText(params.linkURL),
    });
    appendSection(items, linkItems);
  }

  // 3. Image actions
  if (params.mediaType === "image" && params.srcURL) {
    const imgItems: MenuItemConstructorOptions[] = [];
    if (actions.copyImageAt) {
      imgItems.push({
        label: isZh ? "复制图片" : "Copy Image",
        click: () => actions.copyImageAt?.(params.x, params.y),
      });
    }
    imgItems.push({
      label: isZh ? "复制图片地址" : "Copy Image Address",
      click: () => actions.copyText(params.srcURL),
    });
    if (actions.saveImageAs && isSafeWebUrl(params.srcURL)) {
      imgItems.push({
        label: isZh ? "图片另存为…" : "Save Image As…",
        click: () => actions.saveImageAs?.(params.srcURL),
      });
    }
    appendSection(items, imgItems);
  }

  // 4. Editing commands
  if (params.isEditable) {
    appendSection(items, [
      {
        label: isZh ? "撤销" : "Undo",
        accelerator: "CmdOrCtrl+Z",
        enabled: Boolean(editFlags.canUndo),
        click: () => actions.undo(),
      },
      {
        label: isZh ? "重做" : "Redo",
        accelerator: isMac ? "Shift+Cmd+Z" : "Ctrl+Y",
        enabled: Boolean(editFlags.canRedo),
        click: () => actions.redo(),
      },
    ]);

    appendSection(items, [
      {
        label: isZh ? "剪切" : "Cut",
        accelerator: "CmdOrCtrl+X",
        enabled: Boolean(editFlags.canCut),
        click: () => actions.cut(),
      },
      {
        label: isZh ? "复制" : "Copy",
        accelerator: "CmdOrCtrl+C",
        enabled: Boolean(editFlags.canCopy || hasSelection),
        click: () => actions.copy(),
      },
      {
        label: isZh ? "粘贴" : "Paste",
        accelerator: "CmdOrCtrl+V",
        enabled: Boolean(editFlags.canPaste),
        click: () => actions.paste(),
      },
      {
        label: isZh ? "粘贴为纯文本" : "Paste and Match Style",
        accelerator: isMac ? "Alt+Shift+Cmd+V" : "Ctrl+Shift+V",
        enabled: Boolean(editFlags.canPaste),
        click: () => actions.pasteAndMatchStyle(),
      },
      {
        label: isZh ? "删除" : "Delete",
        enabled: Boolean(editFlags.canDelete || hasSelection),
        click: () => actions.delete(),
      },
    ]);

    appendSection(items, [
      {
        label: isZh ? "全选" : "Select All",
        accelerator: "CmdOrCtrl+A",
        enabled: Boolean(editFlags.canSelectAll),
        click: () => actions.selectAll(),
      },
    ]);
  } else if (hasSelection) {
    const preview = truncatePreview(selection, 18);
    const selItems: MenuItemConstructorOptions[] = [
      {
        label: isZh ? "复制" : "Copy",
        accelerator: "CmdOrCtrl+C",
        click: () => actions.copy(),
      },
    ];
    if (isMac && actions.showDefinitionForSelection && selection.length <= 80) {
      selItems.push({
        label: isZh ? `查询 “${preview}”` : `Look Up “${preview}”`,
        click: () => actions.showDefinitionForSelection?.(),
      });
    }
    if (selection.length <= 200) {
      selItems.push({
        label: isZh ? `在浏览器中搜索 “${preview}”` : `Search “${preview}” in Browser`,
        click: () =>
          actions.openExternal(
            `https://www.google.com/search?q=${encodeURIComponent(selection)}`
          ),
      });
    }
    selItems.push({
      label: isZh ? "全选" : "Select All",
      accelerator: "CmdOrCtrl+A",
      click: () => actions.selectAll(),
    });
    appendSection(items, selItems);
  } else if (opts.isBrowserView) {
    // 5. Embedded browser page navigation commands
    const navItems: MenuItemConstructorOptions[] = [
      {
        label: isZh ? "返回" : "Back",
        enabled: Boolean(opts.canGoBack),
        click: () => actions.goBack?.(),
      },
      {
        label: isZh ? "前进" : "Forward",
        enabled: Boolean(opts.canGoForward),
        click: () => actions.goForward?.(),
      },
      {
        label: isZh ? "重新加载" : "Reload",
        accelerator: "CmdOrCtrl+R",
        click: () => actions.reload(),
      },
    ];
    if (isSafeWebUrl(opts.pageURL)) {
      navItems.push({
        label: isZh ? "复制当前网址" : "Copy Page URL",
        click: () => actions.copyText(opts.pageURL!),
      });
    }
    appendSection(items, navItems);
    appendSection(items, [
      {
        label: isZh ? "全选" : "Select All",
        accelerator: "CmdOrCtrl+A",
        click: () => actions.selectAll(),
      },
    ]);
  } else {
    // 6. General non-editable app surface
    appendSection(items, [
      {
        label: isZh ? "全选" : "Select All",
        accelerator: "CmdOrCtrl+A",
        click: () => actions.selectAll(),
      },
      {
        label: isZh ? "重新加载" : "Reload",
        accelerator: "CmdOrCtrl+R",
        click: () => actions.reload(),
      },
    ]);
  }

  // 7. Inspect element utility
  appendSection(items, [
    {
      label: isZh ? "检查元素" : "Inspect Element",
      click: () => actions.inspectElement(params.x, params.y),
    },
  ]);

  return items;
}

let currentContextMenuLocale: ContextMenuLocale | null = null;

export function setContextMenuLocale(locale: ContextMenuLocale) {
  currentContextMenuLocale = locale;
}

export function getContextMenuLocale(): ContextMenuLocale {
  if (currentContextMenuLocale) return currentContextMenuLocale;
  try {
    return app.getLocale().toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
  } catch {
    return "zh-CN";
  }
}

export function attachContextMenu(
  wc: WebContents,
  getHostWindow: () => BrowserWindow | null,
  options?: {
    isBrowserView?: boolean;
    onOpenInNewTab?: (url: string) => void;
  }
): () => void {
  const handler = (_event: Electron.Event, params: ContextMenuParams) => {
    if (wc.isDestroyed()) return;
    const win = getHostWindow();
    if (!win || win.isDestroyed()) return;

    const navHistory = (
      wc as unknown as {
        navigationHistory?: {
          canGoBack?: () => boolean;
          canGoForward?: () => boolean;
          goBack?: () => void;
          goForward?: () => void;
        };
      }
    ).navigationHistory;
    const canGoBack = navHistory?.canGoBack ? navHistory.canGoBack() : wc.canGoBack();
    const canGoForward = navHistory?.canGoForward ? navHistory.canGoForward() : wc.canGoForward();

    const template = buildContextMenuTemplate(params, {
      locale: getContextMenuLocale(),
      platform: process.platform,
      isBrowserView: options?.isBrowserView,
      canGoBack,
      canGoForward,
      pageURL: wc.getURL(),
      actions: {
        undo: () => !wc.isDestroyed() && wc.undo(),
        redo: () => !wc.isDestroyed() && wc.redo(),
        cut: () => !wc.isDestroyed() && wc.cut(),
        copy: () => !wc.isDestroyed() && wc.copy(),
        paste: () => !wc.isDestroyed() && wc.paste(),
        pasteAndMatchStyle: () => !wc.isDestroyed() && wc.pasteAndMatchStyle(),
        delete: () => !wc.isDestroyed() && wc.delete(),
        selectAll: () => !wc.isDestroyed() && wc.selectAll(),
        replaceMisspelling: (word) => !wc.isDestroyed() && wc.replaceMisspelling(word),
        addToDictionary: (word) =>
          !wc.isDestroyed() && wc.session?.addWordToSpellCheckerDictionary(word),
        showDefinitionForSelection: () =>
          !wc.isDestroyed() && wc.showDefinitionForSelection(),
        copyText: (text) => clipboard.writeText(text),
        openExternal: (url) => {
          if (isSafeExternalUrl(url)) void shell.openExternal(url);
        },
        openInNewTab: options?.onOpenInNewTab,
        copyImageAt: (x, y) => !wc.isDestroyed() && wc.copyImageAt(x, y),
        saveImageAs: (url) => {
          if (!wc.isDestroyed() && isSafeWebUrl(url)) wc.downloadURL(url);
        },
        goBack: () => {
          if (wc.isDestroyed()) return;
          if (navHistory?.goBack) navHistory.goBack();
          else if (wc.canGoBack()) wc.goBack();
        },
        goForward: () => {
          if (wc.isDestroyed()) return;
          if (navHistory?.goForward) navHistory.goForward();
          else if (wc.canGoForward()) wc.goForward();
        },
        reload: () => !wc.isDestroyed() && wc.reload(),
        inspectElement: (x, y) => {
          if (wc.isDestroyed()) return;
          wc.inspectElement(x, y);
          if (wc.isDevToolsOpened()) {
            wc.devToolsWebContents?.focus();
          }
        },
      },
    });

    const menu = Menu.buildFromTemplate(template);
    menu.popup({ window: win });
  };

  wc.on("context-menu", handler);
  return () => {
    if (!wc.isDestroyed()) {
      wc.removeListener("context-menu", handler);
    }
  };
}
