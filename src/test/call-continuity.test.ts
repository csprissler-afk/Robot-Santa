import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { startSantaCall } from "../lib/santa/call-controller";
let dispose: () => void;
let mic: any;
let audio: any;
class RecognitionMock {
  processLocally = true;
  static available = async () => "available";
  static install = async () => true;
  onstart?: () => void;
  onresult?: (event: any) => void;
  onspeechstart?: () => void;
  onspeechend?: () => void;
  onerror?: (event: any) => void;
  start() {
    mic = this;
    this.onstart?.();
  }
  abort() {}
}
Object.defineProperty(RecognitionMock.prototype, "processLocally", { value: true, writable: true });
class AudioMock {
  onplay?: () => void;
  onended?: () => void;
  onerror?: () => void;
  constructor() {
    audio = this;
  }
  async play() {
    this.onplay?.();
  }
  pause() {}
}
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window, "SpeechRecognition", {
    configurable: true,
    value: RecognitionMock,
  });
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: undefined });
  vi.stubGlobal("Audio", AudioMock);
  vi.spyOn(window, "matchMedia").mockImplementation(() => ({ matches: true }) as MediaQueryList);
  const ctx = {
    save() {},
    translate() {},
    scale() {},
    restore() {},
    createRadialGradient() {
      return { addColorStop() {} };
    },
    fillRect() {},
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as any);
  document.body.innerHTML =
    '<main><div data-id="badge"></div><strong data-id="state"></strong><p data-id="hint"></p><button data-id="call">Start call</button><button data-id="stop"></button><form data-id="chat"><input data-id="message"/><button>Send</button></form><select data-id="voice"><option></option></select><div data-id="caption"></div><div data-id="heard"></div><div data-id="ai-credit"></div><div data-id="model-state"></div><button data-id="fullscreen"></button><button data-id="mic-setup"></button><img data-id="portrait"/><canvas data-id="avatar"></canvas></main>';
});
afterEach(() => {
  dispose?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function start(
  talk = vi.fn(async () => ({ text: "A friendly little story.", mode: "storybook" })),
  onEnd = vi.fn(),
) {
  const begin = vi.fn(async () => ({ startedAt: Date.now(), duration: 180 }));
  dispose = startSantaCall(
    document.querySelector("main")!,
    talk,
    async () => ({ audio: "mock", mode: "elevenlabs" }),
    { onBegin: begin, onEnd },
  );
  (document.querySelector("[data-id=call]") as HTMLButtonElement).click();
  await vi.advanceTimersByTimeAsync(1);
  return { talk, begin, onEnd };
}
it("does not auto-play before Start; starts timing on greeting playback", async () => {
  const { begin } = await start();
  expect(begin).toHaveBeenCalledTimes(1);
  expect(mic).toBeUndefined();
});
it("does not overlap Santa speaking with silence continuation", async () => {
  const { talk } = await start();
  await vi.advanceTimersByTimeAsync(20000);
  expect(talk).not.toHaveBeenCalled();
  audio.onended();
  await vi.advanceTimersByTimeAsync(6200);
  expect(talk).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10000);
  expect(talk).toHaveBeenCalledTimes(1);
});
it("a child speaking before six seconds suspends automatic continuation through recognition delay", async () => {
  const { talk } = await start();
  audio.onended();
  await vi.advanceTimersByTimeAsync(5900);
  mic.onspeechstart();
  await vi.advanceTimersByTimeAsync(12000);
  expect(talk).not.toHaveBeenCalled();
  mic.onspeechend();
  await vi.advanceTimersByTimeAsync(9000);
  expect(talk).not.toHaveBeenCalled();
  mic.onresult({ resultIndex: 0, results: [[{ transcript: "I want a blue dragon" }]] });
  await vi.advanceTimersByTimeAsync(1);
  expect(talk).toHaveBeenCalledTimes(1);
});
it("restarts no-speech recognition without resetting six seconds of silence", async () => {
  const { talk } = await start();
  audio.onended();
  await vi.advanceTimersByTimeAsync(4000);
  mic.onerror({ error: "no-speech" });
  await vi.advanceTimersByTimeAsync(2300);
  expect(talk).toHaveBeenCalledTimes(1);
});
it("ends interactive playback at 180 seconds even during a pending voice", async () => {
  const { onEnd } = await start();
  await vi.advanceTimersByTimeAsync(180000);
  expect(onEnd).toHaveBeenCalledTimes(1);
});
it("waits until audio playback starts before entering speaking state and sets greeting gesture", async () => {
  let resolveVoice!: (value: { audio: string; mode: string }) => void;
  const speak = vi.fn(
    () =>
      new Promise<{ audio: string; mode: string }>((resolve) => {
        resolveVoice = resolve;
      }),
  );
  dispose = startSantaCall(
    document.querySelector("main")!,
    vi.fn(async () => ({ text: "A friendly little story.", mode: "storybook" })),
    speak,
    { onBegin: vi.fn(async () => ({ startedAt: Date.now(), duration: 180 })) },
  );
  const badge = document.querySelector("[data-id=badge]") as HTMLElement;
  (document.querySelector("[data-id=call]") as HTMLButtonElement).click();
  expect(badge.dataset["state"]).toBe("preparing");
  resolveVoice({ audio: "mock", mode: "elevenlabs" });
  await vi.advanceTimersByTimeAsync(1);
  expect(badge.dataset["state"]).toBe("speaking");
  expect(badge.dataset["gesture"]).toBe("hohoho");
});
