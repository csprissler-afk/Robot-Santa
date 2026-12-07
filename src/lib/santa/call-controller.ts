// Ported from the original Santa Call browser script. Runs only in the browser.
/* eslint-disable */
// @ts-nocheck
import type { Turn } from "./storybook";
import { englishVoices, isMaleVoice, maleFirst, pickVoice, pitchFor } from "./voices";
import { GREETING, SilenceClock, conversationPhase } from "./experience";

type Talk = (data: { text: string; history: Turn[] }) => Promise<{ text: string; mode: string }>;
type Speak = (data: { text: string }) => Promise<{ audio: string; mode: string }>;

export type CallOptions = {
  startedAt?: number | null;
  duration?: number;
  silence?: number;
  onBegin?: () => Promise<{ startedAt: number; duration: number }>;
  onEnd?: () => void;
  onTick?: () => Promise<{ duration?: number; readyForWorkshop?: boolean } | void> | void;
  onClosingStart?: (previewImage?: string, previewVideo?: string) => void;
  onTransition?: (previewImage?: string, previewVideo?: string) => void;
};
export function startSantaCall(root: HTMLElement, talk: Talk, speak?: Speak, options: CallOptions = {}): () => void {
const el = (id) => root.querySelector(`[data-id="${id}"]`);
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const synth = window.speechSynthesis;
let frame = 0;
const ac = new AbortController();
const on = (target, type, fn, opts) => target.addEventListener(type, fn, { ...(opts || {}), signal: ac.signal });
const greeting = GREETING;
const speechPack = { langs: ["en-US"], processLocally: true, quality: "dictation" };
const hasOfflineMic = Boolean(Recognition?.available && Recognition?.install &&
  "processLocally" in Recognition.prototype);
const history = [];
let session = 0;
let active = false;
let state = "ready";
let recognized;
let request;
let utterance;
let audioEl: HTMLAudioElement | null = null;
let greetingPlayed = false;
let openingTried = false;
let wordTime = 0;
let speakingAt = null;
let micSetupRunning = false;
let startedAt = options.startedAt ?? null;
let duration = options.duration ?? 180;
let beginning = false;
let childSpeaking = false;
let processing = false;
let micRestarting = false;
let speechGeneration = 0;
let transitioningToWorkshop = false;
let lastGesture = "";
let gestureSeq = 0;
function pickGesture(text, isClosing = false) {
  if (isClosing) return "closing";
  if (/\bho[\s,!-]*ho/i.test(text) && lastGesture !== "hohoho") return "hohoho";
  if (
    /\b(secret|whisper|between us|shh|don['’]?t tell|elf|elves|reindeer|rudolph|mrs\.?\s*claus|workshop|north pole|sleigh)\b/i.test(
      text,
    ) &&
    lastGesture !== "secret"
  )
    return "secret";
  const cycle = ["speaking", "secret", "hohoho"];
  return cycle.find((g) => g !== lastGesture && cycle.indexOf(g) === gestureSeq % cycle.length)
    || cycle.find((g) => g !== lastGesture)
    || "speaking";
}
const silence = new SilenceClock((options.silence ?? 6) * 1000);
let lastHeartbeat = 0;
function speechBegan() {
  if (startedAt !== null || beginning || !active) return;
  beginning = true;
  startedAt = Date.now();
  if (options.onBegin) void options.onBegin().then((result) => {
    startedAt = Math.min(startedAt, result.startedAt); duration = result.duration;
  }).catch(() => { stopSpeech(); discardMic(); active = false; setState("waiting", "Visit paused", "Ask your grown-up to reconnect your visit."); });
}
const clock = setInterval(() => {
  if (!active) return;
  const now = Date.now();
  if (startedAt !== null && !transitioningToWorkshop && conversationPhase(startedAt, now, duration).ended) { endCall(); return; }
  if (now - lastHeartbeat >= 5000) {
    lastHeartbeat = now;
    const tickResult = options.onTick?.();
    if (tickResult && typeof tickResult.then === "function") {
      void tickResult.then((info) => {
        if (!active || !info) return;
        if (typeof info.duration === "number" && info.duration > duration) duration = info.duration;
        if (
          info.readyForWorkshop &&
          !transitioningToWorkshop &&
          state === "waiting" &&
          !el("message").value.trim()
        ) {
          void send("", true);
        }
      }).catch(() => {});
    }
  }
  if (micRestarting) return;
  if (silence.update(now, { listening: state === "listening", childSpeaking, processing,
    santaSpeaking: state === "speaking", generating: state === "thinking", micAvailable: Boolean(recognized), ending: !active })) void send("", true);
}, 200);
const VOICE_KEY = "santa-call-voice";
// null = never chosen (auto-pick a male voice), "" = Automatic, otherwise a voiceURI.
let voiceChoice = storedVoice();

function storedVoice() {
  try { return localStorage.getItem(VOICE_KEY); } catch { return null; }
}

function rememberVoice(value) {
  try { localStorage.setItem(VOICE_KEY, value); } catch { /* storage may be blocked */ }
}

function setState(next, label, hint) {
  state = next;
  el("badge").dataset.state = next;
  el("state").textContent = label;
  el("hint").textContent = hint;
  el("call").textContent = !active ? "Start call" : {
    listening: "Listening…",
    preparing: "Checking microphone…",
    thinking: "Santa is thinking…",
    speaking: "Santa is speaking…",
  }[next] || "Talk to Santa";
  el("call").disabled = !active ? micSetupRunning :
    ["preparing", "thinking", "speaking", "listening"].includes(next);
  el("stop").hidden = !active;
  el("chat").hidden = !active;
  el("message").disabled = ["thinking", "speaking", "preparing"].includes(next);
  el("chat").querySelector("button").disabled = ["thinking", "speaking", "preparing"].includes(next);
}

function voices() {
  return maleFirst(englishVoices(synth?.getVoices() || []));
}

function updateVoices() {
  const picker = el("voice");
  const current = picker.value;
  const available = voices();
  picker.length = 1;
  for (const voice of available) picker.add(new Option(voice.name, voice.voiceURI));
  const wanted = current || (voiceChoice === null ? "" : voiceChoice);
  picker.value = available.some((voice) => voice.voiceURI === wanted)
    ? wanted
    : (voiceChoice === "" ? "" : available.find(isMaleVoice)?.voiceURI ?? "");
}

function stopSpeech() {
  speechGeneration++;
  utterance = undefined;
  speakingAt = null;
  if (audioEl) {
    const previous = audioEl;
    audioEl = null;
    previous.onended = null;
    previous.onerror = null;
    previous.pause();
  }
  synth?.cancel();
}

function say(text, finished, onAudioStart) {
  stopSpeech();
  el("caption").textContent = text;
  const localVoices = voices();
  const voice = pickVoice(localVoices, el("voice").value);
  if (!voice || !window.SpeechSynthesisUtterance) {
    finished(false);
    return;
  }

  const line = new SpeechSynthesisUtterance(text);
  utterance = line;
  line.voice = voice;
  line.lang = voice.lang;
  line.rate = 0.86;
  line.pitch = pitchFor(voice);
  line.onstart = () => {
    if (utterance !== line) return;
    onAudioStart?.();
    speechBegan();
    wordTime = speakingAt = performance.now();
  };
  line.onboundary = () => { if (utterance === line) wordTime = performance.now(); };
  const done = (played) => {
    if (utterance !== line) return;
    utterance = undefined;
    speakingAt = null;
    finished(played);
  };
  line.onend = () => done(true);
  line.onerror = () => done(false);
  synth.speak(line);
  setTimeout(() => {
    if (utterance === line) {
      done(false);
      synth.cancel();
    }
  }, 36_000);
}

function discardMic() {
  silence.reset(); childSpeaking = false; processing = false; micRestarting = false;
  if (!recognized) return;
  const previous = recognized;
  recognized = undefined;
  previous.abort();
}

function openOfflineMic(restarting = false) {
  if (!restarting) discardMic();
  const listener = new Recognition();
  recognized = listener;
  listener.lang = "en-US";
  listener.processLocally = true;
  listener.continuous = false;
  listener.interimResults = false;

  const clear = () => {
    if (recognized !== listener) return false;
    recognized = undefined;
    return true;
  };
  listener.onstart = () => {
    micRestarting = false;
    if (recognized === listener) setState("listening", "Santa is listening", "Say what you’d like or ask Santa a question.");
  };
  listener.onspeechstart = () => { if (recognized === listener) { childSpeaking = true; processing = false; silence.reset(); } };
  listener.onspeechend = () => { if (recognized === listener) { childSpeaking = false; processing = true; silence.reset(); } };
  listener.onresult = (event) => {
    childSpeaking = false; processing = false; silence.reset();
    if (clear()) void send(event.results[event.resultIndex][0].transcript);
  };
  listener.onerror = (event) => {
    if (!clear()) return;
    if (event.error === "no-speech" && active && !childSpeaking && !processing) {
      micRestarting = true;
      setTimeout(() => { if (active && state === "listening") openOfflineMic(true); }, 100);
      return;
    }
    silence.reset(); childSpeaking = false; processing = false; micRestarting = false;
    const message = {
      "no-speech": "Santa didn’t catch that. Try again or type a reply.",
      "not-allowed": "Allow microphone access in your browser, then try again.",
      "service-not-allowed": "Offline speech is unavailable here. Try desktop Chrome or type a reply.",
      "language-not-supported": "Open For grown-ups to set up the offline microphone.",
      "audio-capture": "Connect a microphone or check your Windows input settings.",
    }[event.error] || "The microphone couldn’t start. Try again or type a reply.";
    setState("waiting", "Your turn", message);
  };
  listener.onend = () => {
    if (clear() && active) {
      childSpeaking = false; processing = false; micRestarting = true;
      setTimeout(() => { if (active && state === "listening") openOfflineMic(true); }, 100);
    }
  };
  try {
    listener.start();
  } catch {
    clear();
    setState("waiting", "Your turn", "The microphone couldn’t start. Try again or type a reply.");
  }
}

async function listen() {
  if (!active) return;
  const current = session;
  setState("preparing", "Checking microphone", "One moment…");
  let availability;
  try {
    if (hasOfflineMic) availability = await Recognition.available(speechPack);
  } catch {
    availability = "unavailable";
  }
  if (current !== session || !active || state !== "preparing") return;
  if (availability === "available") {
    openOfflineMic();
  } else {
    setState("waiting", "Your turn", availability && availability !== "unavailable"
      ? "Open For grown-ups to set up the offline microphone, or type a reply."
      : "Offline speech needs a supported desktop Chrome version. You can type a reply below.");
  }
}

async function send(raw, continuation = false) {
  const text = raw.trim().slice(0, 350);
  if (!active || (!text && !continuation) || ["thinking", "speaking"].includes(state)) return;
  if (startedAt !== null && conversationPhase(startedAt, Date.now(), duration).ended) { endCall(); return; }
  discardMic();
  stopSpeech();
  const current = session;
  const controller = new AbortController();
  request = controller;
  el("heard").textContent = "You said: " + text;
  el("heard").hidden = continuation;
  setState("thinking", "Santa is thinking", "Give Santa a moment…");
  try {
    const reply = await talk({ text, history: [...history], continuation });
    if (current !== session) return;
    if (!continuation) history.push({ role: "user", content: text });
    history.push({ role: "assistant", content: reply.text });
    if (history.length > 8) history.splice(0, history.length - 8);
    if (reply.mode === "storybook") el("model-state").textContent = "Storybook reply. Santa’s AI helper was busy, so a built-in answer was used.";
    if (reply.transitionToWorkshop) transitioningToWorkshop = true;
    speakOnCall(
      reply.text,
      reply.transitionToWorkshop
        ? () => {
            if (options.onTransition) {
              discardMic();
              stopSpeech();
              active = false;
              setState("waiting", "Opening the workshop…", "Look closely at Santa’s workshop!");
              options.onTransition(reply.previewImage, reply.previewVideo);
            } else {
              endCall();
            }
          }
        : undefined,
      reply.transitionToWorkshop
        ? {
            isClosing: true,
            gesture: "closing",
            onAudioStart: () => options.onClosingStart?.(reply.previewImage, reply.previewVideo),
          }
        : undefined,
    );
  } catch {
    if (current === session) setState("waiting", "Your turn", "Couldn’t reach Santa. Check your internet connection and try again.");
  } finally {
    if (request === controller) request = undefined;
  }
}

function playAI(text, finished, onAudioStart) {
  if (!speak) { finished(false); return; }
  const current = session;
  const generation = speechGeneration;
  void speak({ text }).then((result) => {
    if (current !== session || generation !== speechGeneration) return;
    if (!result || !result.audio) { finished(false); return; }
    const audio = new Audio("data:audio/mpeg;base64," + result.audio);
    audioEl = audio;
    el("caption").textContent = text;
    el("ai-credit").hidden = false;
    audio.onplay = () => { onAudioStart?.(); speechBegan(); wordTime = speakingAt = performance.now(); };
    audio.ontimeupdate = () => { if (audioEl === audio) wordTime = performance.now(); };
    audio.onended = () => { if (audioEl !== audio) return; audioEl = null; speakingAt = null; finished(true); };
    audio.onerror = () => { if (audioEl !== audio) return; audioEl = null; speakingAt = null; finished(false); };
    audio.play().catch(() => { if (audioEl !== audio) return; audioEl = null; speakingAt = null; finished(false); });
  }).catch(() => { if (current === session) finished(false); });
}

function speakOnCall(text, afterSpeak, speechOpts = {}) {
  discardMic();
  stopSpeech();
  const current = session;
  const gesture = speechOpts.gesture || pickGesture(text, Boolean(speechOpts.isClosing));
  lastGesture = gesture;
  // Keep Santa on his workshop activity until speech audio actually starts playing.
  if (startedAt === null) {
    setState("preparing", "Connecting to Santa…", "Santa is finishing wrapping a gift…");
  } else {
    setState("thinking", "Santa is thinking", "Give Santa a moment…");
  }
  let audioStarted = false;
  const beginSpeaking = () => {
    if (current !== session || audioStarted) return;
    audioStarted = true;
    const badge = el("badge");
    badge.dataset.gesture = gesture;
    badge.dataset.gestureSeq = String(++gestureSeq);
    setState(
      "speaking",
      "Santa is speaking",
      speechOpts.isClosing
        ? "Look closely at Santa’s workshop!"
        : "Your microphone is off while Santa talks.",
    );
    speechOpts.onAudioStart?.();
  };
  playAI(text, (played) => {
    if (current !== session) return;
    if (played) { if (afterSpeak) afterSpeak(); else void listen(); return; }
    say(text, (spoken) => {
      if (current !== session) return;
      if (afterSpeak) {
        if (!audioStarted) beginSpeaking();
        afterSpeak();
        return;
      }
      if (!spoken) {
        speechBegan();
        setState("waiting", "Your turn", "Santa’s reply is above. Check your local voice in For grown-ups, or continue with the mic or keyboard.");
        return;
      }
      void listen();
    }, beginSpeaking);
  }, beginSpeaking);
}

function endCall() {
  session++;
  request?.abort();
  discardMic();
  stopSpeech();
  active = false;
  transitioningToWorkshop = false;
  lastGesture = "";
  greetingPlayed = false;
  history.length = 0;
  el("heard").hidden = true;
  el("heard").textContent = "";
  el("message").value = "";
  el("caption").textContent = "Merry Christmas!";
  el("ai-credit").hidden = true;
  setState("ready", "Call ended", "Start another call whenever you’re ready.");
  el("call").focus();
  options.onEnd?.();
}

on(el("call"), "click", () => {
  if (active) {
    void listen();
    return;
  }
  session++;
  active = true;
  if (startedAt !== null) void listen();
  else speakOnCall(greeting);
});
on(el("stop"), "click", endCall);
on(el("chat"), "submit", (event) => {
  event.preventDefault();
  const text = el("message").value;
  if (text.trim()) {
    el("message").value = "";
    void send(text);
  }
});
on(el("voice"), "change", () => {
  voiceChoice = el("voice").value;
  rememberVoice(voiceChoice);
});
on(el("fullscreen"), "click", async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    el("hint").textContent = "Use F11 for full screen.";
  }
});
on(document, "fullscreenchange", () => {
  el("fullscreen").textContent = document.fullscreenElement ? "Exit full screen" : "Full screen";
});

on(el("mic-setup"), "click", async () => {
  if (!hasOfflineMic) {
    el("hint").textContent = "Offline microphone setup needs a supported desktop Chrome version. You can type replies.";
    return;
  }
  const button = el("mic-setup");
  micSetupRunning = true;
  button.disabled = true;
  const startingCall = !active;
  if (startingCall) el("call").disabled = true;
  button.textContent = "Checking English speech pack…";
  try {
    const status = await Recognition.available(speechPack);
    let ready = status === "available";
    if (status === "downloadable" || status === "downloading") {
      button.textContent = "Installing English speech pack…";
      ready = await Recognition.install(speechPack);
    }
    button.textContent = ready ? "Offline microphone ready" : "Set up offline microphone";
    el("hint").textContent = ready ? "The next time you talk, Chrome may ask for microphone permission."
      : "Chrome couldn’t install the offline English speech pack. Try again or type replies.";
  } catch {
    button.textContent = "Set up offline microphone";
    el("hint").textContent = "Chrome couldn’t set up offline speech. You can type replies.";
  } finally {
    micSetupRunning = false;
    button.disabled = false;
    if (startingCall && !active) el("call").disabled = false;
  }
});

function tryOpeningGreeting() {
  if (active || openingTried || !voices().length) return;
  openingTried = true;
  const current = session;
  say(greeting, (played) => {
    if (current !== session) return;
    greetingPlayed = played;
    if (played) el("hint").textContent = "Click Start call to turn on the microphone.";
  });
}

updateVoices();
if (synth) on(synth, "voiceschanged", () => {
  updateVoices();
});

const portrait = el("portrait");
const canvas = el("avatar");
const context = canvas.getContext("2d");
const patch = document.createElement("canvas");
const mask = document.createElement("canvas");
patch.width = mask.width = 244;
patch.height = mask.height = 147;
const patchContext = patch.getContext("2d");
const maskContext = mask.getContext("2d");
maskContext.save();
maskContext.translate(122, 72);
maskContext.scale(122, 74);
const gradient = maskContext.createRadialGradient(0, 0, 0.45, 0, 0, 1);
gradient.addColorStop(0, "#fff");
gradient.addColorStop(1, "#fff0");
maskContext.fillStyle = gradient;
maskContext.fillRect(-1, -1, 2, 2);
maskContext.restore();

function animate(now) {
  if (portrait.complete && portrait.naturalWidth) {
    if (speakingAt === null) {
      if (!canvas.hidden) canvas.hidden = true;
    } else {
      canvas.hidden = false;
      const time = now - speakingAt;
      const emphasis = Math.max(0, 1 - (now - wordTime) / 190);
      const movement = Math.max(0, Math.sin(time / 48) * 0.61 + Math.sin(time / 83) * 0.29 + emphasis * 0.37);
      const mouth = 72;
      const stretch = 13 * movement;
      patchContext.clearRect(0, 0, 244, 147);
      patchContext.drawImage(portrait, 639, 506, 244, mouth, 0, 0, 244, mouth);
      patchContext.drawImage(portrait, 639, 506 + mouth, 244, 30, 0, mouth, 244, 30 + stretch);
      patchContext.drawImage(portrait, 639, 536 + mouth, 244, 45, 0, 30 + mouth + stretch, 244, 45 - stretch);
      patchContext.globalCompositeOperation = "destination-in";
      patchContext.drawImage(mask, 0, 0);
      patchContext.globalCompositeOperation = "source-over";
      context.drawImage(portrait, 0, 0, 1536, 1024);
      context.drawImage(patch, 639, 506);
    }
  }
  frame = requestAnimationFrame(animate);
}
canvas.hidden = true;
if (!matchMedia("(prefers-reduced-motion: reduce)").matches) frame = requestAnimationFrame(animate);

// A paid greeting begins only after the parent/child presses Start call.
return () => {
  clearInterval(clock);
  ac.abort();
  cancelAnimationFrame(frame);
  session++;
  discardMic();
  stopSpeech();
};
}
