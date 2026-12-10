#!/usr/bin/env node
// Scripted stand-in for `xcrun simctl`: a handful of devices kept in a JSON file, and a log of
// every call. Enough for the daemon to list, boot, shut down, set the appearance, launch apps,
// open URLs and write the pasteboard, without Xcode.
//
//   BULI_FAKE_SIMCTL_STATE  the JSON file (created with a default set of devices if missing)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const file = process.env.BULI_FAKE_SIMCTL_STATE ?? path.join(os.tmpdir(), "buli-fake-simctl.json");
const fresh = () => ({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [{ udid: "IPAD-0003", name: "iPad Air 11-inch (M4)", state: "Shutdown", isAvailable: true }],
    "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [
      { udid: "AIR-0001", name: "iPhone Air", state: "Booted", isAvailable: true },
      { udid: "IP17-0002", name: "iPhone 17", state: "Shutdown", isAvailable: true },
    ],
    "com.apple.CoreSimulator.SimRuntime.watchOS-27-0": [{ udid: "WATCH-0004", name: "Apple Watch Series 12", state: "Booted", isAvailable: true }],
  },
  appearance: {},
  pasteboard: {},
  log: [],
});
const load = () => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fresh();
  }
};
// Written to a temporary name first: the fake bridge reads this file while we write it.
const save = (s) => {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
  fs.renameSync(tmp, file);
};
const fail = (message) => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

const args = process.argv.slice(2);
const state = load();
state.log.push(args);
const device = (udid) => Object.values(state.devices).flat().find((d) => d.udid === udid) ?? fail(`Invalid device: ${udid}`);
const [cmd, a, b, c] = args;

if (cmd === "list") {
  save(state);
  process.stdout.write(JSON.stringify({ devices: state.devices }));
} else if (cmd === "boot" || cmd === "bootstatus") {
  device(a).state = "Booted";
  // A real boot takes a while: long enough for the UI to show that it is starting.
  setTimeout(() => save(state), Number(process.env.BULI_FAKE_SIMCTL_BOOT_MS ?? 120));
} else if (cmd === "shutdown") {
  device(a).state = "Shutdown";
  save(state);
} else if (cmd === "ui" && b === "appearance") {
  device(a);
  if (c) state.appearance[a] = c;
  save(state);
  if (!c) process.stdout.write(`${state.appearance[a] ?? "light"}\n`);
} else if (cmd === "pbcopy") {
  device(a);
  let text = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => (text += d));
  process.stdin.on("end", () => {
    state.pasteboard[a] = text;
    save(state);
  });
} else if (cmd === "launch" || cmd === "terminate" || cmd === "openurl") {
  if (device(a).state !== "Booted") fail("Unable to lookup in current state: Shutdown");
  save(state);
} else {
  fail(`fake-simctl: unsupported command: ${args.join(" ")}`);
}
