import { expect, test, type Page } from "@playwright/test";
import { idle, openAt, rpc, seedProject, snapshot } from "./helpers";

test.describe.configure({ mode: "serial" });

let projectId = "";
let devId = "";
let ideasId = "";

test.beforeAll(async () => {
  const p = await seedProject("Todos demo", [
    { name: "Repo", kind: "dev" },
    { name: "Ideas", kind: "general" },
  ]);
  projectId = p.projectId;
  devId = p.families.find((f: any) => f.kind === "dev").id;
  ideasId = p.families.find((f: any) => f.kind === "general").id;
});

test.afterAll(() => rpc("settings.set", { key: "modules", value: { todos: true } }));

const at = (page: Page, familyId: string, mode = "home") => openAt(page, { projectId, familyByProject: { [projectId]: familyId }, mode });
const entry = (page: Page) => page.locator(".sidebar .sb-scroll").getByRole("button", { name: /^Notes/ });
const screen = (page: Page) => page.getByRole("region", { name: "Notes" });
const addField = (page: Page) => screen(page).getByRole("textbox", { name: "Add a to-do or a note" });
const mine = async () => {
  const d = (await snapshot()).modules.todos;
  return { todos: d.todos.filter((t: any) => t.projectId === projectId), notes: d.notes.filter((n: any) => n.projectId === projectId) };
};

test("Notes: the entry sits under New session and counts what is left to do", async ({ page }) => {
  await at(page, devId);
  // Right under New session, before Search; no count while there is nothing to do.
  await expect(page.locator(".sidebar .sb-scroll > button.nav").nth(1)).toHaveText("Notes");
  await entry(page).click();
  await expect(screen(page)).toContainText("Todos demo · Todo & Notes");
  await expect(screen(page)).toContainText("Nothing to do");
  await expect(screen(page)).toContainText("No to-dos or notes in Todos demo yet");

  await addField(page).fill("Daily backup");
  await addField(page).press("Enter");
  await addField(page).fill("Redo the demo video");
  await addField(page).press("Enter");
  // The newest on top, and the field is ready for the next one.
  await expect(screen(page).locator(".tn-row .tn-text")).toHaveText(["Redo the demo video", "Daily backup"]);
  await expect(addField(page)).toHaveValue("");
  await expect(screen(page)).toContainText("2 to do");
  await expect(entry(page)).toHaveText("Notes2");
  await expect(entry(page)).toHaveAttribute("aria-current", "page");
});

test("Notes: a to-do is edited in place, checked into Done and opened again", async ({ page }) => {
  await at(page, devId, "todos");
  await screen(page).getByRole("button", { name: "Daily backup", exact: true }).click();
  const edit = screen(page).getByRole("textbox", { name: "To-do text" });
  await edit.fill("Daily backup, with a restore screen");
  await edit.press("Enter");
  await expect(screen(page).locator(".tn-row .tn-text")).toHaveText(["Redo the demo video", "Daily backup, with a restore screen"]);

  // Escape leaves the text as it was.
  await screen(page).getByRole("button", { name: "Redo the demo video", exact: true }).click();
  await edit.fill("Something else");
  await edit.press("Escape");
  await expect(screen(page).locator(".tn-row .tn-text").first()).toHaveText("Redo the demo video");

  await screen(page).getByRole("checkbox", { name: "Mark “Daily backup, with a restore screen” as done" }).click();
  await expect(screen(page).locator(".tn-row")).toHaveCount(1);
  await expect(entry(page)).toHaveText("Notes1");
  const done = screen(page).getByRole("button", { name: /^Done/ });
  await expect(done).toHaveText("Done 1");
  await done.click();
  await expect(screen(page).locator(".tn-row.done .tn-text")).toHaveText("Daily backup, with a restore screen");
  // Unfolded stays unfolded, and the To do filter hides the notes.
  await screen(page).getByRole("radio", { name: "To do" }).click();
  await expect(screen(page).getByRole("heading", { name: /^Notes/ })).toHaveCount(0);
  // (The app writes its state down a moment after it changes.)
  await expect.poll(async () => (await snapshot()).settings.ui.moduleState?.todos?.[devId]?.filter).toBe("todo");
  await page.reload();
  await expect(screen(page).locator(".tn-row.done")).toHaveCount(1);
  await expect(screen(page).getByRole("radio", { name: "To do" })).toBeChecked();
  await screen(page).getByRole("radio", { name: "All" }).click();

  await screen(page).getByRole("checkbox", { name: "Mark “Daily backup, with a restore screen” as to do" }).click();
  await expect(screen(page).locator(".tn-row.done")).toHaveCount(0);
  await expect(entry(page)).toHaveText("Notes2");

  // Deleting is the ✕ shown on the row under the pointer.
  const row = screen(page).locator(".tn-row", { hasText: "Daily backup, with a restore screen" });
  await expect(row.getByRole("button", { name: /^Delete/ })).toBeHidden();
  await row.hover();
  await row.getByRole("button", { name: /^Delete/ }).click();
  await expect(screen(page).locator(".tn-row .tn-text")).toHaveText(["Redo the demo video"]);
  expect((await mine()).todos.map((t: any) => t.text)).toEqual(["Redo the demo video"]);
});

test("Notes: the same list in every space of the project, and a to-do sent to a session links to it", async ({ page }) => {
  // The general space shows the entry too, with the project's count.
  await at(page, ideasId);
  await expect(entry(page)).toHaveText("Notes1");
  await entry(page).click();
  const row = screen(page).locator(".tn-row", { hasText: "Redo the demo video" });
  await row.hover();
  await row.getByRole("button", { name: "Send “Redo the demo video” to a new session" }).click();

  // The New session dialog, prefilled; the message can still be edited.
  const dlg = page.getByRole("dialog", { name: "New session" });
  await expect(dlg.getByRole("textbox", { name: "Session title" })).toHaveValue("Redo the demo video");
  await expect(dlg.getByRole("textbox", { name: "First message" })).toHaveValue("Redo the demo video");
  await expect(dlg.getByRole("combobox", { name: "Space" })).toHaveValue(ideasId);
  await dlg.getByRole("button", { name: /^Create/ }).click();
  await expect(dlg).toHaveCount(0);
  await idle(page);

  const todo = (await mine()).todos[0];
  const session = (await snapshot()).sessions.find((s: any) => s.id === todo.sessionId);
  expect(session.title).toBe("Redo the demo video");
  // Sent, not done.
  expect(todo.doneAt).toBeNull();

  // Back on the list — from the other space: the to-do carries a link that opens the session.
  await at(page, devId, "todos");
  const chip = screen(page).getByRole("button", { name: "Open the session “Redo the demo video”" });
  await expect(chip).toBeVisible();
  await chip.click();
  await expect(page.locator(".sidebar .nav.active")).toContainText("Redo the demo video");

  // The session is deleted: the to-do stays, without its link.
  await rpc("session.delete", { id: session.id });
  await at(page, devId, "todos");
  await expect(screen(page).locator(".tn-row .tn-text")).toHaveText(["Redo the demo video"]);
  await expect(screen(page).locator(".tn-chip")).toHaveCount(0);
});

test("Notes: a note is written in its editor, saved as typed, and dropped when left empty", async ({ page }) => {
  await at(page, devId, "todos");
  await addField(page).fill("Features to add");
  await addField(page).press("ControlOrMeta+Enter");
  const note = page.getByRole("dialog", { name: "Note" });
  await expect(note.getByRole("textbox", { name: "Note title" })).toHaveValue("Features to add");
  await note.getByRole("textbox", { name: "Note text" }).fill("Rule: every feature is a **module**.\n\n- Mail loops\n- Daily backup");
  // Saved without closing.
  await expect.poll(async () => (await mine()).notes[0]?.body).toBe("Rule: every feature is a **module**.\n\n- Mail loops\n- Daily backup");
  await page.keyboard.press("Escape");
  await expect(note).toHaveCount(0);

  // Its card shows the text as Markdown.
  const card = screen(page).getByRole("button", { name: "Open note Features to add" });
  await expect(card.locator("strong")).toHaveText("module");
  await expect(card.locator("li")).toHaveText(["Mail loops", "Daily backup"]);
  // Notes do not count as to-dos.
  await expect(entry(page)).toHaveText("Notes1");

  // Typed then closed right away: nothing is lost.
  await card.click();
  await note.getByRole("textbox", { name: "Note title" }).fill("Features");
  await note.getByRole("button", { name: "Close" }).click();
  await expect(screen(page).getByRole("button", { name: "Open note Features", exact: true })).toBeVisible();
  await expect.poll(async () => (await mine()).notes[0].title).toBe("Features");

  // A new note left empty is not kept.
  await screen(page).getByRole("button", { name: "New note" }).click();
  await expect(note).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(note).toHaveCount(0);
  await expect.poll(async () => (await mine()).notes.length).toBe(1);

  // Deleting a written note asks first.
  await screen(page).getByRole("button", { name: "Open note Features", exact: true }).click();
  await note.getByRole("button", { name: "Delete note" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete note" });
  await expect(confirm).toContainText("Delete “Features”?");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(note).toBeVisible();
  await note.getByRole("button", { name: "Delete note" }).click();
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(note).toHaveCount(0);
  await expect.poll(async () => (await mine()).notes.length).toBe(0);
});

test("Notes: ⇧⌘T and the palette open it; turned off, the entry goes and the data stays", async ({ page }) => {
  await at(page, ideasId);
  await page.keyboard.press("ControlOrMeta+Shift+T");
  await expect(screen(page)).toBeVisible();
  await page.keyboard.press("ControlOrMeta+Shift+T");
  await expect(screen(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+K");
  await page.getByRole("dialog").getByRole("textbox").fill("go to notes");
  await page.keyboard.press("Enter");
  await expect(screen(page)).toBeVisible();

  await rpc("settings.set", { key: "modules", value: { todos: false } });
  await expect(entry(page)).toHaveCount(0);
  await expect(screen(page)).toHaveCount(0);
  expect((await snapshot()).modules.todos).toBeUndefined();

  await rpc("settings.set", { key: "modules", value: { todos: true } });
  await expect(entry(page)).toHaveText("Notes1");
  expect((await mine()).todos.map((t: any) => t.text)).toEqual(["Redo the demo video"]);
});
