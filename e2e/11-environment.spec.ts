import { expect, test } from "@playwright/test";
import { openAt, rpc, seedProject, snapshot, toast } from "./helpers";

let projectId = "";

test.beforeAll(async () => {
  projectId = (await seedProject("Environment demo", [{ name: "App", kind: "dev" }])).projectId;
});

test("a project keeps variables for its sessions, and only shows their names", async ({ page }) => {
  await openAt(page, { projectId, mode: "home" });
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Projects" }).click();
  const env = settings.getByRole("region", { name: "Environment of Environment demo" });
  const add = env.getByRole("button", { name: "Add", exact: true });
  await expect(add).toBeDisabled();
  await env.getByRole("textbox", { name: "Variable name" }).fill("1BAD");
  await env.getByRole("textbox", { name: "Variable value" }).fill("x");
  await expect(add).toBeDisabled();
  await expect(env).toContainText("does not start with a digit");
  await env.getByRole("textbox", { name: "Variable name" }).fill("SCRIPT_KEY");
  await env.getByRole("textbox", { name: "Variable value" }).fill("e2e-value-123");
  await add.click();
  await expect(toast(page)).toContainText("SCRIPT_KEY added");
  const row = env.locator('[data-env="SCRIPT_KEY"]');
  await expect(row).toContainText("Hidden.");
  await expect(env.getByRole("textbox", { name: "Variable value" })).toHaveValue("");
  // The value is nowhere on the page, nor in what the daemon sends to it.
  expect(await page.content()).not.toContain("e2e-value-123");
  expect(JSON.stringify(await snapshot())).not.toContain("e2e-value-123");
  expect(JSON.stringify(await rpc("project.envList", { projectId }))).not.toContain("e2e-value-123");
  // A name Buli owns is refused by the daemon.
  await env.getByRole("textbox", { name: "Variable name" }).fill("PATH");
  await env.getByRole("textbox", { name: "Variable value" }).fill("/tmp");
  await add.click();
  await expect(toast(page)).toContainText("set by Buli or the system");
  await row.getByRole("button", { name: "Remove SCRIPT_KEY" }).click();
  await expect(row).toHaveCount(0);
});
