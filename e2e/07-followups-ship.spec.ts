import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { composer, idle, send, snapshot, toast, sessionBranch } from "./helpers";

// Runs last: it merges and cleans up the Development session the earlier specs built.
test.describe.configure({ mode: "serial" });

const TITLE = "Link todos to email";
const app = async (page: Page) => {
  await page.goto("/");
  await page.getByRole("tablist", { name: "Spaces" }).getByRole("tab", { name: "App" }).click();
};
const open = async (page: Page) => {
  await app(page);
  await page.locator(`.sidebar [data-session="${TITLE}"]`).click();
  await expect(page.locator(".crumb.cur")).toHaveText(TITLE);
};
const session = async (title = TITLE) => (await snapshot()).sessions.find((s: any) => s.title === title);
const phase = (page: Page, id: string) => page.locator(`.phasebar [data-phase="${id}"]`);
const plus = (page: Page) => page.getByRole("button", { name: "New follow-up" });
const ship = (page: Page) => page.getByRole("region", { name: "Ship this branch" });
const row = (page: Page, step: string) => ship(page).locator(`[data-step="${step}"]`);
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

test("a session can be created without a title; Claude names it and the branch follows", async ({ page }) => {
  await app(page);
  await page.keyboard.press("ControlOrMeta+n");
  const dlg = page.getByRole("dialog", { name: "New session" });
  await expect(dlg).toContainText("Optional — Claude names the session after your first message.");
  await expect(dlg.getByRole("textbox", { name: "Branch" })).toHaveAttribute("placeholder", "Named after your first message");
  await expect(dlg.locator(".dlg-hint")).toContainText(".worktrees/session-…");
  await dlg.getByRole("button", { name: /^Create session/ }).click();
  await expect(dlg).toHaveCount(0);

  await expect(page.locator(".crumb.cur")).toHaveText("New session");
  await expect(page.locator(".crumb.cur")).toHaveClass(/provisional/);
  await expect(await sessionBranch(page)).toContainText(/\/session-[a-z0-9]{6}/);
  // Follow-ups only open once the session reaches Summary.
  await expect(plus(page)).toBeDisabled();
  await expect(plus(page)).toHaveAttribute("title", "Available once the session reaches Summary");

  await send(page, "[[title:Archive old todos]] Old todos should be archived");
  await expect(page.locator(".crumb.cur")).toHaveText("Archive old todos");
  await expect(await sessionBranch(page)).toContainText(/\/archive-old-todos(?![\w-])/);
  await idle(page);
  const s = await session("Archive old todos");
  expect(s.provisional).toBe(0);
  expect(git(s.worktreePath, "branch", "--show-current").trim()).toMatch(/\/archive-old-todos$/);
  expect(path.basename(s.worktreePath)).toMatch(/^session-/);
  await expect(page.locator(".m-system", { hasText: "Branch renamed to" })).toBeVisible();
});

test("Summary shows what is left to ship: uncommitted files first", async ({ page }) => {
  await open(page);
  await phase(page, "summary").click();
  await expect(ship(page)).toContainText("No remote");
  await expect(row(page, "commit")).toContainText(/\d+ uncommitted files?/);
  await expect(row(page, "commit").getByRole("button", { name: "Commit…" })).toHaveClass(/primary/);
  await expect(row(page, "mergeLocal").getByRole("button", { name: "Merge locally" })).toBeDisabled();
  await expect(row(page, "cleanup")).toContainText("Branch not merged yet");
});

test("the + after Summary opens a follow-up on the same branch, with its own conversation", async ({ page }) => {
  await open(page);
  await expect(plus(page)).toBeEnabled();
  await plus(page).click();
  const tab = page.locator(".phasebar .followup");
  await expect(tab).toHaveCount(1);
  await expect(tab).toHaveText("Follow-up 1");
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".phase-intro")).toContainText("Follow-up");
  await expect(page.locator(".phase-intro")).toContainText("feat/todo-email-link");
  await expect(composer(page)).toHaveAttribute("placeholder", "Ask for a fix or a change on this branch");

  await send(page, "[[title:Escape thread ids]] encode the id in the link");
  await expect(tab).toHaveText("Escape thread ids");
  await idle(page);
  await expect(page.locator(".m-user")).toHaveCount(1);
  await expect(page.locator(".m-text").last()).toContainText("What was done:");

  // The phase tabs do not show the follow-up's messages, and the other way round.
  await phase(page, "summary").click();
  await expect(page.locator(".m-user", { hasText: "encode the id in the link" })).toHaveCount(0);
  await expect(ship(page)).toBeVisible();
  await tab.click();
  await expect(page.locator(".m-user", { hasText: "encode the id in the link" })).toHaveCount(1);
  await expect(ship(page)).toHaveCount(0);

  // Renamed by double-click.
  await tab.dblclick();
  await page.getByRole("textbox", { name: "Follow-up title" }).fill("Thread id encoding");
  await page.getByRole("textbox", { name: "Follow-up title" }).press("Enter");
  await expect(tab).toHaveText("Thread id encoding");
});

test("ship from Summary: commit, merge locally, then clean up", async ({ page }) => {
  // A clean main checkout is needed to merge; earlier specs wrote perm.txt there.
  fs.rmSync(path.join((await session()).repoPath, "perm.txt"), { force: true });
  await open(page);
  await phase(page, "summary").click();
  await row(page, "commit").getByRole("button", { name: "Commit…" }).click();
  const msg = page.getByRole("textbox", { name: "Commit message" });
  await expect(msg).toHaveValue(new RegExp(`^${TITLE}\\n\\nTodos created from email`));
  await row(page, "commit").getByRole("button", { name: /^Commit \d+ files?$/ }).click();
  await expect(toast(page)).toHaveText("Committed");
  await expect(row(page, "commit")).toContainText("Nothing to commit");

  const s = await session();
  expect(git(s.worktreePath, "status", "--porcelain").trim()).toBe("");
  const merge = row(page, "mergeLocal").getByRole("button", { name: "Merge locally" });
  await expect(merge).toHaveClass(/primary/);
  await merge.click();
  await row(page, "mergeLocal").getByRole("button", { name: "Confirm merge locally" }).click();
  await expect(toast(page)).toHaveText("Merged locally");
  expect(git(s.repoPath, "log", "-1", "--format=%s").trim()).toBe(TITLE);
  expect(fs.existsSync(path.join(s.repoPath, "src/link.ts"))).toBe(true);

  const cleanup = row(page, "cleanup").getByRole("button", { name: "Clean up" });
  await expect(cleanup).toHaveClass(/primary/);
  await cleanup.click();
  await row(page, "cleanup").getByRole("button", { name: "Confirm clean up" }).click();
  await expect(toast(page)).toHaveText("Worktree removed");
  await expect(ship(page)).toContainText("Worktree removed — this session is read-only.");
  expect(fs.existsSync(s.worktreePath)).toBe(false);
  expect(git(s.repoPath, "branch", "--list", "feat/todo-email-link").trim()).toBe("");
  await expect(plus(page)).toBeDisabled();
  await expect(composer(page)).toHaveAttribute("placeholder", "Worktree removed — this session is read-only.");
  // The follow-up stays readable.
  await page.locator(".phasebar .followup").click();
  await expect(page.locator(".m-user", { hasText: "encode the id in the link" })).toHaveCount(1);
});
