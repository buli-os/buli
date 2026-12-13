import { PanelLeft } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "./api";
import { Automations } from "./components/Automations";
import { CommandPalette, type Jump } from "./components/CommandPalette";
import { Home } from "./components/Home";
import { NewProject, type NewProjectInput } from "./components/NewProject";
import { EphemeralChat } from "./components/EphemeralChat";
import { NewSession, type NewSessionInput } from "./components/NewSession";
import { ReviewInbox } from "./components/ReviewInbox";
import { SidePanel } from "./components/SidePanel";
import { onAnySideOpen, openSide, type SideKind } from "./sideBus";
import { SessionView } from "./components/Session";
import { Settings, type SettingsTab } from "./components/Settings";
import { Sidebar, type Mode, type ProjectPane } from "./components/Sidebar";
import { capability, ModulesProvider } from "./modules/host";
import { INTERVIEW_MESSAGE, onOpenBrain } from "./brain";
import { activeModules } from "./modules/registry";
import type { ModuleCtx, OpenOptions, StartSession } from "./modules/types";
import { liveSessions } from "./sessionActions";
import { StoreProvider, useQuery, useStore } from "./store";
import type { Attachment, AttentionItem, Phase, Project, SessionOptions } from "./types";

export default function App() {
  return (
    <StoreProvider
      fallback={({ error, retry }) => (
        <div className="boot" role="status">
          <div className="boot-box">
            <b>Buli</b>
            {error ? (
              <>
                <p>{error}</p>
                <button className="btn sm" onClick={retry}>
                  Try again
                </button>
              </>
            ) : (
              <p>Connecting to the background service…</p>
            )}
          </div>
        </div>
      )}
    >
      <Shell />
    </StoreProvider>
  );
}

interface UiState {
  projectId?: string;
  familyByProject?: Record<string, string>;
  sessionId?: string;
  mode?: Mode;
  /** What each module remembers, by module id then space id. */
  moduleState?: Record<string, Record<string, Record<string, unknown>>>;
  sidebarHidden?: boolean;
  rightOpen?: boolean;
  /** The side panel of a session: its width, and whether it is widened over most of the window. */
  sideWidth?: number;
  sideExpanded?: boolean;
  /** The screen last open in each space, so switching back to it lands where the user left. */
  viewByFamily?: Record<string, SpaceView>;
}

const noState: Record<string, unknown> = {};

interface SpaceView {
  mode: Mode;
  sessionId?: string;
}

function Shell() {
  const { snap, act } = useStore();
  const saved = snap.settings.ui as UiState;
  const [ui, setUi] = useState<UiState>(() => {
    const deep = new URLSearchParams(location.search).get("session");
    return deep ? { ...saved, sessionId: deep, mode: "session" } : saved;
  });
  const [palette, setPalette] = useState(false);
  const [settings, setSettings] = useState<SettingsTab | null>(null);
  const [newProject, setNewProject] = useState(false);
  /** The last thing each module's screen was asked to show, by module id. */
  const [requests, setRequests] = useState<Record<string, { n: number; value: unknown }>>({});
  const requestSeq = useRef(0);
  const [newSession, setNewSession] = useState<null | ({ sectionId?: string; attachments?: Attachment[]; options?: SessionOptions } & StartSession)>(null);
  const [ephemeral, setEphemeral] = useState(false);
  const [designMode, setDesignMode] = useState(false);
  /** A session created a moment ago: its message box takes the focus once it shows. */
  const [fresh, setFresh] = useState<string>();
  const [jump, setJump] = useState<{ sessionId: string; phase?: Phase | null; seq?: number; n: number }>();

  // Persist where the user is, so a refresh or relaunch lands on the same screen.
  const persist = useRef(0);
  const patch = useCallback((p: Partial<UiState> | ((cur: UiState) => Partial<UiState>)) => {
    setUi((cur) => {
      const next = { ...cur, ...(typeof p === "function" ? p(cur) : p) };
      clearTimeout(persist.current);
      persist.current = window.setTimeout(() => rpc("settings.set", { key: "ui", value: next }).catch(() => {}), 250);
      return next;
    });
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = snap.settings.theme;
  }, [snap.settings.theme]);

  // A tab asked for (Run, a shortcut, the simulator button) shows the side panel.
  useEffect(() => onAnySideOpen(() => patch({ rightOpen: true })), [patch]);
  // The brain chip of a conversation opens its file in Settings.
  useEffect(() => onOpenBrain(() => setSettings("brain")), []);

  // ---- Resolve the selection against what actually exists.
  const openSession = snap.sessions.find((s) => s.id === ui.sessionId);
  const sessionSection = openSession && snap.sections.find((s) => s.id === openSession.sectionId);
  const sessionFamily = sessionSection && snap.families.find((f) => f.id === sessionSection.familyId);

  const project = snap.projects.find((p) => p.id === ui.projectId) ?? snap.projects[0];
  const families = useMemo(() => snap.families.filter((f) => f.projectId === project?.id), [snap.families, project?.id]);
  const family = families.find((f) => f.id === ui.familyByProject?.[project?.id ?? ""]) ?? families[0];
  const familyIds = useMemo(() => new Set(families.map((f) => f.id)), [families]);
  const sections = useMemo(() => snap.sections.filter((s) => familyIds.has(s.familyId)), [snap.sections, familyIds]);
  const sectionIds = useMemo(() => new Set(sections.map((s) => s.id)), [sections]);
  const sessions = useMemo(() => snap.sessions.filter((s) => sectionIds.has(s.sectionId)), [snap.sessions, sectionIds]);
  // Overview and "Recent" leave archived sessions out; the sidebar shows them under its Archived filter.
  const activeSessions = useMemo(() => liveSessions(sessions), [sessions]);
  const familySections = family ? sections.filter((s) => s.familyId === family.id) : [];
  // The badge counts the same items the Needs review screen lists.
  const attention = useQuery<AttentionItem[]>(project ? "attention.list" : null, { projectId: project?.id });

  // The modules that are on, in a space they apply to.
  const modules = useMemo(() => activeModules(snap.settings.modules, family), [snap.settings.modules, family]);

  let mode: Mode = ui.mode ?? "home";
  const inSession = mode === "session" && openSession && sessionFamily?.projectId === project?.id;
  if (mode === "session" && !inSession) mode = "home";
  // A module's screen shows only while the module is on; the app's own need nothing but a space.
  const screen = modules.find((m) => m.id === mode);
  if (!["session", "home", "inbox", "autos"].includes(mode) && !screen) mode = "home";
  if (mode === "autos" && !family) mode = "home";

  // The module whose screen was open is gone (turned off): stay on the overview, also once it is back.
  useEffect(() => {
    if (ui.mode && ui.mode !== mode && !["session", "home", "inbox", "autos"].includes(ui.mode)) patch({ mode });
  }, [ui.mode, mode, patch]);

  // Remember the screen open in the current space, to come back to it after switching away.
  useEffect(() => {
    if (!family) return;
    const view: SpaceView = { mode, ...(mode === "session" ? { sessionId: ui.sessionId } : {}) };
    const cur = ui.viewByFamily?.[family.id];
    if (cur && cur.mode === view.mode && cur.sessionId === view.sessionId) return;
    patch({ viewByFamily: { ...ui.viewByFamily, [family.id]: view } });
  }, [family, mode, ui.sessionId, ui.viewByFamily, patch]);

  /** The screen to show on arriving in a space: the one left there, or its overview. */
  const viewOf = useCallback((id: string): Partial<UiState> => {
    const v = ui.viewByFamily?.[id];
    return v ? { mode: v.mode, ...(v.sessionId ? { sessionId: v.sessionId } : {}) } : { mode: "home" };
  }, [ui.viewByFamily]);

  const setFamily = useCallback(
    (id: string, keepMode?: boolean) => {
      // A space created a moment ago may not be in the snapshot yet: it belongs to the open project.
      const pid = snap.families.find((x) => x.id === id)?.projectId ?? project?.id;
      if (!pid) return;
      // Another space resumes where it was left; the current one goes back to its overview.
      const view = keepMode ? {} : id === family?.id ? { mode: "home" as Mode } : viewOf(id);
      patch({ projectId: pid, familyByProject: { ...ui.familyByProject, [pid]: id }, ...view });
    },
    [snap.families, project?.id, family?.id, ui.familyByProject, viewOf, patch],
  );

  /** Switch project, back to the space and screen it was left on. */
  const setProject = useCallback(
    (id: string) => {
      if (id === project?.id) return patch({ mode: "home" });
      const fid = ui.familyByProject?.[id] ?? snap.families.find((f) => f.projectId === id)?.id;
      patch({ projectId: id, ...(fid ? viewOf(fid) : { mode: "home" as Mode }) });
    },
    [project?.id, ui.familyByProject, snap.families, viewOf, patch],
  );

  /** A project as the sidebar will show it once switched to. */
  const paneOf = (pr: Project): ProjectPane => {
    const fams = snap.families.filter((f) => f.projectId === pr.id);
    const fam = fams.find((f) => f.id === ui.familyByProject?.[pr.id]) ?? fams[0];
    const secs = snap.sections.filter((s) => fams.some((f) => f.id === s.familyId));
    const ids = new Set(secs.map((s) => s.id));
    const view = fam ? viewOf(fam.id) : {};
    return { project: pr, families: fams, family: fam, sections: secs, sessions: snap.sessions.filter((s) => ids.has(s.sectionId)), mode: view.mode ?? "home", sessionId: view.sessionId };
  };

  const select = useCallback(
    (sessionId: string, j?: { phase?: Phase | null; seq?: number }) => {
      const s = snap.sessions.find((x) => x.id === sessionId);
      const sec = s && snap.sections.find((x) => x.id === s.sectionId);
      const f = sec && snap.families.find((x) => x.id === sec.familyId);
      if (!s || !f) return;
      patch({ projectId: f.projectId, familyByProject: { ...ui.familyByProject, [f.projectId]: f.id }, sessionId, mode: "session" });
      if (j && (j.phase || j.seq !== undefined)) setJump({ sessionId, phase: j.phase, seq: j.seq, n: Date.now() });
    },
    [snap, ui.familyByProject, patch],
  );

  // ---- What the modules see of the app.
  const setModuleState = useCallback(
    (moduleId: string, spaceId: string, p: Record<string, unknown>) =>
      patch((cur) => ({ moduleState: { ...cur.moduleState, [moduleId]: { ...cur.moduleState?.[moduleId], [spaceId]: { ...cur.moduleState?.[moduleId]?.[spaceId], ...p } } } })),
    [patch],
  );

  const openModule = useCallback(
    (moduleId: string, o?: OpenOptions) => {
      setRequests((r) => ({ ...r, [moduleId]: { n: ++requestSeq.current, value: o?.request } }));
      const f = o?.spaceId ? snap.families.find((x) => x.id === o.spaceId) : undefined;
      const spaceId = f?.id ?? family?.id;
      if (o?.state && spaceId) setModuleState(moduleId, spaceId, o.state);
      patch((cur) => ({ ...(f ? { projectId: f.projectId, familyByProject: { ...cur.familyByProject, [f.projectId]: f.id } } : {}), mode: moduleId }));
    },
    [snap.families, family?.id, setModuleState, patch],
  );

  const closeModule = useCallback(() => patch({ mode: openSession && sessionFamily?.id === family?.id ? "session" : "home" }), [openSession, sessionFamily?.id, family?.id, patch]);

  const ctx = useMemo<ModuleCtx>(
    () => ({
      snap,
      // Read by the modules only once a project exists (the first-run screen shows none of them).
      project: project as ModuleCtx["project"],
      space: family,
      mode,
      open: openModule,
      close: closeModule,
      openSession: (id) => select(id),
      startSession: (st) => setNewSession(st),
      openSettings: (tab) => setSettings(tab),
    }),
    [snap, project, family, mode, openModule, closeModule, select],
  );
  const host = useMemo(() => ({ modules, ctx }), [modules, ctx]);
  /** Show a file of a session's checkout in the editor; undefined when no module provides one. */
  const openEditor = useMemo(() => capability(modules, ctx, "editor.open"), [modules, ctx]);

  const createProject = async (p: NewProjectInput) => {
    const r = await act(rpc<{ id: string; firstSpaceId?: string }>("project.create", { ...p }), "Project created");
    if (!r) return;
    setNewProject(false);
    patch({ projectId: r.id, mode: "home", ...(r.firstSpaceId ? { familyByProject: { ...ui.familyByProject, [r.id]: r.firstSpaceId } } : {}) });
  };

  const createSession = async (s: NewSessionInput) => {
    const { firstMessage, ...params } = s;
    const r = await act(rpc<{ id: string }>("session.create", { ...params, ...(newSession?.options ?? {}), ...(newSession?.params ?? {}) }));
    if (!r) return;
    setNewSession(null);
    // Created in another space: show that space, where the session is listed.
    const spaceId = sections.find((x) => x.id === s.sectionId)?.familyId;
    patch({ sessionId: r.id, mode: "session", ...(spaceId && project && spaceId !== family?.id ? { familyByProject: { ...ui.familyByProject, [project.id]: spaceId } } : {}) });
    setFresh(r.id);
    const attachments = newSession?.attachments ?? [];
    if (firstMessage?.trim() || attachments.length) act(rpc("session.send", { id: r.id, text: firstMessage?.trim() ?? "", ...(attachments.length ? { attachments } : {}) }));
  };

  // ---- Keyboard shortcuts.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // Already handled, by the code editor say (⌘G finds next there, ⇧⌘K deletes a line).
      if (e.defaultPrevented) return;
      // Tab / ⇧Tab: next / previous space of the project, in sidebar order. Bare Tab leaves text
      // fields and dialogs alone (it still moves the focus there); ⌃Tab works everywhere.
      if (e.key === "Tab" && !e.metaKey && !e.altKey && families.length > 1) {
        const el = document.activeElement as HTMLElement | null;
        const typing = !!el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable || !!el.closest(".xterm"));
        const inDialog = !!document.querySelector(".overlay, [role=dialog]");
        if (e.ctrlKey || (!typing && !inDialog)) {
          e.preventDefault();
          const i = Math.max(0, families.findIndex((f) => f.id === family?.id));
          const next = families[(i + (e.shiftKey ? -1 : 1) + families.length) % families.length];
          setFamily(next.id);
          return;
        }
      }
      // ⌘1–9: projects.
      const digit = /^Digit[1-9]$/.test(e.code) ? Number(e.code.slice(5)) : 0;
      if (digit && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        const pr = snap.projects[digit - 1];
        if (!pr) return;
        e.preventDefault();
        if (pr.id !== project?.id) setProject(pr.id);
        return;
      }
      if (!e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      // The modules' own shortcuts come first; one that declines leaves the key alone.
      const shortcut = modules.flatMap((m) => m.shortcuts ?? []).find((sc) => sc.key === k && !!sc.shift === e.shiftKey);
      if (shortcut) {
        if (shortcut.run(ctx) !== false) e.preventDefault();
        return;
      }
      if (k === "k" && !e.shiftKey) {
        e.preventDefault();
        setPalette((v) => !v);
      } else if (k === "n" && !e.shiftKey) {
        e.preventDefault();
        if (family) setNewSession({});
      } else if (k === "n" && e.shiftKey) {
        e.preventDefault();
        if (family) setEphemeral(true);
      } else if (e.shiftKey && (k === "o" || k === "r" || k === "a")) {
        // Rail: ⇧⌘O Overview, ⇧⌘R Needs review, ⇧⌘A Automations.
        e.preventDefault();
        patch({ mode: k === "o" ? "home" : k === "r" ? "inbox" : "autos" });
      } else if (k === "l" && e.shiftKey) {
        e.preventDefault();
        act(rpc("settings.set", { key: "theme", value: snap.settings.theme === "light" ? "dark" : "light" }));
      } else if (k === ",") {
        e.preventDefault();
        setSettings((v) => (v ? null : "agents"));
      } else if (k === "b" && !e.shiftKey) {
        e.preventDefault();
        patch({ sidebarHidden: !ui.sidebarHidden });
      } else if (mode === "session" && openSession && family?.kind === "dev" && ((e.shiftKey && ["d", "b", "f"].includes(k)) || (k === "j" && !e.shiftKey))) {
        // Side panel tabs: ⇧⌘D Changes, ⇧⌘B Browser, ⇧⌘F Files, ⌘J Terminal.
        e.preventDefault();
        const kind: SideKind = k === "d" ? "changes" : k === "b" ? "browser" : k === "f" ? "files" : "terminal";
        openSide(openSession.id, { kind, focus: true });
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [family, families, mode, openSession, ui.sidebarHidden, patch, modules, ctx, setFamily, setProject, snap.projects, snap.settings.theme, act, project?.id]);

  // ---- First run: no project yet.
  if (!project) return <NewProject first onCreate={createProject} />;

  const rightOpen = ui.rightOpen !== false;
  const showSession = mode === "session" && openSession && sessionSection && sessionFamily;
  const sessionJump = jump && openSession && jump.sessionId === openSession.id ? jump : undefined;

  const sessionCheckout = openSession?.workspace === "worktree" ? openSession.id : "main";

  return (
    <ModulesProvider value={host}>
    <div className={`app${ui.sidebarHidden ? " no-sidebar" : ""}`} data-mode={mode}>
      {!ui.sidebarHidden ? (
        <Sidebar
          project={project}
          families={families}
          family={family}
          sections={sections}
          sessions={sessions}
          mode={mode}
          sessionId={showSession ? openSession.id : undefined}
          inboxCount={attention.data?.length ?? snap.attentionCount[project.id] ?? 0}
          paneOf={paneOf}
          onProject={setProject}
          onNewProject={() => setNewProject(true)}
          onFamily={(id) => setFamily(id)}
          onSelect={(id) => select(id)}
          onSessionDeleted={(id) => id === ui.sessionId && patch({ sessionId: undefined, mode: "home" })}
          onMode={(m) => patch({ mode: m })}
          onSearch={() => setPalette(true)}
          onNewSession={(sectionId) => setNewSession({ sectionId })}
          onSettings={(tab) => setSettings(tab)}
          onHide={() => patch({ sidebarHidden: true })}
        />
      ) : (
        <button className="icon-btn sb-show" onClick={() => patch({ sidebarHidden: false })} title="Show sidebar  ⌘B" aria-label="Show sidebar">
          <PanelLeft size={16} strokeWidth={1.75} />
        </button>
      )}

      <main className="main">
        {showSession && (
          <>
            <SessionView
              key={openSession.id}
              onOpenFile={openEditor && ((path, line) => openEditor({ checkout: sessionCheckout, path, line }))}
              ws={openSession}
              family={sessionFamily}
              section={sessionSection}
              rightOpen={rightOpen && !designMode}
              onToggleRight={() => patch({ rightOpen: !rightOpen })}
              onFamily={() => setFamily(sessionFamily.id)}
              onDesignMode={setDesignMode}
              onDeleted={() => patch({ sessionId: undefined, mode: "home" })}
              jump={sessionJump}
              autoFocus={fresh === openSession.id}
            />
            {sessionFamily.kind === "dev" && rightOpen && !designMode && (
              <SidePanel
                key={`side-${openSession.id}`}
                ws={openSession}
                family={sessionFamily}
                width={ui.sideWidth}
                onWidth={(w) => patch({ sideWidth: w })}
                expanded={!!ui.sideExpanded}
                onExpand={(on) => patch({ sideExpanded: on })}
                onClose={() => patch({ rightOpen: false })}
                onLocate={openEditor && ((path) => openEditor({ checkout: sessionCheckout, path }))}
                onOpenSession={(id) => select(id)}
              />
            )}
          </>
        )}
        {mode === "home" && <Home project={project} family={family} families={families} sections={sections} sessions={activeSessions} onOpen={(id) => select(id)} onFamily={(id) => setFamily(id)} onStart={(text, options, attachments) => setNewSession({ firstMessage: text, options, attachments })} />}
        {mode === "inbox" && <ReviewInbox project={project} families={families} onOpen={(id, phase) => select(id, { phase })} />}
        {screen && family && (
          <screen.Screen
            key={`${screen.id}-${family.id}`}
            ctx={ctx}
            project={project}
            space={family}
            state={ui.moduleState?.[screen.id]?.[family.id] ?? noState}
            setState={(p) => setModuleState(screen.id, family.id, p)}
            request={requests[screen.id]}
          />
        )}
        {mode === "autos" && family && <Automations key={family.id} family={family} sections={familySections} onOpenSession={(id) => select(id)} />}
      </main>

      {palette && (
        <CommandPalette
          project={project}
          family={family}
          families={families}
          sessions={family ? activeSessions.filter((s) => familySections.some((x) => x.id === s.sectionId)) : activeSessions}
          onJump={(j: Jump) => select(j.sessionId, j)}
          onFamily={(id) => setFamily(id)}
          actions={{
            newSession: () => family && setNewSession({}),
            ephemeral: () => family && setEphemeral(true),
            settings: () => setSettings("agents"),
            overview: () => patch({ mode: "home" }),
            inbox: () => patch({ mode: "inbox" }),
            automations: () => patch({ mode: "autos" }),
          }}
          onClose={() => setPalette(false)}
        />
      )}
      {ephemeral && family && <EphemeralChat family={family} onClose={() => setEphemeral(false)} />}
      {newSession && family && (
        <NewSession
          family={family}
          families={families}
          sections={sections}
          defaultSection={newSession.sectionId}
          initialTitle={newSession.title ?? (newSession.firstMessage ? newSession.firstMessage.split("\n")[0].slice(0, 60) : newSession.attachments?.[0]?.name)}
          firstMessage={newSession.firstMessage}
          editMessage={!!newSession.editMessage}
          onCreate={createSession}
          onClose={() => setNewSession(null)}
        />
      )}
      {newProject && <NewProject onCreate={createProject} onClose={() => setNewProject(false)} />}
      {settings && (
        <Settings
          initialTab={settings}
          currentProject={project.id}
          onClose={() => setSettings(null)}
          onProjectDeleted={(id) => id === project.id && patch({ projectId: undefined, mode: "home" })}
          onInterview={() => {
            setSettings(null);
            setNewSession({ title: "Brain interview", firstMessage: INTERVIEW_MESSAGE, editMessage: true });
          }}
        />
      )}
    </div>
    </ModulesProvider>
  );
}
