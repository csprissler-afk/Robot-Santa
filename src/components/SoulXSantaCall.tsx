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

export function SoulXSantaCall({
  call,
  connect = connectAvatar,
}: {
  call: SoulXCall;
  connect?: typeof connectAvatar;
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

  const start = useCallback(async () => {
    hangUp();
    const mine = ++attempt.current;
    const current = () => mine === attempt.current && !unmounted.current;
    setError("");
    setEnded(false);
    setSantaCaption("");
    setChildCaption("");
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
      onHandoff: guard(() => {
        hangUp();
        void openWorkshop("transition");
      }),
      onError: guard((code: string) => {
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
  }, [connect, hangUp, openWorkshop, playVideo]);

  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      hangUp();
    };
  }, [hangUp]);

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

  if (handoff !== "none")
    return (
      <div className="parent-app soulx-call">
        <main>
          {handoff === "opening" ? (
            <p role="status">Opening Santa’s workshop…</p>
          ) : (
            <div className="notice" role="alert">
              <p>We couldn’t open the workshop just now. Your visit and keepsakes are saved.</p>
              <button onClick={() => void openWorkshop("transition")}>
                Try opening workshop again
              </button>{" "}
              <button className="subtle" onClick={() => latest.current.onLeave()}>
                Back to parent area
              </button>
            </div>
          )}
        </main>
      </div>
    );

  const connected = live && state !== "ended";
  return (
    <div className="parent-app soulx-call">
      <main>
        <div className="soulx-stage" ref={stage}>
          <video
            ref={video}
            className={hasVideo ? "soulx-video live" : "soulx-video"}
            autoPlay
            playsInline
            poster="/santa-scene/poster.jpg"
            aria-label="Live video of Santa"
          />
          <span className={`soulx-status soulx-${state}`} role="status">
            {STATUS[state]}
          </span>
          {autoplayBlocked && (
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
        {error && (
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
        {!live && state !== "connecting" && state !== "ended" && !error && (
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
