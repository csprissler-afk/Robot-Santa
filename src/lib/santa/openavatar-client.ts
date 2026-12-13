/**
 * Browser client for the live SoulX-FlashHead Santa (OpenAvatarChat 0.6.0 WebRTC protocol).
 *
 * Signalling goes only through our Worker (`/api/sessions/:id/avatar/config|offer`), which
 * holds the GPU secret and forces `webrtc_id` to the visit id. Media and the `chat` data
 * channel then flow directly between the browser and the GPU pod over encrypted WebRTC.
 *
 * Protocol (handlers/client/ws_client/ws_message_protocol.py, rtc_stream.py):
 *   out: SendHumanText {header:{name,request_id}, payload:{stream_key,mode,text,end_of_speech}}
 *        Interrupt     {header:{name,request_id}}
 *   in:  EchoHumanText / EchoAvatarText {payload:{stream_key,mode,text,end_of_speech,metadata?}}
 *        ChatSignal    {payload:{type,stream_type,stream_key,...}}  (client_playback lifecycle)
 *
 * `mode: "mock"` drives the same callbacks from `/api/sessions/:id/turn` with no GPU.
 */
import { CLOSING, GREETING } from "./experience";

export const GREETING_MARKER = "__santa_greeting__";
export const CONTINUE_MARKER = "__santa_continue__";
const MARKERS = new Set([GREETING_MARKER, CONTINUE_MARKER]);
export const GREETING_DELAY_MS = 750; // past rtc_stream's 0.5 s stream_start_delay + clear_data()
export const ICE_GATHER_TIMEOUT_MS = 4000;
// Jitter buffer still playing after FlashHead STREAM_END; generous so slow/rural links finish
// Santa's last words before the workshop handoff begins.
export const PLAYBACK_GRACE_MS = 1200;
export const MAX_SILENT_CONTINUATIONS = 2;
export const WORKSHOP_FALLBACK_MS = 20000;
export const GREETING_RETRY_MS = 2500;

export type AvatarMeta = { done: boolean; readyForWorkshop: boolean; speak: boolean };
export type SantaState =
  "idle" | "connecting" | "speaking" | "listening" | "thinking" | "reconnecting" | "ended";
export type MicStatus = "on" | "muted" | "unavailable";

export type AvatarEvents = {
  onState?: (state: SantaState) => void;
  onHumanText?: (text: string, final: boolean) => void;
  onAvatarText?: (text: string, final: boolean, meta: AvatarMeta | null) => void;
  onRemoteStream?: (stream: MediaStream) => void;
  onMic?: (status: MicStatus) => void;
  onHandoff?: (meta: AvatarMeta) => void;
  onError?: (code: string) => void;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches CommercialSanta `api()`
export type Api = (path: string, data?: unknown) => Promise<any>;

/* ------------------------------------------------------------------ protocol helpers */

export type ParsedMessage =
  | { kind: "human"; text: string; final: boolean; streamKey: string; mode: string }
  | {
      kind: "avatar";
      text: string;
      final: boolean;
      streamKey: string;
      mode: string;
      meta: AvatarMeta | null;
    }
  | { kind: "signal"; type: string; streamType: string; streamKey: string }
  | { kind: "other"; name: string };

export function readMeta(metadata: unknown): AvatarMeta | null {
  if (!metadata || typeof metadata !== "object") return null;
  const m = metadata as Record<string, unknown>;
  if (!("done" in m) && !("readyForWorkshop" in m) && !("speak" in m)) return null;
  return {
    done: m["done"] === true,
    readyForWorkshop: m["readyForWorkshop"] === true,
    speak: m["speak"] !== false,
  };
}

export function parseDataChannelMessage(raw: unknown): ParsedMessage | null {
  type Payload = {
    text?: unknown;
    end_of_speech?: unknown;
    stream_key?: unknown;
    mode?: unknown;
    metadata?: unknown;
    type?: unknown;
    stream_type?: unknown;
  };
  type Envelope = { header?: { name?: unknown }; payload?: Payload };
  let data: Envelope | null;
  try {
    data = (typeof raw === "string" ? JSON.parse(raw) : raw) as Envelope | null;
  } catch {
    return null;
  }
  const name = data?.header?.name;
  if (typeof name !== "string") return null;
  const p: Payload = data?.payload ?? {};
  if (name === "EchoHumanText" || name === "EchoAvatarText") {
    const base = {
      text: typeof p.text === "string" ? p.text : "",
      final: p.end_of_speech === true,
      streamKey: typeof p.stream_key === "string" ? p.stream_key : "",
      mode: typeof p.mode === "string" ? p.mode : "increment",
    };
    return name === "EchoHumanText"
      ? { kind: "human", ...base }
      : { kind: "avatar", ...base, meta: readMeta(p.metadata) };
  }
  if (name === "ChatSignal")
    return {
      kind: "signal",
      type: String(p.type ?? ""),
      streamType: String(p.stream_type ?? ""),
      streamKey: String(p.stream_key ?? ""),
    };
  return { kind: "other", name };
}

const requestId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

export function humanTextEnvelope(text: string) {
  const id = requestId();
  return JSON.stringify({
    header: { name: "SendHumanText", request_id: id },
    payload: { stream_key: `stream_client_${id}`, mode: "full_text", text, end_of_speech: true },
  });
}
export function interruptEnvelope() {
  return JSON.stringify({ header: { name: "Interrupt", request_id: requestId() } });
}
export const isSyntheticMarker = (text: string) => MARKERS.has(text.trim());

/** Joins `increment` chunks per stream_key until end_of_speech; `full_text` replaces. */
export class CaptionAccumulator {
  private streams = new Map<string, string>();
  push(streamKey: string, text: string, final: boolean, mode = "increment") {
    const key = streamKey || "_";
    const next = mode === "full_text" ? text : (this.streams.get(key) ?? "") + text;
    if (final) this.streams.delete(key);
    else this.streams.set(key, next);
    return next;
  }
  clear() {
    this.streams.clear();
  }
}

/* ------------------------------------------------------------------ conversation director */

type Timers = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
};
const realTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
};

/**
 * Transport-independent turn-taking.
 *
 * Santa has finished a reply only when the FlashHead CLIENT_PLAYBACK stream that STARTED
 * AFTER that reply's final text ends (plus a short audio-drain grace) — a STREAM_END from an
 * earlier utterance is ignored. Caption-only replies (`speak=false`) never wait for audio.
 * A bounded safety timer covers lost signals. The workshop handoff fires only then.
 */
export const SILENT_REPLY_MS = 1500;
export const CONCLUDE_WAIT_MS = 4000;
type AwaitedPlayback = { staleKey: string | null; key: string | null };

export class ConversationDirector {
  private state: SantaState = "idle";
  private awaiting: AwaitedPlayback | null = null;
  private activePlayback: string | null = null;
  private pendingHandoff: AvatarMeta | null = null;
  private handedOff = false;
  private workshopRequested = false;
  private silentContinuations = 0;
  private heard = false;
  private safety: unknown = null;
  private grace: unknown = null;
  private silence: unknown = null;
  private workshopFallback: unknown = null;
  private stopped = false;
  private captions = new CaptionAccumulator();

  constructor(
    private send: (text: string) => void,
    private events: AvatarEvents,
    private silenceSeconds: number,
    private timers: Timers = realTimers,
  ) {}

  get current() {
    return this.state;
  }
  /** True once any Santa caption or playback signal has arrived (greeting retry check). */
  get hasHeardSanta() {
    return this.heard;
  }

  private setState(state: SantaState) {
    if (this.state === state || this.stopped) return;
    this.state = state;
    this.events.onState?.(state);
  }
  private clear(name: "safety" | "grace" | "silence" | "workshopFallback") {
    if (this[name] !== null) this.timers.clearTimeout(this[name]);
    this[name] = null;
  }

  start() {
    this.setState("speaking");
    // Covers a greeting that never arrives (GPU hiccup): fall back to listening.
    this.armSafety(8000);
  }

  stop() {
    this.stopped = true;
    for (const t of ["safety", "grace", "silence", "workshopFallback"] as const) this.clear(t);
  }

  handleHuman(text: string, final: boolean, mode = "full_text", streamKey = "") {
    if (this.stopped || isSyntheticMarker(text)) return;
    const shown = this.captions.push(`h:${streamKey}`, text, final, mode);
    if (!shown.trim()) return;
    this.events.onHumanText?.(shown, final);
    if (final) {
      this.silentContinuations = 0;
      this.clear("silence");
      if (this.state === "listening") this.setState("thinking");
    }
  }

  handleAvatar(
    text: string,
    final: boolean,
    meta: AvatarMeta | null,
    mode = "increment",
    streamKey = "",
  ) {
    if (this.stopped || this.handedOff) return;
    this.heard = true;
    const shown = this.captions.push(`a:${streamKey}`, text, final, mode);
    this.clear("silence");
    if (shown) this.events.onAvatarText?.(shown, final, meta);
    if (shown || final) this.setState("speaking");
    if (!final) return;
    const silent = meta?.speak === false || !shown;
    if (silent && this.pendingHandoff && (this.awaiting !== null || this.grace !== null)) {
      // A duplicate terminal acknowledgment (late child speech after the closing) must not
      // cut off the closing Santa is still speaking: keep waiting for its playback + grace.
      if (meta?.readyForWorkshop && !this.pendingHandoff.readyForWorkshop)
        this.pendingHandoff = { ...this.pendingHandoff, readyForWorkshop: true };
      return;
    }
    if (meta && (meta.readyForWorkshop || meta.done)) {
      this.pendingHandoff = meta;
      this.clear("workshopFallback");
    }
    this.clear("grace");
    if (silent) {
      // Caption-only reply: nothing to lip-sync, give the family a moment to read it.
      this.awaiting = null;
      this.armSafety(SILENT_REPLY_MS);
      return;
    }
    // Only a playback stream that begins after this point belongs to this reply.
    this.awaiting = { staleKey: this.activePlayback, key: null };
    this.armSafety(Math.min(20000, Math.max(4000, 2000 + shown.length * 85)));
  }

  handlePlayback(type: string, streamKey = "") {
    if (this.stopped) return;
    this.heard = true;
    if (type === "stream_begin") {
      this.activePlayback = streamKey;
      if (this.awaiting && this.awaiting.key === null && streamKey !== this.awaiting.staleKey)
        this.awaiting.key = streamKey;
      this.clear("grace");
      this.setState("speaking");
      return;
    }
    if (type !== "stream_end" && type !== "stream_cancel") return;
    if (this.activePlayback === streamKey) this.activePlayback = null;
    // Ignore the end of any earlier utterance's playback (stale STREAM_END race).
    if (!this.awaiting || this.awaiting.key === null || this.awaiting.key !== streamKey) return;
    // The reply has finished playing: the full grace replaces the safety deadline.
    this.clear("safety");
    this.clear("grace");
    this.grace = this.timers.setTimeout(() => this.finishSpeech(), PLAYBACK_GRACE_MS);
  }

  /** Parent pressed "Stop Santa": stop waiting for this reply right away. */
  interrupt() {
    if (this.stopped || this.handedOff) return;
    this.awaiting = null;
    this.finishSpeech();
  }

  /** Session poll says the workshop is ready: let Santa say the transition line first. */
  requestWorkshop() {
    if (this.stopped || this.handedOff || this.pendingHandoff || this.workshopRequested) return;
    this.workshopRequested = true;
    this.workshopFallback = this.timers.setTimeout(
      () => this.handoff({ done: false, readyForWorkshop: true, speak: false }),
      WORKSHOP_FALLBACK_MS,
    );
    if (this.state === "listening") this.sendContinue();
  }

  /**
   * The server says the visit time is over. If Santa is mid-sentence (or a closing line is
   * on its way), let him finish; otherwise hand off now.
   */
  conclude() {
    if (this.stopped || this.handedOff) return;
    if (this.pendingHandoff) return; // closing already in flight
    this.pendingHandoff = { done: true, readyForWorkshop: false, speak: true };
    if (this.awaiting || this.state === "speaking") return; // finishes via playback/safety
    if (this.state === "thinking") {
      this.armSafety(CONCLUDE_WAIT_MS); // a closing reply may still arrive
      return;
    }
    this.handoff(this.pendingHandoff);
  }

  private armSafety(ms: number) {
    this.clear("safety");
    this.safety = this.timers.setTimeout(() => this.finishSpeech(), ms);
  }

  private finishSpeech() {
    if (this.stopped) return;
    this.clear("safety");
    this.clear("grace");
    this.awaiting = null;
    if (this.pendingHandoff) {
      this.handoff(this.pendingHandoff);
      return;
    }
    this.setState("listening");
    if (this.workshopRequested) {
      this.sendContinue();
      return;
    }
    this.armSilence();
  }

  /** A closing/workshop reply is final: never prompt Santa for another line after it. */
  private sendContinue() {
    if (this.pendingHandoff || this.handedOff || this.stopped) return;
    this.send(CONTINUE_MARKER);
  }

  private armSilence() {
    this.clear("silence");
    if (this.pendingHandoff || this.handedOff) return;
    if (this.silentContinuations >= MAX_SILENT_CONTINUATIONS || this.silenceSeconds <= 0) return;
    this.silence = this.timers.setTimeout(() => {
      if (this.state !== "listening" || this.stopped || this.pendingHandoff) return;
      this.silentContinuations += 1;
      this.setState("thinking");
      this.sendContinue();
    }, this.silenceSeconds * 1000);
  }

  private handoff(meta: AvatarMeta) {
    if (this.handedOff || this.stopped) return;
    this.handedOff = true;
    for (const t of ["safety", "grace", "silence", "workshopFallback"] as const) this.clear(t);
    this.setState("ended");
    this.events.onHandoff?.(meta);
  }
}

/* ------------------------------------------------------------------ connection */

export type AvatarConnection = {
  mode: "webrtc" | "mock";
  micAvailable: boolean;
  sendText: (text: string) => void;
  interrupt: () => void;
  setMuted: (muted: boolean) => void;
  requestWorkshop: () => void;
  /** Visit time is over on the server: finish Santa's sentence, then hand off. */
  conclude: () => void;
  disconnect: () => void;
};

/** A locally generated track sent only so the pod answers with its own track of that kind. */
export type PlaceholderTrack = { track: MediaStreamTrack; stream: MediaStream; stop: () => void };

export type ConnectOptions = {
  sessionId: string;
  api: Api;
  events: AvatarEvents;
  silenceSeconds: number;
  deps?: {
    RTCPeerConnection?: typeof RTCPeerConnection;
    getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
    timers?: Timers;
    /** Defaults to a blank 16x16 canvas at 1 fps (never the camera). null = unsupported. */
    placeholderVideo?: () => PlaceholderTrack | null;
    /** Defaults to a silent Web Audio track, used only when the microphone is unavailable. */
    silentAudio?: () => PlaceholderTrack | null;
    MediaStream?: typeof MediaStream;
  };
};

export const PLACEHOLDER_VIDEO_SIZE = 16;
export const PLACEHOLDER_VIDEO_FPS = 1;

/**
 * fastrtc (send-receive, audio-video) only adds a server output track in reply to each
 * client track, so a recvonly video transceiver gets NO Santa video. Send a tiny blank
 * canvas instead of the camera: no image of the child ever leaves the device.
 */
export function blankCanvasVideo(): PlaceholderTrack | null {
  try {
    if (typeof document === "undefined") return null;
    const canvas = document.createElement("canvas");
    canvas.width = PLACEHOLDER_VIDEO_SIZE;
    canvas.height = PLACEHOLDER_VIDEO_SIZE;
    const capture = (
      canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }
    ).captureStream;
    if (typeof capture !== "function") return null; // e.g. jsdom, very old browsers
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const paint = () => {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, PLACEHOLDER_VIDEO_SIZE, PLACEHOLDER_VIDEO_SIZE);
    };
    paint();
    const stream = capture.call(canvas, PLACEHOLDER_VIDEO_FPS);
    const track = stream.getVideoTracks()[0];
    if (!track) return null;
    // Some browsers only emit canvas frames after a repaint; keep a trickle flowing.
    const repaint = globalThis.setInterval(paint, 1000 / PLACEHOLDER_VIDEO_FPS);
    return {
      track,
      stream,
      stop: () => {
        globalThis.clearInterval(repaint);
        for (const t of stream.getTracks()) t.stop();
      },
    };
  } catch {
    return null;
  }
}

/** Silent outgoing audio so the pod still sends Santa's voice when the mic is denied. */
export function silentWebAudio(): PlaceholderTrack | null {
  try {
    const Ctx =
      globalThis.AudioContext ??
      (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    const ctx = new Ctx();
    void ctx.resume?.().catch(() => {});
    const destination = ctx.createMediaStreamDestination();
    const track = destination.stream.getAudioTracks()[0];
    if (!track) {
      void ctx.close().catch(() => {});
      return null;
    }
    return {
      track,
      stream: destination.stream,
      stop: () => {
        for (const t of destination.stream.getTracks()) t.stop();
        void ctx.close().catch(() => {});
      },
    };
  } catch {
    return null;
  }
}

function waitForIce(pc: RTCPeerConnection, timers: Timers, ms = ICE_GATHER_TIMEOUT_MS) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = timers.setTimeout(done, ms);
    function done() {
      timers.clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    }
    function check() {
      if (pc.iceGatheringState === "complete") done();
    }
    pc.addEventListener("icegatheringstatechange", check);
  });
}

export async function connectAvatar(options: ConnectOptions): Promise<AvatarConnection> {
  const { sessionId, api, events } = options;
  const timers = options.deps?.timers ?? realTimers;
  events.onState?.("connecting");
  const config = await api(`/sessions/${sessionId}/avatar/config`);
  if (config?.mode === "mock") return connectMock(options, timers);

  const PeerConnection = options.deps?.RTCPeerConnection ?? globalThis.RTCPeerConnection;
  if (!PeerConnection) throw new Error("webrtc_unsupported");
  const pc = new PeerConnection(config.rtcConfiguration ?? { iceServers: [] });
  // The pod (fastrtc send-receive) answers each client track with one of its own; a
  // recvonly transceiver gets nothing back. Placeholders are local silence / a blank canvas.
  const placeholders: PlaceholderTrack[] = [];
  const addPlaceholder = (kind: "audio" | "video", make: () => PlaceholderTrack | null) => {
    let placeholder: PlaceholderTrack | null = null;
    try {
      placeholder = make();
    } catch {
      placeholder = null;
    }
    if (placeholder) {
      placeholders.push(placeholder);
      pc.addTrack(placeholder.track, placeholder.stream);
    } else {
      pc.addTransceiver(kind, { direction: "recvonly" }); // best effort on old browsers
    }
  };
  let mic: MediaStream | null = null;
  try {
    const getUserMedia =
      options.deps?.getUserMedia ??
      ((c: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(c));
    mic = await getUserMedia({ audio: config.trackConstraints?.audio ?? true, video: false });
    for (const track of mic.getAudioTracks()) pc.addTrack(track, mic);
    events.onMic?.("on");
  } catch {
    // Listen-and-type fallback: a silent track still makes the pod send Santa's voice.
    addPlaceholder("audio", options.deps?.silentAudio ?? silentWebAudio);
    events.onMic?.("unavailable");
  }
  addPlaceholder("video", options.deps?.placeholderVideo ?? blankCanvasVideo);
  const channel = pc.createDataChannel("chat");
  const send = (text: string) => {
    if (channel.readyState === "open") channel.send(humanTextEnvelope(text));
  };
  const director = new ConversationDirector(send, events, options.silenceSeconds, timers);
  let closed = false;
  let greetingTimer: unknown = null;
  let greetingRetry: unknown = null;

  // Accumulate Santa's tracks into ONE stream, so a track arriving without (or with a
  // different) stream never replaces the video element's source with audio only.
  const MediaStreamCtor = options.deps?.MediaStream ?? globalThis.MediaStream;
  let remote: MediaStream | null = null;
  pc.addEventListener("track", (event: RTCTrackEvent) => {
    const incoming = event.streams?.[0];
    if (!remote) remote = incoming ?? new MediaStreamCtor();
    for (const track of incoming ? incoming.getTracks() : [event.track]) {
      if (track && !remote.getTracks().includes(track)) remote.addTrack(track);
    }
    if (event.track && !remote.getTracks().includes(event.track)) remote.addTrack(event.track);
    events.onRemoteStream?.(remote);
  });
  pc.addEventListener("connectionstatechange", () => {
    if (closed) return;
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      director.stop();
      events.onState?.("reconnecting");
      events.onError?.("connection_lost");
    }
  });
  channel.addEventListener("open", () => {
    greetingTimer = timers.setTimeout(() => {
      send(GREETING_MARKER);
      director.start();
      // rtc_stream drops data-channel messages in its start-up window and clears early audio;
      // retry the greeting once if Santa stays silent. The Worker reserves its voice cost once.
      greetingRetry = timers.setTimeout(() => {
        greetingRetry = null;
        if (!closed && !director.hasHeardSanta) send(GREETING_MARKER);
      }, GREETING_RETRY_MS);
    }, GREETING_DELAY_MS);
  });
  channel.addEventListener("message", (event: MessageEvent) => {
    const message = parseDataChannelMessage(event.data);
    if (!message) return;
    if (message.kind === "human")
      director.handleHuman(message.text, message.final, message.mode, message.streamKey);
    else if (message.kind === "avatar")
      director.handleAvatar(
        message.text,
        message.final,
        message.meta,
        message.mode,
        message.streamKey,
      );
    else if (message.kind === "signal" && message.streamType === "client_playback")
      director.handlePlayback(message.type, message.streamKey);
  });

  const disconnect = () => {
    if (closed) return;
    closed = true;
    director.stop();
    if (greetingTimer !== null) timers.clearTimeout(greetingTimer);
    if (greetingRetry !== null) timers.clearTimeout(greetingRetry);
    for (const track of mic?.getTracks() ?? []) track.stop();
    for (const placeholder of placeholders.splice(0)) {
      try {
        placeholder.stop();
      } catch {
        /* already stopped */
      }
    }
    try {
      channel.close();
    } catch {
      /* already closed */
    }
    pc.close();
  };

  try {
    await pc.setLocalDescription(await pc.createOffer());
    await waitForIce(pc, timers);
    const answer = await api(`/sessions/${sessionId}/avatar/offer`, {
      sdp: pc.localDescription?.sdp ?? "",
      type: "offer",
    });
    await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
  } catch (error) {
    disconnect();
    throw error;
  }

  return {
    mode: "webrtc",
    micAvailable: Boolean(mic),
    sendText: (text) => {
      const clean = text.trim().slice(0, 350);
      if (!clean || isSyntheticMarker(clean)) return;
      send(clean);
    },
    interrupt: () => {
      // Server side cancels pending Worker replies, ElevenLabs synthesis and FlashHead playback.
      if (channel.readyState === "open") channel.send(interruptEnvelope());
      director.interrupt();
    },
    setMuted: (muted) => {
      for (const track of mic?.getAudioTracks() ?? []) track.enabled = !muted;
      if (mic) events.onMic?.(muted ? "muted" : "on");
    },
    requestWorkshop: () => director.requestWorkshop(),
    conclude: () => director.conclude(),
    disconnect,
  };
}

/* ------------------------------------------------------------------ mock transport */

async function connectMock(options: ConnectOptions, timers: Timers): Promise<AvatarConnection> {
  const { sessionId, api, events } = options;
  await api(`/sessions/${sessionId}/avatar/offer`, { sdp: "mock-sdp-offer", type: "offer" });
  const history: { role: "user" | "assistant"; content: string }[] = [];
  let closed = false;
  let busy = false;
  let streamId = 0;
  const pending = new Set<unknown>();
  const later = (fn: () => void, ms: number) => {
    const id = timers.setTimeout(() => {
      pending.delete(id);
      if (!closed) fn();
    }, ms);
    pending.add(id);
  };
  const speak = (text: string, meta: AvatarMeta) => {
    const key = `mock_${++streamId}`;
    director.handleAvatar(text, false, null, "increment", key);
    director.handleAvatar("", true, meta, "increment", key);
    // Simulated FlashHead playback lifecycle so the handoff path is exercised end to end.
    if (meta.speak === false) return;
    const playback = `mock_playback_${streamId}`;
    later(() => director.handlePlayback("stream_begin", playback), 50);
    later(
      () => director.handlePlayback("stream_end", playback),
      Math.min(6000, 600 + text.length * 30),
    );
  };
  const remember = (role: "user" | "assistant", content: string) => {
    if (!content) return;
    history.push({ role, content: content.slice(0, 430) });
    while (history.length > 8) history.shift();
  };
  const turn = async (text: string, continuation: boolean) => {
    if (busy || closed) return;
    busy = true;
    try {
      const reply = await api(`/sessions/${sessionId}/turn`, {
        text,
        history: [...history],
        continuation,
      });
      if (closed) return;
      remember("user", text);
      remember("assistant", reply.text);
      speak(reply.text, {
        done: false,
        readyForWorkshop: Boolean(reply.transitionToWorkshop),
        speak: true,
      });
    } catch (error) {
      if (closed) return;
      const code = error instanceof Error ? error.message : "";
      if (code === "conversation_ended")
        speak(CLOSING, { done: true, readyForWorkshop: false, speak: true });
      else
        speak("Oh my, could you say that once more?", {
          done: false,
          readyForWorkshop: false,
          speak: false,
        });
    } finally {
      busy = false;
    }
  };
  const send = (text: string) => {
    if (text === CONTINUE_MARKER) void turn("", true);
    else if (!isSyntheticMarker(text)) void turn(text, false);
  };
  const director = new ConversationDirector(send, events, options.silenceSeconds, timers);
  events.onMic?.("unavailable");
  director.start();
  later(() => speak(GREETING, { done: false, readyForWorkshop: false, speak: true }), 300);
  return {
    mode: "mock",
    micAvailable: false,
    sendText: (text) => {
      const clean = text.trim().slice(0, 350);
      if (!clean || isSyntheticMarker(clean)) return;
      director.handleHuman(clean, true, "full_text", `mock_h_${++streamId}`);
      send(clean);
    },
    interrupt: () => director.interrupt(),
    setMuted: () => {},
    requestWorkshop: () => director.requestWorkshop(),
    conclude: () => director.conclude(),
    disconnect: () => {
      closed = true;
      director.stop();
      for (const id of pending) timers.clearTimeout(id);
      pending.clear();
    },
  };
}
