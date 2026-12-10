import { Code2 } from "lucide-react";
import type { BuliModule, ScreenProps } from "../types";
import { Ide } from "./Ide";
import "./styles.css";

/** What an `open` asks for: a checkout (`main` by default), a file in it, or Search in files. */
interface Request {
  checkout?: string;
  path?: string;
  line?: number;
  search?: boolean;
}

function Screen({ ctx, space, request }: ScreenProps) {
  const r = (request?.value ?? {}) as Request;
  const checkout = r.checkout ?? "main";
  return (
    <Ide
      key={`${space.id}-${checkout}`}
      family={space}
      initialCheckout={checkout}
      target={request && r.path ? { path: r.path, line: r.line, n: request.n } : undefined}
      search={request && r.search ? request.n : 0}
      onClose={ctx.close}
    />
  );
}

export const ide: BuliModule = {
  id: "ide",
  name: "IDE",
  description: "Browse, search and edit the files of a space, with a chat next to the code.",
  offNote: "Files open in your default editor instead.",
  icon: Code2,
  Screen,
  nav: { label: "IDE", slot: "tools", hint: "⌘E", toggle: true },
  commands: [{ id: "ide", label: "Open IDE", hint: "⌘E", icon: Code2, run: (ctx) => ctx.open("ide") }],
  shortcuts: [
    { key: "e", run: (ctx) => (ctx.mode === "ide" ? ctx.close() : ctx.open("ide")) },
    // Search in files: the IDE handles it while open; elsewhere it opens on the search.
    { key: "k", shift: true, run: (ctx) => (ctx.mode === "ide" ? false : ctx.open("ide", { request: { search: true } })) },
  ],
  provides: { "editor.open": (ctx, p) => ctx.open("ide", { request: p }) },
};
