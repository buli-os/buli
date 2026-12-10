import clsx from "clsx";
import { ChevronDown, FolderGit2, MessageSquarePlus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "../../api";
import { relTime } from "../../lib";
import { useStore } from "../../store";
import type { Attachment, Excerpt, Family, Session, SessionOptions } from "../../types";
import type { Checkout } from "./types";
import { ChatBody, ChatComposer } from "../../components/SideChat";
import { Composer } from "../../components/Composer";
import { ExcerptChip } from "../../components/ExcerptChip";

const lastKey = (spaceId: string) => `buli.ideChat.${spaceId}`;

/**
 * The chat beside the IDE: ask about the code it shows. Lines selected in a file arrive as
 * excerpts above the message box and go with the next message. Each chat is a real Claude
 * conversation, run in the checkout the IDE had open when it started, kept per space and out of
 * the sidebar.
 */
export function IdeChat({ family, checkout, excerpts, onRemoveExcerpt, onSent, focus, files, onClose }: {
  family: Family;
  checkout: Checkout;
  excerpts: Excerpt[];
  onRemoveExcerpt: (i: number) => void;
  onSent: () => void;
  /** Bumped when an excerpt is added: the message box takes the focus. */
  focus: number;
  files: () => Promise<string[]>;
  onClose: () => void;
}) {
  const { snap, act } = useStore();
  const all = (snap.modules?.ide as { chats?: Session[] } | undefined)?.chats;
  const chats = useMemo(() => (all ?? []).filter((c) => c.spaceId === family.id), [all, family.id]);
  // null: a new chat, created by its first message.
  const [chatId, setChatId] = useState<string | null>(() => localStorage.getItem(lastKey(family.id)));
  const chat = chats.find((c) => c.id === chatId) ?? null;
  const [history, setHistory] = useState(false);
  const root = useRef<HTMLElement>(null);

  useEffect(() => {
    if (chatId) localStorage.setItem(lastKey(family.id), chatId);
    else localStorage.removeItem(lastKey(family.id));
  }, [chatId, family.id]);
  useEffect(() => {
    if (focus) root.current?.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
  }, [focus]);
  useEffect(() => {
    if (!history) return;
    const close = (e: MouseEvent) => !(e.target as HTMLElement).closest(".ichat-hist") && setHistory(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [history]);

  const send = async (text: string, options?: SessionOptions, attachments?: Attachment[], whenBusy?: "interrupt" | "queue") => {
    let id = chat?.id;
    if (!id) {
      const r = await act(rpc<{ id: string }>("ide.chatCreate", { spaceId: family.id, checkoutId: checkout.id, ...(options ?? {}) }));
      if (!r) return;
      id = r.id;
      setChatId(id);
    }
    const ok = await act(rpc("session.send", { id, text, ...(attachments?.length ? { attachments } : {}), ...(excerpts.length ? { excerpts } : {}), ...(whenBusy ? { whenBusy } : {}) }));
    if (ok !== undefined) onSent();
  };
  const remove = async (c: Session) => {
    await act(rpc("session.delete", { id: c.id, removeWorktree: false }), "Chat deleted");
    if (c.id === chatId) setChatId(null);
  };
  const where = chat?.cwd ? chat.cwd.split("/").slice(-2).join("/") : checkout.kind === "branch" ? `${family.repo ?? family.name} (main checkout)` : checkout.path;

  return (
    <aside className="ichat" aria-label="Chat" ref={root}>
      <header className="ichat-head">
        <div className="ichat-hist">
          <button className={clsx("ichat-title", history && "on")} onClick={() => setHistory((h) => !h)} aria-haspopup="menu" aria-label="Chat history" disabled={!chats.length}>
            <span>{chat ? chat.title : "New chat"}</span>
            {chats.length > 0 && <ChevronDown size={12} className="dim" />}
          </button>
          {history && (
            <div className="menu ichat-menu" role="menu">
              <div className="menu-label">Chats in {family.name}</div>
              {chats.map((c) => (
                <div key={c.id} className={clsx("menu-item ichat-item", c.id === chatId && "cur")}>
                  <button
                    className="ichat-pick"
                    role="menuitemradio"
                    aria-checked={c.id === chatId}
                    onClick={() => {
                      setChatId(c.id);
                      setHistory(false);
                    }}
                  >
                    <span className="ichat-t">{c.title}</span>
                    <span className="ichat-s">
                      {c.branch} · {relTime(c.updatedAt)}
                    </span>
                  </button>
                  <button className="icon-btn sm" aria-label={`Delete ${c.title}`} title="Delete chat" onClick={() => remove(c)}>
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
        <span className="spacer" />
        <button className="icon-btn sm" title="New chat" aria-label="New chat" onClick={() => setChatId(null)} disabled={!chat}>
          <MessageSquarePlus size={14} strokeWidth={1.75} />
        </button>
        <button className="icon-btn sm" title="Close chat" aria-label="Close chat" onClick={onClose}>
          <X size={14} />
        </button>
      </header>
      <div className="ichat-where" title={chat?.cwd ?? undefined}>
        <FolderGit2 size={12} strokeWidth={1.75} />
        <span>{where}</span>
        <span className="mono">{chat?.branch ?? checkout.branch}</span>
      </div>

      {chat ? (
        <ChatBody key={chat.id} chat={chat} />
      ) : (
        <div className="ichat-empty">
          <b>Ask about the code</b>
          <p>
            Select lines in a file, then press <kbd>⌘L</kbd> or “Add to Chat” to send them with your question.
          </p>
        </div>
      )}

      <div className="ichat-foot">
        {excerpts.length > 0 && (
          <div className="ichat-excerpts" aria-label="Excerpts to send">
            {excerpts.map((e, i) => (
              <ExcerptChip key={`${e.path}:${e.from}:${e.to}:${i}`} e={e} onRemove={() => onRemoveExcerpt(i)} />
            ))}
          </div>
        )}
        {chat ? <ChatComposer key={chat.id} chat={chat} onSend={send} files={files} /> : <Composer key="new" onSend={send} files={files} placeholder="Ask about this code…" autoFocus />}
      </div>
    </aside>
  );
}
