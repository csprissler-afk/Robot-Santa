import { describe, expect, it, vi } from "vitest";

vi.mock("@lovable.dev/ai-gateway", () => ({ generateSpeech: vi.fn() }));

import { generateSpeech } from "@lovable.dev/ai-gateway";
import { santaAudio } from "@/lib/santa/voice.server";

type SpeechResult = Awaited<ReturnType<typeof generateSpeech>>;

describe("Santa's spoken voice", () => {
  it("asks ElevenLabs for a deeper male voice", async () => {
    vi.mocked(generateSpeech).mockResolvedValueOnce({
      blob: async () => ({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }),
    } as unknown as SpeechResult);
    const result = await santaAudio("Ho, ho, ho!");
    const payload = vi.mocked(generateSpeech).mock.calls.at(-1)?.[0] as { voice_id: string; model: string };
    expect(payload.model).toBe("elevenlabs/eleven_v3");
    expect(payload.voice_id).toBe("fnYMz3F5gMEDGMWcH1ex");
    expect(result.mode).toBe("elevenlabs");
    expect(result.audio).toBe(Buffer.from(new Uint8Array([1, 2, 3])).toString("base64"));
  });

  it("falls back to the browser voice when ElevenLabs fails", async () => {
    vi.mocked(generateSpeech).mockRejectedValueOnce(new Error("gateway offline"));
    expect(await santaAudio("Ho, ho, ho!")).toEqual({ audio: "", mode: "browser" });
  });

  it("sends nothing to ElevenLabs for empty text", async () => {
    vi.mocked(generateSpeech).mockClear();
    expect(await santaAudio("   ")).toEqual({ audio: "", mode: "browser" });
    expect(generateSpeech).not.toHaveBeenCalled();
  });
});
