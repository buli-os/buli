#!/usr/bin/env node
// Scripted stand-in for `buli-sim`, the bridge to the iOS simulator. It speaks the same protocol
// (see crates/buli-daemon/native/buli-sim.m) without Xcode: one small picture as the screen, and every
// command it receives appended to a log the tests read.
//
//   BULI_FAKE_SIM_LOG       file the received commands are appended to, one JSON per line
//   BULI_FAKE_SIMCTL_STATE  state of fake-simctl.mjs: the bridge stops when its device shuts down
//   a udid containing UNSUPPORTED fails like an Xcode the bridge does not know
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const udid = process.argv[2] ?? "";
const log = process.env.BULI_FAKE_SIM_LOG ?? path.join(os.tmpdir(), `buli-fake-sim-${udid}.log`);
const W = 1206, H = 2622;
const PICTURE = Buffer.from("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", "base64");

const frame = (type, ...parts) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeUInt32BE(body.length, 1);
  process.stdout.write(Buffer.concat([head, body]));
};
const event = (e) => frame("E", Buffer.from(JSON.stringify(e)));
const u32 = (...n) => {
  const b = Buffer.alloc(4 * n.length);
  n.forEach((v, i) => b.writeUInt32BE(v, i * 4));
  return b;
};

if (udid.includes("UNSUPPORTED")) {
  event({ e: "error", code: "unsupported", message: "Missing: SimulatorKit.SimDeviceLegacyHIDClient" });
  setTimeout(() => process.exit(3), 20);
} else {
  event({ e: "ready", w: W, h: H, name: "Fake" });
  frame("J", PICTURE);

  const booted = () => {
    const file = process.env.BULI_FAKE_SIMCTL_STATE;
    if (!file) return true;
    try {
      const state = JSON.parse(fs.readFileSync(file, "utf8"));
      return Object.values(state.devices).flat().some((d) => d.udid === udid && d.state === "Booted");
    } catch {
      return true; // being rewritten: look again on the next tick
    }
  };
  setInterval(() => {
    if (booted()) return;
    event({ e: "stopped" });
    setTimeout(() => process.exit(0), 20);
  }, 150);

  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    let c;
    try {
      c = JSON.parse(line);
    } catch {
      return;
    }
    fs.appendFileSync(log, JSON.stringify(c) + "\n");
    if (c.t === "shot") {
      const longest = Math.max(W, H);
      const scale = c.maxEdge > 0 && longest > c.maxEdge ? c.maxEdge / longest : 1;
      frame("S", u32(c.id, Math.round(W * scale), Math.round(H * scale)), PICTURE);
    } else if ((c.t === "touch" && c.phase === "up") || c.t === "key" || c.t === "button" || c.t === "size") {
      frame("J", PICTURE); // the screen "changed"
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
