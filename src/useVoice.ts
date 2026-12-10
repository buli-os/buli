import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Push-to-talk dictation.
 * Web: uses the browser's SpeechRecognition.
 * Desktop (Tauri): WKWebView has no Web Speech API, so the shell transcribes
 * natively (`dictation_start` / `dictation_stop`) and streams `dictation` events.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SR = any;

const getSR = (): (new () => SR) | undefined =>
  (window as unknown as { SpeechRecognition?: new () => SR; webkitSpeechRecognition?: new () => SR }).SpeechRecognition ??
  (window as unknown as { webkitSpeechRecognition?: new () => SR }).webkitSpeechRecognition;

export type VoiceState = "idle" | "listening" | "unsupported" | "error";

const isTauri = () => typeof window !== "undefined" && !!(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

type DictationEvent =
  | { type: "partial"; text: string }
  | { type: "level"; value: number }
  | { type: "status"; text: string }
  | { type: "final"; text: string }
  | { type: "error"; message: string };

const BARS = 24;
const silent = () => Array<number>(BARS).fill(0);

export function useVoice(onCommit: (text: string) => void) {
  const native = isTauri();
  const web = useWebVoice(onCommit);
  const desktop = useNativeVoice(onCommit, native);
  return native ? desktop : web;
}

/** Desktop path: the Tauri shell records and transcribes; we only mirror its events. */
function useNativeVoice(onCommit: (text: string) => void, enabled: boolean) {
  const [state, setState] = useState<VoiceState>("idle");
  const [transcript, setTranscript] = useState("");
  const [levels, setLevels] = useState<number[]>(silent);
  const [error, setError] = useState<string>();
  /** Engine status while listening, e.g. a speech model being downloaded. */
  const [notice, setNotice] = useState("");

  /** idle: nothing running. listening: key held. finishing: released, waiting for the final text. */
  const phase = useRef<"idle" | "listening" | "finishing">("idle");
  const latest = useRef("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const settle = useCallback((text: string | null, failure?: string) => {
    clearTimeout(timer.current);
    phase.current = "idle";
    latest.current = "";
    setTranscript("");
    setNotice("");
    setLevels(silent());
    if (failure) {
      setError(failure);
      setState("error");
      return;
    }
    setState("idle");
    const spoken = text?.trim();
    if (spoken) onCommitRef.current(spoken);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let off: (() => void) | undefined;
    let gone = false;
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen<DictationEvent>("dictation", ({ payload: e }) => {
        if (phase.current === "idle") return; // cancelled or stale session
        if (e.type === "partial") {
          if (phase.current !== "listening") return;
          latest.current = e.text;
          setTranscript(e.text);
        } else if (e.type === "status") {
          setNotice(e.text);
        } else if (e.type === "level") {
          if (phase.current !== "listening") return;
          const v = Math.max(0, Math.min(1, e.value));
          setLevels((prev) => [...prev.slice(1), v]);
        } else if (e.type === "final") {
          // A final while still holding means the recognizer ended on its own: send what it heard.
          settle(e.text || latest.current);
        } else if (e.type === "error") {
          settle(null, e.message);
        }
      }).then((un) => {
        if (gone) un();
        else off = un;
      }),
    );
    return () => {
      gone = true;
      off?.();
      clearTimeout(timer.current);
      if (phase.current !== "idle") {
        phase.current = "idle";
        void import("@tauri-apps/api/core").then(({ invoke }) => invoke("dictation_stop", { commit: false })).catch(() => {});
      }
    };
  }, [enabled, settle]);

  const start = useCallback(() => {
    if (phase.current !== "idle") return;
    phase.current = "listening";
    latest.current = "";
    setTranscript("");
    setError(undefined);
    setLevels(silent());
    setState("listening");
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke("dictation_start", { locale: navigator.language || "en-US" }))
      .catch((e: unknown) => {
        if (phase.current !== "idle") settle(null, `Voice input failed (${e instanceof Error ? e.message : String(e)})`);
      });
  }, [settle]);

  /** Release: stop listening; send the text unless cancelled. */
  const stop = useCallback(
    (send = true) => {
      if (phase.current !== "listening") return;
      const heard = latest.current;
      if (send) {
        phase.current = "finishing";
        setLevels(silent());
        // The shell answers with `final`; if it never does, send what we last saw.
        timer.current = setTimeout(() => settle(heard), 4000);
      } else {
        settle(null);
      }
      import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("dictation_stop", { commit: send }))
        .catch(() => {
          if (send && phase.current === "finishing") settle(heard);
        });
    },
    [settle],
  );

  return { state, transcript, levels, error, notice, start, stop, supported: state !== "unsupported" };
}

/** Browser path: Web Speech API plus a cosmetic level meter. */
function useWebVoice(onCommit: (text: string) => void) {
  const [state, setState] = useState<VoiceState>(getSR() ? "idle" : "unsupported");
  const [transcript, setTranscript] = useState("");
  const [levels, setLevels] = useState<number[]>(() => Array(24).fill(0));
  const [error, setError] = useState<string>();

  const rec = useRef<SR>(null);
  const finalText = useRef("");
  const latest = useRef("");
  const commit = useRef(false);
  const audio = useRef<{ ctx: AudioContext; stream: MediaStream; raf: number } | null>(null);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const stopMeter = () => {
    const a = audio.current;
    if (!a) return;
    cancelAnimationFrame(a.raf);
    a.stream.getTracks().forEach((t) => t.stop());
    a.ctx.close();
    audio.current = null;
    setLevels(Array(24).fill(0));
  };

  const startMeter = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        analyser.getByteFrequencyData(data);
        const bars = Array.from({ length: 24 }, (_, i) => data[i + 2] / 255);
        setLevels(bars);
        if (audio.current) audio.current.raf = requestAnimationFrame(tick);
      };
      audio.current = { ctx, stream, raf: requestAnimationFrame(tick) };
    } catch {
      /* level meter is cosmetic */
    }
  };

  const start = useCallback(() => {
    const Ctor = getSR();
    if (!Ctor) {
      setState("unsupported");
      return;
    }
    if (rec.current) return;
    finalText.current = "";
    latest.current = "";
    commit.current = false;
    setTranscript("");
    setError(undefined);

    const r: SR = new Ctor();
    r.lang = navigator.language || "en-US";
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e: SR) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) finalText.current += res[0].transcript;
        else interim += res[0].transcript;
      }
      latest.current = (finalText.current + interim).trimStart();
      setTranscript(latest.current);
    };
    r.onerror = (e: SR) => {
      if (e.error === "aborted" || e.error === "no-speech") return;
      setError(e.error === "not-allowed" ? "Microphone access was denied" : `Voice input failed (${e.error})`);
      setState("error");
    };
    r.onend = () => {
      rec.current = null;
      stopMeter();
      const text = (finalText.current || latest.current).trim();
      if (commit.current && text) onCommitRef.current(text);
      setTranscript("");
      setState((s) => (s === "error" ? s : "idle"));
    };
    rec.current = r;
    try {
      r.start();
      setState("listening");
      startMeter();
    } catch {
      rec.current = null;
    }
  }, []);

  /** Release: stop listening; send the text unless cancelled. */
  const stop = useCallback((send = true) => {
    commit.current = send;
    if (!rec.current) return;
    if (send) rec.current.stop();
    else rec.current.abort();
  }, []);

  useEffect(() => () => {
    rec.current?.abort();
    stopMeter();
  }, []);

  return { state, transcript, levels, error, notice: "", start, stop, supported: state !== "unsupported" };
}
