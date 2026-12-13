import { expect, test, type Page } from "@playwright/test";
import { idle, openAt, rpc, seedProject, seedSession, send, settle } from "./helpers";

test.describe.configure({ mode: "serial" });

let projectId = "";
let familyId = "";
let sectionId = "";

test.beforeAll(async () => {
  const p = await seedProject("Brain demo", [{ name: "Strategy", kind: "general" }]);
  projectId = p.projectId;
  familyId = p.families[0].id;
  sectionId = p.sections[0].id;
});

const chip = (page: Page) => page.locator(".brain-chip");
const pop = (page: Page) => page.getByRole("dialog", { name: "Brain change" });
const brainFile = async () => (await rpc("brain.get", { projectId })).files.find((f: any) => f.path === "BRAIN.md").content as string;

test("Brain: /brain keeps what the conversation taught, and the chip shows the change", async ({ page }) => {
  const id = await seedSession(sectionId, "Release rhythm", "remember: we ship on Fridays");
  await settle(id);
  await openAt(page, { projectId, familyByProject: { [projectId]: familyId }, sessionId: id, mode: "session" });
  await idle(page);
  await send(page, "/brain");
  await expect(chip(page)).toHaveText("Brain updated· BRAIN.md", { timeout: 15_000 });

  await chip(page).hover();
  await expect(pop(page)).toContainText("Remembered we ship on Fridays");
  await expect(pop(page).locator(".dl.a")).toContainText("- we ship on Fridays");

  await pop(page).getByRole("button", { name: "Revert" }).click();
  await expect(chip(page)).toHaveText("Brain change reverted· BRAIN.md");
  expect(await brainFile()).not.toContain("Fridays");
});

test("Brain: Complete adds to the brain from the chip", async ({ page }) => {
  const id = await seedSession(sectionId, "Pricing", "remember: Pro is 12 € a month");
  await settle(id);
  await rpc("brain.run", { sessionId: id });
  await openAt(page, { projectId, familyByProject: { [projectId]: familyId }, sessionId: id, mode: "session" });
  await expect(chip(page)).toHaveCount(1, { timeout: 15_000 });
  await chip(page).click();
  await pop(page).getByRole("button", { name: "Complete" }).click();
  await pop(page).getByRole("textbox").fill("Yearly is 120 €");
  await pop(page).getByRole("button", { name: /Add to brain/ }).click();
  await expect(chip(page)).toHaveCount(2, { timeout: 15_000 });
  await expect(chip(page).last()).toHaveText("Brain completed· BRAIN.md");
  expect(await brainFile()).toContain("- Yearly is 120 €");
});

test("Brain: Settings shows the files, saves an edit and lists every change", async ({ page }) => {
  await openAt(page, { projectId, familyByProject: { [projectId]: familyId }, mode: "home" });
  await page.keyboard.press("ControlOrMeta+,");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Brain" }).click();
  await expect(settings.locator(".brain-files .nav")).toContainText(["BRAIN.md", "decisions.md"]);

  const text = settings.getByRole("textbox", { name: "Content of BRAIN.md" });
  await expect(text).toHaveValue(/Pro is 12 € a month/);
  await text.press("ControlOrMeta+End");
  await text.pressSequentially("\n- Support answers within a day\n");
  await text.press("ControlOrMeta+s");
  await expect(settings.getByRole("button", { name: /^Save/ })).toBeDisabled();
  expect(await brainFile()).toContain("- Support answers within a day");

  const history = settings.locator(".bh-row");
  await expect(history.first()).toContainText("Edited BRAIN.md");
  await expect(history.first()).toContainText("By hand");
  await expect(history.filter({ hasText: "Release rhythm" })).toContainText("reverted");

  await settings.getByRole("radio", { name: /Off/ }).click();
  await expect(settings.getByRole("radio", { name: /Off/ })).toHaveAttribute("aria-checked", "true");
  expect((await rpc("brain.get", { projectId })).config.mode).toBe("off");
});
