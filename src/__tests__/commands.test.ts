import { describe, expect, it } from "vitest";
import { buildCommands } from "../commands";

describe("buildCommands", () => {
  it("always offers Buli's own commands first", () => {
    const c = buildCommands(undefined, undefined);
    expect(c.slice(0, 3).map((x) => x.name)).toEqual(["clear", "model", "plan"]);
    expect(c.slice(0, 3).every((x) => x.local)).toBe(true);
  });
  it("takes the list from the CLI, including skills it does not know", () => {
    const c = buildCommands(["compact", "my-skill", "cost"], []);
    expect(c.map((x) => x.name)).toEqual(["clear", "model", "plan", "brain", "compact", "my-skill", "cost"]);
    expect(c.find((x) => x.name === "my-skill")?.description).toBe("Run this command or skill");
    expect(c.find((x) => x.name === "compact")?.args).toBe("[instructions]");
  });
  it("drops commands that only work in Claude's terminal UI", () => {
    const names = buildCommands(["rewind", "mcp", "login", "review", "custom-tui"], ["custom-tui"]).map((x) => x.name);
    expect(names).toContain("review");
    for (const n of ["rewind", "mcp", "login", "custom-tui"]) expect(names).not.toContain(n);
  });
  it("keeps a local command even if the CLI lists it as terminal-only, without duplicating it", () => {
    const names = buildCommands(["model", "clear"], ["model"]).map((x) => x.name);
    expect(names.filter((n) => n === "model")).toHaveLength(1);
  });
  it("offers the project's own commands and skills before the CLI has reported them", () => {
    const c = buildCommands(undefined, undefined, [{ name: "release", description: "Bump the version", args: "[version]", source: "project" }, { name: "plan", description: "mine", source: "user" }]);
    const r = c.find((x) => x.name === "release");
    expect(r).toMatchObject({ description: "Bump the version (project)", args: "[version]" });
    expect(c.find((x) => x.name === "plan")?.local).toBe(true);
    expect(c.filter((x) => x.name === "release")).toHaveLength(1);
  });
});
