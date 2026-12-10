import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { composer, fixture, openAt, rpc, seedProject, snapshot, toast } from "./helpers";

// The iOS Simulator panel, against scripted stand-ins for `simctl` and the bridge
// (crates/buli-daemon/tests/fake-simctl.mjs, fake-sim.mjs): no Xcode and no booted device needed.

test.describe.configure({ mode: "serial" });

let projectId = "";
let first = "";
let second = "";

test.beforeAll(async () => {
  const p = await seedProject("Sim demo", [{ name: "Mobile", kind: "dev" }]);
  projectId = p.projectId;
  const create = async (title: string) => (await rpc<{ id: string }>("session.create", { sectionId: p.sections[0].id, title, workspace: "local" })).id;
  first = await create("Search focus");
  second = await create("Build scripts");
});

const open = async (page: Page, sessionId: string, ui: { sim?: boolean } = {}) => {
  await openAt(page, { projectId, sessionId, mode: "session" });
  if (ui.sim) await showSim(page);
};
/** The simulator tab of the side panel, opened from its "+" menu. */
const showSim = async (page: Page) => {
  const panelButton = page.getByRole("button", { name: "Toggle right panel" });
  await expect(panelButton).toBeVisible();
  if ((await panelButton.getAttribute("aria-pressed")) !== "true") await panelButton.click();
  await page.getByRole("complementary", { name: "Side panel" }).getByRole("button", { name: "Add a tab" }).click();
  await page.getByRole("menuitem", { name: /^iOS Simulator/ }).click();
  await expect(page.getByRole("complementary", { name: "iOS Simulator" })).toBeVisible();
};
const sim = (page: Page) => page.getByRole("complementary", { name: "iOS Simulator" });
const right = (page: Page) => page.getByRole("complementary", { name: "Side panel" });
const canvas = (page: Page) => sim(page).getByTestId("sim-canvas");

/** What the fake bridge received, oldest first. */
const bridgeLog = async (): Promise<any[]> => {
  const { work } = await fixture();
  const file = path.join(work, "sim-bridge.log");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
};
const frames = async (page: Page) => Number((await canvas(page).getAttribute("data-frames")) ?? 0);

test("the simulator is a tab of the side panel", async ({ page }) => {
  await open(page, first);
  await expect(right(page)).toBeVisible();

  await showSim(page);
  // Nothing is started on its own: the running device is offered, one click away.
  await expect(sim(page)).toContainText("No simulator connected");
  await expect(sim(page)).toContainText("iPhone Air · iOS 27.2 is already running.");
  await expect(sim(page).getByRole("button", { name: "Connect iPhone Air" })).toBeVisible();
  expect((await snapshot()).sims).toHaveLength(0);

  // Back to the Changes tab: the simulator tab stays, one click away.
  const tabs = page.getByRole("tablist", { name: "Side panel tabs" });
  await tabs.getByRole("tab", { name: "Changes" }).click();
  await expect(sim(page)).toBeHidden();
  // Asked again, the simulator shows the tab there is.
  await showSim(page);
  await expect(tabs.getByRole("tab", { name: "iOS Simulator" })).toHaveCount(1);
  await expect(tabs.getByRole("tab", { name: "iOS Simulator" })).toHaveAttribute("aria-selected", "true");
});

test("connecting shows the live screen; clicks, the wheel, keys and Home reach the device", async ({ page }) => {
  await open(page, first, { sim: true });
  await sim(page).getByRole("button", { name: "Connect iPhone Air" }).click();
  await expect(sim(page).getByRole("button", { name: "Choose a device" })).toContainText("iPhone Air");
  await expect(sim(page).getByRole("button", { name: "Choose a device" })).toContainText("iOS 27.2");
  await expect(canvas(page)).toBeVisible();
  await expect.poll(() => frames(page)).toBeGreaterThan(0);
  // The picture is drawn at the size the bridge sent it.
  expect(await canvas(page).evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(0);
  const s = (await snapshot()).sims;
  expect(s).toHaveLength(1);
  expect(s[0].sessionId).toBe(first);

  // A click in the middle of the screen is a tap in the middle of the device.
  const box = (await canvas(page).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 4);
  await expect.poll(async () => (await bridgeLog()).filter((c) => c.t === "touch").map((c) => c.phase)).toEqual(["down", "up"]);
  const tap = (await bridgeLog()).find((c) => c.t === "touch");
  expect(tap.x).toBeCloseTo(0.5, 1);
  expect(tap.y).toBeCloseTo(0.25, 1);

  // A drag is one gesture: down, moves, up.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.8);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.5, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await bridgeLog()).filter((c) => c.t === "touch").map((c) => c.phase).slice(2)).toEqual(["down", "move", "move", "move", "move", "up"]);

  // The wheel (two fingers on a trackpad) drags a finger: scrolling down moves it up the screen.
  const beforeWheel = (await bridgeLog()).filter((c) => c.t === "touch").length;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 60);
  await page.mouse.wheel(0, 60);
  await expect.poll(async () => (await bridgeLog()).filter((c) => c.t === "touch").slice(beforeWheel).map((c) => c.phase)).toEqual(["down", "move", "move", "up"]);
  const scroll = (await bridgeLog()).filter((c) => c.t === "touch").slice(beforeWheel);
  expect(scroll[0].y).toBeCloseTo(0.5, 1);
  expect(scroll[3].y).toBeLessThan(scroll[0].y);

  // The screen took the focus with the click: typing goes to the device, as text and as keys.
  await page.keyboard.type("Hi");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await bridgeLog()).filter((c) => c.t === "key").map((c) => [c.usage, c.down])).toEqual([
    [0xe1, true], [0x0b, true], [0x0b, false], [0xe1, false], // H
    [0x0c, true], [0x0c, false], // i
    [40, true], [40, false], // Return
  ]);
  // An accent typed on the Mac (with a dead key, or straight from an AZERTY keyboard) arrives
  // whole, and is typed on the device the way its own keyboard does it: Option-e, then e.
  await page.keyboard.insertText("é");
  await expect.poll(async () => (await bridgeLog()).filter((c) => c.t === "key").slice(-6).map((c) => [c.usage, c.down])).toEqual([
    [0xe2, true], [0x08, true], [0x08, false], [0xe2, false], [0x08, true], [0x08, false],
  ]);
  // An emoji has no key: it goes through the device pasteboard.
  await page.keyboard.insertText("😀");
  const { work } = await fixture();
  await expect.poll(() => JSON.parse(fs.readFileSync(path.join(work, "simctl.json"), "utf8")).pasteboard?.["AIR-0001"]).toBe("😀");
  // ⌘K is Buli's, not the device's.
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByRole("dialog").first()).toBeVisible();
  await page.keyboard.press("Escape");

  await sim(page).getByRole("button", { name: "Home", exact: true }).click();
  await expect.poll(async () => (await bridgeLog()).some((c) => c.t === "button" && c.name === "home")).toBe(true);
});

test("appearance, zoom and a screenshot that lands in the message box", async ({ page }) => {
  await open(page, first, { sim: true });
  await expect.poll(() => frames(page)).toBeGreaterThan(0);

  const appearance = sim(page).getByRole("button", { name: "Switch light or dark appearance" });
  await expect(appearance).toHaveAttribute("title", /Appearance: Light/);
  await appearance.click();
  await expect(appearance).toHaveAttribute("title", /Appearance: Dark/);

  const width = async () => (await canvas(page).boundingBox())!.width;
  const fitted = await width();
  await sim(page).getByRole("button", { name: "Zoom in" }).click();
  await expect.poll(width).toBeGreaterThan(fitted * 1.2);
  await sim(page).getByRole("button", { name: "Zoom out" }).click();
  await sim(page).getByRole("button", { name: "Zoom out" }).click();
  await expect.poll(width).toBeLessThan(fitted * 0.8);
  await sim(page).getByRole("button", { name: "Fit to panel" }).click();
  await expect.poll(width).toBe(fitted);

  await sim(page).getByRole("button", { name: "Screenshot to chat" }).click();
  await expect(toast(page)).toContainText("Screenshot added to your message");
  // Under its own name, not the name of the file on disk.
  await expect(page.locator(".composer .chip-name").first()).toHaveText(/^iPhone Air \d\d\.\d\d\.\d\d\.png$/);
  await expect(composer(page)).toBeVisible();
});

test("what Claude does on the simulator shows in the panel", async ({ page }) => {
  await open(page, first, { sim: true });
  await expect.poll(() => frames(page)).toBeGreaterThan(0);
  const before = (await bridgeLog()).length;
  // Claude taps through its tool, the way the agent process calls the daemon.
  const res = await fetch(`http://127.0.0.1:14399/mcp/${first}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer e2e" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sim_tap", arguments: { x: 360, y: 784 } } }),
  });
  const body = await res.json();
  expect(body.result.isError).toBeFalsy();
  expect(body.result.content[1].type).toBe("image");
  await expect(sim(page).getByRole("status")).toHaveText("Claude is using the simulator");
  const sent = (await bridgeLog()).slice(before).filter((c) => c.t === "touch");
  expect(sent.map((c) => c.phase)).toEqual(["down", "up"]);
  expect(sent[0].y).toBeCloseTo(0.5, 2);
  // The note goes away once Claude is done.
  await expect(sim(page).getByRole("status")).toHaveCount(0, { timeout: 6000 });
});

test("the device picker: held devices are named, another device is started on selection", async ({ page }) => {
  await open(page, second, { sim: true });
  // The only running device is held by the other session: say so, without taking it.
  await expect(sim(page)).toContainText("iPhone Air is in use");
  await expect(sim(page)).toContainText("It is held by Search focus.");
  // "Open session" goes to the session that holds it.
  await sim(page).getByRole("button", { name: "Open session" }).click();
  await expect(page.locator(".crumb.cur")).toHaveText("Search focus");
  await open(page, second, { sim: true });

  await sim(page).getByRole("button", { name: "Choose another device" }).click();
  const menu = sim(page).getByRole("menu", { name: "Devices" });
  await expect(menu).toContainText("Running");
  await expect(menu).toContainText("Available · starts when selected");
  const air = menu.getByRole("menuitem", { name: /iPhone Air/ });
  await expect(air).toBeDisabled();
  await expect(air).toContainText("In use · Search focus");
  // Watches are not iOS devices.
  await expect(menu).not.toContainText("Apple Watch");

  await menu.getByRole("menuitem", { name: /iPhone 17/ }).click();
  await expect.poll(() => frames(page)).toBeGreaterThan(0);
  await expect(sim(page).getByRole("button", { name: "Choose a device" })).toContainText("iPhone 17");
  const s = (await snapshot()).sims;
  expect(s.map((c: any) => c.name).sort()).toEqual(["iPhone 17", "iPhone Air"]);

  // Disconnecting frees the device and leaves it running: it is offered again, without a detour
  // through "stopped".
  await sim(page).getByRole("button", { name: "Choose a device" }).click();
  const texts: string[] = [];
  const watch = setInterval(async () => texts.push(await sim(page).innerText().catch(() => "")), 15);
  await sim(page).getByRole("menuitem", { name: "Disconnect" }).click();
  await expect(sim(page).getByRole("button", { name: "Connect iPhone 17" })).toBeVisible();
  clearInterval(watch);
  expect(texts.join("\n")).not.toContain("stopped");
  await expect(sim(page)).toContainText("iPhone 17 · iOS 27.2 is already running.");
  expect((await snapshot()).sims.map((c: any) => c.name)).toEqual(["iPhone Air"]);
});

test("a device that stops is reported and restarts in one click; shutting down frees it", async ({ page }) => {
  await open(page, first, { sim: true });
  await expect.poll(() => frames(page)).toBeGreaterThan(0);
  // The device goes away behind Buli's back.
  const { work } = await fixture();
  const file = path.join(work, "simctl.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const list of Object.values<any[]>(state.devices)) for (const d of list) if (d.name === "iPhone Air") d.state = "Shutdown";
  fs.writeFileSync(file, JSON.stringify(state));

  await expect(sim(page)).toContainText("iPhone Air stopped");
  await expect(sim(page)).toContainText("This session still holds it.");
  await sim(page).getByRole("button", { name: "Restart iPhone Air" }).click();
  await expect(canvas(page)).toBeVisible();
  await expect.poll(() => frames(page)).toBeGreaterThan(0);

  await sim(page).getByRole("button", { name: "Choose a device" }).click();
  await sim(page).getByRole("menuitem", { name: "Shut down iPhone Air" }).click();
  await expect(sim(page)).toContainText("No simulator connected");
  await expect.poll(async () => (await snapshot()).sims.filter((c: any) => c.sessionId === first)).toHaveLength(0);
  // The device really is off, and the one still running is offered instead.
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  expect(Object.values<any[]>(after.devices).flat().find((d) => d.name === "iPhone Air").state).toBe("Shutdown");
  await expect(sim(page).getByRole("button", { name: "Connect iPhone 17" })).toBeVisible();

  // With nothing running, the device used last in the project is offered, to be started.
  await sim(page).getByRole("button", { name: "Connect iPhone 17" }).click();
  await expect.poll(() => frames(page)).toBeGreaterThan(0);
  await sim(page).getByRole("button", { name: "Choose a device" }).click();
  await sim(page).getByRole("menuitem", { name: "Shut down iPhone 17" }).click();
  await expect(sim(page).getByRole("button", { name: "Start iPhone 17" })).toBeVisible();
  await expect(sim(page)).toContainText("iPhone 17 · iOS 27.2 was used last in this project.");
});

test("a General space has no simulator", async ({ page }) => {
  const p = await seedProject("Sim notes", [{ name: "Notes", kind: "general" }]);
  const { id } = await rpc<{ id: string }>("session.create", { sectionId: p.sections[0].id, title: "Plain chat" });
  await openAt(page, { projectId: p.projectId, sessionId: id, mode: "session" });
  await expect(page.locator(".crumb.cur")).toHaveText("Plain chat");
  await expect(sim(page)).toHaveCount(0);
});
