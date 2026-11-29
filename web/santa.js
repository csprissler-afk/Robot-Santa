"use strict";

const el = (id) => document.getElementById(id);
const greeting = "Hello there children. What would you like for Christmas?";
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const synth = window.speechSynthesis;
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
let greetingPlayed = false;
let openingTried = false;
let wordTime = 0;
let speakingAt = null;
let micSetupRunning = false;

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
  el("message").disabled = next === "thinking";
  el("chat").querySelector("button").disabled = next === "thinking";
}

function voices() {
  return (synth?.getVoices() || []).filter((voice) => voice.localService && /^en(?:-|_)/i.test(voice.lang));
}

function updateVoices() {
  const picker = el("voice");
  const selection = picker.value;
  picker.length = 1;
  for (const voice of voices()) picker.add(new Option(voice.name, voice.voiceURI));
  picker.value = Array.from(picker.options).some((option) => option.value === selection) ? selection : "";
}

function stopSpeech() {
  utterance = undefined;
  speakingAt = null;
  synth?.cancel();
}

function say(text, finished) {
  stopSpeech();
  el("caption").textContent = text;
  const localVoices = voices();
  const voice = localVoices.find((candidate) => candidate.voiceURI === el("voice").value) ||
    localVoices.find((candidate) => /david|george|mark|guy|daniel|fred/i.test(candidate.name)) ||
    localVoices.find((candidate) => /^en[-_]us/i.test(candidate.lang)) || localVoices[0];
  if (!voice || !window.SpeechSynthesisUtterance) {
    finished(false);
    return;
  }

  const line = new SpeechSynthesisUtterance(text);
  utterance = line;
  line.voice = voice;
  line.lang = voice.lang;
  line.rate = 0.86;
  line.pitch = 0.86;
  line.onstart = () => {
    if (utterance !== line) return;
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
  if (!recognized) return;
  const previous = recognized;
  recognized = undefined;
  previous.abort();
}

function openOfflineMic() {
  discardMic();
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
    if (recognized === listener) setState("listening", "Santa is listening", "Say what you’d like or ask Santa a question.");
  };
  listener.onresult = (event) => {
    if (clear()) void send(event.results[event.resultIndex][0].transcript);
  };
  listener.onerror = (event) => {
    if (!clear()) return;
    const message = {
      "no-speech": "Santa didn’t catch that. Try again or type a reply.",
      "not-allowed": "Allow microphone access in Chrome and Windows, then try again.",
      "service-not-allowed": "Offline speech is unavailable here. Try current desktop Chrome or type a reply.",
      "language-not-supported": "Open For grown-ups to set up the offline microphone.",
      "audio-capture": "Connect a microphone or check your Windows input settings.",
    }[event.error] || "The microphone couldn’t start. Try again or type a reply.";
    setState("waiting", "Your turn", message);
  };
  listener.onend = () => {
    if (clear()) setState("waiting", "Your turn", "Click Talk to Santa to use the mic again, or type a reply.");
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

async function send(raw) {
  const text = raw.trim().slice(0, 350);
  if (!active || !text || state === "thinking") return;
  discardMic();
  stopSpeech();
  const current = session;
  const controller = new AbortController();
  request = controller;
  el("heard").textContent = "You said: " + text;
  el("heard").hidden = false;
  setState("thinking", "Santa is thinking", "Give Santa a moment…");
  try {
    const response = await fetch("/api/talk", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, history }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("The server couldn’t answer.");
    const reply = await response.json();
    if (current !== session) return;
    history.push({ role: "user", content: text }, { role: "assistant", content: reply.text });
    if (history.length > 8) history.splice(0, history.length - 8);
    if (reply.mode === "storybook") el("model-state").textContent = "Storybook reply. Check that Ollama is running with the downloaded model.";
    speakOnCall(reply.text);
  } catch {
    if (current === session) setState("waiting", "Your turn", "Couldn’t reach Santa’s local app. Try again.");
  } finally {
    if (request === controller) request = undefined;
  }
}

function speakOnCall(text) {
  const current = session;
  setState("speaking", "Santa is speaking", "Your microphone is off while Santa talks.");
  say(text, (played) => {
    if (current !== session) return;
    if (!played) {
      setState("waiting", "Your turn", "Santa’s reply is above. Check your local voice in For grown-ups, or continue with the mic or keyboard.");
      return;
    }
    void listen();
  });
}

function endCall() {
  session++;
  request?.abort();
  discardMic();
  stopSpeech();
  active = false;
  greetingPlayed = false;
  history.length = 0;
  el("heard").hidden = true;
  el("heard").textContent = "";
  el("message").value = "";
  el("caption").textContent = "Merry Christmas!";
  setState("ready", "Call ended", "Start another call whenever you’re ready.");
  el("call").focus();
}

el("call").addEventListener("click", () => {
  if (active) {
    void listen();
    return;
  }
  session++;
  active = true;
  if (greetingPlayed) void listen();
  else speakOnCall(greeting);
});
el("stop").addEventListener("click", endCall);
el("chat").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = el("message").value;
  if (text.trim()) {
    el("message").value = "";
    void send(text);
  }
});
el("fullscreen").addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    el("hint").textContent = "Use F11 for full screen.";
  }
});
document.addEventListener("fullscreenchange", () => {
  el("fullscreen").textContent = document.fullscreenElement ? "Exit full screen" : "Full screen";
});

async function modelStatus() {
  try {
    const status = await fetch("/api/status").then((response) => response.json());
    el("model-state").textContent = status.ready
      ? `Local AI model ready (${status.model}).`
      : `Storybook mode. For open-ended replies, install Ollama and run ollama pull ${status.model}.`;
  } catch {
    el("model-state").textContent = "The local Santa app couldn’t be reached.";
  }
}
el("setup").addEventListener("toggle", () => { if (el("setup").open) void modelStatus(); });

el("mic-setup").addEventListener("click", async () => {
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
if (synth) synth.addEventListener("voiceschanged", () => {
  updateVoices();
  if (document.readyState === "complete") tryOpeningGreeting();
});
window.addEventListener("load", tryOpeningGreeting, { once: true });
void modelStatus();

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
  requestAnimationFrame(animate);
}
canvas.hidden = true;
if (!matchMedia("(prefers-reduced-motion: reduce)").matches) requestAnimationFrame(animate);
