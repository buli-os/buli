import { expect, test, type Page } from "@playwright/test";
import { connectSentry, fakeSentry, openAt, rpc, seedProject, snapshot, toast } from "./helpers";

test.describe.configure({ mode: "serial" });

let projectId = "";
let devId = "";
let generalId = "";

/** Screenshots for a human look at the screens, only when BULI_SHOTS names a folder. */
const shot = async (page: Page, name: string) => {
  if (process.env.BULI_SHOTS) await page.screenshot({ path: `${process.env.BULI_SHOTS}/${name}.png` });
};

test.beforeAll(async () => {
  // Off until the user asks for it.
  await rpc("settings.set", { key: "modules", value: { issues: true } });
  const p = await seedProject("Issues demo", [
    { name: "App", kind: "dev" },
    { name: "Notes", kind: "general" },
  ]);
  projectId = p.projectId;
  devId = p.families.find((f: any) => f.kind === "dev").id;
  generalId = p.families.find((f: any) => f.kind === "general").id;
});

const at = (page: Page, familyId: string, mode = "home") => openAt(page, { projectId, familyByProject: { [projectId]: familyId }, mode });
const issues = (page: Page) => page.getByRole("region", { name: "Issues & feedback" });
const group = (page: Page, name: string) => issues(page).getByRole("group", { name });

test("Issues & feedback sits under Overview in Development spaces only", async ({ page }) => {
  await at(page, generalId);
  await expect(page.locator(".sidebar").getByRole("button", { name: "Overview" })).toBeVisible();
  await expect(page.locator(".sidebar").getByRole("button", { name: /Issues & feedback/ })).toHaveCount(0);
  // A saved position on the view falls back to Overview where the view does not exist.
  await at(page, generalId, "issues");
  await expect(issues(page)).toHaveCount(0);

  await at(page, devId);
  const nav = page.locator(".sidebar .rail-btn");
  await expect(nav.nth(0)).toHaveAttribute("aria-label", "Overview");
  await expect(nav.nth(1)).toHaveAttribute("aria-label", "Issues & feedback");
  await nav.nth(1).click();
  await expect(issues(page)).toContainText("Nothing to work on yet");
  // Without Sentry the view still works, and says how to bring Sentry in.
  await expect(issues(page)).toContainText("Bring in Sentry issues");
  await shot(page, "1-empty");
});

test("a manual issue: write it, label it, filter, edit and delete", async ({ page }) => {
  await at(page, devId, "issues");
  await issues(page).getByRole("button", { name: "New issue" }).first().click();
  const dlg = page.getByRole("dialog", { name: "New issue" });
  await expect(dlg.getByRole("button", { name: "Create issue" })).toBeDisabled();
  await dlg.getByRole("textbox", { name: "Issue title" }).fill("Git Tree: keyboard navigation between branches");
  await dlg.getByRole("textbox", { name: "Issue description" }).fill("Arrow keys should move between branches.");
  await dlg.getByRole("button", { name: "Create issue" }).click();
  await expect(dlg).toHaveCount(0);

  // It lands in Todo, numbered, and opens on the right.
  await expect(group(page, "Todo").locator(".is-row")).toContainText(["Git Tree: keyboard navigation between branches"]);
  const detail = page.getByRole("region", { name: "Issue #1" });
  await expect(detail).toContainText("Arrow keys should move between branches.");
  await expect(page.locator(".sidebar").getByRole("button", { name: /Issues & feedback/ })).toContainText("1");

  // Labels are created on the spot and shared by the project.
  await detail.getByRole("button", { name: "Add label" }).click();
  const picker = page.getByRole("dialog", { name: "Labels" });
  await picker.getByRole("textbox", { name: "Label name" }).fill("improvement");
  await picker.getByRole("button", { name: "Create “improvement”" }).click();
  await expect(detail.locator(".is-label").filter({ hasText: "improvement" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);

  // A second issue, to have something to filter out.
  await issues(page).getByRole("button", { name: "New issue" }).first().click();
  await dlg.getByRole("textbox", { name: "Issue title" }).fill("Onboarding: explain what a space is");
  await dlg.getByRole("textbox", { name: "Issue title" }).press("Enter");
  await expect(page.getByRole("region", { name: "Issue #2" })).toBeVisible();
  await page.getByRole("button", { name: "Close issue" }).click();
  await expect(group(page, "Todo").locator(".is-row")).toHaveCount(2);

  await issues(page).getByRole("combobox", { name: "Filter by label" }).selectOption({ label: "improvement" });
  await expect(issues(page).locator(".is-row")).toHaveCount(1);
  await issues(page).getByRole("combobox", { name: "Filter by label" }).selectOption({ label: "All labels" });
  await issues(page).getByRole("textbox", { name: "Search issues" }).fill("onboarding");
  await expect(issues(page).locator(".is-row")).toContainText(["Onboarding: explain what a space is"]);
  await issues(page).getByRole("textbox", { name: "Search issues" }).fill("no such thing");
  await expect(issues(page)).toContainText("No issue matches");
  await issues(page).getByRole("button", { name: "Clear filters" }).click();
  await expect(issues(page).locator(".is-row")).toHaveCount(2);

  // Edit, then delete (with a confirmation step) the second one.
  await issues(page).locator(".is-row", { hasText: "Onboarding" }).click();
  const second = page.getByRole("region", { name: "Issue #2" });
  await second.getByRole("button", { name: "Edit" }).click();
  await second.getByRole("textbox", { name: "Issue title" }).fill("Onboarding: say what a space is");
  await second.getByRole("textbox", { name: "Issue description" }).fill("One sentence on the first screen.");
  await second.getByRole("button", { name: "Save" }).click();
  await expect(second.locator(".is-d-title")).toHaveText("Onboarding: say what a space is");
  await expect(second).toContainText("One sentence on the first screen.");
  await second.getByRole("button", { name: "Delete" }).click();
  await second.getByRole("button", { name: "Confirm delete" }).click();
  await expect(issues(page).locator(".is-row")).toHaveCount(1);
  expect((await snapshot()).modules.issues.tickets.filter((t: any) => t.spaceId === devId)).toHaveLength(1);
});

test("a session starts from an issue with its context as first message", async ({ page }) => {
  await at(page, devId, "issues");
  const row = issues(page).locator(".is-row", { hasText: "Git Tree: keyboard navigation" });
  await row.hover();
  await row.getByRole("button", { name: "Start a session on #1" }).click();

  const dlg = page.getByRole("dialog", { name: "New session" });
  await expect(dlg.getByRole("textbox", { name: "Session title" })).toHaveValue("Git Tree: keyboard navigation between branches");
  const first = dlg.getByRole("textbox", { name: "First message" });
  await expect(first).toHaveValue("Git Tree: keyboard navigation between branches (#1)\n\nArrow keys should move between branches.");
  // The context can be completed before it is sent, and the session type is the user's choice.
  await first.fill((await first.inputValue()) + "\n\nStart with the left and right arrows.");
  await expect(dlg.getByRole("radio", { name: /SDLC/ })).toBeVisible();
  await dlg.getByRole("radio", { name: /Fast track/ }).click();
  await dlg.getByText("Current branch", { exact: true }).click();
  await shot(page, "2-start-session");
  await dlg.getByRole("button", { name: /^Create/ }).click();

  // The session opens and its first message is the edited context.
  await expect(page.locator(".crumb.cur")).toHaveText("Git Tree: keyboard navigation between branches");
  await expect(page.locator(".main")).toContainText("Start with the left and right arrows.");

  // Back in the list the issue is in progress and points to its session.
  await page.locator(".sidebar").getByRole("button", { name: /Issues & feedback/ }).click();
  await expect(group(page, "In progress").locator(".is-row")).toContainText(["Git Tree: keyboard navigation between branches"]);
  await group(page, "In progress").locator(".is-row").click();
  const detail = page.getByRole("region", { name: "Issue #1" });
  await expect(detail.getByRole("combobox", { name: "Status" })).toHaveValue("doing");
  await expect(detail.locator(".is-session")).toContainText("Fast track");
  await detail.locator(".is-session").click();
  await expect(page.locator(".crumb.cur")).toHaveText("Git Tree: keyboard navigation between branches");

  // The session links back to its issue (in its details), which opens selected; the row links to the session.
  await page.getByRole("button", { name: "Session details" }).click();
  await page.getByRole("button", { name: "Open issue #1" }).click();
  await expect(detail).toBeVisible();
  await issues(page).locator(".is-row").getByRole("button", { name: /^Open session/ }).click();
  await expect(page.locator(".crumb.cur")).toHaveText("Git Tree: keyboard navigation between branches");

  // Done issues are folded away until asked for.
  await page.locator(".sidebar").getByRole("button", { name: /Issues & feedback/ }).click();
  await issues(page).locator(".is-row").click();
  await detail.getByRole("combobox", { name: "Status" }).selectOption("done");
  await expect(issues(page).locator(".is-row")).toHaveCount(0);
  await group(page, "Done").getByRole("button", { name: /Done/ }).click();
  await expect(group(page, "Done").locator(".is-row")).toHaveCount(1);
  await detail.getByRole("combobox", { name: "Status" }).selectOption("doing");
});

test("Sentry: connect from Settings, pick the project, issues come in", async ({ page }) => {
  await at(page, devId, "issues");
  await issues(page).getByRole("button", { name: "Connect Sentry" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  const row = settings.getByRole("region", { name: "Integrations of Issues demo" }).locator("[data-integration=sentry]");
  await expect(row).toContainText("No token to paste");
  await expect(row.getByRole("button", { name: "Connect" })).toBeVisible();

  // The sign-in happens in the browser; here the test plays the browser.
  await connectSentry(projectId);
  await expect(row).toContainText("Connected");
  await expect(row).toContainText("Organisation acme");
  await shot(page, "3-settings");
  await settings.getByRole("button", { name: "Close settings" }).click();

  // The space says which Sentry project it follows; the list fills on its own.
  await expect(issues(page)).toContainText("Which Sentry project feeds this space?");
  await issues(page).getByRole("combobox", { name: "Sentry project" }).selectOption("web");
  await expect(group(page, "Todo").locator(".is-row")).toHaveCount(2);
  const one = issues(page).locator("[data-ticket=WEB-1]");
  await expect(one).toContainText("Error: write after end");
  await expect(one).toContainText("42 events · 12 users");
  await expect(issues(page).locator("[data-ticket=WEB-2]")).toContainText("1 report");
  await expect(issues(page)).toContainText("Synced just now");
  await shot(page, "4-list");

  // Sources can be told apart.
  await issues(page).getByRole("radio", { name: "Manual" }).click();
  await expect(issues(page).locator(".is-row")).toHaveCount(1);
  await issues(page).getByRole("radio", { name: "Sentry" }).click();
  await expect(issues(page).locator(".is-row")).toHaveCount(2);
  await issues(page).getByRole("radio", { name: "All" }).click();

  // Opening an issue brings its details from Sentry.
  await one.click();
  const detail = page.getByRole("region", { name: "Issue WEB-1" });
  await expect(detail).toContainText("Unresolved, regressed · 42 events · 12 users");
  await expect(detail.locator(".is-md")).toContainText("flush (build/main.js:12:3)");
  await expect(detail).toContainText("nothing is written back to Sentry");
  await expect(detail.getByRole("button", { name: "Edit" })).toHaveCount(0);
  await expect(detail.getByRole("button", { name: "Delete" })).toHaveCount(0);
  await shot(page, "5-detail");

  // Its context becomes the first message of a session.
  await detail.getByRole("button", { name: "Start session" }).click();
  const dlg = page.getByRole("dialog", { name: "New session" });
  const first = await dlg.getByRole("textbox", { name: "First message" }).inputValue();
  expect(first).toContain("Fix this Sentry issue.");
  expect(first).toContain("**Error: write after end** (WEB-1)\nhttps://acme.sentry.test/issues/WEB-1");
  expect(first).toContain("flush (build/main.js:12:3)");
  await dlg.getByRole("button", { name: "Cancel" }).click();

  // The space settings show the same choice.
  await page.getByRole("button", { name: "Space settings" }).click();
  await expect(page.getByRole("dialog", { name: "Space settings" }).getByRole("combobox", { name: "Sentry project" })).toHaveValue("web");
  await page.keyboard.press("Escape");
});

test("Sentry: a revoked sign-in keeps the list and offers to reconnect", async ({ page }) => {
  await at(page, devId, "issues");
  await expect(issues(page).locator("[data-ticket=WEB-1]")).toBeVisible();
  await fakeSentry("revoke");
  await issues(page).getByRole("button", { name: "Refresh" }).click();
  await expect(toast(page)).toContainText("sign in again");
  await expect(issues(page)).toContainText("Sentry needs you to sign in again. The list below is the last copy Buli fetched.");
  await expect(issues(page).locator("[data-ticket=WEB-1]")).toBeVisible();
  await shot(page, "6-expired");

  await fakeSentry("restore");
  await expect(issues(page).getByRole("button", { name: "Reconnect" })).toBeVisible();
  await connectSentry(projectId);
  await expect(issues(page).getByRole("button", { name: "Reconnect" })).toHaveCount(0);
  await expect(issues(page).getByRole("button", { name: "Refresh" })).toBeVisible();
});
