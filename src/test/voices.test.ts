import { describe, expect, it } from "vitest";
import {
  englishVoices,
  isMaleVoice,
  maleFirst,
  pickVoice,
  pitchFor,
  type VoiceLike,
} from "@/lib/santa/voices";

const voice = (name: string, over: Partial<VoiceLike> = {}): VoiceLike => ({
  name,
  lang: "en-US",
  voiceURI: `uri:${name}`,
  localService: true,
  ...over,
});

const ZIRA = voice("Microsoft Zira Desktop - English (America)");
const DAVID = voice("Microsoft David Desktop - English (America)");
const HUIHUI = voice("Microsoft Huihui Desktop", { lang: "zh-CN" });
const REMOTE = voice("Google US English", { localService: false });

describe("Santa's voice picker", () => {
  it("treats David as male and Zira as not male", () => {
    expect(isMaleVoice(DAVID)).toBe(true);
    expect(isMaleVoice(ZIRA)).toBe(false);
  });

  it("prefers a male voice over a female one", () => {
    expect(pickVoice([ZIRA, DAVID])?.name).toBe(DAVID.name);
  });

  it("keeps the voice a grown-up picked", () => {
    expect(pickVoice([ZIRA, DAVID], ZIRA.voiceURI)?.name).toBe(ZIRA.name);
  });

  it("falls back to an English voice when no male voice exists", () => {
    expect(pickVoice([ZIRA])?.name).toBe(ZIRA.name);
    expect(pickVoice([])).toBeUndefined();
  });

  it("lists male voices first", () => {
    expect(maleFirst([ZIRA, DAVID]).map((v) => v.name)).toEqual([DAVID.name, ZIRA.name]);
  });

  it("drops non-English and non-local voices", () => {
    expect(englishVoices([ZIRA, HUIHUI, REMOTE]).map((v) => v.name)).toEqual([ZIRA.name]);
  });

  it("pitches down a voice that is not male", () => {
    expect(pitchFor(DAVID)).toBe(0.9);
    expect(pitchFor(ZIRA)).toBe(0.72);
    expect(pitchFor(undefined)).toBe(0.72);
  });
});
