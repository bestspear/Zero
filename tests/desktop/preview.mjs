import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { button, configure, desktop, send, shortcut, untilIdle } from "./helpers.mjs";
import { withRelay } from "./relay.mjs";

await withRelay(async ({ url, script }) => {
  await desktop(async ({ page: p, app, workspace }, restart) => {
    const palette = async (name) => {
      await p.keyboard.press(shortcut + "+k");
      const command = p.getByPlaceholder("搜索对话、项目或命令...");
      await command.press("ArrowDown");
      await command.fill(name);
      await p.keyboard.press("Enter");
      await command.waitFor({ state: "hidden" });
    };
    const tab = (name) => p.getByRole("tab", { name, exact: true });
    const region = (name) => p.getByRole("region", { name, exact: true });
    const pageBody = () => region("文件预览内容");
    const home = () => region("会话文件");
    const openHome = () => palette("打开右侧独立预览窗口");
    const check = async (text) => pageBody().getByText(text, { exact: true }).first().waitFor();
    const input = () => p.getByPlaceholder("搜索项目文件或粘贴路径");
    const direct = async (path) => {
      await openHome();
      await input().fill(path);
      await input().press("Enter");
      await pageBody().waitFor();
    };
    const capture = async (name) => {
      if (process.env.ZERO_PREVIEW_SHOTS)
        await p.screenshot({ path: join(process.env.ZERO_PREVIEW_SHOTS, name + ".png") });
    };
    for (const dir of ["docs", "second"]) mkdirSync(join(workspace, dir));
    const write = (file, content) => writeFileSync(join(workspace, file), content);
    write("docs/第一 版#2.md", "# 结果\n\n[链接到同目录](./actual.txt)\n\n[上一层](../sample.txt)");
    write("docs/actual.txt", "NESTED_content");
    write("actual.txt", "WRONG_root");
    write("docs/report.md", "# Report A");
    write("second/report.md", "# Report B");
    write("empty.txt", "");
    write("broken.png", "invalid data");
    write("protected.txt", "unreadable");
    write("temporary.txt", "TEMP_content");
    write("../outside.txt", "outside");
    write("../sibling.txt", "sibling");
    if (process.platform !== "win32") {
      chmodSync(join(workspace, "protected.txt"), 0o000);
      symlinkSync("deleted.txt", join(workspace, "dangling.txt"));
    }
    await configure(p, url + "/v1", "fixture");
    await p.evaluate(() => window.zeroDesktop.agent.updateConfig({ fullAccess: false }));
    script.push(
      [
        "Saved [内容](docs/第一%20版%232.md) and [测试文件](sample.txt).",
        "See [短路径](report.md), [失效链接](missing.txt), [临时文件](temporary.txt).",
        "LikelyExample.ts and [代码链接](definitely-linked.ts).",
        "~~~txt\nfake/example.json\n~~~",
      ].join("\n\n")
    );
    await send(p, "history fixture");
    await region("对话记录").getByText("失效链接").waitFor();
    await untilIdle(p);
    ({ page: p, app } = await restart());
    await region("对话记录").getByText("失效链接").waitFor();
    await p.getByTitle("docs/第一 版#2.md", { exact: true }).last().waitFor();
    await openHome();
    await home().getByText("第一 版#2.md", { exact: true }).waitFor();
    assert.equal(await home().getByText("missing.txt").isVisible(), false);
    assert.equal(await home().getByText("example.json").count(), 0);
    await home().locator("summary").click();
    await home().getByText("missing.txt").waitFor();
    assert.equal(await home().getByText("LikelyExample.ts").count(), 0);
    await home().getByText("definitely-linked.ts").waitFor();
    const history = region("对话记录");
    await history.getByTitle("missing.txt · 找不到文件", { exact: true }).waitFor();
    await history.getByTitle("definitely-linked.ts · 找不到文件", { exact: true }).waitFor();
    assert.equal(await history.getByRole("button", { name: "LikelyExample.ts" }).count(), 0);
    await capture("home");
    await home().getByText("第一 版#2.md", { exact: true }).click();
    await check("结果");
    assert.equal(await tab("预览").count(), 1);
    assert.equal(await tab("第一 版#2.md").count(), 1);
    assert.equal(await tab("文件").count(), 0);
    await pageBody().getByText("链接到同目录").click();
    await check("NESTED_content");
    await tab("第一 版#2.md").click();
    await pageBody().getByText("上一层").click();
    await check("Local test token 7419");
    await capture("preview");
    console.log(
      "PASS historical file list, percent escapes, Chinese path, independent tabs and Markdown-relative links"
    );
    await palette("打开文件浏览器");
    await region("文件").getByTitle("docs", { exact: true }).click();
    await region("文件").getByTitle("docs/actual.txt", { exact: true }).click();
    await check("NESTED_content");
    assert.equal(await tab("actual.txt").count(), 1);
    await tab("文件").click();
    await region("文件").getByTitle("docs/actual.txt", { exact: true }).waitFor();
    assert.equal(await pageBody().count(), 0);
    assert.equal(await p.getByText("NESTED_content").count(), 0);
    await capture("tree");
    await region("文件").getByTitle("actual.txt", { exact: true }).click();
    await check("WRONG_root");
    assert.equal(await tab("actual.txt").count(), 2);
    await tab("actual.txt").last().getByTitle("关闭标签页").click();
    await region("文件").waitFor();
    await tab("actual.txt").first().click();
    await check("NESTED_content");
    await pageBody().getByTitle("弹窗放大预览").click();
    await p.getByRole("dialog").getByText("NESTED_content").waitFor();
    await p.keyboard.press("Escape");
    await p.getByRole("dialog").waitFor({ state: "hidden" });
    console.log(
      "PASS file tree remains separate, retains expanded folders and opens same-named files independently"
    );
    await region("对话记录").getByText("短路径").click();
    await check("找不到文件");
    await button(pageBody(), "docs/report.md").waitFor();
    await button(pageBody(), "second/report.md").waitFor();
    await capture("missing");
    await button(pageBody(), "second/report.md").click();
    await check("Report B");
    await region("对话记录").getByText("失效链接").click();
    await check("找不到文件");
    await pageBody()
      .getByText(/未找到同名文件/)
      .waitFor();
    write("missing.txt", "RESTORED_file");
    await button(pageBody(), "重试").click();
    await check("RESTORED_file");
    await history.getByTitle("missing.txt", { exact: true }).waitFor();
    rmSync(join(workspace, "missing.txt"));
    await pageBody().getByTitle("刷新文件内容").click();
    await check("找不到文件");
    await history.getByTitle("missing.txt · 找不到文件", { exact: true }).waitFor();
    assert.equal(await pageBody().getByText("RESTORED_file").count(), 0);
    assert.equal(await pageBody().getByTitle("用系统默认应用打开").count(), 0);
    console.log(
      "PASS moved file offers explicit candidate paths, retry after recreation, refresh after deletion"
    );
    await direct("./docs");
    await check("这是一个文件夹");
    await direct("../outside.txt");
    await check("文件在项目范围外");
    // Substitute the OS picker response only. Exercise the production IPC and renderer.
    await app.evaluate(
      ({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      },
      join(workspace, "../outside.txt")
    );
    await button(pageBody(), "选择本地文件").click();
    await check("outside");
    await direct("../sibling.txt");
    await check("文件在项目范围外");
    console.log("PASS explicit file picker selection does not grant access to sibling files");
    if (process.platform !== "win32") {
      await direct("./protected.txt");
      await check("没有读取权限");
      await direct("./dangling.txt");
      await check("文件链接已失效");
    }
    await direct("./empty.txt");
    await pageBody()
      .getByText(/这是一个空文件/)
      .waitFor();
    await direct("./broken.png");
    await pageBody()
      .getByText(/无法显示图片/)
      .waitFor();
    console.log("PASS directory, restricted path, denied read, broken link, empty text and corrupt image");
    await palette("打开产物面板");
    await region("产物").getByTitle("temporary.txt", { exact: true }).click();
    await check("TEMP_content");
    rmSync(join(workspace, "temporary.txt"));
    await pageBody().getByTitle("引用到输入框 (@)").click();
    await check("找不到文件");
    await tab("产物").click();
    assert.equal(await pageBody().count(), 0);
    await region("产物").getByTitle("重新检查文件").click();
    await region("产物").getByTitle("temporary.txt", { exact: true }).waitFor({ state: "hidden" });
    await tab("预览").click();
    await input().fill("actual");
    await p.getByTitle("docs/actual.txt", { exact: true }).last().waitFor();
    await input().fill("sample");
    await input().press("Enter");
    await check("Local test token 7419");
    assert.equal(await tab("预览").count(), 1);
    assert.equal(await tab("文件").count(), 1);
    console.log("PASS artifact list revalidation and rapid search changes never open stale entries");
  });
});
