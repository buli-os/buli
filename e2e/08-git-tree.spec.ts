import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fixture, openAt, rpc, seedProject, toast } from "./helpers";

test.describe.configure({ mode: "serial" });

let projectId = "";
let sessionId = "";

test.beforeAll(async () => {
  const p = await seedProject("Git demo", [{ name: "Repo", kind: "dev" }]);
  projectId = p.projectId;
  const r = await rpc<{ id: string }>("session.create", { sectionId: p.sections[0].id, title: "Email worktree", workspace: "worktree", branch: "e2e/email", base: "main" });
  sessionId = r.id;
});

test("Git Tree: open from the sidebar, browse the graph and a commit", async ({ page }) => {
  await openAt(page, { projectId, mode: "home" });
  const nav = page.locator(".sidebar").getByRole("button", { name: /Git Tree/ });
  await expect(nav).toBeVisible();
  await nav.click();
  const gt = page.getByRole("region", { name: "Git Tree" });
  await expect(gt.getByRole("option").filter({ hasText: "Initial commit" })).toBeVisible();
  // The session's worktree and its branch are listed.
  await expect(gt.locator(".gt-refs")).toContainText("e2e/email");

  await gt.getByRole("option").filter({ hasText: "Initial commit" }).click();
  await gt.getByRole("button", { name: /^Changes/ }).click();
  await expect(gt.locator(".gt-detail .gt-file").filter({ hasText: "README.md" })).toBeVisible();
  await gt.locator(".gt-detail .gt-file").filter({ hasText: "README.md" }).click();
  await expect(gt.locator(".gt-detail .dl.a").first()).toContainText("# Fixture");
  await gt.getByRole("button", { name: "File Tree" }).click();
  await gt.locator(".gt-detail .tr-row").filter({ hasText: "buli.yaml" }).click();
  await expect(gt.locator(".gt-detail .code")).toContainText("Dev server");

  // ⌘G closes and reopens it.
  await page.keyboard.press("ControlOrMeta+g");
  await expect(gt).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+g");
  await expect(page.getByRole("region", { name: "Git Tree" })).toBeVisible();
});

test("Git Tree: stage a file, generate a message, commit", async ({ page }) => {
  const { repo } = await fixture();
  await openAt(page, { projectId, mode: "git" });
  const gt = page.getByRole("region", { name: "Git Tree" });
  await expect(gt.getByRole("option").first()).toBeVisible();

  // A change made outside Buli shows up live.
  fs.writeFileSync(path.join(repo, "src/git-tree-note.ts"), "export const note = 'from the e2e suite';\n");
  await gt.getByRole("button", { name: /Local Changes/ }).click();
  const row = gt.locator(".gt-file").filter({ hasText: "src/git-tree-note.ts" });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.hover();
  await row.getByRole("button", { name: "Stage" }).click();
  await expect(gt.locator(".gt-files-list.grow .gt-file").filter({ hasText: "src/git-tree-note.ts" })).toBeVisible();

  await gt.getByRole("button", { name: "Generate" }).click();
  const box = gt.getByRole("textbox", { name: "Commit message" });
  await expect(box).toHaveValue("feat(git): update staged files");
  await expect(gt.getByRole("button", { name: "Undo" })).toBeVisible();
  await gt.getByRole("button", { name: /^Commit \d+ file/ }).click();
  await expect(toast(page)).toHaveText("Committed");
  await gt.getByRole("button", { name: "All Commits" }).click();
  await expect(gt.getByRole("option").first()).toContainText("feat(git): update staged files");
});

test("Git Tree: right-click a worktree to delete it or open its session", async ({ page }) => {
  await openAt(page, { projectId, mode: "git" });
  const gt = page.getByRole("region", { name: "Git Tree" });
  const wt = gt.locator(".gt-refs .gt-ref").filter({ hasText: "e2e/email" }).first();
  await wt.click({ button: "right" });
  const menu = page.getByRole("menu");
  // Deleting shows what goes with it, the session included; cancelled here.
  await menu.getByRole("menuitem", { name: /Delete worktree/ }).click();
  const dlg = page.getByRole("alertdialog");
  await expect(dlg.getByRole("checkbox", { name: /Delete branch/ })).not.toBeChecked();
  await expect(dlg.getByRole("list", { name: "What this deletes" })).toContainText("it is closed and becomes read-only");
  await expect(dlg.getByRole("list", { name: "What this deletes" })).toContainText("The branch e2e/email is kept");
  await dlg.getByRole("checkbox", { name: /Delete branch/ }).check();
  await expect(dlg.getByRole("checkbox", { name: /worktree/ })).toBeDisabled();
  await dlg.getByRole("button", { name: "Cancel" }).click();
  await expect(dlg).toBeHidden();

  await wt.click({ button: "right" });
  await menu.getByRole("menuitem", { name: /Open session/ }).click();
  await expect(page.locator(".crumb.cur")).toHaveText("Email worktree");
  expect((await rpc("snapshot")).sessions.some((s: { id: string }) => s.id === sessionId)).toBe(true);
});
