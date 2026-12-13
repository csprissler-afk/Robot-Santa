import { useCallback, useEffect, useRef, useState } from "react";
import {
  connectAvatar,
  type Api,
  type AvatarConnection,
  type AvatarEvents,
  type MicStatus,
  type SantaState,
} from "@/lib/santa/openavatar-client";

export type TickResult =
  | { duration: number; readyForWorkshop: boolean; ended?: false }
  | { ended: true }
  | undefined
  | void;

export type SoulXCall = {
  sessionId: string;
  silence: number;
  api: Api;
  /**
   * Polls the visit. `{ ended: true }` means the server closed the conversation: the call
   * lets Santa finish his sentence and then opens the workshop (never cuts him off).
   */
  onTick: () => Promise<TickResult>;
  /** Santa finished his last line: open the workshop. Resolves false if that failed. */
  onTransition: () => Promise<boolean>;
  /** Parent ended the call early. Resolves false if the workshop could not be opened. */
  onEnd: () => Promise<boolean>;
  /** Parent leaves; the visit stays saved in the parent area. */
  onLeave: () => void;
};

const STATUS: Record<SantaState, string> = {
  idle: "Ready to call",
  connecting: "Connecting to the North Pole…",
  speaking: "Santa is speaking",
  listening: "Santa is listening",
  thinking: "Santa is thinking…",
  reconnecting: "Reconnecting…",
  ended: "Off to the workshop!",
};

function friendly(code: string) {
  if (code === "avatar_busy")
    return "Santa is finishing another call. Please wait about 30 seconds, then press “Try again”.";
  if (code === "avatar_unavailable")
    return "Santa’s video line is busy right now. Please try again in a moment.";
  if (code === "conversation_ended") return "This visit’s chat with Santa has finished.";
  if (code === "please_wait") return "Just a moment — please try again shortly.";
  return "The North Pole connection dropped. Let’s try that again.";
}

type Handoff = "none" | "opening" | "failed";

/** Default length of the Santa → workshop curtain fade. */
export const HANDOFF_FADE_MS = 900;

function prefersReducedMotion() {
  try {
    return Boolean(globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  } catch {
    return false;
  }
}

/** Volume is read-only on iOS Safari (and absent in some test DOMs): never let it throw. */
function setVolume(el: HTMLVideoElement | null, value: number) {
  if (!el) return;
  try {
    el.volume = Math.max(0, Math.min(1, value));
  } catch {
    /* read-only volume: the curtain still fades visually */
  }
}

export function SoulXSantaCall({
  call,
  connect = connectAvatar,
  handoffDelayMs,
}: {
  call: SoulXCall;
  connect?: typeof connectAvatar;
  /** Curtain fade length; defaults to HANDOFF_FADE_MS (0 when reduced motion is preferred). */
  handoffDelayMs?: number;
}) {
  const [state, setState] = useState<SantaState>("idle");
  const [mic, setMic] = useState<MicStatus | null>(null);
  const [santaCaption, setSantaCaption] = useState("");
  const [childCaption, setChildCaption] = useState("");
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [ended, setEnded] = useState(false);
  const [hasVideo, setHasVideo] = useState(false);
  const [live, setLive] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [handoff, setHandoff] = useState<Handoff>("none");
  const [curtain, setCurtain] = useState(false);
  // Mirrors `curtain` for event callbacks created before the fade began.
  const fading = useRef(false);
  const fadeTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const connection = useRef<AvatarConnection | null>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const stage = useRef<HTMLDivElement | null>(null);
  // Every connection attempt owns a generation; anything from an older attempt is ignored.
  const attempt = useRef(0);
  const unmounted = useRef(false);
  const latest = useRef(call);
  latest.current = call;

  const hangUp = useCallback(() => {
    attempt.current += 1;
    connection.current?.disconnect();
    connection.current = null;
    if (!unmounted.current) setLive(false);
  }, []);

  const playVideo = useCallback(() => {
    const el = video.current;
    if (!el?.play) return;
    let pending: Promise<void> | undefined;
    try {
      pending = el.play();
    } catch {
      pending = undefined;
    }
    pending
      ?.then(() => {
        if (!unmounted.current) setAutoplayBlocked(false);
      })
      .catch((e: unknown) => {
        // AbortError just means a newer play()/srcObject replaced this one.
        if ((e as { name?: string })?.name === "AbortError" || unmounted.current) return;
        setAutoplayBlocked(true);
      });
  }, []);

  const openWorkshop = useCallback(async (how: "transition" | "end") => {
    setHandoff("opening");
    let ok = false;
    try {
      ok = await (how === "transition" ? latest.current.onTransition() : latest.current.onEnd());
    } catch {
      ok = false;
    }
    if (!ok && !unmounted.current) setHandoff("failed");
  }, []);

  const clearFade = useCallback(() => {
    for (const t of fadeTimers.current) clearTimeout(t);
    fadeTimers.current = [];
  }, []);

  /** Natural end of the chat: fade Santa (picture and voice) out, then open the workshop. */
  const fadeToWorkshop = useCallback(() => {
    clearFade();
    fading.current = true;
    setCurtain(true);
    // Santa has said goodbye: send no stray microphone audio while the curtain falls.
    connection.current?.setMuted(true);
    const total = prefersReducedMotion() ? 0 : Math.max(0, handoffDelayMs ?? HANDOFF_FADE_MS);
    const el = video.current;
    const startVolume = el && Number.isFinite(el.volume) ? el.volume : 1;
    const steps = total > 0 ? 6 : 0;
    for (let i = 1; i <= steps; i++)
      fadeTimers.current.push(
        setTimeout(
          () => setVolume(video.current, startVolume * (1 - i / steps)),
          (total * i) / steps,
        ),
      );
    fadeTimers.current.push(
      setTimeout(() => {
        fadeTimers.current = [];
        if (unmounted.current) return;
        hangUp();
        void openWorkshop("transition");
      }, total),
    );
  }, [clearFade, handoffDelayMs, hangUp, openWorkshop]);

  const start = useCallback(async () => {
    hangUp();
    const mine = ++attempt.current;
    const current = () => mine === attempt.current && !unmounted.current;
    setError("");
    setEnded(false);
    setSantaCaption("");
    setChildCaption("");
    setVolume(video.current, 1); // a previous handoff fade may have left Santa silent
    const guard =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) => {
        if (current()) fn(...args);
      };
    const events: AvatarEvents = {
      onState: guard(setState),
      onMic: guard(setMic),
      onAvatarText: guard((text: string) => setSantaCaption(text)),
      onHumanText: guard((text: string) => setChildCaption(text)),
      onRemoteStream: guard((stream: MediaStream) => {
        if (video.current) {
          video.current.srcObject = stream;
          playVideo();
        }
        setHasVideo(true);
      }),
      onHandoff: guard(() => fadeToWorkshop()),
      onError: guard((code: string) => {
        if (fading.current) return; // the workshop fade already owns the teardown
        hangUp();
        setError(friendly(code));
      }),
    };
    try {
      const conn = await connect({
        sessionId: latest.current.sessionId,
        api: latest.current.api,
        silenceSeconds: latest.current.silence,
        events,
      });
      if (!current()) {
        conn.disconnect(); // unmounted, retried or ended while negotiating
        return;
      }
      connection.current = conn;
      setLive(true);
    } catch (e) {
      if (!current()) return;
      hangUp();
      setState("idle");
      const code = e instanceof Error ? e.message : "";
      setEnded(code === "conversation_ended");
      setError(friendly(code));
    }
  }, [connect, hangUp, fadeToWorkshop, playVideo]);

  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      clearFade();
      hangUp();
    };
  }, [clearFade, hangUp]);

  // Session poll keeps timeouts and workshop readiness authoritative on the server.
  const polling = live && state !== "ended";
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      void latest.current.onTick().then((next) => {
        if (!next) return;
        if (next.ended) connection.current?.conclude();
        else if (next.readyForWorkshop) connection.current?.requestWorkshop();
      });
    }, 3000);
    return () => clearInterval(timer);
  }, [polling]);

  if (handoff === "failed")
    return (
      <div className="parent-app soulx-call">
        <main>
          <div className="notice" role="alert">
            <p>We couldn’t open the workshop just now. Your visit and keepsakes are saved.</p>
            <button
              onClick={() => {
                fading.current = false;
                setCurtain(false);
                void openWorkshop("transition");
              }}
            >
              Try opening workshop again
            </button>{" "}
            <button className="subtle" onClick={() => latest.current.onLeave()}>
              Back to parent area
            </button>
          </div>
        </main>
      </div>
    );

  // Santa stays on stage behind a warm curtain while the workshop opens: no blank page.
  const transitioning = curtain || handoff === "opening";
  const connected = live && state !== "ended" && !transitioning;
  return (
    <div className="parent-app soulx-call">
      <main>
        <div
          className={
            transitioning
              ? "soulx-stage soulx-fading"
              : connected && state === "listening"
                ? "soulx-stage soulx-listening"
                : "soulx-stage"
          }
          data-santa-state={state}
          ref={stage}
        >
          <video
            ref={video}
            className={hasVideo ? "soulx-video live" : "soulx-video"}
            autoPlay
            playsInline
            poster="/santa-scene/poster.jpg"
            aria-label="Live video of Santa"
          />
          {transitioning ? (
            <div className="soulx-curtain" role="status">
              <span>Heading to Santa’s workshop…</span>
            </div>
          ) : (
            <span className={`soulx-status soulx-${state}`} role="status">
              {STATUS[state]}
            </span>
          )}
          {autoplayBlocked && !transitioning && (
            <button className="soulx-tap-to-hear" onClick={playVideo}>
              🔊 Tap to hear Santa
            </button>
          )}
        </div>
        <div className="soulx-captions" aria-live="polite">
          {santaCaption && (
            <p className="soulx-santa-caption">
              <strong>Santa:</strong> {santaCaption}
            </p>
          )}
          {childCaption && <p className="soulx-child-caption">You said: {childCaption}</p>}
        </div>
        {error && !transitioning && (
          <div className="notice" role="alert">
            <p>{error}</p>
            {ended ? (
              <button onClick={() => void openWorkshop("transition")}>Open the workshop</button>
            ) : (
              <button onClick={() => void start()}>Try again</button>
            )}{" "}
            <button className="subtle" onClick={() => latest.current.onLeave()}>
              Back to parent area
            </button>
          </div>
        )}
        {!live && state !== "connecting" && state !== "ended" && !error && !transitioning && (
          <>
            <button className="soulx-start" onClick={() => void start()}>
              Start call with Santa
            </button>
            <p className="parent-note">
              Your microphone sound travels over an encrypted connection to Santa’s avatar server
              for live speech recognition. It is never recorded or stored. You can also type.
            </p>
            <button className="subtle" onClick={() => latest.current.onLeave()}>
              Not now — back to the parent area
            </button>
          </>
        )}
        {connected && (
          <>
            <div className="soulx-controls">
              <button
                disabled={mic === null || mic === "unavailable"}
                onClick={() => connection.current?.setMuted(mic !== "muted")}
              >
                {mic === "muted" ? "Unmute microphone" : "Mute microphone"}
              </button>
              <button onClick={() => connection.current?.interrupt()}>Stop Santa talking</button>
              <button
                onClick={() => {
                  const el = stage.current;
                  if (document.fullscreenElement) void document.exitFullscreen?.();
                  else void el?.requestFullscreen?.();
                }}
              >
                Full screen
              </button>
              <button
                className="subtle"
                onClick={() => {
                  hangUp();
                  void openWorkshop("end");
                }}
              >
                End call
              </button>
            </div>
            <p className="parent-note">
              Santa listens when he finishes talking. To interrupt him, press “Stop Santa talking”.
            </p>
            {mic === "unavailable" && (
              <p className="parent-note">
                No microphone found — Santa can still hear you if you type below.
              </p>
            )}
            <form
              className="soulx-keyboard"
              onSubmit={(e) => {
                e.preventDefault();
                const text = draft.trim();
                if (!text) return;
                connection.current?.sendText(text);
                setDraft("");
              }}
            >
              <label>
                Type a message to Santa
                <input
                  maxLength={350}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  autoComplete="off"
                />
              </label>
              <button type="submit" disabled={!draft.trim()}>
                Send to Santa
              </button>
            </form>
          </>
        )}
      </main>
    </div>
  );
}
