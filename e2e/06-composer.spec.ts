import { expect, test, type Page } from "@playwright/test";
import { composer, idle, newSession, snapshot, toast } from "./helpers";

test.describe.configure({ mode: "serial" });

const goto = async (page: Page, space: string) => {
  const snap = await snapshot();
  const project = snap.projects.find((p: any) => p.name === "Orbit");
  const fam = snap.families.find((f: any) => f.projectId === project.id && f.name === space);
  const { rpc } = await import("./helpers");
  await rpc("settings.set", { key: "ui", value: { projectId: project.id, familyByProject: { [project.id]: fam.id }, mode: "home" } });
  await page.goto("/");
  await expect(page.getByRole("tablist", { name: "Spaces" }).getByRole("tab", { name: space })).toHaveAttribute("aria-selected", "true");
};

/** A scripted stand-in for the browser's speech recognition: says a sentence in two parts. */
const fakeSpeech = () => {
  class FakeRecognition {
    continuous = false;
    interimResults = false;
    lang = "";
    onresult: ((e: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    private timers: number[] = [];
    start() {
      const say = (text: string, isFinal: boolean, at: number) =>
        this.timers.push(window.setTimeout(() => this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal })] }), at));
      say("ship the", false, 60);
      say("ship the release on Friday", true, 160);
    }
    stop() {
      window.setTimeout(() => this.onend?.(), 20);
    }
    abort() {
      this.timers.forEach(clearTimeout);
      window.setTimeout(() => this.onend?.(), 0);
    }
  }
  (window as unknown as { webkitSpeechRecognition: unknown }).webkitSpeechRecognition = FakeRecognition;
  (window as unknown as { SpeechRecognition: unknown }).SpeechRecognition = FakeRecognition;
};

test("push-to-talk: hold the mic, release to insert what was said, then send it", async ({ page }) => {
  await page.addInitScript(fakeSpeech);
  await goto(page, "Strategy");
  await newSession(page, "Voice notes");
  const mic = page.getByRole("button", { name: "Hold to talk" });
  const box = (await mic.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(page.locator(".composer.listening")).toBeVisible();
  await expect(page.locator(".voice-bar")).toContainText("Release to insert");
  // What is being heard shows up live in the message box.
  await expect(composer(page)).toHaveValue("ship the release on Friday");
  await page.mouse.up();
  await expect(page.locator(".composer.listening")).toHaveCount(0);
  // Released: the text stays in the box to be edited, nothing is sent yet.
  await expect(composer(page)).toHaveValue("ship the release on Friday");
  await expect(composer(page)).toBeFocused();
  await expect(page.locator(".m-user")).toHaveCount(0);
  await page.keyboard.type(" afternoon");
  await page.keyboard.press("Enter");
  await expect(page.locator(".m-user")).toHaveText("ship the release on Friday afternoon");
  await idle(page);
});

test("push-to-talk: hold right ⌘ instead of the button; esc cancels without sending", async ({ page }) => {
  await page.addInitScript(fakeSpeech);
  await goto(page, "Strategy");
  await page.locator('.sidebar [data-session="Voice notes"]').click();
  await expect(page.locator(".m-user")).toHaveCount(1);

  await composer(page).fill("Note:");
  await page.keyboard.down("MetaRight");
  await expect(page.locator(".composer.listening")).toBeVisible();
  // Held until the recognizer has the whole sentence.
  await page.waitForTimeout(300);
  await page.keyboard.up("MetaRight");
  await expect(page.locator(".composer.listening")).toHaveCount(0);
  // Dictation is appended to what was already typed, and waits for ↵.
  await expect(composer(page)).toHaveValue("Note: ship the release on Friday");
  await expect(page.locator(".m-user")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(page.locator(".m-user").last()).toHaveText("Note: ship the release on Friday");
  await idle(page);

  await page.keyboard.down("MetaRight");
  await expect(page.locator(".composer.listening")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".composer.listening")).toHaveCount(0);
  await page.keyboard.up("MetaRight");
  await page.waitForTimeout(300);
  await expect(page.locator(".m-user")).toHaveCount(2);

  // ⌘ used as a modifier for another key does not start dictation.
  await page.keyboard.down("MetaRight");
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(350);
  await expect(page.locator(".composer.listening")).toHaveCount(0);
  await page.keyboard.up("MetaRight");
});

const chips = (page: Page) => page.locator(".composer .chips .chip");
const chip = (page: Page, name: string) => chips(page).filter({ hasText: name });

/** A paste of image bytes, as ⌘V of a screenshot does. */
const pasteImage = (page: Page, name = "image.png") =>
  composer(page).evaluate((el, name) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], name, { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, name);

/** Files dragged from the desktop: a DataTransfer carrying them. */
const dragFiles = (page: Page, files: { name: string; body: string; type?: string }[]) =>
  page.evaluateHandle((files) => {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(new File([f.body], f.name, { type: f.type ?? "text/plain" }));
    return dt;
  }, files);

test("attach from the browser: files become chips, × and Backspace remove them, oversized files are refused", async ({ page }) => {
  await goto(page, "Strategy");
  await page.locator('.sidebar [data-session="Voice notes"]').click();
  const input = page.locator('.composer input[type="file"]');
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach files" }).click();
  await (await chooser).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("line one\nline two") });
  await expect(chip(page, "notes.txt")).toBeVisible();
  await expect(chip(page, "notes.txt")).toContainText("17 B");
  // The file is attached, not pasted into the message.
  await expect(composer(page)).toHaveValue("");
  await expect(composer(page)).toHaveAttribute("placeholder", "Add a message, or send the files as is");
  await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();

  await input.setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x00, 0x00, 0x01]) });
  await expect(chip(page, "logo.png")).toHaveAttribute("data-kind", "image");
  await input.setInputFiles({ name: "huge.mov", mimeType: "video/quicktime", buffer: Buffer.alloc(25 * 1024 * 1024 + 1) });
  await expect(toast(page)).toHaveText("huge.mov is larger than 25 MB and wasn't attached.");
  await expect(chips(page)).toHaveCount(2);

  await page.getByRole("button", { name: "Remove notes.txt" }).click();
  await expect(chips(page)).toHaveCount(1);
  await composer(page).focus();
  await page.keyboard.press("Backspace");
  await expect(chips(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();

  // Leaving the session right away still saves the draft as it is now (no chip comes back).
  await page.locator('.sidebar [data-session]:not([data-session="Voice notes"])').first().click();
  await page.locator('.sidebar [data-session="Voice notes"]').click();
  await expect(page.locator(".crumb.cur")).toHaveText("Voice notes");
  await expect(composer(page)).toBeVisible();
  await expect(chips(page)).toHaveCount(0);
});

test("paste a screenshot and send it: the message shows the chip and Claude gets the file's path", async ({ page }) => {
  await goto(page, "Strategy");
  await page.locator('.sidebar [data-session="Voice notes"]').click();
  await pasteImage(page);
  await expect(chip(page, "Pasted image.png")).toBeVisible();
  await expect(chip(page, "Pasted image.png")).toHaveAttribute("data-kind", "image");
  // Pasting text still pastes text.
  await composer(page).fill("What's wrong in this screenshot?");
  await composer(page).press("Enter");

  const sent = page.locator(".m-user").last();
  await expect(sent).toContainText("What's wrong in this screenshot?");
  await expect(sent.locator(".m-attachments .chip")).toHaveText(["Pasted image.png"]);
  await expect(chips(page)).toHaveCount(0);
  // The scripted Claude echoes what it received: the text, then the list of paths to read.
  await expect(page.locator(".m-text").last()).toContainText("[Buli] The user attached these files. Read them with your tools:");
  await expect(page.locator(".m-text").last()).toContainText(/attachments\/\d{4}-\d{2}\/\w+-Pasted image\.png \(image\)/);
  await idle(page);
});

test("drop files on the chat: an overlay while dragging, chips after the drop; they survive a reload and send without text", async ({ page }) => {
  await goto(page, "Strategy");
  await page.locator('.sidebar [data-session="Voice notes"]').click();
  const long = "Screenshot 2026-11-27 at 14.32.05 — quarterly revenue breakdown by region, final.png";
  const dt = await dragFiles(page, [{ name: "report.md", body: "# Q4" }, { name: long, body: "png", type: "image/png" }]);
  await page.locator(".transcript").dispatchEvent("dragenter", { dataTransfer: dt });
  await expect(page.locator(".drop-overlay")).toBeVisible();
  await expect(page.locator(".drop-overlay")).toContainText("Drop to attach");
  await page.locator(".drop-overlay").dispatchEvent("drop", { dataTransfer: dt });
  await expect(page.locator(".drop-overlay")).toHaveCount(0);
  await expect(chips(page)).toHaveCount(2);
  await expect(chip(page, "report.md")).toBeVisible();

  // A long name never wraps: one line, capped width, the end of the name stays visible.
  const big = chips(page).nth(1);
  const box = (await big.boundingBox())!;
  expect(box.height).toBe(28);
  expect(box.width).toBeLessThanOrEqual(240);
  await expect(big.locator(".chip-tail")).toHaveText("inal.png");
  await expect(big.locator(".chip-meta")).toBeVisible();
  // The tooltip has the full path of the stored copy (its file name is shortened on disk, the extension kept).
  await expect(big).toHaveAttribute("title", /\/attachments\/\d{4}-\d{2}\/\w+-Screenshot 2026-11-27 .*\.png$/);

  // Unsent chips are part of the draft.
  await page.waitForTimeout(600);
  await page.reload();
  await expect(chips(page)).toHaveCount(2);
  await expect(chip(page, "report.md")).toBeVisible();

  // Files alone are a message.
  await composer(page).press("Enter");
  const sent = page.locator(".m-user").last();
  await expect(sent.locator(".m-attachments.only .chip")).toHaveCount(2);
  await expect(chips(page)).toHaveCount(0);
  await idle(page);
});

test("@ mentions a file of the session's checkout; ⇧↵ makes a new line; ⌘L focuses the box", async ({ page }) => {
  await goto(page, "App");
  await page.locator('.sidebar [data-session="Quick fix on main"]').click();
  await expect(page.locator(".crumb.cur")).toHaveText("Quick fix on main");
  // General sessions have no repository, so no file button; Development ones do.
  await page.getByRole("button", { name: "Mention a file" }).click();
  await expect(composer(page)).toHaveValue("@");
  await composer(page).pressSequentially("todo");
  const files = page.getByRole("listbox", { name: "Files" });
  await expect(files.getByRole("option").first()).toContainText("src/todo.ts");
  await page.keyboard.press("Enter");
  await expect(composer(page)).toHaveValue("@src/todo.ts ");

  await composer(page).pressSequentially("look at @mai");
  await expect(files.getByRole("option").first()).toContainText("src/mail.ts");
  await page.keyboard.press("Escape");
  await expect(files).toHaveCount(0);

  await composer(page).fill("first line");
  await page.keyboard.press("Shift+Enter");
  await composer(page).pressSequentially("second line");
  await expect(composer(page)).toHaveValue("first line\nsecond line");
  await composer(page).fill("");

  await page.locator(".transcript").click();
  await page.keyboard.press("ControlOrMeta+l");
  await expect(composer(page)).toBeFocused();
});

test("sidebar: fold a section, start a session from an empty one, open a session, see its status", async ({ page }) => {
  await goto(page, "App");
  const head = page.locator(".sec-head", { hasText: "v0.1.0" });
  const item = page.locator('.sidebar [data-session="Quick fix on main"]');
  await expect(item).toBeVisible();
  await head.click();
  await expect(item).toHaveCount(0);
  await head.click();
  await expect(item).toBeVisible();
  // Done sessions count towards the release's progress ring.
  await expect(head.locator(".ring")).toHaveAttribute("title", /^1\/\d+ done$/);

  await page.getByRole("button", { name: "New release" }).first().click();
  await page.getByRole("textbox", { name: "New release version" }).fill("0.9.0");
  await page.keyboard.press("Enter");
  const empty = page.locator(".sec", { hasText: "v0.9.0" });
  await empty.getByRole("button", { name: "create a session" }).click();
  const dlg = page.getByRole("dialog", { name: "New session" });
  await expect(dlg.getByRole("combobox", { name: "Release" })).toContainText("0.9.0");
  await expect(dlg.getByRole("combobox", { name: "Release" }).locator("option:checked")).toContainText("0.9.0");
  await page.keyboard.press("Escape");
  await expect(dlg).toHaveCount(0);

  // The filter of a section hides what does not match, and says so.
  await head.hover();
  await head.getByRole("button", { name: "Options for 0.1.0" }).click();
  await head.getByRole("menuitemradio", { name: "Done", exact: true }).click();
  await expect(item).toHaveCount(0);
  await expect(page.locator('.sidebar [data-session="Link todos to email"]')).toBeVisible();
  await head.hover();
  await head.getByRole("button", { name: "Options for 0.1.0" }).click();
  await head.getByRole("menuitemradio", { name: "All sessions" }).click();
  await expect(item).toBeVisible();
});

test("overview: counters and per-space tables reflect the real sessions", async ({ page }) => {
  await goto(page, "App");
  const home = page.getByRole("region", { name: "Overview" });
  const snap = await snapshot();
  const project = snap.projects.find((p: any) => p.name === "Orbit");
  const fams = new Set(snap.families.filter((f: any) => f.projectId === project.id).map((f: any) => f.id));
  const secs = new Set(snap.sections.filter((s: any) => fams.has(s.familyId)).map((s: any) => s.id));
  const mine = snap.sessions.filter((s: any) => secs.has(s.sectionId));
  await expect(home.locator(".kpi", { hasText: "Active agents" }).locator(".v")).toHaveText(String(mine.filter((s: any) => s.status === "running").length));
  await expect(home.locator(".kpi", { hasText: "Waiting on you" }).locator(".v")).toHaveText(String(mine.filter((s: any) => s.status === "review").length));
  await expect(home.locator(".kpi", { hasText: "Done this week" }).locator(".v")).toHaveText(String(mine.filter((s: any) => s.status === "done").length));
  // Development rows show their phase; the space title switches space.
  await expect(home.locator('[data-space="App"] .trow', { hasText: "Quick fix on main" }).locator(".phase-mini")).toContainText("Plan");
  await home.locator('[data-space="Strategy"]').getByRole("button", { name: "Strategy" }).click();
  await expect(page.getByRole("tablist", { name: "Spaces" }).getByRole("tab", { name: "Strategy" })).toHaveAttribute("aria-selected", "true");
});
