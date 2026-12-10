import { createContext, useContext, useMemo } from "react";
import type { Capabilities, BuliModule, ModuleCtx } from "./types";

interface Host {
  /** The modules that are on and apply to the current space. */
  modules: BuliModule[];
  ctx: ModuleCtx;
}

const HostCtx = createContext<Host | null>(null);

export const ModulesProvider = HostCtx.Provider;

export function useModules(): Host {
  const h = useContext(HostCtx);
  if (!h) throw new Error("useModules outside of ModulesProvider");
  return h;
}

/** A capability to call, or undefined when no module that is on provides it: hide the link then. */
export function useCapability<K extends keyof Capabilities>(name: K): ((payload: Capabilities[K]) => void) | undefined {
  const { modules, ctx } = useModules();
  return useMemo(() => capability(modules, ctx, name), [modules, ctx, name]);
}

export function capability<K extends keyof Capabilities>(modules: BuliModule[], ctx: ModuleCtx, name: K): ((payload: Capabilities[K]) => void) | undefined {
  const run = modules.find((m) => m.provides?.[name])?.provides?.[name];
  return run && ((payload) => run(ctx, payload));
}

/** The host, or null where none is mounted (a transcript shown outside the app's frame). */
export const useModulesMaybe = (): Host | null => useContext(HostCtx);
