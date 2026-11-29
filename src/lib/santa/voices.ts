// Voice selection for Santa's spoken replies. Pure helpers so the rules are testable.

export type VoiceLike = {
  name: string;
  lang: string;
  voiceURI: string;
  localService?: boolean;
};

const MALE =
  /\b(david|mark|george|guy|daniel|fred|alex|tom|james|oliver|arthur|roger|eric|brian|chris|will|liam|callum|matthew|justin|paul|andrew|steve|steven|robert|male|man|boy)\b/i;

const FEMALE =
  /\b(zira|hazel|susan|samantha|karen|moira|tessa|veena|fiona|victoria|kathy|stella|sonia|catherine|sara|serena|joana|linda|heather|amy|emma|ava|allison|nora|female|woman|girl)\b/i;

export function isMaleVoice(voice: VoiceLike): boolean {
  return MALE.test(voice.name) && !FEMALE.test(voice.name);
}

export function englishVoices<T extends VoiceLike>(voices: T[]): T[] {
  return voices.filter((voice) => voice.localService && /^en(?:-|_)/i.test(voice.lang));
}

export function maleFirst<T extends VoiceLike>(voices: T[]): T[] {
  return [...voices.filter(isMaleVoice), ...voices.filter((voice) => !isMaleVoice(voice))];
}

export function pickVoice<T extends VoiceLike>(voices: T[], preferredURI = ""): T | undefined {
  return (
    voices.find((voice) => voice.voiceURI === preferredURI) ??
    voices.find(isMaleVoice) ??
    voices.find((voice) => /^en[-_]us/i.test(voice.lang)) ??
    voices[0]
  );
}

// A deeper voice reads as Santa; when only a higher voice exists, pitch it down.
export function pitchFor(voice: VoiceLike | undefined): number {
  return voice && isMaleVoice(voice) ? 0.9 : 0.72;
}
