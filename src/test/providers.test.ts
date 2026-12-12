// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { providers, stagingQuickTestAllowed } from "../../worker/providers";
import { launchBlockers, serviceReadiness } from "../../worker/readiness";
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

const samplePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const sampleMp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

describe("media moderation fail-closed contracts", () => {
  it("fails closed when moderation is unconfigured", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect(await providers(env, configSchema.parse({})).moderate(samplePng, "image")).toBe(false);
    expect(await providers(env, configSchema.parse({})).moderate(sampleMp4, "video")).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("validates custom moderation policy, video coverage, HTTP errors, bad MIME and inline size cap", async () => {
    const customEnv = {
      ...env,
      MODERATION_URL: "https://moderation.example/review",
      MODERATION_API_KEY: "mod-key",
      MODERATION_MAX_INLINE_BYTES: "20",
    } as Env;
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ safe: true, policy: "young-child-safe-v1" }))
      .mockResolvedValueOnce(Response.json({ safe: true, policy: "wrong-policy" }))
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(Response.json({ safe: true, policy: "young-child-safe-v1" }))
      .mockResolvedValueOnce(
        Response.json({
          safe: true,
          policy: "young-child-safe-v1",
          coverage: {
            checkedVisual: true,
            checkedDurationSeconds: 5,
            checkedAudio: false,
            noAudioTrack: true,
          },
        }),
      );
    vi.stubGlobal("fetch", fetcher);
    const api = providers(customEnv, configSchema.parse({}));
    expect(await api.moderate(samplePng, "image")).toBe(true);
    expect(await api.moderate(samplePng, "image")).toBe(false);
    expect(await api.moderate(samplePng, "image")).toBe(false);
    // Rejects video when coverage metadata is absent
    expect(await api.moderate(sampleMp4, "video")).toBe(false);
    // Accepts video when safe, policy matches, and full duration + audio/no-audio coverage are reported
    expect(await api.moderate(sampleMp4, "video")).toBe(true);
    // Rejects invalid magic bytes without calling endpoint
    expect(await api.moderate(new Uint8Array([1, 2, 3, 4]), "image")).toBe(false);
    // Rejects oversized inline bytes without calling endpoint
    expect(await api.moderate(new Uint8Array([...samplePng, ...new Uint8Array(30)]), "image")).toBe(
      false,
    );
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("reviews still images and multi-frame MP4 videos via Sightengine and fails closed on unsafe frames or missing models", async () => {
    const seEnv = {
      ...env,
      MODERATION_PROVIDER: "sightengine",
      SIGHTENGINE_API_USER: "se-user",
      SIGHTENGINE_API_SECRET: "se-secret",
    } as Env;
    const safeFrame = {
      nudity: {
        sexual_activity: 0.001,
        sexual_display: 0.001,
        erotica: 0.001,
        very_suggestive: 0.01,
        suggestive: 0.02,
      },
      gore: { prob: 0.001 },
      offensive: { prob: 0.001, nazi: 0.001 },
      violence: { prob: 0.01 },
      "self-harm": { prob: 0.001 },
    };
    const unsafeFrame = { ...safeFrame, gore: { prob: 0.45 } };
    const missingModelFrame = { nudity: safeFrame.nudity, gore: safeFrame.gore };
    const fetcher = vi
      .fn()
      // 1. Safe still image
      .mockResolvedValueOnce(Response.json({ status: "success", ...safeFrame }))
      // 2. Unsafe still image (gore)
      .mockResolvedValueOnce(Response.json({ status: "success", ...unsafeFrame }))
      // 3. Missing model block -> fail closed
      .mockResolvedValueOnce(Response.json({ status: "success", ...missingModelFrame }))
      // 4. Safe 5-frame video
      .mockResolvedValueOnce(
        Response.json({
          status: "success",
          data: { frames: [safeFrame, safeFrame, safeFrame, safeFrame, safeFrame] },
        }),
      )
      // 5. Video with 1 unsafe frame in the middle -> fail closed
      .mockResolvedValueOnce(
        Response.json({
          status: "success",
          data: { frames: [safeFrame, safeFrame, unsafeFrame, safeFrame, safeFrame] },
        }),
      )
      // 6. Video with too few frames -> fail closed
      .mockResolvedValueOnce(Response.json({ status: "success", data: { frames: [safeFrame] } }))
      // 7. HTTP 500 -> fail closed
      .mockResolvedValueOnce(new Response("error", { status: 500 }));
    vi.stubGlobal("fetch", fetcher);
    const api = providers(seEnv, configSchema.parse({}));
    expect(await api.moderate(samplePng, "image")).toBe(true);
    expect(await api.moderate(samplePng, "image")).toBe(false);
    expect(await api.moderate(samplePng, "image")).toBe(false);
    expect(await api.moderate(sampleMp4, "video")).toBe(true);
    expect(await api.moderate(sampleMp4, "video")).toBe(false);
    expect(await api.moderate(sampleMp4, "video")).toBe(false);
    expect(await api.moderate(sampleMp4, "video")).toBe(false);
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://api.sightengine.com/1.0/check.json");
    expect(fetcher.mock.calls[3]?.[0]).toBe(
      "https://api.sightengine.com/1.0/video/check-sync.json",
    );
    expect((fetcher.mock.calls[3]?.[1] as RequestInit).body).toBeInstanceOf(FormData);
  });

  it("allows ADULT_TESTING_UNREVIEWED_VIDEO only for valid MP4 when payments and launch are off, and never skips image moderation", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const adultEnv = {
      ...env,
      APP_MODE: "live",
      LIVE_TESTING: "true",
      PAYMENTS_ENABLED: "false",
      LAUNCH_APPROVED: "false",
      ADULT_TESTING_UNREVIEWED_VIDEO: "true",
    } as Env;
    const cfg = configSchema.parse({});
    expect(await providers(adultEnv, cfg).moderate(sampleMp4, "video")).toBe(true);
    expect(await providers(adultEnv, cfg).moderate(new Uint8Array([1, 2, 3, 4]), "video")).toBe(
      false,
    );
    expect(await providers(adultEnv, cfg).moderate(samplePng, "image")).toBe(false);
    expect(
      await providers({ ...adultEnv, PAYMENTS_ENABLED: "true" }, cfg).moderate(sampleMp4, "video"),
    ).toBe(false);
    expect(
      await providers({ ...adultEnv, LAUNCH_APPROVED: "true" }, cfg).moderate(sampleMp4, "video"),
    ).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("skips still-image moderation only when quick test AND adult unreviewed video are both allowed", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const quickEnv = {
      ...env,
      APP_MODE: "live",
      LIVE_TESTING: "true",
      PAYMENTS_ENABLED: "false",
      LAUNCH_APPROVED: "false",
      STAGING_FREE_TEST: "true",
      STAGING_QUICK_TEST: "true",
      ADULT_TESTING_UNREVIEWED_VIDEO: "true",
    } as Env;
    const cfg = configSchema.parse({});
    expect(stagingQuickTestAllowed(quickEnv)).toBe(true);
    expect(await providers(quickEnv, cfg).moderate(samplePng, "image")).toBe(true);
    // Still requires real image bytes.
    expect(await providers(quickEnv, cfg).moderate(new Uint8Array([1, 2, 3, 4]), "image")).toBe(
      false,
    );
    for (const change of [
      { ADULT_TESTING_UNREVIEWED_VIDEO: "false" },
      { STAGING_QUICK_TEST: "false" },
      { STAGING_FREE_TEST: "false" },
      { PAYMENTS_ENABLED: "true" },
      { LAUNCH_APPROVED: "true" },
    ])
      expect(await providers({ ...quickEnv, ...change }, cfg).moderate(samplePng, "image")).toBe(
        false,
      );
    // Without LIVE_TESTING, live providers refuse outright (also fail-closed).
    await expect(
      providers({ ...quickEnv, LIVE_TESTING: "false" }, cfg).moderate(samplePng, "image"),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("readiness reports quick test state and lists every active adult-testing bypass as a launch blocker", () => {
    expect(launchBlockers({})).toEqual([]);
    const ready = serviceReadiness({
      APP_MODE: "live",
      LIVE_TESTING: "true",
      STAGING_FREE_TEST: "true",
      STAGING_QUICK_TEST: "true",
      ADULT_TESTING_UNREVIEWED_VIDEO: "true",
      PAYMENTS_ENABLED: "false",
      LAUNCH_APPROVED: "false",
    });
    expect(ready.stagingQuickTest).toBe(true);
    expect(ready.adultTestingUnreviewedVideo).toBe(true);
    expect(ready.launchBlockers).toEqual([
      "STAGING_QUICK_TEST",
      "STAGING_FREE_TEST",
      "ADULT_TESTING_UNREVIEWED_VIDEO",
      "LIVE_TESTING",
    ]);
    // Flags still listed as blockers even when PAYMENTS_ENABLED disables their effect.
    const paid = serviceReadiness({
      APP_MODE: "live",
      LIVE_TESTING: "true",
      STAGING_QUICK_TEST: "true",
      PAYMENTS_ENABLED: "true",
    });
    expect(paid.stagingQuickTest).toBe(false);
    expect(paid.adultTestingUnreviewedVideo).toBe(false);
    expect(paid.launchBlockers).toEqual(["STAGING_QUICK_TEST", "LIVE_TESTING"]);
  });
});
