import { execFile, spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CoreTool } from "./contracts";
import { truncateText } from "./values";

const execFileAsync = promisify(execFile);

export const computerTool: CoreTool = {
  schema: {
    name: "computer",
    description:
      "Local OS ops. Actions: info, clipboard_read, clipboard_write, active_app, open_app, notify, screenshot, keystroke.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "info",
            "clipboard_read",
            "clipboard_write",
            "active_app",
            "open_app",
            "notify",
            "screenshot",
            "keystroke",
          ],
        },
        target: { type: "string" },
        text: { type: "string" },
      },
      required: ["action"],
    },
  },

  async execute(args, ctx, ensureCurrent) {
    const action = String(args.action || "");
    const isMac = process.platform === "darwin";

    if (action === "info") {
      return {
        ok: true,
        category: "terminal",
        summary: "读取本机系统信息",
        output: JSON.stringify(
          {
            platform: process.platform,
            arch: process.arch,
            release: os.release(),
            hostname: os.hostname(),
            cpus: os.cpus().length,
            freeMemMB: Math.round(os.freemem() / (1024 * 1024)),
            totalMemMB: Math.round(os.totalmem() / (1024 * 1024)),
          },
          null,
          2
        ),
      };
    }

    if (isMac && !ctx.autoApprove) {
      const zh = ctx.session.lastRunConfig?.locale !== "en-US";
      const desktopOperations: Record<string, [string, string]> = {
        clipboard_read: ["读取剪贴板并将文本发送给模型", "Read clipboard text and share it with the model"],
        clipboard_write: ["替换剪贴板内容", "Replace clipboard contents"],
        active_app: ["读取前台应用名称", "Read the frontmost app name"],
        notify: ["发送系统通知", "Display a notification"],
        screenshot: ["截取桌面屏幕", "Capture the desktop"],
      };
      if (Object.hasOwn(desktopOperations, action)) {
        const summary = desktopOperations[action][zh ? 0 : 1];
        const decision = await ctx.requestApproval({
          title: summary,
          description: zh ? "此操作会访问当前项目之外的系统功能。是否允许？"
            : "This action accesses your desktop outside the project. Allow it?",
          command: action === "clipboard_write" || action === "notify"
            ? String(args.text ?? "").slice(0, 240) : undefined,
          risk: action === "screenshot" || action === "clipboard_read" ? "high" : "medium",
        });
        if (decision !== "approved") {
          return { ok: false, category: "terminal", summary, output: "Rejected by user" };
        }
        ensureCurrent();
      }
    }

    if (action === "clipboard_read" && isMac) {
      const { stdout } = await execFileAsync("pbpaste", [], {
        timeout: 5000,
        signal: ctx.signal,
      });
      return { ok: true, category: "terminal", summary: "读取剪贴板", output: truncateText(stdout, 4000) };
    }

    if (action === "clipboard_write" && isMac) {
      const text = String(args.text ?? "");
      await new Promise<void>((resolve, reject) => {
        const p = spawn("pbcopy");
        const timer = setTimeout(() => {
          try {
            p.kill("SIGKILL");
          } catch {
            // ignore
          }
          reject(new Error("pbcopy timed out"));
        }, 5000);
        timer.unref?.();
        const onAbort = () => {
          clearTimeout(timer);
          try {
            p.kill("SIGKILL");
          } catch {
            // ignore
          }
          reject(new Error("Aborted"));
        };
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        const cleanup = () => {
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
        };
        p.on("error", (err) => {
          cleanup();
          reject(err);
        });
        p.on("close", (code) => {
          cleanup();
          if (code === 0) resolve();
          else reject(new Error(`pbcopy exited with code ${code}`));
        });
        p.stdin.on("error", () => {
          // ignore EPIPE
        });
        p.stdin.end(text);
      });
      return { ok: true, category: "terminal", summary: "写入剪贴板", output: `Copied ${text.length} chars` };
    }

    if (action === "active_app" && isMac) {
      const { stdout } = await execFileAsync(
        "osascript",
        [
          "-e",
          'tell application "System Events" to get name of first application process whose frontmost is true',
        ],
        { timeout: 10_000, signal: ctx.signal }
      );
      return { ok: true, category: "terminal", summary: "获取前台应用", output: stdout.trim() };
    }

    if (action === "notify" && isMac) {
      const text = String(args.text ?? "");
      const title = String(args.target || "Zero");
      await execFileAsync(
        "osascript",
        [
          "-e",
          "on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run",
          "--",
          text,
          title,
        ],
        { timeout: 10_000, signal: ctx.signal }
      );
      return { ok: true, category: "terminal", summary: "发送系统通知", output: "Notification sent" };
    }

    if (action === "open_app" && isMac) {
      const target = String(args.target || "").trim();
      if (!target) throw new Error("target app name is required");
      if (!ctx.autoApprove) {
        const decision = await ctx.requestApproval({
          title: `打开应用：${target}`,
          description: "允许 Agent 打开本机应用程序？",
          command: `open -a "${target}"`,
          risk: "medium",
        });
        if (decision !== "approved") {
          return { ok: false, category: "terminal", summary: `打开 ${target}`, output: "Rejected by user" };
        }
      }
      ensureCurrent();
      await execFileAsync("open", ["-a", target], { timeout: 10_000, signal: ctx.signal });
      return { ok: true, category: "terminal", summary: `打开应用 ${target}`, output: `Opened ${target}` };
    }

    if (action === "screenshot" && isMac) {
      const outPath = path.join(os.tmpdir(), `zero-screen-${Date.now()}.png`);
      await execFileAsync("screencapture", ["-x", outPath], {
        timeout: 10_000,
        signal: ctx.signal,
      });
      const stat = await fsp.stat(outPath);
      return {
        ok: true,
        category: "terminal",
        summary: "截取桌面屏幕",
        output: JSON.stringify({ path: outPath, bytes: stat.size }),
      };
    }

    if (action === "keystroke" && isMac) {
      const text = String(args.text ?? "");
      if (!ctx.autoApprove) {
        const decision = await ctx.requestApproval({
          title: "模拟桌面按键输入",
          description: "该操作将向当前前台应用发送键盘按键。",
          command: `keystroke "${text.slice(0, 80)}"`,
          risk: "high",
        });
        if (decision !== "approved") {
          return { ok: false, category: "terminal", summary: "模拟按键", output: "Rejected by user" };
        }
      }
      ensureCurrent();
      await execFileAsync(
        "osascript",
        [
          "-e",
          'on run argv\ntell application "System Events" to keystroke (item 1 of argv)\nend run',
          "--",
          text,
        ],
        { timeout: 10_000, signal: ctx.signal }
      );
      return { ok: true, category: "terminal", summary: "模拟按键输入", output: `Sent keystroke (${text.length} chars)` };
    }

    return {
      ok: false,
      category: "terminal",
      summary: `computer.${action}`,
      output: `Unsupported computer action "${action}" on ${process.platform}`,
    };
  },
};
