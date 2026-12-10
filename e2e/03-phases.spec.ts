import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { composer, idle, send, snapshot, toast, sessionBranch } from "./helpers";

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
const session = async () => (await snapshot()).sessions.find((s: any) => s.title === TITLE);
const phase = (page: Page, id: string) => page.locator(`.phasebar [data-phase="${id}"]`);
const gateBtn = (page: Page) => page.locator(".gate .btn.primary");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

test("a Development session starts in its own worktree, on Plan", async ({ page }) => {
  await app(page);
  await page.keyboard.press("ControlOrMeta+n");
  const dlg = page.getByRole("dialog", { name: "New session" });
  await expect(dlg.getByText("Where should the agent work?")).toBeVisible();
  await dlg.getByRole("textbox", { name: "Session title" }).fill(TITLE);
  // The branch name follows the title until I edit it; the base is the repo's default branch.
  await expect(dlg.getByRole("textbox", { name: "Branch" })).toHaveValue(/\/link-todos-to-email$/);
  await expect(dlg.getByRole("combobox", { name: "Base branch" })).toHaveValue("main");
  await expect(dlg.getByRole("combobox", { name: "Base branch" }).locator("option")).toContainText(["main", "release/1.0"]);
  await dlg.getByText("Current branch", { exact: true }).click();
  await expect(dlg.getByRole("textbox", { name: "Branch" })).toHaveCount(0);
  await dlg.getByText("New worktree", { exact: true }).click();
  await dlg.getByRole("textbox", { name: "Branch" }).fill("feat/todo-email-link");
  await dlg.getByRole("button", { name: /^Create session/ }).click();

  await expect(page.locator(".crumb.cur")).toHaveText(TITLE);
  await expect(await sessionBranch(page)).toContainText("feat/todo-email-link");
  const s = await session();
  expect(s.workspace).toBe("worktree");
  expect(s.worktreePath).toContain("/.worktrees/");
  expect(fs.existsSync(path.join(s.worktreePath, "README.md"))).toBe(true);
  expect(git(s.worktreePath, "branch", "--show-current").trim()).toBe("feat/todo-email-link");
  // The worktree folder stays out of the repo's status. (The chat specs wrote perm.txt there.)
  fs.rmSync(path.join(s.repoPath, "perm.txt"), { force: true });
  expect(git(s.repoPath, "status", "--porcelain").trim()).toBe("");

  // Five phases; only Plan is open.
  await expect(page.locator(".phasebar [data-phase]")).toHaveCount(5);
  await expect(phase(page, "plan")).toHaveAttribute("data-state", "current");
  await phase(page, "design").click();
  await expect(page.locator(".locked")).toContainText("Approve intent");
  await expect(page.locator(".gate")).toHaveCount(0);
  await phase(page, "plan").click();
  await expect(page.locator(".starter")).toHaveCount(0);
});

test("Plan: Claude drafts intent.md, I ask for changes, then approve", async ({ page }) => {
  await open(page);
  // Nothing to approve before Claude has written anything.
  await expect(page.locator(".gate-text")).toContainText("Nothing to approve yet");
  await expect(page.locator(".gate").getByRole("button")).toHaveCount(0);
  await send(page, "Users lose track of todos created from email.");
  const doc = page.locator("article.artifact");
  await expect(doc).toContainText("Users lose track of todos created from email.");
  await expect(doc).toContainText("Awaiting approval");
  await idle(page);
  await expect(page.locator(".gate-text")).toContainText("Claude says Plan is ready for your approval.");
  await expect(page.locator(".sidebar .rail-btn[aria-label=\"Needs review\"]")).toContainText(/\d/);

  await page.locator(".gate").getByRole("button", { name: "Request changes" }).click();
  await page.getByRole("textbox", { name: "Requested changes" }).fill("Mention shared mailboxes");
  await page.locator(".gate").getByRole("button", { name: "Send to Claude" }).click();
  await expect(page.locator(".m-system", { hasText: "Changes requested on Plan — Mention shared mailboxes" })).toBeVisible();
  await idle(page);

  // The document opens beside the conversation, from its card or from the gate, without leaving Plan.
  const viewer = page.getByLabel("Artifacts", { exact: true });
  await page.locator(".art-ref", { hasText: "intent.md" }).last().click();
  await expect(viewer.locator(".vw-doc")).toContainText("Users lose track of todos created from email.");
  await expect(phase(page, "plan")).toHaveAttribute("data-state", "current");
  await expect(gateBtn(page)).toBeVisible();
  await viewer.getByRole("button", { name: "Close document" }).click();
  await expect(viewer).toHaveCount(0);
  await page.locator(".gate").getByRole("button", { name: "View intent.md" }).click();
  await expect(viewer.locator(".vw-doc")).toBeVisible();
  await viewer.getByRole("button", { name: "Close document" }).click();

  await expect(gateBtn(page)).toHaveText("Approve intent");
  await gateBtn(page).click();
  await expect(phase(page, "plan")).toHaveAttribute("data-state", "done");
  await expect(phase(page, "design")).toHaveAttribute("data-state", "current");

  // The approved intent is committed to the branch, under intent/.
  // The phase bar can turn before the commit lands: wait for it rather than reading it once.
  const s = await session();
  await expect.poll(() => git(s.worktreePath, "ls-files", "intent").trim()).toMatch(/intent\/[^/]+\/intent\.md/);
  await expect.poll(() => git(s.worktreePath, "status", "--porcelain").trim()).toBe("");
});

test("Design: spec and mockups side by side — versions, source, devices, full screen, approvals", async ({ page }) => {
  await open(page);
  await idle(page);
  const viewer = page.locator('.viewer[aria-label="Artifacts"]');
  await expect(viewer).toBeVisible();
  // Design takes the whole width: the changes panel steps aside.
  await expect(page.getByRole("complementary", { name: "Side panel" })).toHaveCount(0);

  const list = viewer.getByRole("navigation", { name: "Artifact list" });
  await expect(list.locator(".vw-item")).toHaveCount(3);
  await expect(list).toContainText("Screens");
  await expect(list).toContainText("States");
  await expect(list).toContainText("Docs");

  await list.locator(".vw-item", { hasText: "Todo card with email link" }).click();
  await expect(viewer.locator(".vw-title")).toHaveText("Todo card with email link");
  await expect(viewer.frameLocator("iframe").locator("header")).toHaveText("Todos");
  await expect(viewer.frameLocator("iframe").locator(".card").first()).toContainText("Reply to Mele about pricing");

  await viewer.getByRole("button", { name: "Source" }).click();
  await expect(viewer.locator(".vw-body")).toContainText("<!doctype html>");
  await viewer.getByRole("button", { name: "Preview" }).click();
  const devices = viewer.locator(".seg").nth(1).locator("button");
  await devices.nth(1).click();
  await expect(devices.nth(1)).toHaveAttribute("aria-pressed", "true");
  await devices.nth(0).click();

  await viewer.getByRole("button", { name: "Full screen" }).click();
  await expect(page.locator(".viewer.full")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".viewer.full")).toHaveCount(0);

  await viewer.getByRole("button", { name: "Toggle artifact list" }).click();
  await expect(list).toHaveCount(0);
  await viewer.getByRole("button", { name: "Toggle artifact list" }).click();

  // Discuss drops a reference into the composer.
  await viewer.getByRole("button", { name: "Discuss" }).click();
  await expect(composer(page)).toHaveValue(/^About .*Todo card with email link/);
  await composer(page).fill("");

  // Per-mockup review.
  await viewer.getByRole("button", { name: "Request changes" }).click();
  await viewer.getByRole("textbox", { name: "Requested changes" }).fill("Make the chip smaller");
  await viewer.getByRole("button", { name: "Send to Claude" }).click();
  await expect(viewer.locator(".vw-status")).toHaveText("Changes requested");
  await idle(page);
  await viewer.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(viewer.locator(".vw-status")).toHaveText("Approved");

  await list.locator(".vw-item", { hasText: "Dead link state" }).click();
  await expect(viewer.frameLocator("iframe").locator(".card")).toContainText("Thread no longer available");

  // The spec is a document in the same viewer.
  await list.locator(".vw-item", { hasText: /spec/i }).click();
  await expect(viewer.locator(".vw-doc")).toContainText("Store threadId on the todo");

  // An artifact reference in the conversation opens it.
  await page.locator(".art-ref", { hasText: "Dead link state" }).click();
  await expect(viewer.locator(".vw-title")).toHaveText("Dead link state");

  await expect(gateBtn(page)).toHaveText("Approve spec");
  await gateBtn(page).click();
  await expect(phase(page, "build")).toHaveAttribute("data-state", "current");
  const s = await session();
  expect(git(s.worktreePath, "ls-files", "intent").trim()).toMatch(/spec\.md/);
});

test("Build: plan.md, the actions Claude ran, and the changed files with their diff", async ({ page }) => {
  await open(page);
  await idle(page);
  await expect(page.locator("article.artifact")).toContainText("Add the link helper");

  const heads = page.locator(".tools-block .tools-head");
  await expect(heads.first()).toHaveAttribute("aria-expanded", "false");
  for (const h of await heads.all()) await h.click();
  // One row per burst of work: steps in words, the raw command one click further.
  const step = page.locator(".tools-block .tool", { hasText: "Ran pnpm test" });
  await expect(step).toBeVisible();
  await expect(page.locator(".tools-block .tool", { hasText: "Wrote link.ts" })).toBeVisible();
  await expect(heads.first()).toContainText(/2 steps\s*\d+s/);
  await step.click();
  await expect(page.locator(".tool-detail")).toHaveText("Bash pnpm test");

  const panel = page.getByRole("complementary", { name: "Side panel" });
  await expect(panel).toBeVisible();
  const row = panel.locator('.frow[data-path="src/link.ts"]');
  await expect(row).toContainText("+1");
  await row.click();
  await expect(panel).toContainText("thread://");
  await panel.getByRole("button", { name: "Back to changed files" }).click();
  await expect(row).toBeVisible();
  await expect(panel).toContainText("No remote · no pull request");
  await expect(panel.getByRole("button", { name: "Create PR" })).toBeDisabled();

  // Toggle the panel from the header.
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await expect(panel).toHaveCount(0);
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await expect(panel).toBeVisible();

  // Earlier phases stay readable.
  await phase(page, "plan").click();
  await expect(page.locator("article.artifact")).toContainText("Approved · committed to intent/");
  await expect(page.locator(".gate")).toHaveCount(0);
  await phase(page, "build").click();

  await expect(gateBtn(page)).toHaveText("Move to review");
  await gateBtn(page).click();
  await expect(phase(page, "review")).toHaveAttribute("data-state", "current");
});

test("Review: e2e runs by itself, findings can be sent back, manual tests gate the approval", async ({ page }) => {
  await open(page);
  await idle(page);
  // Sections start folded, except "Run the app", which launches this session's checkout.
  const run = page.getByRole("region", { name: "Run the app" });
  await expect(run.getByRole("button", { name: "Run", exact: true })).toBeVisible();
  await expect(run).toContainText("This worktree");
  const e2e = page.getByRole("region", { name: "End-to-end tests" });
  await expect(e2e.locator(".rv-e2e")).toHaveCount(0);
  for (const name of ["End-to-end tests", "AI Code review", "Possible regressions", "Performance"]) await unfold(page, name);
  await expect(e2e.locator(".rv-e2e.pass")).toHaveCount(3, { timeout: 20_000 });
  await expect(e2e).toContainText("creates a todo");
  await expect(e2e).toContainText("Triggered automatically when Review started");
  await expect(page.locator(".rv-summary")).toContainText("3/3");

  const findings = page.getByRole("region", { name: "AI Code review" });
  await expect(findings.locator(".rv-finding")).toHaveCount(2);
  await expect(findings).toContainText("Link is built without escaping the thread id");
  await expect(findings).toContainText("Use encodeURIComponent.");
  await expect(page.getByRole("region", { name: "Possible regressions" })).toContainText("Todo creation from email");
  await expect(page.getByRole("region", { name: "Performance" })).toContainText("No measurable impact");

  // Manual code review: opened over the session, one file at a time, like a pull request.
  await unfold(page, "Manual code review");
  const mr = page.getByRole("region", { name: "Manual code review" });
  await expect(mr).toContainText("4 files changed");
  await mr.getByRole("button", { name: "Open code review" }).click();
  const cr = page.getByRole("dialog", { name: "Code review" });
  const files = cr.getByRole("complementary", { name: "Changed files" });
  // A tree by default: folders first, the current file is the first one not viewed.
  await expect(files.locator(".cr-dir")).toHaveCount(2);
  await expect(cr.locator(".cr-file-head")).toContainText("intent.md");
  await expect(cr.locator(".cr-pos")).toHaveText("1 / 4");
  // "Viewed" moves on to the next file; ‹ › and the arrow keys move between files.
  await cr.locator(".cr-file-head").getByRole("checkbox", { name: "Viewed" }).click();
  await expect(cr.locator(".cr-file-head")).toContainText("plan.md");
  await expect(cr).toContainText("1 of 4 viewed");
  await cr.getByRole("button", { name: "Previous file" }).click();
  await expect(cr.locator(".cr-file-head")).toContainText("intent.md");
  await expect(cr.locator(".cr-file-head").getByRole("checkbox", { name: "Viewed" })).toBeChecked();
  await page.keyboard.press("ArrowRight");
  await expect(cr.locator(".cr-file-head")).toContainText("plan.md");
  await page.keyboard.press("ArrowDown");
  await expect(cr.locator(".cr-file-head")).toContainText("spec.md");
  await page.keyboard.press("ArrowUp");
  await expect(cr.locator(".cr-file-head")).toContainText("plan.md");
  // Folders fold; the list shows full paths.
  await files.locator(".cr-dir").first().click();
  await expect(files.locator(".cr-file")).toHaveCount(1);
  await files.getByRole("radio", { name: "List" }).click();
  await expect(files.locator(".cr-file")).toHaveCount(4);
  // Viewed can be ticked from the list without leaving the file shown.
  await files.getByRole("checkbox", { name: "Viewed: src/link.ts" }).click();
  await expect(cr).toContainText("2 of 4 viewed");
  await expect(cr.locator(".cr-file-head")).toContainText("plan.md");
  await files.getByRole("checkbox", { name: "Viewed: src/link.ts" }).click();
  await expect(cr).toContainText("1 of 4 viewed");
  // Space marks the file shown viewed and moves on; on a viewed file it clears it.
  await expect(cr.locator(".cr-file-head")).toContainText("plan.md");
  await page.keyboard.press("Space");
  await expect(cr).toContainText("2 of 4 viewed");
  await expect(cr.locator(".cr-file-head")).toContainText("spec.md");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Space");
  await expect(cr).toContainText("1 of 4 viewed");
  await expect(cr.locator(".cr-file-head")).toContainText("plan.md");
  await files.getByRole("button", { name: /src\/link\.ts/ }).click();
  await expect(cr.locator(".cr-pos")).toHaveText("4 / 4");
  await expect(cr.getByRole("button", { name: "Next file" })).toBeDisabled();

  // The AI review's findings sit on their line, with Fix and Ask AI.
  const notes = cr.getByRole("note");
  await expect(notes).toHaveCount(2);
  await expect(notes.first()).toContainText("Link is built without escaping the thread id");
  await expect(notes.first()).toContainText("Use encodeURIComponent.");
  await expect(files.locator(".cr-file").filter({ hasText: "src/link.ts" }).locator(".rv-mr-f")).toHaveText("2");
  await expect(notes.first().getByRole("button", { name: "Fix" })).toBeVisible();
  await notes.first().getByRole("button", { name: "Ask AI" }).click();
  await expect(cr.locator(".rv-ask.draft")).toContainText("about this finding");
  await cr.locator(".rv-ask.draft").getByRole("button", { name: "Cancel" }).click();
  await expect(cr.locator(".rv-ask.draft")).toHaveCount(0);

  // Selected lines open an isolated "Ask AI" block.
  const diff = cr.getByRole("grid", { name: "Diff of src/link.ts" });
  await expect(diff).toContainText("export const link");
  await diff.locator(".rv-ml.a .g").first().dispatchEvent("mousedown", { button: 0 });
  await page.mouse.up();
  const draft = cr.locator(".rv-ask.draft");
  await expect(draft).toContainText("Line 1");
  // Escape closes the box being written, not the review.
  await page.keyboard.press("Escape");
  await expect(draft).toHaveCount(0);
  await expect(cr).toBeVisible();
  await diff.locator(".rv-ml.a .g").first().dispatchEvent("mousedown", { button: 0 });
  await page.mouse.up();
  await expect(draft).toContainText("Line 1");
  await draft.locator("textarea").fill("Why a custom scheme here?");
  await draft.locator("textarea").press("Enter");
  const ask = cr.locator(".rv-ask:not(.draft)");
  await expect(ask).toHaveCount(1);
  await expect(ask).toContainText("Line 1");
  await expect(ask).toContainText("Echo: Why a custom scheme here?", { timeout: 15_000 });
  // Its own conversation: it only remembers what was said in this block, not the session.
  await expect(ask.locator(".rv-ask-run")).toHaveCount(0);
  await ask.locator("textarea").fill("recall");
  await ask.locator("textarea").press("Enter");
  await expect(ask).toContainText("I remember 1 earlier message(s)", { timeout: 15_000 });
  await expect(files.getByRole("button", { name: /src\/link\.ts/ })).toContainText("1");
  // Left and come back (a reload, another project): the review is open where it was.
  await page.reload();
  await expect(cr.locator(".cr-file-head")).toContainText("link.ts");
  await cr.locator(".cr-pos").click();
  await page.keyboard.press("Escape");
  await expect(cr).toHaveCount(0);
  for (const name of ["End-to-end tests", "AI Code review", "Manual code review"]) await unfold(page, name);
  await expect(mr).toContainText("1 Ask AI block");
  await expect(mr).toContainText("1 viewed");
  await expect(page.locator(".chat-col").getByText("custom scheme")).toHaveCount(0);

  // Section links unfold and scroll to their section.
  await page.getByRole("navigation", { name: "Review sections" }).getByText("Manual tests").click();
  const manual = page.getByRole("region", { name: "Manual tests" });
  await expect(manual).toBeInViewport();
  await expect(manual).toContainText("0 of 2 done");
  await expect(gateBtn(page)).toBeDisabled();
  await expect(page.locator(".gate-text")).toContainText("2 manual tests left before you can approve.");

  // Re-run on request.
  await e2e.getByRole("button", { name: "Re-run" }).click();
  await expect(e2e).toContainText("Re-run on request", { timeout: 20_000 });
  await expect(e2e.locator(".rv-e2e.pass")).toHaveCount(3, { timeout: 20_000 });

  // Automatic runs can be switched off for the space, and back on.
  const auto = e2e.getByRole("checkbox", { name: /Run automatically/ });
  await expect(auto).toBeChecked();
  await auto.click();
  await expect(auto).not.toBeChecked();
  await expect(page.locator(".rv-summary")).toContainText("3/3");
  await auto.click();
  await expect(auto).toBeChecked();

  // A long run can be skipped: the suite is stopped and the review goes on without it.
  const wt = (await session()).worktreePath;
  fs.writeFileSync(path.join(wt, "buli.yaml"), "e2e:\n  command: sleep 30\n");
  await e2e.getByRole("button", { name: "Re-run" }).click();
  await expect(e2e.getByRole("status")).toContainText("Running the suite");
  await e2e.getByRole("button", { name: "Skip" }).click();
  await expect(toast(page)).toHaveText("End-to-end run skipped");
  await expect(e2e).toContainText("You skipped this run.");
  await expect(page.locator(".rv-summary")).toContainText("Skipped");
  git(wt, "checkout", "buli.yaml");
  await e2e.getByRole("button", { name: "Re-run" }).click();
  await expect(e2e.locator(".rv-e2e.pass")).toHaveCount(3, { timeout: 20_000 });

  // "Fix" hands the finding to Claude.
  await findings.locator(".rv-finding").first().getByRole("button", { name: "Fix" }).click();
  await expect(page.locator(".m-user").last()).toContainText("Fix this review finding: Link is built without escaping the thread id (src/link.ts:1)");
  await idle(page);

  const first = manual.getByRole("checkbox", { name: /Open a todo's email link/ });
  const second = manual.getByRole("checkbox", { name: /Link survives a reply/ });
  await first.click();
  await expect(first).toHaveAttribute("aria-checked", "true");
  await expect(page.locator(".gate-text")).toContainText("1 manual test left");
  await first.click();
  await expect(first).toHaveAttribute("aria-checked", "false");
  await first.click();
  await second.click();
  await expect(manual).toContainText("2 of 2 done");

  // Checks are kept across a reload.
  await page.reload();
  await unfold(page, "Manual tests");
  await expect(page.getByRole("checkbox", { name: /Link survives a reply/ })).toHaveAttribute("aria-checked", "true");

  await expect(gateBtn(page)).toHaveText("Approve review");
  await expect(gateBtn(page)).toBeEnabled();
  await gateBtn(page).click();
  await expect(phase(page, "summary")).toHaveAttribute("data-state", "current");
});

test("Summary: a readable account of the work, then the session closes", async ({ page }) => {
  await open(page);
  await idle(page);
  const sum = page.getByRole("article", { name: "Summary" });
  await expect(sum).toContainText("Todos created from email now keep a working link to their thread.");
  await expect(sum).toContainText("No pull request");
  await expect(sum).toContainText("What changed");
  await expect(sum).toContainText("New link helper");
  await expect(sum).toContainText("How to check it");
  await expect(sum).toContainText("Files touched");
  await expect(sum).toContainText("src/link.ts");
  await expect(sum).toContainText("Handle deleted threads.");

  // The review stays available, read-only.
  await phase(page, "review").click();
  await expect(page.getByRole("region", { name: "Run the app" })).toHaveCount(0);
  await unfold(page, "AI Code review");
  await unfold(page, "Manual code review");
  await unfold(page, "Manual tests");
  await expect(page.getByRole("region", { name: "AI Code review" }).locator(".rv-finding")).toHaveCount(2);
  await expect(page.getByRole("region", { name: "AI Code review" }).getByRole("button", { name: "Fix" })).toHaveCount(0);
  // A block opens the review on its file, read-only now.
  await page.getByRole("region", { name: "Manual code review" }).locator(".rv-mr-asks button").first().click();
  const cr = page.getByRole("dialog", { name: "Code review" });
  await expect(cr.locator(".cr-file-head")).toContainText("link.ts");
  await expect(cr.locator(".rv-ask")).toHaveCount(1);
  await expect(cr.locator(".rv-ask textarea")).toHaveCount(0);
  await expect(cr.getByRole("note")).toHaveCount(2);
  await expect(cr.locator(".rv-find button")).toHaveCount(0);
  await cr.getByRole("button", { name: "Close code review" }).click();
  await expect(page.getByRole("checkbox", { name: /Link survives a reply/ })).toBeDisabled();
  // A finding's file opens in the IDE, at its line.
  await page.getByRole("region", { name: "AI Code review" }).getByRole("button", { name: "src/link.ts:1" }).first().click();
  const ide = page.getByRole("region", { name: "IDE" });
  await expect(ide.getByRole("tab", { name: /link\.ts/ })).toHaveAttribute("aria-selected", "true");
  await expect(ide.locator(".cm-line").first()).toBeVisible();
  await page.locator('.sidebar [data-session="Link todos to email"]').click();
  await phase(page, "summary").click();

  // Nothing to approve in Summary: no gate, the closing actions sit under the summary.
  await expect(page.locator(".gate")).toHaveCount(0);
  const wrap = page.getByLabel("Wrap up");
  await expect(wrap.getByRole("region", { name: "Ship this branch" })).toBeVisible();
  await wrap.getByRole("button", { name: "Close session" }).click();
  await expect(toast(page)).toHaveText("Session closed");
  await expect(wrap).toContainText("This session is closed.");
  for (const id of ["plan", "design", "build", "review", "summary"]) await expect(phase(page, id)).toHaveAttribute("data-state", "done");

  const s = await session();
  expect(s.status).toBe("done");
  const tracked = git(s.worktreePath, "ls-files", "intent").trim().split("\n").map((f) => path.basename(f)).sort();
  expect(tracked).toEqual(["intent.md", "plan.md", "spec.md", "summary.md"]);
  expect(git(s.worktreePath, "log", "--oneline").trim().split("\n").length).toBeGreaterThan(1);

  // Sending a message reopens a closed session.
  await expect(composer(page)).toHaveAttribute("placeholder", /closed/);
});

test("a session on the current branch shares the repo checkout and is flagged as such", async ({ page }) => {
  await app(page);
  await page.locator(".sec-head", { hasText: "v0.1.0" }).hover();
  await page.getByRole("button", { name: "New session in 0.1.0" }).click();
  const dlg = page.getByRole("dialog", { name: "New session" });
  await dlg.getByRole("textbox", { name: "Session title" }).fill("Quick fix on main");
  await dlg.getByText("Current branch", { exact: true }).click();
  await expect(dlg).toContainText("Only one session at a time should use the current branch");
  await dlg.getByRole("button", { name: /^Create session/ }).click();
  await expect(await sessionBranch(page)).toContainText("main");
  await expect(await sessionBranch(page)).toContainText("current");
  const s = (await snapshot()).sessions.find((x: any) => x.title === "Quick fix on main");
  expect(s.workspace).toBe("local");
  expect(s.worktreePath).toBeNull();
});

test("edits are refused while a session is still in Plan", async ({ page }) => {
  await app(page);
  await page.locator('.sidebar [data-session="Quick fix on main"]').click();
  await send(page, "Small fix needed");
  await idle(page);
  await send(page, "[[perm]] try to write now");
  await expect(page.locator(".m-text").last()).toContainText("The write was declined");
  // No permission card: Buli answered by itself.
  await expect(page.getByRole("group", { name: "Permission request" })).toHaveCount(0);
  await idle(page);
});

/** Unfold a Review section (they start folded). */
async function unfold(page: Page, name: string) {
  const toggle = page.getByRole("region", { name }).getByRole("button", { name, exact: true });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
}
