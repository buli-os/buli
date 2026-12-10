import { describe, expect, it } from "vitest";
import { clampPanel, fitSize, groupDevices, specialKey, streamWidth, toNormalized, wheelPoint, zoomStep, type SimDevice } from "../sim";

describe("fitSize", () => {
  const iphone = { w: 1206, h: 2622 };
  it("fits a tall phone by its height and keeps the proportions", () => {
    const s = fitSize({ w: 440, h: 700 }, iphone);
    expect(s.h).toBe(644);
    expect(s.w).toBe(296);
    expect(s.w / s.h).toBeCloseTo(1206 / 2622, 2);
  });
  it("fits by the width when the panel is the narrow side", () => {
    expect(fitSize({ w: 200, h: 2000 }, iphone)).toEqual({ w: 144, h: 313 });
  });
  it("never shows the device larger than its own pixels", () => {
    expect(fitSize({ w: 4000, h: 4000 }, { w: 320, h: 480 })).toEqual({ w: 320, h: 480 });
  });
  it("has nothing to show before the device size is known", () => {
    expect(fitSize({ w: 440, h: 700 }, { w: 0, h: 0 })).toEqual({ w: 0, h: 0 });
  });
});

describe("zoomStep", () => {
  it("moves in quarter steps", () => {
    expect(zoomStep(1, 1)).toBe(1.25);
    expect(zoomStep(1, -1)).toBe(0.75);
    expect(zoomStep(1.25, -1)).toBe(1);
  });
  it("stops at the limits", () => {
    expect(zoomStep(3, 1)).toBe(3);
    expect(zoomStep(0.4, -1)).toBe(0.4);
    expect(zoomStep(0.5, -1)).toBe(0.4);
  });
});

describe("toNormalized", () => {
  const rect = { left: 100, top: 50, width: 300, height: 600 };
  it("turns a pointer position into a fraction of the screen", () => {
    expect(toNormalized(250, 350, rect)).toEqual({ x: 0.5, y: 0.5 });
    expect(toNormalized(100, 50, rect)).toEqual({ x: 0, y: 0 });
  });
  it("gives the same fraction whatever the zoom", () => {
    const zoomed = { left: 100, top: 50, width: 600, height: 1200 };
    expect(toNormalized(100 + 150, 50 + 300, zoomed)).toEqual({ x: 0.25, y: 0.25 });
    expect(toNormalized(100 + 75, 50 + 150, rect)).toEqual({ x: 0.25, y: 0.25 });
  });
  it("keeps a drag that leaves the screen on its edge", () => {
    expect(toNormalized(0, 9999, rect)).toEqual({ x: 0, y: 1 });
  });
  it("survives a screen that is not laid out yet", () => {
    expect(toNormalized(10, 10, { left: 0, top: 0, width: 0, height: 0 })).toEqual({ x: 0, y: 0 });
  });
});

describe("streamWidth", () => {
  it("asks for the pixels actually shown, in steps", () => {
    expect(streamWidth(296, 2, 1206)).toBe(600);
    expect(streamWidth(300, 2, 1206)).toBe(600);
    expect(streamWidth(301, 2, 1206)).toBe(720);
  });
  it("never asks for more than the device has", () => {
    expect(streamWidth(900, 2, 1206)).toBe(1206);
  });
});

describe("clampPanel", () => {
  it("keeps the panel between its minimum and 60 % of the window", () => {
    expect(clampPanel(100, 1440)).toBe(340);
    expect(clampPanel(500, 1440)).toBe(500);
    expect(clampPanel(2000, 1440)).toBe(864);
    expect(clampPanel(500, 400)).toBe(340);
  });
});

describe("specialKey", () => {
  it("sends editing and navigation keys as keys", () => {
    expect(specialKey({ key: "Enter" })).toBe(40);
    expect(specialKey({ key: "Backspace" })).toBe(42);
    expect(specialKey({ key: "ArrowLeft" })).toBe(80);
    expect(specialKey({ key: "Tab" })).toBe(43);
    expect(specialKey({ key: "Escape" })).toBe(41);
  });
  it("leaves text to the field that reads it", () => {
    expect(specialKey({ key: "a" })).toBeNull();
    expect(specialKey({ key: "é" })).toBeNull();
    expect(specialKey({ key: " " })).toBeNull();
    expect(specialKey({ key: "Dead" })).toBeNull();
  });
  it("leaves shortcuts and keys pressed while composing to Buli and the system", () => {
    expect(specialKey({ key: "Enter", metaKey: true })).toBeNull();
    expect(specialKey({ key: "Backspace", ctrlKey: true })).toBeNull();
    expect(specialKey({ key: "Enter", isComposing: true })).toBeNull();
    expect(specialKey({ key: "Shift" })).toBeNull();
    expect(specialKey({ key: "F5" })).toBeNull();
  });
});

describe("wheelPoint", () => {
  const rect = { width: 300, height: 600 };
  it("drags the finger against the scroll, like a trackpad", () => {
    expect(wheelPoint({ x: 0.5, y: 0.5 }, 0, 120, rect)).toEqual({ x: 0.5, y: 0.3 });
    expect(wheelPoint({ x: 0.5, y: 0.5 }, 0, -120, rect)).toEqual({ x: 0.5, y: 0.7 });
  });
  it("stays inside the screen", () => {
    expect(wheelPoint({ x: 0.5, y: 0.5 }, 0, 9000, rect).y).toBe(0.02);
    expect(wheelPoint({ x: 0.5, y: 0.5 }, -9000, 0, rect).x).toBe(0.98);
  });
});

describe("groupDevices", () => {
  it("separates what is running from what would be started", () => {
    const d = (udid: string, state: string): SimDevice => ({ udid, name: udid, runtime: "iOS 27.2", state });
    const g = groupDevices([d("a", "booted"), d("b", "shutdown"), d("c", "booting")]);
    expect(g.running.map((x) => x.udid)).toEqual(["a", "c"]);
    expect(g.available.map((x) => x.udid)).toEqual(["b"]);
  });
});
