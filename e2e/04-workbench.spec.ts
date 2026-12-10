import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fixture, snapshot, toast } from "./helpers";

test.describe.configure({ mode: "serial" });

const app = async (page: Page) => {
  await page.goto("/");
  await page.getByRole("tablist", { name: "Spaces" }).getByRole("tab", { name: "App" }).click();
};
const open = async (page: Page, title: string) => {
  await app(page);
  // Closed sessions sit under the release like the others.
  await page.locator(`.sidebar [data-session="${title}"]`).click();
  await expect(page.locator(".crumb.cur")).toHaveText(title);
};
const panel = (page: Page) => page.getByRole("complementary", { name: "Side panel" });
const sideTabs = (page: Page) => page.getByRole("tablist", { name: "Side panel tabs" });
const term = (page: Page) => page.locator(".side-pane:not([hidden]) .term-host .xterm-rows");
const addTab = async (page: Page, name: string) => {
  await panel(page).getByRole("button", { name: "Add a tab" }).click();
  await panel(page).getByRole("menuitem", { name: new RegExp(`^${name}`) }).click();
};

test("side panel: tabs are added from +, closed, and kept across a reload", async ({ page }) => {
  await open(page, "Quick fix on main");
  // A session starts with its changes.
  await expect(sideTabs(page).getByRole("tab")).toHaveCount(1);
  await expect(sideTabs(page).getByRole("tab", { name: "Changes" })).toHaveAttribute("aria-selected", "true");
  await addTab(page, "Files");
  await expect(panel(page).getByRole("tabpanel", { name: "Files" })).toContainText("src");
  // Files and Changes have one tab each: asking again shows it.
  await addTab(page, "Changes");
  await addTab(page, "Files");
  await expect(sideTabs(page).getByRole("tab")).toHaveCount(2);
  // Shortcuts open tabs too.
  await page.keyboard.press("Meta+Shift+B");
  await expect(sideTabs(page).getByRole("tab", { name: "New tab" })).toHaveAttribute("aria-selected", "true");
  await page.reload();
  await expect(sideTabs(page).getByRole("tab")).toHaveCount(3);
  await panel(page).getByRole("button", { name: "Close New tab" }).click();
  await panel(page).getByRole("button", { name: "Close Files" }).click();
  await panel(page).getByRole("button", { name: "Close Changes" }).click();
  // No tab left: the panel offers them all.
  await expect(panel(page).locator(".side-choose")).toContainText("Terminal");
  await panel(page).locator(".side-choose").getByRole("button", { name: /Changes/ }).click();
  await expect(sideTabs(page).getByRole("tab")).toHaveCount(1);
});

test("terminal: open a shell in the session's checkout and type in it", async ({ page }) => {
  await open(page, "Quick fix on main");
  const p = panel(page);
  await addTab(page, "Terminal");
  await p.getByRole("button", { name: "Open a shell here" }).click();
  // The shell lands in the tab it was asked from.
  await expect(sideTabs(page).getByRole("tab")).toHaveCount(2);
  await expect(sideTabs(page).getByRole("tab", { name: /Shell/ })).toHaveAttribute("aria-selected", "true");
  await expect(p.locator(".side-pane:not([hidden]) .term-cmd")).toHaveText("shell");
  await p.locator(".side-pane:not([hidden]) .term-host").click();
  await page.keyboard.type("echo buli-$((6*7)) && basename $(pwd)\n", { delay: 5 });
  await expect(term(page)).toContainText("buli-42");
  await expect(term(page)).toContainText("repo");
  // Reloading re-attaches to the same terminal and replays its output.
  await page.reload();
  await expect(term(page)).toContainText("buli-42");
  await p.locator(".side-pane:not([hidden]) .term-bar").getByRole("button", { name: "Stop" }).click();
  await expect(p.locator(".side-pane:not([hidden]) .term-bar")).toContainText("exited");
  expect((await snapshot()).envs).toHaveLength(0);
});

test("run: the console opens in a tab, the page in the in-app browser; a conflict from another session", async ({ page }) => {
  await open(page, "Link todos to email");
  const p = panel(page);
  await addTab(page, "Terminal");
  await expect(p.getByRole("combobox", { name: "Run target" })).toContainText("Dev server");
  await expect(p.locator(".run-cmd")).toContainText("node dev.js");
  await expect(p).toContainText("Nothing else is running.");
  await p.getByRole("button", { name: /^Run/ }).click();
  // The web app's page opens in the browser once its server answers.
  const browserTab = sideTabs(page).getByRole("tab", { name: "localhost:4391" });
  await expect(browserTab).toHaveAttribute("aria-selected", "true");
  await expect(p.getByRole("textbox", { name: "Address" })).toHaveValue("http://localhost:4391");
  await expect(page.frameLocator(".br-frame").getByRole("heading")).toHaveText("Fixture app", { timeout: 15_000 });
  // Its console is the Terminal tab it was started from.
  await sideTabs(page).getByRole("tab", { name: /Dev server/ }).click();
  await expect(term(page)).toContainText("dev server ready on port 4391");
  await expect(term(page)).toContainText("tick");

  // Another session wants the same port.
  await page.locator('.sidebar [data-session="Quick fix on main"]').click();
  await expect(page.locator(".crumb.cur")).toHaveText("Quick fix on main");
  await addTab(page, "Terminal");
  const conflict = p.getByRole("alert");
  await expect(conflict).toContainText("is used by Link todos to email");
  await expect(p.getByRole("button", { name: /^Run ⌘R/ })).toBeDisabled();
  await expect(p.locator(".run-env")).toContainText("Link todos to email");
  // The empty browser offers what runs.
  await addTab(page, "Browser");
  await expect(p.getByLabel("Running servers")).toContainText(":4391");
  await sideTabs(page).getByRole("tab", { name: "Terminal" }).click();

  await conflict.getByRole("button", { name: "Run in parallel on a free port" }).click();
  await expect(sideTabs(page).getByRole("tab", { name: /^localhost:(?!4391)\d+/ })).toHaveAttribute("aria-selected", "true");
  await sideTabs(page).getByRole("tab", { name: /Dev server · port/ }).click();
  await expect(term(page)).toContainText(/dev server ready on port (?!4391)\d+/);
  expect((await snapshot()).envs).toHaveLength(2);

  // Stop mine, then take over the port from the other session from a new Terminal tab.
  await p.locator(".side-pane:not([hidden]) .term-bar").getByRole("button", { name: "Stop" }).click();
  await expect(p.locator(".side-pane:not([hidden]) .term-bar")).toContainText("exited");
  await addTab(page, "Terminal");
  await p.getByRole("alert").getByRole("button", { name: "Stop it and run here" }).click();
  await sideTabs(page).getByRole("tab", { name: "Dev server", exact: true }).click();
  await expect(term(page)).toContainText("dev server ready on port 4391");
  const envs = (await snapshot()).envs;
  expect(envs).toHaveLength(1);
  expect(envs[0].sessionTitle).toBe("Quick fix on main");

  // The other session can stop it from its list.
  await page.locator('.sidebar [data-session="Link todos to email"]').click();
  await expect(page.locator(".crumb.cur")).toHaveText("Link todos to email");
  await addTab(page, "Terminal");
  await p.locator(".side-pane:not([hidden]) .run-env").getByRole("button", { name: "Stop" }).click();
  await expect(p.locator(".side-pane:not([hidden])")).toContainText("Nothing else is running.");
  expect((await snapshot()).envs).toHaveLength(0);
});

test("IDE: browse the tree, open files in tabs, go to file, close", async ({ page }) => {
  await app(page);
  await page.locator(".sidebar").getByRole("button", { name: /^IDE/ }).click();
  const ide = page.getByRole("region", { name: "IDE" });
  await expect(ide.locator(".ide-repo")).toHaveText("repo");
  await expect(ide).toContainText("No file open");
  // Folders first; ignored and internal folders are not listed.
  await expect(ide.locator('.tr-row[data-path="src"]')).toBeVisible();
  await expect(ide.locator('.tr-row[data-path=".worktrees"]')).toHaveCount(0);
  await expect(ide.locator('.tr-row[data-path=".git"]')).toHaveCount(0);

  await ide.locator('.tr-row[data-path="src"]').click();
  // A single click opens the file in the preview tab (italic); the next one replaces it.
  await ide.locator('.tr-row[data-path="src/todo.ts"]').click();
  await expect(ide.getByRole("tab", { name: /todo\.ts/ })).toHaveAttribute("aria-selected", "true");
  await expect(ide.getByRole("tab", { name: /todo\.ts/ })).toHaveClass(/preview/);
  await expect(ide.locator(".ide-editor")).toContainText("export interface Todo");
  await ide.locator('.tr-row[data-path="src/mail.ts"]').click();
  await expect(ide.getByRole("tab")).toHaveCount(1);
  await expect(ide.getByRole("tab", { name: /mail\.ts/ })).toHaveClass(/preview/);
  // A double click keeps it open.
  await ide.locator('.tr-row[data-path="src/todo.ts"]').dblclick();
  await expect(ide.getByRole("tab")).toHaveCount(1);
  await expect(ide.getByRole("tab", { name: /todo\.ts/ })).not.toHaveClass(/preview/);

  await ide.getByRole("textbox", { name: "Go to file" }).fill("mail");
  await expect(ide.locator(".tr-row")).toHaveCount(1);
  await ide.locator('.tr-row[data-path="src/mail.ts"]').click();
  await expect(ide.locator(".ide-editor")).toContainText("export const subject");
  await ide.getByRole("textbox", { name: "Go to file" }).fill("zzz-nothing");
  await expect(ide).toContainText("No file matches");
  await ide.getByRole("textbox", { name: "Go to file" }).fill("");

  await expect(ide.getByRole("tab")).toHaveCount(2);

  // Right-click on a tab: close to the right, then reopen.
  await ide.getByRole("tab", { name: /todo\.ts/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close to the Right" }).click();
  await expect(ide.getByRole("tab")).toHaveCount(1);
  await ide.locator('.tr-row[data-path="src/mail.ts"]').click();
  await expect(ide.getByRole("tab")).toHaveCount(2);

  // ⇧⌘K: names and contents; ↵ opens the file at the line.
  await page.keyboard.press("ControlOrMeta+Shift+k");
  const find = page.getByRole("dialog", { name: "Search in files" });
  await find.getByRole("textbox", { name: "Search in files" }).fill("const subject");
  await expect(find.locator(".fs-row").first()).toContainText("mail.ts 1");
  await expect(find).toContainText("src/mail.ts:1");
  await page.keyboard.press("Enter");
  await expect(find).toHaveCount(0);
  await expect(ide.getByRole("tab", { name: /mail\.ts/ })).toHaveAttribute("aria-selected", "true");
  await ide.getByRole("tab", { name: /todo\.ts/ }).click();
  await expect(ide.locator(".ide-editor")).toContainText("export interface Todo");
  await ide.getByRole("button", { name: "Close todo.ts" }).click();
  await expect(ide.getByRole("tab")).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+w");
  await expect(ide).toContainText("No file open");

  await ide.getByRole("button", { name: "Close IDE" }).click();
  await expect(ide).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+e");
  await expect(ide).toBeVisible();
  await page.keyboard.press("ControlOrMeta+e");
  await expect(ide).toHaveCount(0);
});

test("IDE: switch between the main checkout, a worktree and a branch; file context menu", async ({ page }) => {
  await app(page);
  await page.keyboard.press("ControlOrMeta+e");
  const ide = page.getByRole("region", { name: "IDE" });
  const picker = ide.getByRole("button", { name: "Choose checkout" });
  await expect(picker).toContainText("main");
  await picker.click();
  const menu = ide.locator(".co-menu");
  await expect(menu).toContainText("Main checkout");
  await expect(menu).toContainText("Worktrees");
  await expect(menu).toContainText("Branches");
  await expect(menu.getByRole("menuitemradio", { name: /^main/ })).toHaveAttribute("aria-checked", "true");

  await menu.getByRole("menuitemradio", { name: /feat\/todo-email-link/ }).click();
  await expect(picker).toContainText("feat/todo-email-link");
  // What the branch changed is marked in the tree.
  await ide.locator('.tr-row[data-path="src"]').click();
  const link = ide.locator('.tr-row[data-path="src/link.ts"]');
  await expect(link.locator(".tr-badge")).toHaveText("A");
  await link.click();
  await expect(ide.locator(".ide-editor")).toContainText("New file");
  await expect(ide.locator(".ide-editor")).toContainText("thread://");
  await ide.locator(".ide-editor").getByRole("button", { name: "Open in Finder" }).click();
  await expect(toast(page)).toHaveText("Shown in Finder");

  await link.click({ button: "right" });
  const ctx = page.locator(".ctx-menu");
  await ctx.getByRole("menuitem", { name: "Open in Finder" }).click();
  await expect(toast(page)).toHaveText("Shown link.ts in Finder");
  await link.click({ button: "right" });
  await ctx.getByRole("menuitem", { name: "Open in default editor" }).click();
  await expect(toast(page)).toHaveText("Opened link.ts");
  await link.click({ button: "right" });
  await ctx.getByRole("menuitem", { name: "Copy relative path" }).click();
  await expect(toast(page)).toHaveText("Relative path copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("src/link.ts");
  await link.click({ button: "right" });
  await ctx.getByRole("menuitem", { name: "Copy path", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/\.worktrees\/.+\/src\/link\.ts$/);
  // Folders get the menu too, without "open in editor".
  await ide.locator('.tr-row[data-path="src"]').click({ button: "right" });
  await expect(ctx.getByRole("menuitem", { name: "Open in default editor" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(ctx).toHaveCount(0);

  // A branch without a worktree is read straight from git.
  await picker.click();
  await menu.getByRole("menuitemradio", { name: /release\/1\.0/ }).click();
  await expect(picker).toContainText("read-only");
  await ide.locator('.tr-row[data-path="README.md"]').click();
  await expect(ide.locator(".ide-editor")).toContainText("A tiny repository");
  await ide.locator('.tr-row[data-path="README.md"]').click({ button: "right" });
  await ctx.getByRole("menuitem", { name: "Open in Finder" }).click();
  await expect(toast(page)).toContainText("no folder on disk");
});

test("IDE: edit with VS Code keys, save, conflicts, unsaved prompts; switch the main checkout's branch with warnings", async ({ page }) => {
  const { repo } = await fixture();
  const todoPath = path.join(repo, "src/todo.ts");
  const mailPath = path.join(repo, "src/mail.ts");
  const todo = fs.readFileSync(todoPath, "utf8");
  const mail = fs.readFileSync(mailPath, "utf8");
  await app(page);
  await page.keyboard.press("ControlOrMeta+e");
  const ide = page.getByRole("region", { name: "IDE" });
  const editor = ide.locator(".cm-content");
  const lines = ide.locator(".cm-line");
  await ide.locator('.tr-row[data-path="src"]').click();
  await ide.locator('.tr-row[data-path="src/todo.ts"]').dblclick();
  await expect(lines.nth(1)).toHaveText("  id: string;");

  // ⌥↓ moves a line, ⌘Z undoes, ⇧⌘K deletes a line (and does not open Search in files).
  await lines.nth(1).click();
  await page.keyboard.press("Alt+ArrowDown");
  await expect(lines.nth(2)).toHaveText("  id: string;");
  await expect(ide.getByRole("tab", { name: /todo\.ts/ })).toHaveClass(/dirty/);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(lines.nth(1)).toHaveText("  id: string;");
  await expect(ide.getByRole("tab", { name: /todo\.ts/ })).not.toHaveClass(/dirty/);
  await page.keyboard.press("ControlOrMeta+Shift+k");
  await expect(page.getByRole("dialog", { name: "Search in files" })).toHaveCount(0);
  await expect(lines.nth(1)).toHaveText("  title: string;");
  // Closing it asks; "Don't save" drops the edit and leaves the file alone.
  await page.keyboard.press("ControlOrMeta+w");
  const askDlg = page.getByRole("alertdialog", { name: "Unsaved changes" });
  await expect(askDlg).toContainText("Save changes to todo.ts?");
  await askDlg.getByRole("button", { name: "Don't save" }).click();
  await expect(ide.getByRole("tab")).toHaveCount(0);
  expect(fs.readFileSync(todoPath, "utf8")).toBe(todo);

  // Type and ⌘S: written to disk.
  await ide.locator('.tr-row[data-path="src/mail.ts"]').dblclick();
  await expect(lines.first()).toContainText("export const subject");
  await lines.first().click();
  await page.keyboard.press("ControlOrMeta+ArrowDown");
  await page.keyboard.type("// edited\n");
  await expect(ide.getByRole("tab", { name: /mail\.ts/ })).toHaveClass(/dirty/);
  await page.keyboard.press("ControlOrMeta+s");
  await expect(ide.getByRole("tab", { name: /mail\.ts/ })).not.toHaveClass(/dirty/);
  expect(fs.readFileSync(mailPath, "utf8")).toContain("// edited");

  // Changed on disk behind an unsaved edit: saving does not overwrite it without asking.
  await editor.click();
  await page.keyboard.type("// mine\n");
  fs.writeFileSync(mailPath, "// theirs\n");
  await page.keyboard.press("ControlOrMeta+s");
  const conflict = ide.getByRole("alert");
  await expect(conflict).toContainText("changed on disk");
  expect(fs.readFileSync(mailPath, "utf8")).toBe("// theirs\n");
  await conflict.getByRole("button", { name: "Overwrite with mine" }).click();
  await expect(conflict).toHaveCount(0);
  expect(fs.readFileSync(mailPath, "utf8")).toContain("// mine");

  // Edits survive switching to another checkout and back.
  await editor.click();
  await page.keyboard.type("// pending\n");
  const picker = ide.getByRole("button", { name: "Choose checkout" });
  await picker.click();
  await ide.locator(".co-menu").getByRole("menuitemradio", { name: /release\/1\.0/ }).click();
  await expect(picker).toContainText("read-only");
  await picker.click();
  await expect(ide.locator(".co-menu").getByRole("menuitemradio", { name: /^main/ })).toContainText("1");
  await ide.locator(".co-menu").getByRole("menuitemradio", { name: /^main/ }).click();
  await expect(ide.getByRole("tab", { name: /mail\.ts/ })).toHaveClass(/dirty/);
  await expect(editor).toContainText("// pending");

  // A branch read from git is read-only; checking it out warns about what it disturbs.
  await picker.click();
  const row = ide.locator(".co-row", { hasText: "release/1.0" });
  await row.hover();
  await row.getByRole("button", { name: "Check out release/1.0" }).click();
  const sw = page.getByRole("alertdialog", { name: "Switch branch" });
  await expect(sw).toContainText("1 file has unsaved edits");
  await expect(sw).toContainText("uncommitted file");
  await expect(sw).toContainText("Quick fix on main");
  await sw.getByRole("button", { name: "Save and switch" }).click();
  await expect(toast(page)).toHaveText("Main checkout switched to release/1.0");
  await expect(picker).toContainText("release/1.0");
  await expect(picker).not.toContainText("read-only");
  expect(fs.readFileSync(mailPath, "utf8")).toContain("// pending");

  // Back to main, the fixture as it was.
  fs.writeFileSync(mailPath, mail);
  await picker.click();
  await ide.locator(".co-row", { hasText: /^main/ }).hover();
  await ide.locator(".co-menu").getByRole("button", { name: "Check out main" }).click();
  // Still a session on the current branch: still a warning, without unsaved edits this time.
  await expect(sw).toContainText("Quick fix on main");
  await expect(sw.getByRole("button", { name: "Save and switch" })).toHaveCount(0);
  await sw.getByRole("button", { name: "Switch anyway" }).click();
  await expect(toast(page)).toHaveText("Main checkout switched to main");
  await expect(editor).toContainText("export const subject");
  await expect(ide.getByRole("tab", { name: /mail\.ts/ })).not.toHaveClass(/dirty/);
});

test("the target button on a changed file opens the IDE on that file, in the session's worktree", async ({ page }) => {
  await open(page, "Link todos to email");
  const row = panel(page).locator('.frow[data-path="src/link.ts"]');
  await row.hover();
  await row.getByRole("button", { name: "Open link.ts in IDE" }).click();
  const ide = page.getByRole("region", { name: "IDE" });
  await expect(ide.getByRole("button", { name: "Choose checkout" })).toContainText("feat/todo-email-link");
  await expect(ide.getByRole("tab", { name: /link\.ts/ })).toHaveAttribute("aria-selected", "true");
  await expect(ide.locator('.tr-row[data-path="src/link.ts"]')).toHaveClass(/on/);
  await expect(ide.locator(".ide-editor")).toContainText("thread://");
  // Closing the IDE returns to the session.
  await ide.getByRole("button", { name: "Close IDE" }).click();
  await expect(page.locator(".crumb.cur")).toHaveText("Link todos to email");

  // From the diff view as well, and from the "Browse the code" card.
  await row.click();
  await panel(page).getByRole("button", { name: "Open in IDE" }).click();
  await expect(ide.getByRole("tab", { name: /link\.ts/ })).toBeVisible();
});
