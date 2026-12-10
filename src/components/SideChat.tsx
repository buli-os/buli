/** A chat shown beside something else (the code in an editor, a review): its transcript and its message box. */
import { useEffect, useMemo, useRef } from "react";
import { rpc } from "../api";
import { buildCommands } from "../commands";
import { useJournal, useQuery, useStore } from "../store";
import type { Attachment, Session, SessionInfo, SessionOptions } from "../types";
import { Composer } from "./Composer";
import { Transcript } from "./Transcript";

export function ChatBody({ chat }: { chat: Session }) {
  const { act, toast } = useStore();
  const { items } = useJournal(chat.id);
  const scroller = useRef<HTMLDivElement>(null);
  const pending = items.some((i) => i.kind === "permission" && i.payload.status === "pending");
  const busy = chat.status === "running" || pending;

  useEffect(() => {
    if (chat.unread > 0) rpc("session.update", { id: chat.id, unread: false }).catch(() => {});
  }, [chat.id, chat.unread]);
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items]);

  return (
    <div className="ichat-body transcript" ref={scroller}>
      <div className="transcript-inner">
      <Transcript
        items={items}
        busy={busy}
        onResume={() => act(rpc("session.resume", { id: chat.id }))}
        onOpenArtifact={() => toast("Documents open from sessions, not from the IDE chat.")}
      />
      {busy && (
        <div className="working" role="status">
          <span className="bar" />
          {pending ? "Waiting for your permission" : "Working"}
        </div>
      )}
      </div>
    </div>
  );
}

export function ChatComposer({ chat, onSend, files, placeholder = "Ask about this code…" }: { chat: Session; onSend: (text: string, options?: SessionOptions, attachments?: Attachment[], whenBusy?: "interrupt" | "queue") => void; files?: () => Promise<string[]>; placeholder?: string }) {
  const { act } = useStore();
  const info = useQuery<SessionInfo>("session.get", { id: chat.id });
  const commands = useMemo(() => buildCommands(info.data?.meta?.slashCommands, info.data?.meta?.terminalSlashCommands, info.data?.customCommands), [info.data?.meta, info.data?.customCommands]);
  if (!info.data) return null;
  return (
    <Composer
      session={chat}
      initialDraft={info.data.draft}
      initialAttachments={info.data.draftAttachments}
      queue={info.data.queue}
      onSend={onSend}
      commands={commands}
      busy={chat.status === "running"}
      onStop={() => act(rpc("session.interrupt", { id: chat.id }))}
      files={files}
      placeholder={placeholder}
    />
  );
}
