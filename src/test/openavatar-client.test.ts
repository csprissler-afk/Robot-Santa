import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  blankCanvasVideo,
  CaptionAccumulator,
  connectAvatar,
  CONTINUE_MARKER,
  ConversationDirector,
  GREETING_MARKER,
  GREETING_DELAY_MS,
  humanTextEnvelope,
  interruptEnvelope,
  parseDataChannelMessage,
  PLACEHOLDER_VIDEO_FPS,
  PLAYBACK_GRACE_MS,
  readMeta,
  CONCLUDE_WAIT_MS,
  GREETING_RETRY_MS,
  SILENT_REPLY_MS,
  silentWebAudio,
  type AvatarEvents,
} from "../lib/santa/openavatar-client";
import { CLOSING, GREETING } from "../lib/santa/experience";

const SID = "a".repeat(64);
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const echo = (name: string, payload: Record<string, unknown>) =>
  JSON.stringify({ header: { name, request_id: "r" }, payload });

describe("data channel protocol", () => {
  it("parses avatar text with handoff metadata", () => {
    const m = parseDataChannelMessage(
      echo("EchoAvatarText", {
        stream_key: "stream_3_1",
        mode: "increment",
        text: "",
        end_of_speech: true,
        metadata: { done: false, readyForWorkshop: true, speak: true },
      }),
    );
    expect(m).toEqual({
      kind: "avatar",
      text: "",
      final: true,
      streamKey: "stream_3_1",
      mode: "increment",
      meta: { done: false, readyForWorkshop: true, speak: true },
    });
  });
  it("parses human echoes and client_playback signals", () => {
    expect(
      parseDataChannelMessage(
        echo("EchoHumanText", { mode: "full_text", text: "hi", end_of_speech: true }),
      ),
    ).toMatchObject({ kind: "human", text: "hi", final: true });
    expect(
      parseDataChannelMessage(
        echo("ChatSignal", { type: "stream_end", stream_type: "client_playback", stream_key: "k" }),
      ),
    ).toEqual({
      kind: "signal",
      type: "stream_end",
      streamType: "client_playback",
      streamKey: "k",
    });
  });
  it("ignores malformed input", () => {
    expect(parseDataChannelMessage("not json")).toBeNull();
    expect(parseDataChannelMessage(JSON.stringify({ payload: {} }))).toBeNull();
    expect(readMeta({ task_id: "x" })).toBeNull();
  });
  it("builds SendHumanText and Interrupt envelopes matching ws_message_protocol.py", () => {
    const sent = JSON.parse(humanTextEnvelope("hello"));
    expect(sent.header.name).toBe("SendHumanText");
    expect(typeof sent.header.request_id).toBe("string");
    expect(sent.payload).toMatchObject({ mode: "full_text", text: "hello", end_of_speech: true });
    expect(typeof sent.payload.stream_key).toBe("string");
    expect(JSON.parse(interruptEnvelope()).header.name).toBe("Interrupt");
  });
  it("accumulates increment captions per stream until end of speech", () => {
    const acc = new CaptionAccumulator();
    expect(acc.push("a", "Ho, ", false)).toBe("Ho, ");
    expect(acc.push("b", "Other", false)).toBe("Other");
    expect(acc.push("a", "ho!", false)).toBe("Ho, ho!");
    expect(acc.push("a", "", true)).toBe("Ho, ho!");
    expect(acc.push("a", "New", false)).toBe("New");
    expect(acc.push("c", "Full", true, "full_text")).toBe("Full");
  });
});

function director(silence = 6) {
  const sent: string[] = [];
  const events = {
    onState: vi.fn(),
    onAvatarText: vi.fn(),
    onHumanText: vi.fn(),
    onHandoff: vi.fn(),
  } satisfies AvatarEvents;
  const d = new ConversationDirector((t) => sent.push(t), events, silence);
  return { d, sent, events };
}

function played(d: ConversationDirector, key: string) {
  d.handlePlayback("stream_begin", key);
  d.handlePlayback("stream_end", key);
}

describe("conversation director", () => {
  it("waits a 1200 ms jitter grace after Santa's last words before handing off", () => {
    expect(PLAYBACK_GRACE_MS).toBe(1200);
    const { d, events } = director(30);
    d.handleAvatar("Goodbye, my friend!", true, {
      done: true,
      readyForWorkshop: false,
      speak: true,
    });
    d.handlePlayback("stream_begin", "pb_bye");
    d.handlePlayback("stream_end", "pb_bye");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS - 1);
    expect(events.onHandoff).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
  });
  it("keeps the full grace when STREAM_END lands just before the safety deadline", () => {
    const { d, events } = director(30);
    // 19 chars -> 4000 ms safety timer.
    d.handleAvatar("Goodbye, my friend!", true, {
      done: true,
      readyForWorkshop: false,
      speak: true,
    });
    d.handlePlayback("stream_begin", "pb_bye");
    vi.advanceTimersByTime(3500);
    d.handlePlayback("stream_end", "pb_bye");
    vi.advanceTimersByTime(500); // t=4000: the old safety deadline
    expect(events.onHandoff).not.toHaveBeenCalled();
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS - 500 - 1); // t=4699
    expect(events.onHandoff).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); // t=4700
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
  });
  it("a late duplicate silent final does not cut off the spoken closing", () => {
    const { d, sent, events } = director(2);
    const closing = { done: true, readyForWorkshop: false, speak: true };
    d.handleAvatar("Goodbye, my friend!", true, closing, "increment", "c1");
    d.handlePlayback("stream_begin", "pb_bye");
    vi.advanceTimersByTime(1000);
    // Late child speech -> Worker short-circuits with an empty, silent, final reply.
    d.handleAvatar(
      "",
      true,
      { done: true, readyForWorkshop: true, speak: false },
      "increment",
      "c2",
    );
    vi.advanceTimersByTime(2500); // well past SILENT_REPLY_MS
    expect(events.onHandoff).not.toHaveBeenCalled();
    d.handlePlayback("stream_end", "pb_bye");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS - 1);
    // Also a duplicate during the grace must not shorten it.
    d.handleAvatar(
      "",
      true,
      { done: true, readyForWorkshop: false, speak: false },
      "increment",
      "c3",
    );
    expect(events.onHandoff).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
    expect(events.onHandoff).toHaveBeenCalledWith({ ...closing, readyForWorkshop: true });
    expect(sent.filter((m) => m === CONTINUE_MARKER)).toEqual([]);
  });
  it("never sends a continue marker once a closing is pending, and ignores later workshop requests", () => {
    const { d, sent, events } = director(2);
    d.start();
    vi.advanceTimersByTime(8000); // greeting safety -> listening, silence timer armed
    d.handleHuman("I want a kite", true);
    d.conclude(); // server: visit over while Santa is thinking
    vi.advanceTimersByTime(1000);
    d.requestWorkshop();
    vi.advanceTimersByTime(60000);
    expect(sent.filter((m) => m === CONTINUE_MARKER)).toEqual([]);
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
  });
  it("does not re-prompt Santa after a final caption-only closing", () => {
    const { d, sent, events } = director(2);
    d.requestWorkshop();
    d.handleAvatar("Off we go!", true, { done: true, readyForWorkshop: false, speak: false });
    vi.advanceTimersByTime(60000);
    expect(sent.filter((m) => m === CONTINUE_MARKER)).toEqual([]);
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
  });
  it("filters synthetic markers out of child captions", () => {
    const { d, events } = director();
    d.handleHuman(GREETING_MARKER, true);
    d.handleHuman(CONTINUE_MARKER, true);
    expect(events.onHumanText).not.toHaveBeenCalled();
    d.handleHuman("I want a puppy", true);
    expect(events.onHumanText).toHaveBeenCalledWith("I want a puppy", true);
  });
  it("hands off to the workshop only after playback end plus grace", () => {
    const { d, events } = director();
    d.handleAvatar("It sounds like you've been very good", false, null, "increment", "s1");
    d.handleAvatar(
      "",
      true,
      { done: false, readyForWorkshop: true, speak: true },
      "increment",
      "s1",
    );
    expect(events.onAvatarText).toHaveBeenLastCalledWith(
      "It sounds like you've been very good",
      true,
      { done: false, readyForWorkshop: true, speak: true },
    );
    d.handlePlayback("stream_begin");
    vi.advanceTimersByTime(1000);
    expect(events.onHandoff).not.toHaveBeenCalled();
    d.handlePlayback("stream_end");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS - 1);
    expect(events.onHandoff).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
    expect(events.onState).toHaveBeenLastCalledWith("ended");
  });
  it("falls back to a bounded safety timer when playback signals never arrive", () => {
    const { d, events } = director();
    d.handleAvatar(CLOSING, false, null, "increment", "s");
    d.handleAvatar(
      "",
      true,
      { done: true, readyForWorkshop: false, speak: true },
      "increment",
      "s",
    );
    vi.advanceTimersByTime(20000);
    expect(events.onHandoff).toHaveBeenCalledWith({
      done: true,
      readyForWorkshop: false,
      speak: true,
    });
  });
  it("uses a short safety timer for caption-only (speak=false) replies", () => {
    const { d, events } = director();
    d.handleAvatar("Captions only", false, null, "increment", "s");
    d.handleAvatar(
      "",
      true,
      { done: false, readyForWorkshop: false, speak: false },
      "increment",
      "s",
    );
    vi.advanceTimersByTime(2500);
    expect(events.onState).toHaveBeenLastCalledWith("listening");
  });
  it("prompts with a continuation after silence, at most twice in a row", () => {
    const { d, sent } = director(6);
    d.handleAvatar("Hello", true, null);
    played(d, "p1");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS + 6000);
    expect(sent).toEqual([CONTINUE_MARKER]);
    d.handleAvatar("Filler one", true, null);
    played(d, "p2");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS + 6000);
    d.handleAvatar("Filler two", true, null);
    played(d, "p3");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS + 60000);
    expect(sent).toEqual([CONTINUE_MARKER, CONTINUE_MARKER]);
    // A real child answer resets the counter.
    d.handleHuman("a kite", true);
    d.handleAvatar("A kite!", true, null);
    played(d, "p4");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS + 6000);
    expect(sent).toHaveLength(3);
  });
  it("asks Santa for the workshop line when the poll reports readiness", () => {
    const { d, sent, events } = director(30);
    d.handleAvatar("Hi", true, null);
    played(d, "p5");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS);
    d.requestWorkshop();
    d.requestWorkshop();
    expect(sent).toEqual([CONTINUE_MARKER]);
    d.handleAvatar("Peek at my workshop!", true, {
      done: false,
      readyForWorkshop: true,
      speak: true,
    });
    played(d, "p6");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS);
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
  });
  it("ignores a stale STREAM_END from an earlier utterance before the closing plays", () => {
    const { d, events } = director(30);
    d.handleAvatar("Tell me more!", true, null, "increment", "a1");
    d.handlePlayback("stream_begin", "pb_old");
    // The closing line arrives while the previous utterance is still playing.
    d.handleAvatar(
      "Let's peek at my workshop!",
      true,
      {
        done: false,
        readyForWorkshop: true,
        speak: true,
      },
      "increment",
      "a2",
    );
    d.handlePlayback("stream_end", "pb_old");
    // Longer than one grace period, still inside the reply's safety window.
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS + 300);
    expect(events.onHandoff).not.toHaveBeenCalled();
    d.handlePlayback("stream_begin", "pb_closing");
    vi.advanceTimersByTime(2000);
    expect(events.onHandoff).not.toHaveBeenCalled();
    d.handlePlayback("stream_end", "pb_closing");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS);
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
  });
  it("does not accept the stale playback key even if it begins again", () => {
    const { d, events } = director(30);
    d.handlePlayback("stream_begin", "pb_old");
    d.handleAvatar("Bye!", true, { done: true, readyForWorkshop: false, speak: true });
    d.handlePlayback("stream_begin", "pb_old");
    d.handlePlayback("stream_end", "pb_old");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS * 2);
    expect(events.onHandoff).not.toHaveBeenCalled();
  });
  it("hands off a silent (speak=false) closing without waiting for audio", () => {
    const { d, events } = director(30);
    d.handleAvatar("What a lovely visit!", true, {
      done: true,
      readyForWorkshop: false,
      speak: false,
    });
    vi.advanceTimersByTime(SILENT_REPLY_MS - 1);
    expect(events.onHandoff).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
  });
  it("lets Santa finish his sentence when the server ends the visit", () => {
    const { d, events } = director(30);
    d.handleAvatar("And the reindeer love carrots", true, null);
    d.handlePlayback("stream_begin", "pb1");
    d.conclude();
    expect(events.onHandoff).not.toHaveBeenCalled();
    d.handlePlayback("stream_end", "pb1");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS);
    expect(events.onHandoff).toHaveBeenCalledWith({
      done: true,
      readyForWorkshop: false,
      speak: true,
    });
  });
  it("hands off at once when the visit ends while Santa is listening", () => {
    const { d, events } = director(30);
    d.handleAvatar("Hi", true, null);
    played(d, "pb1");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS);
    d.conclude();
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
  });
  it("waits briefly for a closing reply when the visit ends while Santa is thinking", () => {
    const { d, events } = director(30);
    d.handleAvatar("Hi", true, null);
    played(d, "pb1");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS);
    d.handleHuman("a pony", true);
    d.conclude();
    vi.advanceTimersByTime(CONCLUDE_WAIT_MS - 1);
    expect(events.onHandoff).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
  });
  it("stops waiting immediately when the parent presses Stop Santa", () => {
    const { d, events } = director(30);
    d.handleAvatar("A very long story about the elves", true, null);
    d.handlePlayback("stream_begin", "pb1");
    d.interrupt();
    expect(events.onState).toHaveBeenLastCalledWith("listening");
  });
  it("still hands off if the workshop line never arrives", () => {
    const { d, events } = director(30);
    d.handleAvatar("Hi", true, null);
    d.requestWorkshop();
    vi.advanceTimersByTime(20000);
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
  });
});

class FakeChannel extends EventTarget {
  readyState = "connecting";
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = "closed";
  }
  open() {
    this.readyState = "open";
    this.dispatchEvent(new Event("open"));
  }
  receive(data: string) {
    const event = new Event("message") as Event & { data: string };
    event.data = data;
    this.dispatchEvent(event);
  }
}
class FakePeer extends EventTarget {
  static last: FakePeer;
  channel = new FakeChannel();
  transceivers: { kind: string; direction: string }[] = [];
  tracks: unknown[] = [];
  iceGatheringState = "complete";
  connectionState = "new";
  localDescription: { sdp: string; type: string } | null = null;
  remote: unknown = null;
  closed = false;
  constructor(public config: unknown) {
    super();
    FakePeer.last = this;
  }
  streams: unknown[] = [];
  addTrack(track: unknown, stream?: unknown) {
    this.tracks.push(track);
    this.streams.push(stream);
  }
  emitTrack(track: unknown, streams: unknown[]) {
    const event = new Event("track") as Event & { track: unknown; streams: unknown[] };
    event.track = track;
    event.streams = streams;
    this.dispatchEvent(event);
  }
  addTransceiver(kind: string, init: { direction: string }) {
    this.transceivers.push({ kind, direction: init.direction });
  }
  createDataChannel() {
    return this.channel;
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0 offer" };
  }
  async setLocalDescription(d: { sdp: string; type: string }) {
    this.localDescription = d;
  }
  async setRemoteDescription(d: unknown) {
    this.remote = d;
  }
  close() {
    this.closed = true;
  }
}

function fakePlaceholder(kind: string) {
  const track = { kind, stop: vi.fn() };
  return {
    track: track as unknown as MediaStreamTrack,
    stream: { kind } as unknown as MediaStream,
    stop: vi.fn(),
  };
}

class FakeStream {
  tracks: unknown[];
  constructor(tracks: unknown[] = []) {
    this.tracks = [...tracks];
  }
  getTracks() {
    return this.tracks;
  }
  addTrack(t: unknown) {
    this.tracks.push(t);
  }
}

describe("WebRTC connection", () => {
  const config = {
    mode: "webrtc",
    sessionId: SID,
    rtcConfiguration: { iceServers: [{ urls: "stun:x" }] },
    trackConstraints: { audio: { sampleRate: 16000, channelCount: 1 } },
  };
  it("negotiates through the Worker and greets after the data channel settles", async () => {
    const api = vi.fn(async (path: string) =>
      path.endsWith("/config") ? config : { sdp: "v=0 answer", type: "answer" },
    );
    const track = { enabled: true, stop: vi.fn() };
    const mic = { getAudioTracks: () => [track], getTracks: () => [track] };
    const events = { onState: vi.fn(), onMic: vi.fn(), onAvatarText: vi.fn() };
    const video = fakePlaceholder("video");
    const silentAudio = vi.fn(() => fakePlaceholder("audio"));
    const conn = await connectAvatar({
      sessionId: SID,
      api,
      events,
      silenceSeconds: 6,
      deps: {
        RTCPeerConnection: FakePeer as unknown as typeof RTCPeerConnection,
        getUserMedia: async () => mic as unknown as MediaStream,
        placeholderVideo: () => video,
        silentAudio,
      },
    });
    const pc = FakePeer.last;
    expect(api).toHaveBeenCalledWith(`/sessions/${SID}/avatar/offer`, {
      sdp: "v=0 offer",
      type: "offer",
    });
    expect(pc.remote).toEqual({ type: "answer", sdp: "v=0 answer" });
    // Mic plus a blank placeholder video track (fastrtc only answers tracks it receives).
    expect(pc.tracks).toEqual([track, video.track]);
    expect(pc.streams[1]).toBe(video.stream);
    expect(pc.transceivers).toEqual([]);
    expect(silentAudio).not.toHaveBeenCalled(); // real mic: no silent track
    pc.channel.open();
    vi.advanceTimersByTime(GREETING_DELAY_MS - 1);
    expect(pc.channel.sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(JSON.parse(pc.channel.sent[0]!).payload.text).toBe(GREETING_MARKER);
    pc.channel.receive(
      echo("EchoAvatarText", {
        stream_key: "s",
        mode: "increment",
        text: "Ho, ho!",
        end_of_speech: false,
      }),
    );
    expect(events.onAvatarText).toHaveBeenCalledWith("Ho, ho!", false, null);
    conn.setMuted(true);
    expect(track.enabled).toBe(false);
    expect(events.onMic).toHaveBeenLastCalledWith("muted");
    conn.sendText(CONTINUE_MARKER); // a typed marker is never forwarded
    conn.sendText("I want a sled");
    expect(JSON.parse(pc.channel.sent.at(-1)!).payload.text).toBe("I want a sled");
    conn.disconnect();
    expect(track.stop).toHaveBeenCalled();
    expect(video.stop).toHaveBeenCalledTimes(1);
    expect(pc.closed).toBe(true);
    conn.disconnect();
    expect(video.stop).toHaveBeenCalledTimes(1);
  });
  it("retries the greeting once if Santa stays silent, and not if he answers", async () => {
    const api = vi.fn(async (path: string) =>
      path.endsWith("/config") ? config : { sdp: "v=0 answer", type: "answer" },
    );
    const deps = {
      RTCPeerConnection: FakePeer as unknown as typeof RTCPeerConnection,
      getUserMedia: async () => {
        throw new Error("none");
      },
    };
    const greetings = (pc: FakePeer) =>
      pc.channel.sent.filter((m) => JSON.parse(m).payload?.text === GREETING_MARKER).length;
    await connectAvatar({ sessionId: SID, api, events: {}, silenceSeconds: 6, deps });
    const silent = FakePeer.last;
    silent.channel.open();
    vi.advanceTimersByTime(GREETING_DELAY_MS + GREETING_RETRY_MS);
    expect(greetings(silent)).toBe(2);
    vi.advanceTimersByTime(30000);
    expect(greetings(silent)).toBe(2);

    await connectAvatar({ sessionId: SID, api, events: {}, silenceSeconds: 6, deps });
    const answered = FakePeer.last;
    answered.channel.open();
    vi.advanceTimersByTime(GREETING_DELAY_MS);
    answered.channel.receive(
      echo("EchoAvatarText", {
        stream_key: "s",
        mode: "increment",
        text: "Ho!",
        end_of_speech: false,
      }),
    );
    vi.advanceTimersByTime(GREETING_RETRY_MS);
    expect(greetings(answered)).toBe(1);
  });
  it("routes playback signals with their stream keys", async () => {
    const api = vi.fn(async (path: string) =>
      path.endsWith("/config") ? config : { sdp: "v=0 answer", type: "answer" },
    );
    const events = { onHandoff: vi.fn() };
    await connectAvatar({
      sessionId: SID,
      api,
      events,
      silenceSeconds: 6,
      deps: {
        RTCPeerConnection: FakePeer as unknown as typeof RTCPeerConnection,
        getUserMedia: async () => {
          throw new Error("none");
        },
      },
    });
    const pc = FakePeer.last;
    pc.channel.open();
    vi.advanceTimersByTime(GREETING_DELAY_MS);
    const signal = (type: string, key: string) =>
      pc.channel.receive(
        echo("ChatSignal", { type, stream_type: "client_playback", stream_key: key }),
      );
    signal("stream_begin", "old");
    pc.channel.receive(
      echo("EchoAvatarText", {
        stream_key: "a",
        mode: "increment",
        text: "Bye!",
        end_of_speech: true,
        metadata: { done: true, readyForWorkshop: false, speak: true },
      }),
    );
    signal("stream_end", "old");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS);
    expect(events.onHandoff).not.toHaveBeenCalled();
    signal("stream_begin", "closing");
    signal("stream_end", "closing");
    vi.advanceTimersByTime(PLAYBACK_GRACE_MS);
    expect(events.onHandoff).toHaveBeenCalledTimes(1);
  });
  it("falls back to listen-and-type when the microphone is denied", async () => {
    const api = vi.fn(async (path: string) =>
      path.endsWith("/config") ? config : { sdp: "v=0 answer", type: "answer" },
    );
    const events = { onMic: vi.fn() };
    const audio = fakePlaceholder("audio");
    const video = fakePlaceholder("video");
    const conn = await connectAvatar({
      sessionId: SID,
      api,
      events,
      silenceSeconds: 6,
      deps: {
        RTCPeerConnection: FakePeer as unknown as typeof RTCPeerConnection,
        getUserMedia: async () => {
          throw new Error("NotAllowedError");
        },
        silentAudio: () => audio,
        placeholderVideo: () => video,
      },
    });
    expect(conn.micAvailable).toBe(false);
    expect(events.onMic).toHaveBeenCalledWith("unavailable");
    // A silent track still makes the pod send Santa's voice; no recvonly transceivers.
    expect(FakePeer.last.tracks).toEqual([audio.track, video.track]);
    expect(FakePeer.last.transceivers).toEqual([]);
    conn.disconnect();
    expect(audio.stop).toHaveBeenCalledTimes(1);
    expect(video.stop).toHaveBeenCalledTimes(1);
  });
  it("falls back to recvonly transceivers when placeholders are unsupported", async () => {
    const api = vi.fn(async (path: string) =>
      path.endsWith("/config") ? config : { sdp: "v=0 answer", type: "answer" },
    );
    await connectAvatar({
      sessionId: SID,
      api,
      events: {},
      silenceSeconds: 6,
      deps: {
        RTCPeerConnection: FakePeer as unknown as typeof RTCPeerConnection,
        getUserMedia: async () => {
          throw new Error("none");
        },
        silentAudio: () => {
          throw new Error("no AudioContext");
        },
        placeholderVideo: () => null,
      },
    });
    expect(FakePeer.last.tracks).toEqual([]);
    expect(FakePeer.last.transceivers).toEqual([
      { kind: "audio", direction: "recvonly" },
      { kind: "video", direction: "recvonly" },
    ]);
  });
  it("default placeholders degrade to null in jsdom (no captureStream / AudioContext)", () => {
    expect(blankCanvasVideo()).toBeNull();
    expect(silentWebAudio()).toBeNull();
  });
  it("silent Web Audio track closes its AudioContext on stop", () => {
    const track = { stop: vi.fn() };
    const close = vi.fn(async () => {});
    class FakeCtx {
      resume = vi.fn(async () => {});
      close = close;
      createMediaStreamDestination() {
        return { stream: { getAudioTracks: () => [track], getTracks: () => [track] } };
      }
    }
    vi.stubGlobal("AudioContext", FakeCtx);
    try {
      const placeholder = silentWebAudio();
      expect(placeholder?.track).toBe(track);
      placeholder!.stop();
      expect(track.stop).toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("blank canvas video paints, captures at 1 fps and stops its repaint timer", () => {
    const track = { stop: vi.fn() };
    const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
    const capture = vi.fn(() => stream);
    const ctx = { fillStyle: "", fillRect: vi.fn() };
    const proto = HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
    const original = { getContext: proto["getContext"], captureStream: proto["captureStream"] };
    proto["getContext"] = () => ctx;
    proto["captureStream"] = capture;
    try {
      const placeholder = blankCanvasVideo();
      expect(placeholder?.track).toBe(track);
      expect(capture).toHaveBeenCalledWith(PLACEHOLDER_VIDEO_FPS);
      const painted = ctx.fillRect.mock.calls.length;
      vi.advanceTimersByTime(1000);
      expect(ctx.fillRect.mock.calls.length).toBe(painted + 1);
      placeholder!.stop();
      expect(track.stop).toHaveBeenCalled();
      vi.advanceTimersByTime(5000);
      expect(ctx.fillRect.mock.calls.length).toBe(painted + 1);
    } finally {
      proto["getContext"] = original.getContext;
      if (original.captureStream === undefined) delete proto["captureStream"];
      else proto["captureStream"] = original.captureStream;
    }
  });
  it("keeps Santa's audio and video in one remote stream however tracks arrive", async () => {
    const api = vi.fn(async (path: string) =>
      path.endsWith("/config") ? config : { sdp: "v=0 answer", type: "answer" },
    );
    const onRemoteStream = vi.fn();
    await connectAvatar({
      sessionId: SID,
      api,
      events: { onRemoteStream },
      silenceSeconds: 6,
      deps: {
        RTCPeerConnection: FakePeer as unknown as typeof RTCPeerConnection,
        getUserMedia: async () => {
          throw new Error("none");
        },
        silentAudio: () => fakePlaceholder("audio"),
        placeholderVideo: () => fakePlaceholder("video"),
        MediaStream: FakeStream as unknown as typeof MediaStream,
      },
    });
    const pc = FakePeer.last;
    const audio = { kind: "audio" };
    const video = { kind: "video" };
    pc.emitTrack(audio, []); // no stream on the event
    pc.emitTrack(video, [new FakeStream([video])]); // a different stream
    pc.emitTrack(video, []); // duplicate is ignored
    const first = onRemoteStream.mock.calls[0]![0] as FakeStream;
    for (const [stream] of onRemoteStream.mock.calls) expect(stream).toBe(first);
    expect(first.getTracks()).toEqual([audio, video]);
  });
  it("closes the peer connection when the Worker rejects the offer", async () => {
    const api = vi.fn(async (path: string) => {
      if (path.endsWith("/config")) return config;
      throw new Error("avatar_unavailable");
    });
    await expect(
      connectAvatar({
        sessionId: SID,
        api,
        events: {},
        silenceSeconds: 6,
        deps: {
          RTCPeerConnection: FakePeer as unknown as typeof RTCPeerConnection,
          getUserMedia: async () => {
            throw new Error("none");
          },
        },
      }),
    ).rejects.toThrow("avatar_unavailable");
    expect(FakePeer.last.closed).toBe(true);
  });
  it("bounds ICE gathering at four seconds", async () => {
    const api = vi.fn(async (path: string) =>
      path.endsWith("/config") ? config : { sdp: "v=0 answer", type: "answer" },
    );
    class SlowIce extends FakePeer {
      override iceGatheringState = "gathering";
    }
    const pending = connectAvatar({
      sessionId: SID,
      api,
      events: {},
      silenceSeconds: 6,
      deps: {
        RTCPeerConnection: SlowIce as unknown as typeof RTCPeerConnection,
        getUserMedia: async () => {
          throw new Error("none");
        },
      },
    });
    await vi.advanceTimersByTimeAsync(3999);
    expect(api).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(api).toHaveBeenCalledTimes(2);
  });
});

describe("mock transport", () => {
  it("runs a full conversation to the workshop handoff with no GPU", async () => {
    const api = vi.fn(async (path: string, data?: any) => {
      if (path.endsWith("/avatar/config")) return { mode: "mock" };
      if (path.endsWith("/avatar/offer")) return { mode: "mock", type: "answer" };
      if (path.endsWith("/turn"))
        return data.text === "a pony"
          ? { text: "A pony! Let's visit the workshop.", transitionToWorkshop: true }
          : { text: "Tell me more!" };
      throw new Error("unexpected");
    });
    const events = {
      onAvatarText: vi.fn(),
      onHumanText: vi.fn(),
      onHandoff: vi.fn(),
      onState: vi.fn(),
    };
    const conn = await connectAvatar({ sessionId: SID, api, events, silenceSeconds: 30 });
    expect(conn.mode).toBe("mock");
    await vi.advanceTimersByTimeAsync(300);
    expect(events.onAvatarText).toHaveBeenCalledWith(GREETING, false, null);
    await vi.advanceTimersByTimeAsync(8000);
    conn.sendText("a pony");
    expect(events.onHumanText).toHaveBeenCalledWith("a pony", true);
    await vi.advanceTimersByTimeAsync(10);
    expect(api).toHaveBeenCalledWith(`/sessions/${SID}/turn`, {
      text: "a pony",
      history: [],
      continuation: false,
    });
    await vi.advanceTimersByTimeAsync(10000);
    expect(events.onHandoff).toHaveBeenCalledWith({
      done: false,
      readyForWorkshop: true,
      speak: true,
    });
    conn.disconnect();
  });
  it("turns a conversation_ended error into Santa's closing", async () => {
    const api = vi.fn(async (path: string) => {
      if (path.endsWith("/avatar/config")) return { mode: "mock" };
      if (path.endsWith("/avatar/offer")) return {};
      throw new Error("conversation_ended");
    });
    const events = { onAvatarText: vi.fn(), onHandoff: vi.fn() };
    const conn = await connectAvatar({ sessionId: SID, api, events, silenceSeconds: 30 });
    await vi.advanceTimersByTimeAsync(8000);
    conn.sendText("hello");
    await vi.advanceTimersByTimeAsync(20000);
    expect(events.onAvatarText).toHaveBeenCalledWith(CLOSING, false, null);
    expect(events.onHandoff).toHaveBeenCalledWith(expect.objectContaining({ done: true }));
  });
});
