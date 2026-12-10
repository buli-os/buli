import clsx from "clsx";
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, FolderGit2, LoaderCircle, RefreshCw, X } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onEvent, rpc } from "../../api";
import { layout, laneColor, refBadges, splitType, type GraphRow } from "./gitGraph";
import { useQuery, useStore } from "../../store";
import type { DiffLine, Family } from "../../types";
import type { GitCommitDetail, GitFile, GitLogCommit, GitRefs, GitStatus, GitWorktree } from "./types";
import { DiffLines } from "../../components/DiffLines";
import { DeleteDialog, type DeleteChoice, type DeletePlan } from "./GitDelete";
import { buildTree } from "../../shared/fileTree";
import { highlight } from "../../shared/highlight";

const ROW = 22;
const PAGE = 300;

type GitEvent = { type: string; [k: string]: unknown };
type MenuItem = { label: string; run?: () => void; danger?: boolean; disabled?: boolean; hint?: string } | "sep";
interface Menu {
  x: number;
  y: number;
  items: MenuItem[];
}
interface Ask {
  title: string;
  body?: React.ReactNode;
  input?: { label: string; value: string; placeholder?: string };
  check?: { label: string; value: boolean };
  confirm: string;
  danger?: boolean;
  extra?: { label: string; run: () => void };
  resolve: (v: { text: string; check: boolean } | null) => void;
}

const fmtDate = (s: number) => {
  const d = new Date(s * 1000);
  const today = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return `Today ${time}`;
  const y = new Date(today.getTime() - 86_400_000);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) }) + ` ${time}`;
};
const short = (sha: string) => sha.slice(0, 7);
const initials = (name: string) =>
  name
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");

/** Git Tree: the repository's graph, refs and working copies, with the usual git operations. */
export function GitTree({ family, focus, onOpenSession, onOpenIde, onClose }: { family: Family; /** Arrive on a checkout's local changes (`main` or a session id); `n` changes with each request. */ focus?: { checkout: string; sha?: string; n: number }; onOpenSession: (id: string) => void; /** Absent when nothing can show a checkout in an editor. */ onOpenIde?: (checkout: string) => void; onClose: () => void }) {
  const { snap, toast } = useStore();
  const spaceId = family.id;
  const [checkout, setCheckout] = useState("");
  const [view, setView] = useState<"log" | "local">("log");
  const [sel, setSel] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [grep, setGrep] = useState("");
  const [menu, setMenu] = useState<Menu | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [del, setDel] = useState<{ plan: DeletePlan; from: "branch" | "worktree"; resolve: (c: DeleteChoice | null) => void } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [wcOpen, setWcOpen] = useState(false);

  // Live refresh while the view is open.
  useEffect(() => {
    rpc("git.watch", { spaceId }).catch(() => {});
    return () => void rpc("git.unwatch", { spaceId }).catch(() => {});
  }, [spaceId]);
  const isGit = useCallback((scope?: string) => (e: GitEvent) => e.type === "git" && e.spaceId === spaceId && (!scope || e.scope === scope), [spaceId]);

  const refsQ = useQuery<GitRefs>("git.refs", { spaceId, checkout }, { live: false, reloadOn: isGit("refs") });
  const statusQ = useQuery<GitStatus>("git.status", { spaceId, checkout }, { live: false, reloadOn: isGit() });
  const log = useGitLog(spaceId, checkout, grep, isGit("refs"));
  const refs = refsQ.data;
  const status = statusQ.data;

  // A "Review & commit" request: that checkout's local changes, once the worktrees are known.
  // With a commit: that checkout's log, on the commit.
  const focused = useRef(0);
  useEffect(() => {
    if (!focus || focused.current === focus.n || !refs) return;
    focused.current = focus.n;
    const w = focus.checkout === "main" ? refs.worktrees.find((x) => x.main) : refs.worktrees.find((x) => x.sessionId === focus.checkout);
    if (w) setCheckout(w.main ? "" : w.path);
    if (focus.sha) {
      setView("log");
      setFilter("");
      setSel(focus.sha);
      log.reveal(focus.sha);
    } else setView("local");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, refs]);

  useEffect(() => {
    const t = setTimeout(() => setGrep(filter.trim()), 250);
    return () => clearTimeout(t);
  }, [filter]);

  // Close menus on outside click / Escape.
  useEffect(() => {
    const down = () => {
      setMenu(null);
      setWcOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && down();
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
    };
  }, []);

  const wc = refs?.worktrees.find((w) => w.current);
  const branch = refs?.head.branch ?? null;
  const cur = refs?.branches.find((b) => b.current);
  // Running state from the live snapshot: a session can start while the view is open.
  const running = useCallback(
    (w?: GitWorktree) => {
      if (!w) return null;
      if (w.sessionId) {
        const s = snap.sessions.find((x) => x.id === w.sessionId);
        if (s?.status === "running" && (!w.main || s.workspace !== "worktree")) return s;
      }
      if (w.main) {
        const sectionIds = new Set(snap.sections.filter((s) => s.familyId === spaceId).map((s) => s.id));
        return snap.sessions.find((s) => sectionIds.has(s.sectionId) && s.workspace !== "worktree" && s.status === "running") ?? null;
      }
      return null;
    },
    [snap.sessions, snap.sections, spaceId],
  );
  const runningHere = running(wc);

  const reloadAll = () => {
    refsQ.reload();
    statusQ.reload();
    log.reload();
  };

  const askUser = (a: Omit<Ask, "resolve">) => new Promise<{ text: string; check: boolean } | null>((resolve) => setAsk({ ...a, resolve }));

  /** Before touching the files of a working copy where Claude is working right now. */
  const guard = async (label: string) => {
    if (!runningHere) return true;
    const r = await askUser({
      title: "Claude is working in this worktree",
      body: (
        <>
          The session <b>{runningHere.title}</b> is running in <code>{wc?.main ? wc.name : wc?.rel}</code>. {label} now changes files while Claude is editing them.
          <br />
          <span className="muted">Safer: wait for the session to finish, or open it and stop the current turn first.</span>
        </>
      ),
      confirm: `${label} anyway`,
      extra: { label: "Open session", run: () => onOpenSession(runningHere.id) },
    });
    return !!r;
  };

  type OpResult = { conflict?: boolean; diverged?: boolean; notMerged?: boolean; output?: string };
  const op = async (name: string, args: Record<string, unknown>, o: { label: string; touches?: boolean; ok?: string; quiet?: boolean } = { label: name }): Promise<OpResult | null> => {
    if (o.touches && !(await guard(o.label))) return null;
    setBusy(name);
    try {
      const r = await rpc<OpResult>("git.op", { spaceId, checkout, op: name, args });
      if (r.conflict) {
        toast("Stopped on conflicts. Resolve them in Local Changes.");
        setView("local");
      } else if (o.ok && !o.quiet) toast(o.ok);
      return r;
    } catch (e) {
      toast((e as Error).message);
      return null;
    } finally {
      setBusy(null);
      reloadAll();
    }
  };

  // ---------------------------------------------------------------- actions

  const checkoutRef = async (ref: string) => op("checkout", { ref }, { label: `Checkout ${ref}`, touches: true, ok: `Checked out ${ref}` });
  const mergeRef = async (ref: string) => {
    const r = await askUser({ title: `Merge ${ref} into ${branch ?? "HEAD"}?`, check: { label: "Always create a merge commit (--no-ff)", value: false }, confirm: "Merge" });
    if (r) await op("merge", { ref, noFf: r.check }, { label: "Merging", touches: true, ok: `Merged ${ref}` });
  };
  const rebaseOnto = async (onto: string) => {
    const r = await askUser({ title: `Rebase ${branch ?? "HEAD"} onto ${onto}?`, body: "Your commits are replayed on top of it and get new hashes. Avoid it on a branch others already pulled.", confirm: "Rebase" });
    if (r) await op("rebase", { onto }, { label: "Rebasing", touches: true, ok: `Rebased onto ${onto}` });
  };
  const cherryPick = (sha: string) => op("cherryPick", { sha }, { label: "Cherry-picking", touches: true, ok: `Cherry-picked ${short(sha)}` });
  const newBranch = async (at?: string) => {
    const r = await askUser({ title: at ? `New branch at ${short(at)}` : "New branch", input: { label: "Name", value: "", placeholder: "feat/my-change" }, check: { label: "Check it out", value: true }, confirm: "Create branch" });
    if (r?.text.trim()) await op("branchCreate", { name: r.text.trim(), at, checkout: r.check }, { label: "Creating a branch", touches: r.check, ok: `Created ${r.text.trim()}` });
  };
  const newTag = async (at: string) => {
    const r = await askUser({ title: `New tag at ${short(at)}`, input: { label: "Name", value: "", placeholder: "v1.2.0" }, check: { label: "Annotated (uses the commit subject as message)", value: false }, confirm: "Create tag" });
    if (!r?.text.trim()) return;
    const c = log.commits.find((x) => x.sha === at);
    await op("tagCreate", { name: r.text.trim(), at, message: r.check ? (c?.subject ?? r.text.trim()) : undefined }, { label: "Tagging", ok: `Tagged ${r.text.trim()}` });
  };
  /** Delete a branch and/or a worktree, after showing what would be lost (asked twice if anything). */
  const deleteRefs = async (from: "branch" | "worktree", target: { branch?: string; worktree?: string }) => {
    let plan: DeletePlan;
    try {
      plan = await rpc<DeletePlan>("git.deletePlan", { spaceId, ...target });
    } catch (e) {
      return toast((e as Error).message);
    }
    const c = await new Promise<DeleteChoice | null>((resolve) => setDel({ plan, from, resolve }));
    if (!c) return;
    const what = [c.branch && `branch ${c.branch}`, c.worktree && `worktree ${plan.worktree?.name}`].filter(Boolean).join(" and ");
    setBusy("delete");
    try {
      const r = await rpc<{ needsConfirm?: boolean }>("git.op", { spaceId, op: "delete", args: c });
      if (r.needsConfirm) return toast("Something changed since the check. Try again.");
      // The working copy shown was just deleted: fall back to the main checkout.
      if (c.worktree && checkout && refs?.worktrees.find((w) => w.path === checkout)?.name === plan.worktree?.name) setCheckout("");
      toast(`Deleted ${what}`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
      reloadAll();
    }
  };
  const renameBranch = async (from: string) => {
    const r = await askUser({ title: `Rename ${from}`, input: { label: "New name", value: from }, confirm: "Rename" });
    if (r?.text.trim() && r.text.trim() !== from) await op("branchRename", { from, to: r.text.trim() }, { label: "Renaming", ok: `Renamed to ${r.text.trim()}` });
  };
  const stashPush = async () => {
    const r = await askUser({ title: "Stash local changes", input: { label: "Message", value: "", placeholder: "Optional" }, check: { label: "Include untracked files", value: true }, confirm: "Stash", body: <span className="muted">The stash list is shared by every worktree and session of this repository.</span> });
    if (r) await op("stashPush", { message: r.text, untracked: r.check }, { label: "Stashing", touches: true, ok: "Changes stashed" });
  };
  const stashDo = async (verb: "stashApply" | "stashPop" | "stashDrop", s: { sha: string; message: string }) => {
    if (verb === "stashDrop") {
      const r = await askUser({ title: "Drop this stash?", body: <>“{s.message}” is deleted for good. The stash list is shared by every worktree and session — make sure it is yours.</>, confirm: "Drop stash", danger: true });
      if (!r) return;
      return op(verb, { sha: s.sha }, { label: "Dropping", ok: "Stash dropped" });
    }
    return op(verb, { sha: s.sha }, { label: verb === "stashPop" ? "Popping a stash" : "Applying a stash", touches: true, ok: verb === "stashPop" ? "Stash popped" : "Stash applied" });
  };
  const pull = async () => {
    const r = await op("pull", {}, { label: "Pulling", touches: true, ok: "Pulled" });
    if (r?.diverged) {
      const how = await askUser({ title: "Can't fast-forward", body: `${branch} and its upstream have both moved on. Rebase your commits on top, or merge the upstream in.`, confirm: "Pull with rebase", extra: { label: "Merge", run: () => void op("pull", { merge: true }, { label: "Pulling", touches: true, ok: "Pulled (merge)" }) } });
      if (how) await op("pull", { rebase: true }, { label: "Pulling", touches: true, ok: "Pulled (rebase)" });
    }
  };
  const showSha = (sha?: string | null) => {
    if (!sha) return;
    setView("log");
    setSel(sha);
    log.reveal(sha);
  };
  const useWc = (w: GitWorktree) => {
    setCheckout(w.main ? "" : w.path);
    setSel(null);
  };
  /** Double-click on a worktree: make it the working copy shown. */
  const openWorktree = (w: GitWorktree) => {
    if (w.current) return;
    useWc(w);
    toast(`Switched to worktree ${w.name}`);
  };
  /** Double-click on a branch: switch to the worktree that has it checked out, or check it out here. */
  const openBranch = (name: string) => {
    if (name === branch) return;
    const b = refs?.branches.find((x) => x.name === name);
    const w = b?.worktree ? refs?.worktrees.find((x) => x.path === b.worktree) : undefined;
    if (w) openWorktree(w);
    else checkoutRef(name);
  };

  const openMenu = (e: React.MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    const h = items.reduce((n, i) => n + (i === "sep" ? 9 : 30), 8);
    setMenu({ x: Math.min(e.clientX, window.innerWidth - 300), y: Math.min(e.clientY, window.innerHeight - h - 8), items });
  };

  const worktreeMenu = (w: GitWorktree): MenuItem[] => [
    ...(w.sessionId ? [{ label: "Open session", run: () => onOpenSession(w.sessionId!), hint: w.sessionTitle ?? undefined }] : []),
    ...(onOpenIde ? [{ label: "Open in IDE", run: () => onOpenIde(w.main ? "main" : w.sessionId!), disabled: !w.main && !w.sessionId }] : []),
    { label: "Reveal in Finder", run: () => rpc("files.reveal", { abs: w.path }).catch((e) => toast(e.message)) },
    { label: "Copy path", run: () => navigator.clipboard.writeText(w.path).then(() => toast("Path copied")) },
    "sep",
    { label: "Show in graph", run: () => showSha(w.sha) },
    { label: "Use as working copy", run: () => useWc(w), disabled: w.current },
    "sep",
    { label: "Delete worktree…", run: () => deleteRefs("worktree", { worktree: w.path, branch: w.branch }), danger: true, disabled: w.main || w.running, hint: w.main ? "Main checkout" : w.running ? "Claude is working in it" : undefined },
  ];
  const branchMenu = (name: string): MenuItem[] => {
    const b = refs?.branches.find((x) => x.name === name);
    const isCur = name === branch;
    const elsewhere = b?.worktree && !isCur ? refs?.worktrees.find((w) => w.path === b.worktree) : undefined;
    return [
      { label: `Checkout ${name}`, run: () => checkoutRef(name), disabled: isCur || !!elsewhere, hint: elsewhere ? `In worktree ${elsewhere.name}` : undefined },
      { label: `Merge ${name} into ${branch ?? "HEAD"}`, run: () => mergeRef(name), disabled: isCur },
      { label: `Rebase ${branch ?? "HEAD"} onto ${name}…`, run: () => rebaseOnto(name), disabled: isCur || !branch },
      "sep",
      { label: "New branch from here…", run: () => newBranch(b?.sha) },
      { label: "Rename…", run: () => renameBranch(name) },
      { label: "Push", run: () => op("push", { branch: name }, { label: "Pushing", ok: `Pushed ${name}` }) },
      ...(elsewhere?.sessionId ? ["sep" as const, { label: "Open session", run: () => onOpenSession(elsewhere.sessionId!), hint: elsewhere.sessionTitle ?? undefined }] : []),
      "sep",
      { label: `Delete ${name}…`, run: () => deleteRefs("branch", { branch: name }), danger: true, disabled: isCur || !!elsewhere?.main || !!elsewhere?.running, hint: elsewhere?.running ? "Claude is working in its worktree" : elsewhere && !elsewhere.main ? `With worktree ${elsewhere.name}` : undefined },
    ];
  };
  const commitMenu = (c: GitLogCommit): MenuItem[] => {
    const locals = refBadges(c.refs, branch, new Set(), refs?.remoteNames ?? []).filter((b) => b.kind === "local" || b.kind === "worktree");
    const first = locals[0]?.name;
    return [
      first ? { label: `Checkout ${first}`, run: () => checkoutRef(first) } : { label: "Checkout this commit (detached)", run: () => checkoutRef(c.sha) },
      { label: `Merge ${first ?? short(c.sha)} into ${branch ?? "HEAD"}`, run: () => mergeRef(first ?? c.sha), disabled: c.onHead },
      { label: `Rebase ${branch ?? "HEAD"} onto ${first ?? short(c.sha)}…`, run: () => rebaseOnto(first ?? c.sha), disabled: !branch || c.sha === refs?.head.sha },
      { label: `Cherry-pick ${short(c.sha)} onto ${branch ?? "HEAD"}`, run: () => cherryPick(c.sha), disabled: c.onHead },
      "sep",
      { label: "New branch here…", run: () => newBranch(c.sha) },
      { label: "New tag here…", run: () => newTag(c.sha) },
      "sep",
      { label: "Copy SHA", run: () => navigator.clipboard.writeText(c.sha).then(() => toast("SHA copied")) },
      { label: "Copy message", run: () => navigator.clipboard.writeText(c.subject).then(() => toast("Message copied")) },
      ...(first && first !== branch ? ["sep" as const, { label: `Delete branch ${first}…`, run: () => deleteRefs("branch", { branch: first }), danger: true }] : []),
    ];
  };

  if (refsQ.error && !refs) {
    return (
      <section className="gt" aria-label="Git Tree">
        <div className="panel-empty">
          <b>Git Tree is not available</b>
          {refsQ.error}
        </div>
      </section>
    );
  }

  const changes = (status?.staged.length ?? 0) + (status?.unstaged.length ?? 0) + (status?.conflicted.length ?? 0);
  const fq = filter.trim().toLowerCase();
  const match = (s: string) => !fq || s.toLowerCase().includes(fq);

  return (
    <section className="gt" aria-label="Git Tree">
      <header className="gt-top" data-tauri-drag-region>
        <b>Git Tree</b>
        <span className="muted">{family.repo ?? family.name}</span>
        <span className="spacer" />
        <span className="muted">Working copy</span>
        <div className="gt-wc" onMouseDown={(e) => e.stopPropagation()}>
          <button className="btn sm" aria-label="Choose working copy" aria-haspopup="menu" onClick={() => setWcOpen((o) => !o)}>
            <FolderGit2 size={13} strokeWidth={1.75} />
            {wc ? (wc.main ? wc.name : wc.name) : "…"}
            <span className="muted">{branch ?? (refs?.head.sha ? short(refs.head.sha) : "")}</span>
            <ChevronDown size={12} />
          </button>
          {wcOpen && refs && (
            <div className="menu gt-wc-menu" role="menu">
              {refs.worktrees.map((w) => (
                <button key={w.path} role="menuitemradio" aria-checked={w.current} className="menu-item" onClick={() => (useWc(w), setWcOpen(false))}>
                  <FolderGit2 size={13} strokeWidth={1.75} />
                  <span className="gt-two">
                    <span>
                      {w.name} <span className="muted">· {w.branch ?? "detached"}</span>
                    </span>
                    <span className="gt-sub">{w.main ? "Main checkout" : w.sessionTitle ? `Session: ${w.sessionTitle}` : w.rel}</span>
                  </span>
                  <span className="r">{w.current && <Check size={13} />}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <button className="btn sm" disabled={!!busy} onClick={() => op("fetch", {}, { label: "Fetching", ok: "Fetched" })}>
          {busy === "fetch" ? <LoaderCircle size={13} className="gt-spin" /> : null}Fetch
        </button>
        <button className="btn sm" disabled={!!busy || !branch} onClick={pull}>
          {busy === "pull" ? <LoaderCircle size={13} className="gt-spin" /> : null}Pull
          {!!cur?.behind && (
            <span className="gt-count">
              <ArrowDown size={11} />
              {cur.behind}
            </span>
          )}
        </button>
        <button className="btn sm" disabled={!!busy || !branch} onClick={() => op("push", {}, { label: "Pushing", ok: `Pushed ${branch}` })}>
          {busy === "push" ? <LoaderCircle size={13} className="gt-spin" /> : null}Push
          {!!cur?.ahead && (
            <span className="gt-count">
              <ArrowUp size={11} />
              {cur.ahead}
            </span>
          )}
        </button>
        <button className="btn sm" disabled={!!busy} onClick={stashPush}>
          Stash
        </button>
        <button className="btn sm" disabled={!!busy} onClick={() => newBranch()}>
          Branch
        </button>
        <button className="icon-btn sm" title="Refresh" aria-label="Refresh" onClick={reloadAll}>
          <RefreshCw size={13} strokeWidth={1.75} className={clsx((refsQ.loading || log.loading) && "gt-spin")} />
        </button>
        <button className="icon-btn sm" title="Close Git Tree  ⌘G" aria-label="Close Git Tree" onClick={onClose}>
          <X size={14} />
        </button>
      </header>

      <div className="gt-body">
        <aside className="gt-refs">
          <button className={clsx("gt-ref", view === "local" && "on")} onClick={() => setView("local")}>
            <span className="grow">Local Changes</span>
            {changes > 0 && <span className="gt-meta">{changes}</span>}
          </button>
          <button className={clsx("gt-ref", view === "log" && "on")} onClick={() => setView("log")}>
            <span className="grow">All Commits</span>
          </button>
          <input className="gt-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter" aria-label="Filter refs and commits" />
          {refs && (
            <RefsPanel
              refs={refs}
              match={match}
              running={running}
              onWorktree={(w) => showSha(w.sha)}
              onWorktreeMenu={(e, w) => openMenu(e, worktreeMenu(w))}
              onWorktreeOpen={openWorktree}
              onBranch={(_name, sha) => showSha(sha)}
              onBranchOpen={openBranch}
              onBranchMenu={(e, name) => openMenu(e, branchMenu(name))}
              onRemote={(sha) => showSha(sha)}
              onRemoteMenu={(e, name) =>
                openMenu(e, [
                  { label: `Checkout ${name}`, run: () => checkoutRef(name) },
                  { label: `Merge ${name} into ${branch ?? "HEAD"}`, run: () => mergeRef(name) },
                  { label: `Rebase ${branch ?? "HEAD"} onto ${name}…`, run: () => rebaseOnto(name), disabled: !branch },
                ])
              }
              onTag={(sha) => showSha(sha)}
              onTagMenu={(e, t) =>
                openMenu(e, [
                  { label: "Show in graph", run: () => showSha(t.sha) },
                  { label: `Checkout ${t.name} (detached)`, run: () => checkoutRef(t.name) },
                  { label: "Push tag", run: () => op("tagPush", { name: t.name }, { label: "Pushing", ok: `Pushed ${t.name}` }) },
                  "sep",
                  { label: `Delete ${t.name}…`, danger: true, run: async () => (await askUser({ title: `Delete tag ${t.name}?`, body: "Only the local tag is deleted.", confirm: "Delete", danger: true })) && op("tagDelete", { name: t.name }, { label: "Deleting", ok: `Deleted ${t.name}` }) },
                ])
              }
              onStash={(sha) => showSha(sha)}
              onStashMenu={(e, s) =>
                openMenu(e, [
                  { label: "Apply", run: () => stashDo("stashApply", s) },
                  { label: "Pop", run: () => stashDo("stashPop", s) },
                  "sep",
                  { label: "Drop…", danger: true, run: () => stashDo("stashDrop", s) },
                ])
              }
            />
          )}
        </aside>

        <div className="gt-center">
          {refs?.state && <OpBanner state={refs.state} busy={!!busy} onDo={(what) => op(what, {}, { label: what === "abort" ? "Aborting" : "Continuing", touches: true, ok: what === "abort" ? "Aborted" : "Done" })} onLocal={() => setView("local")} />}
          {view === "log" ? (
            <>
              <CommitList log={log} refs={refs} selected={sel} onSelect={setSel} onMenu={(e, c) => openMenu(e, commitMenu(c))} onOpenBranch={openBranch} flat={!!grep} />
              {sel && <CommitDetail key={sel} spaceId={spaceId} sha={sel} refs={refs} />}
            </>
          ) : (
            <LocalChanges spaceId={spaceId} checkout={checkout} status={status} refs={refs} op={op} askUser={askUser} onMenu={openMenu} editor={!!onOpenIde} onOpenIde={onOpenIde && wc && (wc.main || wc.sessionId) ? () => onOpenIde(wc.main ? "main" : wc.sessionId!) : undefined} />
          )}
        </div>
      </div>

      {menu && (
        <div className="menu ctx-menu" role="menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
          {menu.items.map((it, i) =>
            it === "sep" ? (
              <div key={i} className="menu-sep" />
            ) : (
              <button
                key={i}
                role="menuitem"
                className={clsx("menu-item", it.disabled && "disabled", it.danger && "gt-danger")}
                disabled={it.disabled}
                onClick={() => {
                  setMenu(null);
                  it.run?.();
                }}
              >
                {it.label}
                {it.hint && <span className="r">{it.hint}</span>}
              </button>
            ),
          )}
        </div>
      )}

      {ask && <AskDialog ask={ask} onDone={() => setAsk(null)} />}
      {del && (
        <DeleteDialog
          plan={del.plan}
          from={del.from}
          onDone={(c) => {
            del.resolve(c);
            setDel(null);
          }}
        />
      )}
    </section>
  );
}

/* ---------------------------------------------------------------- log data */

function useGitLog(spaceId: string, checkout: string, q: string, isRefs: (e: GitEvent) => boolean) {
  const [commits, setCommits] = useState<GitLogCommit[]>([]);
  const [more, setMore] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [loading, setLoading] = useState(true);
  const [revealN, setRevealN] = useState<{ sha: string; n: number } | null>(null);
  const seq = useRef(0);

  const load = useCallback(
    async (n: number) => {
      const mine = ++seq.current;
      setLoading(true);
      try {
        const r = await rpc<{ commits: GitLogCommit[]; more: boolean }>("git.log", { spaceId, checkout, skip: 0, limit: n, q });
        if (mine !== seq.current) return;
        setCommits(r.commits);
        setMore(r.more);
      } catch {
        /* the refs query shows the error */
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    },
    [spaceId, checkout, q],
  );

  useEffect(() => {
    setLimit(PAGE);
    load(PAGE);
  }, [load]);
  const limitRef = useRef(limit);
  limitRef.current = limit;
  const isRefsRef = useRef(isRefs);
  isRefsRef.current = isRefs;
  useEffect(() => onEvent((e) => isRefsRef.current(e) && load(limitRef.current)), [load]);

  return {
    commits,
    more,
    loading,
    reload: () => load(limitRef.current),
    loadMore: () => {
      if (!more || loading) return;
      const n = limitRef.current + PAGE;
      setLimit(n);
      load(n);
    },
    revealN,
    reveal: (sha: string) => setRevealN({ sha, n: Date.now() }),
  };
}
type GitLog = ReturnType<typeof useGitLog>;

/* ---------------------------------------------------------------- refs panel */

function RefsPanel(p: {
  refs: GitRefs;
  match: (s: string) => boolean;
  running: (w?: GitWorktree) => unknown;
  onWorktree: (w: GitWorktree) => void;
  onWorktreeOpen: (w: GitWorktree) => void;
  onWorktreeMenu: (e: React.MouseEvent, w: GitWorktree) => void;
  onBranch: (name: string, sha: string) => void;
  onBranchOpen: (name: string) => void;
  onBranchMenu: (e: React.MouseEvent, name: string) => void;
  onRemote: (sha: string) => void;
  onRemoteMenu: (e: React.MouseEvent, name: string) => void;
  onTag: (sha: string) => void;
  onTagMenu: (e: React.MouseEvent, t: GitRefs["tags"][number]) => void;
  onStash: (sha: string) => void;
  onStashMenu: (e: React.MouseEvent, s: GitRefs["stashes"][number]) => void;
}) {
  const { refs, match } = p;
  const [closed, setClosed] = useState<Set<string>>(() => new Set(["remotes", "tags"]));
  const toggle = (k: string) =>
    setClosed((c) => {
      const n = new Set(c);
      n.has(k) ? n.delete(k) : n.add(k);
      return n;
    });
  const Section = ({ id, title, count, children }: { id: string; title: string; count: number; children: React.ReactNode }) =>
    count === 0 ? null : (
      <div className="gt-sec">
        <button className="gt-sec-h" onClick={() => toggle(id)} aria-expanded={!closed.has(id)}>
          {closed.has(id) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
          {title}
        </button>
        {!closed.has(id) && children}
      </div>
    );

  // Branches grouped by their first `prefix/`.
  const branches = refs.branches.filter((b) => match(b.name)).sort((a, b) => a.name.localeCompare(b.name));
  const groups = new Map<string, typeof branches>();
  for (const b of branches) {
    const k = b.name.includes("/") ? b.name.split("/")[0] : "";
    groups.set(k, [...(groups.get(k) ?? []), b]);
  }
  const remotes = refs.remotes.filter((r) => match(r.name));
  const worktrees = refs.worktrees.filter((w) => match(`${w.name} ${w.branch ?? ""} ${w.sessionTitle ?? ""}`));
  const tags = refs.tags.filter((t) => match(t.name));
  const stashes = refs.stashes.filter((s) => match(s.message));

  const branchRow = (b: GitRefs["branches"][number], label: string, depth: number) => (
    <button key={b.name} className={clsx("gt-ref", b.current && "cur")} style={{ paddingLeft: 8 + depth * 14 }} onClick={() => p.onBranch(b.name, b.sha)} onDoubleClick={() => p.onBranchOpen(b.name)} onContextMenu={(e) => p.onBranchMenu(e, b.name)} title={b.upstream ? `${b.name} → ${b.upstream}` : b.name}>
      {b.current ? <Check size={12} className="gt-check" /> : <span className="gt-ico-pad" />}
      <span className="grow">{label}</span>
      {b.worktree && !b.current && <FolderGit2 size={11} strokeWidth={1.75} className="muted" />}
      {(b.ahead > 0 || b.behind > 0) && (
        <span className="gt-meta">
          {b.ahead > 0 && `↑${b.ahead}`}
          {b.behind > 0 && ` ↓${b.behind}`}
        </span>
      )}
    </button>
  );

  return (
    <div className="gt-refs-body">
      <Section id="worktrees" title="Worktrees" count={worktrees.length}>
        {worktrees.map((w) => {
          const run = p.running(w);
          return (
            <button key={w.path} className={clsx("gt-ref", w.current && "cur")} onClick={() => p.onWorktree(w)} onDoubleClick={() => p.onWorktreeOpen(w)} onContextMenu={(e) => p.onWorktreeMenu(e, w)} title={w.path}>
              <FolderGit2 size={12} strokeWidth={1.75} className="gt-ico" />
              <span className="grow">
                {w.name} <span className="muted">· {w.branch ?? "detached"}</span>
              </span>
              {run ? <span className="gt-dot live" title="Claude is working here" /> : w.sessionId && !w.main ? <span className="gt-dot" title={`Session: ${w.sessionTitle}`} /> : null}
            </button>
          );
        })}
      </Section>
      <Section id="branches" title="Branches" count={branches.length}>
        {[...groups.entries()].map(([k, list]) =>
          k === "" ? (
            list.map((b) => branchRow(b, b.name, 0))
          ) : (
            <Fragment key={k}>
              <button className="gt-ref gt-group" onClick={() => toggle(`b:${k}`)}>
                {closed.has(`b:${k}`) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                <span className="grow">{k}/</span>
              </button>
              {!closed.has(`b:${k}`) && list.map((b) => branchRow(b, b.name.slice(k.length + 1), 1))}
            </Fragment>
          ),
        )}
      </Section>
      <Section id="remotes" title="Remotes" count={remotes.length}>
        {remotes.map((r) => (
          <button key={r.name} className="gt-ref" style={{ paddingLeft: 22 }} onClick={() => p.onRemote(r.sha)} onContextMenu={(e) => p.onRemoteMenu(e, r.name)}>
            <span className="grow">{r.name}</span>
          </button>
        ))}
      </Section>
      <Section id="tags" title="Tags" count={tags.length}>
        {tags.map((t) => (
          <button key={t.name} className="gt-ref" style={{ paddingLeft: 22 }} onClick={() => p.onTag(t.sha)} onContextMenu={(e) => p.onTagMenu(e, t)}>
            <span className="grow">{t.name}</span>
          </button>
        ))}
      </Section>
      <Section id="stashes" title="Stashes" count={stashes.length}>
        {stashes.map((s) => (
          <button key={s.sha} className="gt-ref" style={{ paddingLeft: 22 }} onClick={() => p.onStash(s.sha)} onContextMenu={(e) => p.onStashMenu(e, s)} title={`${s.ref} · ${s.message}`}>
            <span className="grow">{s.message.replace(/^On [^:]+: /, "")}</span>
            <span className="gt-meta">{fmtAgo(s.at)}</span>
          </button>
        ))}
      </Section>
    </div>
  );
}

const fmtAgo = (s: number) => {
  const m = Math.round((Date.now() / 1000 - s) / 60);
  if (m < 60) return `${Math.max(1, m)}m`;
  if (m < 60 * 24) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
};

/* ---------------------------------------------------------------- graph */

function Rails({ row, gap }: { row: GraphRow; gap: number }) {
  const x = (l: number) => 8 + l * gap;
  const mid = ROW / 2;
  const c = laneColor(row.lane);
  const w = x(row.width - 1) + 10;
  return (
    <svg width={w} height={ROW} className="gt-rails" aria-hidden>
      {row.through.map((l) => (
        <line key={`t${l}`} x1={x(l)} y1={0} x2={x(l)} y2={ROW} stroke={laneColor(l)} />
      ))}
      {row.fromAbove && <line x1={x(row.lane)} y1={0} x2={x(row.lane)} y2={mid} stroke={c} />}
      {row.toBelow && <line x1={x(row.lane)} y1={mid} x2={x(row.lane)} y2={ROW} stroke={c} />}
      {row.mergesIn.map((l) => (
        <path key={`m${l}`} d={`M${x(l)} 0 Q${x(l)} ${mid} ${x(row.lane)} ${mid}`} stroke={laneColor(l)} />
      ))}
      {row.forksOut.map((l) => (
        <path key={`f${l}`} d={`M${x(row.lane)} ${mid} Q${x(l)} ${mid} ${x(l)} ${ROW}`} stroke={laneColor(l)} />
      ))}
      {row.merge ? (
        <>
          <circle cx={x(row.lane)} cy={mid} r={5} className="gt-ring" stroke={c} />
          <path d={`M${x(row.lane) - 2.2} ${mid - 1} l2.2 2.2 l2.2 -2.2`} stroke={c} strokeWidth={1.3} />
        </>
      ) : (
        <circle cx={x(row.lane)} cy={mid} r={3} fill={c} stroke="none" />
      )}
    </svg>
  );
}

function CommitList({ log, refs, selected, onSelect, onMenu, onOpenBranch, flat }: { log: GitLog; refs?: GitRefs; selected: string | null; onSelect: (sha: string) => void; onMenu: (e: React.MouseEvent, c: GitLogCommit) => void; onOpenBranch: (name: string) => void; flat: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(600);
  const { commits } = log;
  const rows = useMemo(() => layout(commits).rows, [commits]);
  const maxW = rows.reduce((m, r) => Math.max(m, r.width), 0);
  const gap = maxW > 16 ? 7 : 11;
  const withWt = useMemo(() => new Set((refs?.branches ?? []).filter((b) => b.worktree).map((b) => b.name)), [refs]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Bring a revealed commit into view.
  useEffect(() => {
    if (!log.revealN || !box.current) return;
    const i = commits.findIndex((c) => c.sha === log.revealN!.sha);
    if (i < 0) return;
    const el = box.current;
    if (i * ROW < el.scrollTop || (i + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, i * ROW - el.clientHeight / 3);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [log.revealN, commits]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const i = commits.findIndex((c) => c.sha === selected);
    const n = Math.max(0, Math.min(commits.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
    if (commits[n]) {
      onSelect(commits[n].sha);
      log.reveal(commits[n].sha);
    }
  };

  const first = Math.max(0, Math.floor(top / ROW) - 15);
  const last = Math.min(commits.length, Math.ceil((top + height) / ROW) + 15);

  return (
    <div
      className="gt-log"
      ref={box}
      tabIndex={0}
      onKeyDown={onKey}
      onScroll={(e) => {
        const el = e.currentTarget;
        setTop(el.scrollTop);
        if (el.scrollTop + el.clientHeight > el.scrollHeight - ROW * 40) log.loadMore();
      }}
      role="listbox"
      aria-label="Commits"
    >
      {!log.loading && commits.length === 0 && <div className="panel-empty">{flat ? "No commit matches the filter." : "No commits yet."}</div>}
      <div style={{ height: commits.length * ROW, position: "relative" }}>
        {commits.slice(first, last).map((c, k) => {
          const i = first + k;
          const [type, rest] = splitType(c.subject);
          const badges = refBadges(c.refs, refs?.head.branch ?? null, withWt, refs?.remoteNames ?? []);
          return (
            <div
              key={c.sha}
              role="option"
              aria-selected={c.sha === selected}
              className={clsx("gt-row", c.sha === selected && "sel", !c.onHead && "dim")}
              style={{ top: i * ROW }}
              onClick={() => onSelect(c.sha)}
              onDoubleClick={() => {
                // The row's own branch: the one shown, else its first worktree or local branch.
                const b = badges.find((x) => x.kind === "head" || x.kind === "worktree" || x.kind === "local");
                if (b) onOpenBranch(b.name);
              }}
              onContextMenu={(e) => {
                onSelect(c.sha);
                onMenu(e, c);
              }}
              data-sha={c.sha}
            >
              {!flat && <Rails row={rows[i]} gap={gap} />}
              <span className="gt-msg">
                {badges.map((b) => (
                  <span
                    key={b.kind + b.name}
                    className={clsx("gt-badge", b.kind)}
                    onDoubleClick={(e) => {
                      if (b.kind !== "worktree" && b.kind !== "local" && b.kind !== "head") return;
                      e.stopPropagation();
                      onOpenBranch(b.name);
                    }}
                    title={b.kind === "worktree" ? "Double-click to switch to its worktree" : b.kind === "local" ? `Double-click to check out ${b.name}` : undefined}
                  >
                    {b.kind === "head" && <Check size={10} strokeWidth={2.5} />}
                    {b.kind === "worktree" && <FolderGit2 size={10} strokeWidth={2} />}
                    {b.name}
                  </span>
                ))}
                {type && <b>{type}</b>}
                {rest}
                {c.hasBody && <span className="gt-more">↩</span>}
              </span>
              <span className="gt-author">
                <span className="gt-av">{initials(c.author)}</span>
                {c.author}
              </span>
              <span className="gt-sha">{short(c.sha)}</span>
              <span className="gt-date">{fmtDate(c.at)}</span>
            </div>
          );
        })}
      </div>
      {log.more && <div className="gt-loading">Loading more…</div>}
    </div>
  );
}

/* ---------------------------------------------------------------- commit detail */

function CommitDetail({ spaceId, sha, refs }: { spaceId: string; sha: string; refs?: GitRefs }) {
  const [tab, setTab] = useState<"commit" | "changes" | "tree">(() => (sessionStorage.getItem("gt-tab") as "commit" | "changes" | "tree") ?? "changes");
  useEffect(() => sessionStorage.setItem("gt-tab", tab), [tab]);
  const q = useQuery<GitCommitDetail>("git.show", { spaceId, sha }, { live: false });
  const d = q.data;
  const badges = d ? refBadges(d.refs, refs?.head.branch ?? null, new Set(), refs?.remoteNames ?? []) : [];

  return (
    <div className="gt-detail">
      <div className="tabs">
        {(["commit", "changes", "tree"] as const).map((t) => (
          <button key={t} className={clsx("tab", tab === t && "active")} onClick={() => setTab(t)}>
            {t === "commit" ? "Commit" : t === "changes" ? "Changes" : "File Tree"}
            {t === "changes" && d && <span className="c">{d.files.length}</span>}
          </button>
        ))}
        <span className="spacer" />
        {d && (
          <span className="gt-detail-meta">
            <b>{d.author}</b> <span className="gt-sha">{short(d.sha)}</span> {fmtDate(d.at)}
          </span>
        )}
      </div>
      {q.error && <div className="panel-empty">{q.error}</div>}
      {d && tab === "commit" && (
        <div className="gt-commit">
          <span>SHA</span>
          <span className="gt-mono">{d.sha}</span>
          <span>Parents</span>
          <span className="gt-mono">{d.parents.map(short).join("  ") || "—"}</span>
          <span>Author</span>
          <span>
            {d.author} &lt;{d.email}&gt; · {new Date(d.at * 1000).toLocaleString()}
          </span>
          {(d.committer !== d.author || d.committedAt !== d.at) && (
            <>
              <span>Committer</span>
              <span>
                {d.committer} · {new Date(d.committedAt * 1000).toLocaleString()}
              </span>
            </>
          )}
          {badges.length > 0 && (
            <>
              <span>Refs</span>
              <span>
                {badges.map((b) => (
                  <span key={b.kind + b.name} className={clsx("gt-badge", b.kind)}>
                    {b.name}
                  </span>
                ))}
              </span>
            </>
          )}
          <span>Message</span>
          <pre className="gt-message">{d.message}</pre>
        </div>
      )}
      {d && tab === "changes" && <CommitChanges spaceId={spaceId} detail={d} />}
      {d && tab === "tree" && <CommitTree spaceId={spaceId} sha={d.sha} />}
    </div>
  );
}

function FileRow({ f, on, onClick, children, onDoubleClick, onContextMenu }: { f: GitFile; on: boolean; onClick: () => void; children?: React.ReactNode; onDoubleClick?: () => void; onContextMenu?: (e: React.MouseEvent) => void }) {
  return (
    <div role="button" tabIndex={0} className={clsx("gt-file", on && "on")} onClick={onClick} onDoubleClick={onDoubleClick} onContextMenu={onContextMenu} title={f.from ? `${f.from} → ${f.path}` : f.path}>
      <span className={clsx("gt-st", f.kind === "?" ? "A" : f.kind)}>{f.kind}</span>
      <span className="gt-path">{f.path}</span>
      {children}
    </div>
  );
}

function CommitChanges({ spaceId, detail }: { spaceId: string; detail: GitCommitDetail }) {
  const [path, setPath] = useState(detail.files[0]?.path);
  const diff = useQuery<DiffLine[]>(path ? "git.showDiff" : null, { spaceId, sha: detail.sha, path }, { live: false });
  return (
    <div className="gt-split">
      <div className="gt-files">
        {detail.files.length === 0 && <div className="panel-empty">No file changes.</div>}
        {detail.files.map((f) => (
          <FileRow key={f.path} f={f} on={f.path === path} onClick={() => setPath(f.path)} />
        ))}
      </div>
      <div className="gt-diff diff">{diff.data && (diff.data.length ? <DiffLines lines={diff.data} /> : <div className="panel-empty">No textual diff (binary file, or only its mode changed).</div>)}</div>
    </div>
  );
}

function CommitTree({ spaceId, sha }: { spaceId: string; sha: string }) {
  const q = useQuery<{ paths: string[]; truncated: boolean }>("git.tree", { spaceId, sha }, { live: false });
  const tree = useMemo(() => buildTree(q.data?.paths ?? []), [q.data]);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [file, setFile] = useState<string>();
  const blob = useQuery<{ text?: string; binary?: boolean; tooLarge?: boolean; size?: number }>(file ? "git.blob" : null, { spaceId, sha, path: file }, { live: false });
  const render = (n: ReturnType<typeof buildTree>, depth: number): React.ReactNode =>
    n.children.map((c) => (
      <Fragment key={c.path}>
        <button
          className={clsx("tr-row", file === c.path && "on")}
          style={{ paddingLeft: 8 + depth * 12 }}
          onClick={() =>
            c.dir
              ? setOpen((o) => {
                  const s = new Set(o);
                  s.has(c.path) ? s.delete(c.path) : s.add(c.path);
                  return s;
                })
              : setFile(c.path)
          }
        >
          {c.dir ? <ChevronRight size={12} className={clsx("chev", open.has(c.path) && "open")} /> : <span style={{ width: 12 }} />}
          <span className="tr-name">{c.name}</span>
        </button>
        {c.dir && open.has(c.path) && render(c, depth + 1)}
      </Fragment>
    ));
  const lang = file?.split(".").pop() ?? "";
  return (
    <div className="gt-split">
      <div className="gt-files">
        {render(tree, 0)}
        {q.data?.truncated && <div className="panel-empty">Showing the first 20,000 files.</div>}
      </div>
      <div className="gt-diff code">
        {!file && <div className="panel-empty">Pick a file to see it as of {short(sha)}.</div>}
        {blob.data?.binary && <div className="panel-empty">Binary file — not shown.</div>}
        {blob.data?.tooLarge && <div className="panel-empty">File too large to display.</div>}
        {blob.data?.text != null &&
          blob.data.text
            .replace(/\n$/, "")
            .split("\n")
            .slice(0, 20000)
            .map((l, i) => (
              <div key={i} className="cl">
                <span className="ln">{i + 1}</span>
                <span className="lc">{highlight(l, lang)}</span>
              </div>
            ))}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- conflicts */

function OpBanner({ state, busy, onDo, onLocal }: { state: NonNullable<GitRefs["state"]>; busy: boolean; onDo: (what: "abort" | "continue" | "skip") => void; onLocal: () => void }) {
  const what = state.op === "cherry-pick" ? "Cherry-pick" : state.op === "rebase" ? "Rebase" : state.op === "merge" ? "Merge" : "Revert";
  return (
    <div className="gt-banner" role="status">
      <b>{what} in progress</b>
      <span className="muted">
        {state.op === "rebase" && state.step ? `Step ${state.step} of ${state.total} · ` : ""}
        {state.op === "merge" && state.message ? `${state.message} · ` : ""}
        {state.conflicted ? `${state.conflicted} conflicted file${state.conflicted > 1 ? "s" : ""}` : "No conflicts left"}
      </span>
      <span className="spacer" />
      {state.conflicted > 0 && (
        <button className="btn sm" onClick={onLocal}>
          Show conflicts
        </button>
      )}
      <button className="btn sm" disabled={busy} onClick={() => onDo("abort")}>
        Abort {what.toLowerCase()}
      </button>
      {(state.op === "rebase" || state.op === "cherry-pick") && (
        <button className="btn sm" disabled={busy} onClick={() => onDo("skip")}>
          Skip commit
        </button>
      )}
      <button className="btn sm primary" disabled={busy || state.conflicted > 0} onClick={() => onDo("continue")} title={state.conflicted > 0 ? "Resolve and mark every conflicted file first" : undefined}>
        Continue {what.toLowerCase()}
      </button>
    </div>
  );
}

/* ---------------------------------------------------------------- local changes */

type Op = (name: string, args: Record<string, unknown>, o?: { label: string; touches?: boolean; ok?: string; quiet?: boolean }) => Promise<unknown>;
type AskFn = (a: Omit<Ask, "resolve">) => Promise<{ text: string; check: boolean } | null>;

function LocalChanges({ spaceId, checkout, status, refs, op, askUser, onMenu, editor, onOpenIde }: { spaceId: string; checkout: string; status?: GitStatus; refs?: GitRefs; op: Op; askUser: AskFn; onMenu: (e: React.MouseEvent, items: MenuItem[]) => void; /** Whether an editor exists at all; `onOpenIde` is also absent for a checkout it cannot show. */ editor: boolean; onOpenIde?: () => void }) {
  const { toast } = useStore();
  const [pick, setPick] = useState<{ path: string; staged: boolean } | null>(null);
  const [msg, setMsg] = useState("");
  const [amend, setAmend] = useState(false);
  const [gen, setGen] = useState<{ state: "idle" | "busy" | "error"; error?: string; last?: string; prev?: string }>({ state: "idle" });
  const genSeq = useRef(0);
  const [committing, setCommitting] = useState(false);
  const staged = status?.staged ?? [];
  const unstaged = status?.unstaged ?? [];
  const conflicted = status?.conflicted ?? [];

  // Keep a selection that still exists.
  useEffect(() => {
    if (!status) return;
    const all = [...conflicted.map((f) => ({ path: f.path, staged: false })), ...unstaged.map((f) => ({ path: f.path, staged: false })), ...staged.map((f) => ({ path: f.path, staged: true }))];
    if (!pick || !all.some((x) => x.path === pick.path && x.staged === pick.staged)) setPick(all[0] ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const diff = useQuery<DiffLine[]>(pick ? "git.statusDiff" : null, { spaceId, checkout, path: pick?.path, staged: pick?.staged }, { live: false, reloadOn: (e) => e.type === "git" && e.spaceId === spaceId });

  const stage = (paths: string[]) => op("stage", { paths }, { label: "Staging", touches: true, quiet: true });
  const unstage = (paths: string[]) => op("unstage", { paths }, { label: "Unstaging", touches: true, quiet: true });
  const discard = async (paths: string[]) => {
    const r = await askUser({ title: paths.length === 1 ? `Discard changes to ${paths[0]}?` : `Discard changes to ${paths.length} files?`, body: "Unstaged edits are lost; new files are deleted. This cannot be undone.", confirm: "Discard", danger: true });
    if (r) await op("discard", { paths }, { label: "Discarding", touches: true, ok: "Changes discarded" });
  };

  const generate = async () => {
    if (gen.state === "busy") {
      genSeq.current++;
      setGen({ state: "idle", last: gen.last, prev: gen.prev });
      return;
    }
    if (msg.trim() && msg !== gen.last) {
      const r = await askUser({ title: "Replace your message?", body: "Claude writes a new one from the staged changes.", confirm: "Replace" });
      if (!r) return;
    }
    const mine = ++genSeq.current;
    setGen({ state: "busy", prev: msg });
    try {
      const r = await rpc<{ message: string; omitted: string[] }>("git.suggestMessage", { spaceId, checkout, amend });
      if (mine !== genSeq.current) return;
      setMsg(r.message);
      setGen({ state: "idle", last: r.message, prev: msg });
      if (r.omitted.length) toast(`Not sent to Claude: ${r.omitted.join(", ")}`);
    } catch (e) {
      if (mine === genSeq.current) setGen({ state: "error", error: (e as Error).message, prev: msg });
    }
  };

  const commit = async () => {
    setCommitting(true);
    const r = (await op("commit", { message: msg, amend }, { label: "Committing", touches: true, ok: amend ? "Commit amended" : "Committed" })) as { output?: string } | null;
    setCommitting(false);
    if (r) {
      setMsg("");
      setAmend(false);
      setGen({ state: "idle" });
    }
  };

  const fileMenu = (e: React.MouseEvent, f: GitFile, isStaged: boolean) =>
    onMenu(e, [
      isStaged ? { label: "Unstage", run: () => unstage([f.path]) } : { label: f.kind === "U" ? "Mark resolved" : "Stage", run: () => stage([f.path]) },
      ...(!isStaged && f.kind !== "U" ? [{ label: "Discard changes…", danger: true, run: () => discard([f.path]) }] : []),
      "sep",
      ...(editor ? [{ label: "Open in IDE", run: () => onOpenIde?.(), disabled: !onOpenIde }] : []),
      { label: "Reveal in Finder", run: () => refs && rpc("files.reveal", { abs: `${refs.dir}/${f.path}` }).catch((err) => toast(err.message)) },
      { label: "Copy path", run: () => navigator.clipboard.writeText(f.path).then(() => toast("Path copied")) },
    ]);

  const list = (files: GitFile[], isStaged: boolean, action: { label: string; run: (p: string) => void }) =>
    files.map((f) => (
      <FileRow key={f.path} f={f} on={pick?.path === f.path && pick.staged === isStaged} onClick={() => setPick({ path: f.path, staged: isStaged })} onDoubleClick={() => action.run(f.path)} onContextMenu={(e) => fileMenu(e, f, isStaged)}>
        <button
          className="btn sm gt-file-act"
          onClick={(e) => {
            e.stopPropagation();
            action.run(f.path);
          }}
        >
          {action.label}
        </button>
      </FileRow>
    ));

  const canCommit = (staged.length > 0 || amend) && conflicted.length === 0 && (msg.trim().length > 0 || amend) && !committing;

  return (
    <div className="gt-split gt-local">
      <div className="gt-files gt-stage">
        {conflicted.length > 0 && (
          <>
            <div className="gt-files-h">
              <b>Conflicted</b>
              <span className="spacer" />
              {onOpenIde && (
                <button className="btn sm" onClick={onOpenIde}>
                  Open in IDE
                </button>
              )}
            </div>
            {list(conflicted, false, { label: "Mark resolved", run: (p) => stage([p]) })}
          </>
        )}
        <div className="gt-files-h">
          <b>Unstaged</b>
          <span className="spacer" />
          <button className="btn sm" disabled={!unstaged.length} onClick={() => discard(unstaged.map((f) => f.path))}>
            Discard…
          </button>
          <button className="btn sm" disabled={!unstaged.length} onClick={() => stage(unstaged.map((f) => f.path))}>
            Stage all
          </button>
        </div>
        <div className="gt-files-list">
          {unstaged.length === 0 && <div className="gt-none">Nothing to stage</div>}
          {list(unstaged, false, { label: "Stage", run: (p) => stage([p]) })}
        </div>
        <div className="gt-files-h">
          <b>Staged</b>
          <span className="spacer" />
          <button className="btn sm" disabled={!staged.length} onClick={() => unstage(staged.map((f) => f.path))}>
            Unstage all
          </button>
        </div>
        <div className="gt-files-list grow">
          {staged.length === 0 && <div className="gt-none">Stage files to commit them</div>}
          {list(staged, true, { label: "Unstage", run: (p) => unstage([p]) })}
        </div>
        <div className="gt-commitbox">
          <div className={clsx("gt-msgbox", gen.state === "busy" && "busy")}>
            {gen.state === "busy" ? (
              <div className="gt-skel" aria-label="Writing a commit message">
                <span style={{ width: "70%" }} />
                <span style={{ width: "40%" }} />
              </div>
            ) : (
              <textarea
                value={msg}
                onChange={(e) => setMsg(e.target.value)}
                placeholder={amend ? "Leave empty to keep the last message" : "Commit message"}
                aria-label="Commit message"
                onKeyDown={(e) => {
                  if (e.metaKey && !e.ctrlKey && e.key === "Enter" && canCommit) {
                    e.preventDefault();
                    commit();
                  } else if (e.metaKey && !e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "m") {
                    e.preventDefault();
                    if (staged.length || amend) generate();
                  }
                }}
              />
            )}
            <button className="btn sm gt-gen" disabled={gen.state !== "busy" && !staged.length && !amend} title={staged.length || amend ? "Write a message from the staged changes  ⌘⇧M" : "Stage files first"} onClick={generate}>
              {gen.state === "busy" ? (
                <>
                  <LoaderCircle size={12} className="gt-spin" />
                  Stop
                </>
              ) : gen.state === "error" ? (
                "Retry"
              ) : (
                "Generate"
              )}
            </button>
          </div>
          {gen.state === "error" && <div className="gt-gen-err">Couldn't generate a message: {gen.error}</div>}
          <div className="gt-commit-row">
            <label className="gt-check-l">
              <input type="checkbox" checked={amend} onChange={(e) => setAmend(e.target.checked)} /> Amend last commit
            </label>
            {gen.last && msg === gen.last && gen.prev !== undefined && (
              <button
                className="btn sm"
                onClick={() => {
                  setMsg(gen.prev ?? "");
                  setGen({ state: "idle" });
                }}
              >
                Undo
              </button>
            )}
            <span className="spacer" />
            <button className="btn sm primary" disabled={!canCommit} onClick={commit} title="⌘↩">
              {committing && <LoaderCircle size={12} className="gt-spin" />}
              {amend ? "Amend commit" : `Commit ${staged.length} file${staged.length === 1 ? "" : "s"}`}
            </button>
          </div>
        </div>
      </div>
      <div className="gt-diff diff">
        {pick && (
          <div className="diff-head">
            <span style={{ fontWeight: 500 }}>{pick.path}</span>
            <span className="muted">{pick.staged ? "Staged" : conflicted.some((f) => f.path === pick.path) ? "Conflicted" : "Unstaged"}</span>
          </div>
        )}
        {!pick && <div className="panel-empty">{status ? "Working tree clean." : "Reading…"}</div>}
        {pick && diff.data && (diff.data.length ? <DiffLines lines={diff.data} /> : <div className="panel-empty">No textual diff (binary file, or only its mode changed).</div>)}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- dialog */

function AskDialog({ ask, onDone }: { ask: Ask; onDone: () => void }) {
  const [text, setText] = useState(ask.input?.value ?? "");
  const [check, setCheck] = useState(ask.check?.value ?? false);
  const close = (v: { text: string; check: boolean } | null) => {
    ask.resolve(v);
    onDone();
  };
  return (
    <div className="confirm" onMouseDown={() => close(null)}>
      <div className="confirm-box" role="alertdialog" aria-label={ask.title} onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === "Escape" && close(null)}>
        <h3>{ask.title}</h3>
        {ask.body && <p>{ask.body}</p>}
        {ask.input && (
          <input
            autoFocus
            aria-label={ask.input.label}
            value={text}
            placeholder={ask.input.placeholder}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && close({ text, check })}
          />
        )}
        {ask.check && (
          <label className="gt-check-l">
            <input type="checkbox" checked={check} onChange={(e) => setCheck(e.target.checked)} /> {ask.check.label}
          </label>
        )}
        <div className="confirm-foot">
          {ask.extra && (
            <button
              className="btn sm"
              onClick={() => {
                close(null);
                ask.extra!.run();
              }}
            >
              {ask.extra.label}
            </button>
          )}
          <span className="spacer" />
          <button className="btn sm" onClick={() => close(null)}>
            Cancel
          </button>
          <button autoFocus={!ask.input} className={clsx("btn sm", ask.danger ? "danger-btn" : "primary")} onClick={() => close({ text, check })}>
            {ask.confirm}
          </button>
        </div>
      </div>
    </div>
  );
}

