// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { providers } from "../../worker/providers";
import { configSchema } from "../../worker/config";
import { identifyGift } from "../lib/santa/experience";
import type { Env } from "../../worker/types";

const env = {
  APP_MODE: "live",
  APP_ORIGIN: "http://localhost:8789",
  LIVE_TESTING: "true",
  ELEVENLABS_API_KEY: "test-voice-key",
  ELEVENLABS_VOICE_ID: "test-santa",
  RUNWAY_API_KEY: "test-runway-key",
} as Env;
afterEach(() => vi.unstubAllGlobals());
describe("live provider contracts with intercepted HTTP", () => {
  it("uses the selected ElevenLabs voice and model-appropriate v3 settings", async () => {
    const fetcher = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    vi.stubGlobal("fetch", fetcher);
    const speech = await providers(env, configSchema.parse({})).voice("Ho ho ho!");
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/text-to-speech/test-santa?output_format=mp3_44100_64");
    expect(JSON.parse(init.body as string)).toMatchObject({
      model_id: "eleven_v3",
      voice_settings: { stability: 0.5 },
    });
    expect(JSON.parse(init.body as string).voice_settings).not.toHaveProperty("speed");
    expect(speech.audio).toBe("AQID");
  });
  it("retains voice controls for multilingual v2", async () => {
    const fetcher = vi.fn(async () => new Response("audio"));
    vi.stubGlobal("fetch", fetcher);
    await providers(env, configSchema.parse({ voiceModel: "eleven_multilingual_v2" })).voice(
      "Hello!",
    );
    const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string).voice_settings.speed).toBe(0.95);
  });
  it("submits one five-second landscape Runway task using the supplied still", async () => {
    const fetcher = vi.fn(async () => Response.json({ id: "runway-task" }));
    vi.stubGlobal("fetch", fetcher);
    const task = await providers(env, configSchema.parse({})).submitVideo(
      "data:image/png;base64,AQID",
      identifyGift("a tyrannosaurus")!,
    );
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.dev.runwayml.com/v1/image_to_video");
    expect(JSON.parse(init.body as string)).toMatchObject({
      model: "gen4_turbo",
      duration: 5,
      ratio: "1280:720",
      promptImage: "data:image/png;base64,AQID",
    });
    expect(JSON.parse(init.body as string).promptText).toContain(
      "Small or youthful-looking fantasy elves are welcome when clearly depicted as elves",
    );
    expect(JSON.parse(init.body as string).promptText).toContain("Do not depict human children");
    expect(init.headers).toMatchObject({ "X-Runway-Version": "2024-11-06" });
    expect(task).toBe("runway-task");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("polls an existing task without submitting another paid generation", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ status: "RUNNING" }))
      .mockResolvedValueOnce(
        Response.json({ status: "SUCCEEDED", output: ["https://media.example/video.mp4"] }),
      )
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2])));
    vi.stubGlobal("fetch", fetcher);
    const api = providers(env, configSchema.parse({}));
    expect((await api.pollVideo("saved-task")).state).toBe("pending");
    expect((await api.pollVideo("saved-task")).state).toBe("ready");
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "https://api.dev.runwayml.com/v1/tasks/saved-task",
      "https://api.dev.runwayml.com/v1/tasks/saved-task",
      "https://media.example/video.mp4",
    ]);
  });
  it("does not call providers when live testing and launch are disabled", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await expect(
      providers({ ...env, LIVE_TESTING: "false" }, configSchema.parse({})).voice("Hello"),
    ).rejects.toThrow("Live providers are disabled");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
