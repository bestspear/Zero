import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { button, desktop, shortcut } from "./helpers.mjs";
import { eventually } from "./relay.mjs";

function populate(root, project) {
  for (const folder of ["nested", "other"]) {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, folder, "shared.txt"), project + " " + folder);
  }
  writeFileSync(join(root, "sample.txt"), project + " sample");
  writeFileSync(join(root, "nested", "child.md"), project + " child");
  writeFileSync(join(root, "nested", "parent.md"), "[Open sibling](./shared.txt)");
}

await desktop(async ({ page, workspace }) => {
  // A sibling, not a subfolder, so project B cannot read A in workspace-only mode.
  const secondRoot = join(dirname(workspace), "项目 B");
  populate(workspace, "A");
  populate(secondRoot, "B");

  const sidebar = page.locator("aside").first();
  const tab = (name) => page.getByRole("tab", { name, exact: true });
  const titled = (title) => page.getByTitle(title, { exact: true }).filter({ visible: true });
  const tree = page.getByRole("region", { name: "文件", exact: true });
  const preview = page.getByRole("region", { name: "文件预览内容" });
  const search = page.getByPlaceholder("搜索项目文件或粘贴路径");
  const expectContent = (text) => preview.getByText(text, { exact: true }).waitFor();
  const rename = async (name) => {
    await titled("点击重命名").click();
    const input = page.locator("header input");
    await input.fill(name);
    await input.press("Enter");
    await sidebar.getByText(name, { exact: true }).waitFor();
  };
  const select = async (name) => {
    await sidebar.getByText(name, { exact: true }).click();
    await page.locator("header").getByText(name, { exact: true }).waitFor();
  };

  await rename("Conversation A");
  await page.keyboard.press(shortcut + "+k");
  await page.getByPlaceholder("搜索对话、项目或命令...").fill("打开文件浏览器");
  await page.keyboard.press("Enter");
  await tree.getByTitle("sample.txt", { exact: true }).click();
  await expectContent("A sample");
  assert.equal(await tree.count(), 0);
  await titled("添加标签页").click();
  const launcher = page.getByPlaceholder("搜索模块、文件或输入网址");
  await launcher.fill("child.md");
  await launcher.press("Enter");
  await expectContent("A child");
  await titled("添加标签页").click();
  await launcher.fill("not-created.xlsx");
  await launcher.press("Enter");
  await expectContent("找不到文件");
  assert.equal(await tab("浏览器").count(), 0);
  console.log("PASS launcher searches unopened directories and treats a missing spreadsheet as a file");
  await titled("打开预览首页").click();

  await search.fill("child.md");
  await titled("nested/child.md").waitFor();
  await search.press("Enter");
  await expectContent("A child");
  await tab("预览").click();
  await search.fill("shared");
  await titled("nested/shared.txt").waitFor();
  await titled("other/shared.txt").waitFor();
  await search.press("Enter");
  await titled("other/shared.txt").click();
  await expectContent("A other");
  assert.equal(await tab("shared").count(), 0);
  console.log("PASS Enter opens a unique nested filename and keeps ambiguous results available for selection");

  await titled("添加项目").click();
  const form = page.getByRole("dialog");
  await form.getByPlaceholder("留空则使用文件夹名称").fill("Project B");
  await form.getByRole("checkbox").uncheck();
  await form.getByPlaceholder("输入或选择本地文件夹路径").fill(secondRoot);
  await button(form, "添加到侧边栏").click();
  await sidebar.getByText("Project B", { exact: true }).waitFor();
  await rename("Conversation B");
  await tab("文件").click();
  await tree.getByTitle("sample.txt", { exact: true }).click();
  await expectContent("B sample");
  assert.equal(await tab("sample.txt").count(), 2);

  await tab("预览").click();
  await search.fill("shared");
  await titled("nested/shared.txt").waitFor();
  // Submit a new search before its debounce timer expires, with stale results on screen.
  await search.fill("child.md");
  await search.press("Enter");
  await expectContent("B child");
  assert.equal(await tab("child.md").count(), 2);
  await tab("预览").click();
  await search.fill("shared");
  await titled("nested/shared.txt").waitFor();
  await select("Conversation A");
  assert.equal(await search.inputValue(), "");
  assert.equal(await titled("nested/shared.txt").count(), 0);
  console.log("PASS immediate Enter waits for the new query and project switches clear old results");

  await search.fill("nested/parent.md");
  await search.press("Enter");
  const link = preview.getByText("Open sibling", { exact: true });
  await link.waitFor();
  await select("Conversation B");
  await link.click();
  await expectContent("A nested");
  console.log("PASS Markdown links resolve against their source file after changing projects");

  await titled("执行权限与审批策略").click();
  await page.getByRole("button", { name: /手动审批/ }).last().click();
  await eventually(
    () => page.evaluate(async () => (await window.zeroDesktop.agent.getConfig()).fullAccess === false),
    "Manual approval did not take effect"
  );
  await tab("预览").click();
  await search.fill(join(workspace, "sample.txt"));
  await search.press("Enter");
  await preview.getByText("文件在项目范围外", { exact: true }).waitFor();
  await select("Conversation A");
  await tab("sample.txt").first().click();
  await expectContent("A sample");
  const beforeAlias = await tab("sample.txt").count();
  await tab("预览").click();
  await search.fill(pathToFileURL(join(workspace, "sample.txt")).href);
  await search.press("Enter");
  await expectContent("A sample");
  assert.equal(await tab("sample.txt").count(), beforeAlias, "file URL duplicated the local project tab");
  await tab("sample.txt").nth(1).click();
  await expectContent("B sample");
  console.log("PASS a denied absolute path cannot overwrite either project's independent preview");
});
