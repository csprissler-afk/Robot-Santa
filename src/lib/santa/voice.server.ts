import { generateSpeech } from "@lovable.dev/ai-gateway";

// The deepest licensed male voice in this workspace's ElevenLabs catalog (~88 Hz median pitch).
const SANTA_VOICE = "fnYMz3F5gMEDGMWcH1ex";

export type SantaAudio = { audio: string; mode: "elevenlabs" | "browser" };

const BROWSER_ONLY: SantaAudio = { audio: "", mode: "browser" };

export async function santaAudio(text: string): Promise<SantaAudio> {
  const line = text.trim().slice(0, 500);
  if (!line) return BROWSER_ONLY;
  try {
    const result = await generateSpeech({
      model: "elevenlabs/eleven_v3",
      text: line,
      voice_id: SANTA_VOICE,
      output_format: "mp3_44100_64",
      voice_settings: {
        stability: 0.55,
        similarity_boost: 0.8,
        style: 0.3,
        use_speaker_boost: true,
        speed: 0.95,
      },
    });
    const blob = await result.blob();
    const audio = Buffer.from(await blob.arrayBuffer()).toString("base64");
    if (!audio) return BROWSER_ONLY;
    return { audio, mode: "elevenlabs" };
  } catch (error) {
    console.error("Santa voice generation failed", error);
    return BROWSER_ONLY;
  }
}
