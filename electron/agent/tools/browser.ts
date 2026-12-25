import { visionImageFromBase64 } from "../../filePreviewService";
import type { CoreTool, ToolExecutionOutput } from "./contracts";
import { parseObjectOrJsonString, truncateText } from "./values";

const BROWSER_ACTION_MAP: Record<string, string> = {
  navigate: "browser_navigate",
  snapshot: "browser_snapshot",
  click: "browser_click",
  type: "browser_type",
  press_key: "browser_press_key",
  scroll: "browser_scroll",
  wait: "browser_wait",
  evaluate: "browser_evaluate",
  screenshot: "browser_screenshot",
  tabs: "browser_list_tabs",
  list_tabs: "browser_list_tabs",
  new_tab: "browser_new_tab",
  close_tab: "browser_close_tab",
  switch_tab: "browser_switch_tab",
  back: "browser_back",
  forward: "browser_forward",
  reload: "browser_reload",
  cookies: "browser_get_cookies",
  get_cookies: "browser_get_cookies",
  set_cookie: "browser_set_cookie",
  clear_cookies: "browser_clear_cookies",
  console: "browser_get_console_logs",
  network: "browser_get_network_logs",
  session: "browser_get_session_info",
};

export const browserTool: CoreTool = {
  schema: {
    name: "browser",
    description:
      "Control built-in Chromium (shared cookies/cache across right-pane webview & headless). Actions: navigate, snapshot, click, type, press_key, scroll, wait, evaluate, screenshot, tabs, new_tab, close_tab, switch_tab, cookies, set_cookie, console, network, session.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
        tabId: { type: "string" },
        url: { type: "string" },
        ref: { type: "string" },
        selector: { type: "string" },
        text: { type: "string" },
        key: { type: "string" },
        expression: { type: "string" },
        direction: { type: "string", enum: ["down", "up", "left", "right"] },
        amount: { type: "number" },
        clear: { type: "boolean" },
        pressEnter: { type: "boolean" },
        cookie: { type: "object" },
      },
      required: ["action"],
    },
  },

  async execute(args, ctx) {
    const action = String(args.action || "").trim();
    const mapped = BROWSER_ACTION_MAP[action] || (action.startsWith("browser_") ? action : "");
    if (!mapped) {
      return {
        ok: false,
        category: "web",
        summary: `browser.${action || "unknown"}`,
        output: `Unknown browser action "${action}". Supported: ${Object.keys(BROWSER_ACTION_MAP).join(", ")}`,
      };
    }
    const toolArgs: Record<string, unknown> = { ...args };
    delete toolArgs.action;
    const parsedCookie = action === "set_cookie" ? parseObjectOrJsonString(args.cookie) : undefined;
    if (parsedCookie) {
      Object.assign(toolArgs, parsedCookie);
      delete toolArgs.cookie;
    }
    if (
      !toolArgs.tabId &&
      !toolArgs.mode &&
      (mapped === "browser_navigate" || mapped === "browser_new_tab")
    ) {
      toolArgs.mode = "webview";
    }

    const res = await ctx.browserEngine.executeTool(mapped, toolArgs, ctx.signal, ctx.browserOwner);
    const summary = `browser.${action}${args.url ? ` ${String(args.url).slice(0, 48)}` : ""}`;
    let image: ToolExecutionOutput["image"];
    if (res.ok && mapped === "browser_screenshot") {
      const dataUrl = (res.data as { dataUrl?: unknown } | undefined)?.dataUrl;
      const prefix = typeof dataUrl === "string" && /^data:image\/(png|jpeg);base64,/.exec(dataUrl);
      try {
        if (!prefix) throw new Error("Missing or unsupported browser screenshot.");
        const format = prefix[1];
        ctx.reserveImageSlot?.();
        image = visionImageFromBase64(dataUrl.slice(prefix[0].length), "browser-screenshot." + format);
        if (image.mimeType !== "image/" + format) throw new Error("Invalid browser screenshot format.");
      } catch (error) {
        return {
          ok: false,
          category: "web",
          summary,
          output: error instanceof Error ? error.message : "Invalid browser screenshot.",
        };
      }
    }
    const formatted = JSON.stringify(
      res.ok ? res.data : { error: res.error },
      (k, v) => k === "dataUrl" && typeof v === "string" ? undefined : v,
      2
    );
    return {
      ok: res.ok,
      category: "web",
      summary,
      output: truncateText(formatted, 10000),
      ...(image ? { image } : {}),
    };
  },
};
