import { useEffect, useRef, useState, type RefObject } from "react";
import { useServerFn } from "@tanstack/react-start";
import santaImage from "@/assets/santa.webp.asset.json";
import { speakSantaVoice, talkToSanta } from "@/lib/santa/santa.functions";
import { startSantaCall } from "@/lib/santa/call-controller";
import type { CallOptions } from "@/lib/santa/call-controller";
import { GREETING } from "@/lib/santa/experience";

export type CommercialCall = CallOptions & {
  talk: (data: any) => Promise<any>;
  speak: (data: { text: string }) => Promise<any>;
};

type MotionLayer = "activity" | "listening" | "speaking" | "hohoho" | "secret" | "closing";

function motionLayerFor(
  callState: string,
  gesture: string,
  portalPhase?: "peek" | "expand" | null,
): MotionLayer {
  if (portalPhase) return "closing";
  if (callState === "speaking") {
    if (gesture === "hohoho" || gesture === "secret" || gesture === "closing") return gesture;
    return "speaking";
  }
  if (callState === "listening") return "listening";
  return "activity";
}

export function SantaCall({
  experience,
  portalImage,
  portalPhase,
  preloadVideo,
}: {
  experience?: CommercialCall;
  portalImage?: string | null;
  portalPhase?: "peek" | "expand" | null;
  preloadVideo?: string | null;
} = {}) {
  const root = useRef<HTMLElement>(null);
  const [sceneMode, setSceneMode] = useState<"workshop" | "classic">("workshop");
  const [callState, setCallState] = useState<string>("ready");
  const [gesture, setGesture] = useState<string>("speaking");
  const [gestureSeq, setGestureSeq] = useState<string>("0");
  const activityVideo = useRef<HTMLVideoElement>(null);
  const listeningVideo = useRef<HTMLVideoElement>(null);
  const speakingVideo = useRef<HTMLVideoElement>(null);
  const hohohoVideo = useRef<HTMLVideoElement>(null);
  const secretVideo = useRef<HTMLVideoElement>(null);
  const closingVideo = useRef<HTMLVideoElement>(null);
  const talk = useServerFn(talkToSanta);
  const talkRef = useRef(talk);
  talkRef.current = talk;
  const speak = useServerFn(speakSantaVoice);
  const speakRef = useRef(speak);
  speakRef.current = speak;

  useEffect(() => {
    if (!root.current) return;
    const badge = root.current.querySelector('[data-id="badge"]') as HTMLElement | null;
    const syncState = () => {
      setCallState(badge?.dataset["state"] || "ready");
      setGesture(badge?.dataset["gesture"] || "speaking");
      setGestureSeq(badge?.dataset["gestureSeq"] || "0");
    };
    syncState();
    const observer = badge ? new MutationObserver(syncState) : null;
    if (badge && observer)
      observer.observe(badge, {
        attributes: true,
        attributeFilter: ["data-state", "data-gesture", "data-gesture-seq"],
      });
    const stop = startSantaCall(
      root.current,
      experience?.talk ?? ((data) => talkRef.current({ data })),
      experience?.speak ?? ((data) => speakRef.current({ data })),
      experience,
    );
    return () => {
      observer?.disconnect();
      stop();
    };
  }, []);

  const activeLayer = motionLayerFor(callState, gesture, portalPhase);
  useEffect(() => {
    if (sceneMode !== "workshop") return;
    for (const ref of [activityVideo, listeningVideo, speakingVideo, hohohoVideo, secretVideo]) {
      const video = ref.current;
      if (video && video.paused) void video.play().catch(() => {});
    }
  }, [sceneMode, activeLayer]);

  useEffect(() => {
    if (sceneMode !== "workshop") return;
    const refMap: Partial<Record<MotionLayer, RefObject<HTMLVideoElement | null>>> = {
      speaking: speakingVideo,
      hohoho: hohohoVideo,
      secret: secretVideo,
      closing: closingVideo,
    };
    const target = refMap[activeLayer]?.current;
    if (!target) return;
    try {
      target.currentTime = 0;
    } catch {
      /* Ignore seek errors before metadata loads. */
    }
    void target.play().catch(() => {});
  }, [sceneMode, activeLayer, gestureSeq]);

  return (
    <div className="santa-app">
      <main ref={root}>
        <header>
          <span className="seal" aria-hidden="true">
            ✦
          </span>
          <span>North Pole</span>
          <div className="header-actions">
            <button
              type="button"
              className="quiet"
              onClick={() => setSceneMode((m) => (m === "workshop" ? "classic" : "workshop"))}
            >
              {sceneMode === "workshop" ? "Classic portrait" : "Moving workshop"}
            </button>
            <button type="button" className="quiet" data-id="fullscreen">
              Full screen
            </button>
          </div>
        </header>
        <div className="call">
          <section
            className={`scene${sceneMode === "workshop" ? " is-workshop" : ""}`}
            aria-label="Santa in his North Pole workshop"
          >
            <img
              data-id="portrait"
              src={santaImage.url}
              width={1536}
              height={1024}
              fetchPriority="high"
              alt="Santa Claus smiling in his workshop"
            />
            <canvas data-id="avatar" width={1536} height={1024} aria-hidden="true" hidden />
            {sceneMode === "workshop" && (
              <>
                <img
                  className="moving-santa-poster"
                  src="/santa-scene/poster.jpg"
                  alt="Santa wrapping gifts in his cozy North Pole workshop"
                />
                <video
                  ref={activityVideo}
                  className={`moving-santa${activeLayer === "activity" ? " is-active" : ""}`}
                  src="/santa-scene/activity.mp4"
                  poster="/santa-scene/poster.jpg"
                  muted
                  autoPlay
                  loop
                  playsInline
                  preload="auto"
                  aria-hidden="true"
                />
                <video
                  ref={listeningVideo}
                  className={`moving-santa${activeLayer === "listening" ? " is-active" : ""}`}
                  src="/santa-scene/listening.mp4"
                  poster="/santa-scene/poster.jpg"
                  muted
                  autoPlay
                  loop
                  playsInline
                  preload="auto"
                  aria-hidden="true"
                />
                <video
                  ref={speakingVideo}
                  className={`moving-santa${activeLayer === "speaking" ? " is-active" : ""}`}
                  src="/santa-scene/speaking.mp4"
                  poster="/santa-scene/poster.jpg"
                  muted
                  autoPlay
                  loop
                  playsInline
                  preload="auto"
                  aria-hidden="true"
                />
                <video
                  ref={hohohoVideo}
                  className={`moving-santa${activeLayer === "hohoho" ? " is-active" : ""}`}
                  src="/santa-scene/hohoho.mp4"
                  poster="/santa-scene/poster.jpg"
                  muted
                  autoPlay
                  loop
                  playsInline
                  preload="auto"
                  aria-hidden="true"
                />
                <video
                  ref={secretVideo}
                  className={`moving-santa${activeLayer === "secret" ? " is-active" : ""}`}
                  src="/santa-scene/secret.mp4"
                  poster="/santa-scene/poster.jpg"
                  muted
                  autoPlay
                  loop
                  playsInline
                  preload="auto"
                  aria-hidden="true"
                />
                <video
                  ref={closingVideo}
                  className={`moving-santa${activeLayer === "closing" ? " is-active" : ""}`}
                  src="/santa-scene/closing.mp4"
                  poster="/santa-scene/poster.jpg"
                  muted
                  playsInline
                  preload="auto"
                  aria-hidden="true"
                />
              </>
            )}
            <div className="call-state" data-id="badge">
              <span></span>
              <strong data-id="state">Ready to call</strong>
            </div>
          </section>
          <section className="controls" aria-label="Santa call controls">
            <div className="copy">
              <h1>Talk to Santa</h1>
              <p className="caption" data-id="caption" aria-live="polite">
                {GREETING}
              </p>
              <p className="heard" data-id="heard" hidden></p>
            </div>
            <button className="main-button" data-id="call" type="button">
              Start call
            </button>
            <button className="quiet stop" data-id="stop" type="button" hidden>
              End call
            </button>
            <p className="ai-credit" data-id="ai-credit" hidden>
              Powered by ElevenLabs
            </p>
            <p className="hint" data-id="hint" role="status">
              Santa will speak once you start the call.
            </p>
            <form data-id="chat" hidden>
              <label htmlFor="message">Type a reply</label>
              <div>
                <input id="message" data-id="message" autoComplete="off" maxLength={350} />
                <button type="submit">Send</button>
              </div>
            </form>
            <details data-id="setup">
              <summary>For grown-ups</summary>
              <p>
                Pretend Santa call. Speech is recognised in this browser; Santa’s spoken voice is
                generated by ElevenLabs, with a browser voice as backup. Typed or spoken replies are
                sent to an AI model to write Santa’s answers. This app saves no recordings or chat.
              </p>
              <p data-id="model-state">
                Santa's replies are written by AI, with built-in storybook answers as a backup.
              </p>
              <button className="quiet" data-id="mic-setup" type="button">
                Set up offline microphone
              </button>
              <label className="voice-label" htmlFor="voice">
                Santa’s voice
              </label>
              <select id="voice" data-id="voice">
                <option value="">Automatic (local voice)</option>
              </select>
              <p className="voice-note">
                Santa’s voice is a deep male ElevenLabs voice. If that is unavailable, this browser
                speaks with a deeper male voice instead — pick one here and it is remembered on this
                device.
              </p>
            </details>
          </section>
        </div>
        {preloadVideo && (
          <video src={preloadVideo} preload="auto" muted playsInline aria-hidden="true" hidden />
        )}
        {portalImage && portalPhase && (
          <div
            className={`workshop-portal is-${portalPhase}`}
            role="status"
            aria-label="Opening a special peek into Santa's workshop"
          >
            <div className="workshop-portal-frame">
              <img src={portalImage} alt="A special peek into Santa's workshop" />
              <span className="workshop-portal-label">Santa’s Workshop</span>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
