// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-ignore Node-only development/test helper.
import { localDatabase } from "../../scripts/sqlite-d1.mjs";
import { configSchema } from "../../worker/config";
import { fulfillPayment, handleRequest } from "../../worker/api";
import { beginSession, getSession, reserveSession } from "../../worker/service";
import { parentCookie, token } from "../../worker/security";
import {
  AVATAR_BUSY_RETRY_MS,
  avatarOffer,
  avatarServiceOrigin,
  personalizedGreeting,
  safeFirstName,
  sanitizeInitConfig,
} from "../../worker/avatar";
import * as adapters from "../../worker/providers";
import { serviceReadiness } from "../../worker/readiness";
import { CLOSING, GREETING, WORKSHOP_TRANSITION } from "../lib/santa/experience";
import type { Env } from "../../worker/types";

const SECRET = "avatar-test-secret-0123456789";
const GPU = "https://gpu.example.test";
let env: Env, db: ReturnType<typeof localDatabase>, now: number;
const setup = {
  name: "Robin",
  age: "",
  approvedGift: "",
  notes: "PRIVATE-PARENT-NOTE",
  language: "en" as const,
};
const config = configSchema.parse({});

beforeEach(() => {
  now = 1796000000000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  db = localDatabase();
  env = {
    DB: db,
    APP_ORIGIN: "http://localhost:8080",
    APP_MODE: "mock",
    MEDIA_SIGNING_SECRET: "test-signing-secret",
    ADMIN_TOKEN: "test-admin",
    AVATAR_SERVICE_SECRET: SECRET,
    JOBS: { send: vi.fn(async () => {}) },
    MEDIA: { put: async () => {}, get: async () => null, delete: async () => {} },
  };
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function visit(name = "Robin") {
  const id = token();
  await db
    .prepare(
      "INSERT INTO orders(id,package,amount,credits,consent_version,created_at) VALUES(?,?,?,?,?,?)",
    )
    .bind(id, "single", 349, 1, "test", now)
    .run();
  await fulfillPayment(env, {
    id: `event-${id}`,
    type: "checkout.session.completed",
    data: {
      object: {
        id: `checkout-${id}`,
        payment_status: "paid",
        mode: "payment",
        metadata: { order_id: id },
        amount_total: 349,
        currency: "cad",
        customer_details: { email: "parent@example.test" },
      },
    },
  });
  const s = await reserveSession(env, id, token(), { ...setup, name }, config);
  return { purchase: id, session: s, cookie: await parentCookie(env, id) };
}
async function parentCall(path: string, cookie: string, data?: unknown, raw?: string) {
  return handleRequest(
    new Request(env.APP_ORIGIN + "/api" + path, {
      method: data === undefined && raw === undefined ? "GET" : "POST",
      headers: { Origin: env.APP_ORIGIN, "Content-Type": "application/json", Cookie: cookie },
      ...(raw !== undefined
        ? { body: raw }
        : data === undefined
          ? {}
          : { body: JSON.stringify(data) }),
    }),
    env,
  );
}
async function bridge(path: string, data: unknown, auth: string | null = `Bearer ${SECRET}`) {
  return handleRequest(
    new Request(env.APP_ORIGIN + "/api/avatar/" + path, {
      method: "POST",
      // No Origin header: server-to-server calls from the GPU pod.
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) },
      body: JSON.stringify(data),
    }),
    env,
  );
}
const offer = { sdp: "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n", type: "offer" };
function enableLive() {
  env.APP_MODE = "live";
  env.LIVE_TESTING = "true";
}
function liveAvatar() {
  enableLive();
  env.AVATAR_SERVICE_URL = GPU;
}
async function voiceCosts(id: string) {
  const rows = await db
    .prepare("SELECT id FROM costs WHERE session_id=? AND kind='voice'")
    .bind(id)
    .all<{ id: string }>();
  return rows.results.map((r: { id: string }) => r.id);
}

describe("avatar config", () => {
  it("returns a mock transport without contacting any GPU in mock mode", async () => {
    const v = await visit();
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const res = await parentCall(`/sessions/${v.session.id}/avatar/config`, v.cookie);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ mode: "mock", sessionId: v.session.id });
    expect(body.rtcConfiguration).toEqual({ iceServers: [] });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("requires the parent cookie", async () => {
    const v = await visit();
    expect((await parentCall(`/sessions/${v.session.id}/avatar/config`, "")).status).toBe(401);
  });
  it("fails closed when the GPU is not configured in live mode", async () => {
    const v = await visit();
    env.APP_MODE = "live";
    const res = await parentCall(`/sessions/${v.session.id}/avatar/config`, v.cookie);
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("avatar_unavailable");
  });
  it("treats the placeholder URL as unconfigured", async () => {
    const v = await visit();
    env.APP_MODE = "live";
    env.AVATAR_SERVICE_URL = "https://REPLACE_WITH_AVATAR_SERVICE_URL";
    expect((await parentCall(`/sessions/${v.session.id}/avatar/config`, v.cookie)).status).toBe(
      503,
    );
  });
  it("proxies initconfig with the bearer secret and strips unexpected fields", async () => {
    const v = await visit();
    liveAvatar();
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({
        avatar_config: { internal: "secret-path" },
        rtc_configuration: {
          iceServers: [{ urls: ["turn:turn.example.test:3478"], username: "u", credential: "c" }],
        },
        track_constraints: { audio: { sampleRate: 16000, channelCount: 2, evil: true } },
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    const res = await parentCall(`/sessions/${v.session.id}/avatar/config`, v.cookie);
    const body = await res.json();
    expect(fetcher.mock.calls[0]![0]).toBe(`${GPU}/openavatarchat/initconfig`);
    expect((fetcher.mock.calls[0]![1].headers as Record<string, string>)["Authorization"]).toBe(
      `Bearer ${SECRET}`,
    );
    expect(body.mode).toBe("webrtc");
    expect(body.avatar_config).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(body.rtcConfiguration.iceServers[0].urls).toEqual(["turn:turn.example.test:3478"]);
    expect(body.trackConstraints.audio.channelCount).toBe(1);
    expect(body.trackConstraints.audio.evil).toBeUndefined();
  });
  it("refuses ended visits", async () => {
    const v = await visit();
    await db.prepare("UPDATE sessions SET status='workshop' WHERE id=?").bind(v.session.id).run();
    const res = await parentCall(`/sessions/${v.session.id}/avatar/config`, v.cookie);
    expect(res.status).toBe(409);
  });
  it("sanitizes a missing rtc configuration to a public STUN default", () => {
    const out = sanitizeInitConfig({ rtc_configuration: null });
    expect(out.rtcConfiguration.iceServers[0]!.urls).toMatch(/^stun:/);
  });
});

describe("avatar offer", () => {
  it("starts the visit clock in mock mode", async () => {
    const v = await visit();
    const res = await parentCall(`/sessions/${v.session.id}/avatar/offer`, v.cookie, offer);
    const body = await res.json();
    expect(body).toMatchObject({ mode: "mock", type: "answer", sessionId: v.session.id });
    expect(body.startedAt).toBe(now);
    expect((await getSession(env, v.session.id)).status).toBe("conversation");
  });
  it("forwards to the GPU first and forces webrtc_id to the session id", async () => {
    const v = await visit();
    liveAvatar();
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ sdp: "v=0 answer sdp", type: "answer" }),
    );
    vi.stubGlobal("fetch", fetcher);
    const res = await parentCall(`/sessions/${v.session.id}/avatar/offer`, v.cookie, {
      ...offer,
      webrtc_id: "attacker-chosen",
    });
    expect(res.status).toBe(200);
    expect(fetcher.mock.calls[0]![0]).toBe(`${GPU}/webrtc/offer`);
    const sent = JSON.parse(fetcher.mock.calls[0]![1].body as string);
    expect(sent).toEqual({ sdp: offer.sdp, type: "offer", webrtc_id: v.session.id });
    const body = await res.json();
    expect(body).toMatchObject({ mode: "webrtc", sdp: "v=0 answer sdp", type: "answer" });
    expect((await getSession(env, v.session.id)).status).toBe("conversation");
  });
  for (const [label, reply] of [
    ["HTTP 503", () => new Response("busy", { status: 503 })],
    ["other fastrtc failure", () => Response.json({ status: "failed", meta: { error: "x" } })],
    ["network error", () => Promise.reject(new Error("down"))],
  ] as const)
    it(`does not start the visit when the GPU reports ${label}`, async () => {
      const v = await visit();
      liveAvatar();
      vi.stubGlobal("fetch", vi.fn(reply as () => Promise<Response>));
      const res = await parentCall(`/sessions/${v.session.id}/avatar/offer`, v.cookie, offer);
      expect(res.status).toBe(503);
      expect((await res.json()).error).toBe("avatar_unavailable");
      const s = await getSession(env, v.session.id);
      expect(s.status).toBe("reserved");
      expect(s.started_at).toBeNull();
    });
  const busy = () =>
    Response.json({ status: "failed", meta: { error: "concurrency_limit_reached" } });
  it("retries a busy GPU once after AVATAR_BUSY_RETRY_MS and then connects", async () => {
    const v = await visit();
    liveAvatar();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(busy())
      .mockResolvedValueOnce(Response.json({ sdp: "v=0 answer sdp", type: "answer" }));
    vi.stubGlobal("fetch", fetcher);
    const pending = parentCall(`/sessions/${v.session.id}/avatar/offer`, v.cookie, offer);
    let res: Response;
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      // vi.waitFor also advances fake time while polling, so check well inside the window.
      await vi.advanceTimersByTimeAsync(AVATAR_BUSY_RETRY_MS / 2);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(AVATAR_BUSY_RETRY_MS);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      res = await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(res.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect((await getSession(env, v.session.id)).status).toBe("conversation");
  });
  it("returns avatar_busy without starting the visit when still busy after one retry", async () => {
    const v = await visit();
    liveAvatar();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fetcher = vi.fn(async () => busy());
    vi.stubGlobal("fetch", fetcher);
    const pending = parentCall(`/sessions/${v.session.id}/avatar/offer`, v.cookie, offer);
    let res: Response;
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(AVATAR_BUSY_RETRY_MS);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      res = await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("avatar_busy");
    expect(fetcher).toHaveBeenCalledTimes(2);
    const s = await getSession(env, v.session.id);
    expect(s.status).toBe("reserved");
    expect(s.started_at).toBeNull();
  });
  it("honours a custom busy retry delay", async () => {
    const v = await visit();
    liveAvatar();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => busy()),
    );
    const s = await getSession(env, v.session.id);
    await expect(
      avatarOffer(env, s, { ...offer, type: "offer" as const }, { busyRetryMs: 0 }),
    ).rejects.toMatchObject({
      status: 503,
      message: "avatar_busy",
    });
  });
  it("accepts SDP up to 32000 characters but not beyond", async () => {
    const v = await visit();
    const big = { sdp: "v".repeat(20000), type: "offer" };
    expect((await parentCall(`/sessions/${v.session.id}/avatar/offer`, v.cookie, big)).status).toBe(
      200,
    );
    const v2 = await visit();
    const tooBig = { sdp: "v".repeat(32001), type: "offer" };
    expect(
      (await parentCall(`/sessions/${v2.session.id}/avatar/offer`, v2.cookie, tooBig)).status,
    ).toBe(400);
    // Other routes keep the 16000 character body limit.
    expect(
      (await parentCall(`/sessions/${v2.session.id}/turn`, v2.cookie, undefined, "x".repeat(16001)))
        .status,
    ).toBe(413);
  });
  it("rejects non-offer types and cross-site posts", async () => {
    const v = await visit();
    expect(
      (
        await parentCall(`/sessions/${v.session.id}/avatar/offer`, v.cookie, {
          ...offer,
          type: "answer",
        })
      ).status,
    ).toBe(400);
    const res = await handleRequest(
      new Request(`${env.APP_ORIGIN}/api/sessions/${v.session.id}/avatar/offer`, {
        method: "POST",
        headers: { Origin: "https://evil.example", Cookie: v.cookie },
        body: JSON.stringify(offer),
      }),
      env,
    );
    expect(res.status).toBe(403);
  });
});

describe("avatar bridge turn", () => {
  async function started() {
    const v = await visit();
    await beginSession(env, v.session);
    enableLive();
    return v;
  }
  it("is disabled without a configured secret", async () => {
    const v = await started();
    delete env.AVATAR_SERVICE_SECRET;
    const res = await bridge("turn", { sessionId: v.session.id, text: "hi", history: [] });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("avatar_bridge_disabled");
  });
  for (const auth of [null, "Bearer wrong", `Basic ${SECRET}`, `Bearer ${SECRET}x`])
    it(`rejects authorization ${auth ?? "(missing)"}`, async () => {
      const v = await started();
      const res = await bridge("turn", { sessionId: v.session.id, text: "hi", history: [] }, auth);
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe("avatar_unauthorized");
    });
  it("validates the session id format", async () => {
    enableLive();
    const res = await bridge("turn", { sessionId: "../../etc", text: "hi", history: [] });
    expect(res.status).toBe(400);
  });
  it("runs the guarded turn and returns only booleans, never signed media", async () => {
    const v = await started();
    const res = await bridge("turn", {
      sessionId: v.session.id,
      text: "Tyrannosaurus",
      history: [],
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(
      ["done", "readyForWorkshop", "remaining", "reply", "speak"].sort(),
    );
    expect(typeof body.reply).toBe("string");
    expect(body.done).toBe(false);
    expect(body.speak).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/signature=|\/api\/media\//);
    expect(JSON.stringify(body)).not.toContain("PRIVATE-PARENT-NOTE");
    // The gift guardrail still runs through the bridge.
    expect((await getSession(env, v.session.id)).gift).toContain("tyrannosaurus");
  });
  it("signals the workshop without leaking preview URLs", async () => {
    const v = await started();
    await db
      .prepare("INSERT OR REPLACE INTO configuration(id,value) VALUES(1,?)")
      .bind(JSON.stringify({ ...config, waitForVideo: true, minChatSeconds: 10 }))
      .run();
    await db
      .prepare(
        "INSERT INTO jobs(session_id,gift,state,image_key,video_key,created_at) VALUES(?,?,?,?,?,?)",
      )
      .bind(v.session.id, "{}", "ready", "img", "vid", now)
      .run();
    now += 20000;
    const res = await bridge("turn", { sessionId: v.session.id, text: "hello", history: [] });
    const body = await res.json();
    expect(body.readyForWorkshop).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/signature=|previewImage|previewVideo/);
  });
  it("translates an ended conversation into a single voiced closing", async () => {
    const v = await started();
    now += 400000;
    const first = await (
      await bridge("turn", { sessionId: v.session.id, text: "hi", history: [] })
    ).json();
    expect(first).toEqual({
      reply: CLOSING,
      done: true,
      readyForWorkshop: false,
      speak: true,
      remaining: 0,
    });
    const second = await (
      await bridge("turn", { sessionId: v.session.id, text: "hi", history: [] })
    ).json();
    expect(second.done).toBe(true);
    expect(second.speak).toBe(false);
  });
  it("marks the in-time closing line final and never repeats or re-voices it", async () => {
    const v = await started();
    // Inside the last 8 seconds: turn() answers CLOSING while the visit is still active.
    now += (v.session.duration - 5) * 1000;
    const first = await (
      await bridge("turn", { sessionId: v.session.id, text: "one more thing", history: [] })
    ).json();
    expect(first).toMatchObject({
      reply: CLOSING,
      done: true,
      readyForWorkshop: false,
      speak: true,
    });
    expect((await getSession(env, v.session.id)).last_reply).toBe(CLOSING);
    const voice = await voiceCosts(v.session.id);
    expect(voice).toEqual([`${v.session.id}:avatar-voice:closing`]);
    // A late trigger (silence continue, ASR echo) short-circuits: no second closing, no voice.
    const turnsBefore = (await getSession(env, v.session.id)).turn_count;
    const second = await (
      await bridge("turn", {
        sessionId: v.session.id,
        text: "hello?",
        history: [],
        continuation: true,
      })
    ).json();
    expect(second).toEqual({
      reply: "",
      done: true,
      readyForWorkshop: false,
      speak: false,
      remaining: 0,
    });
    expect((await getSession(env, v.session.id)).turn_count).toBe(turnsBefore);
    // Even after the clock runs out, the closing voice cost is never reserved twice.
    now += 60000;
    const third = await (
      await bridge("turn", { sessionId: v.session.id, text: "bye", history: [] })
    ).json();
    expect(third.done).toBe(true);
    expect(third.speak).toBe(false);
    expect(await voiceCosts(v.session.id)).toEqual(voice);
  });
  it("short-circuits after the workshop transition line with readyForWorkshop", async () => {
    const v = await started();
    await db
      .prepare("UPDATE sessions SET last_reply=? WHERE id=?")
      .bind(WORKSHOP_TRANSITION, v.session.id)
      .run();
    const body = await (
      await bridge("turn", { sessionId: v.session.id, text: "hi", history: [] })
    ).json();
    expect(body).toEqual({
      reply: "",
      done: true,
      readyForWorkshop: true,
      speak: false,
      remaining: 0,
    });
    expect(await voiceCosts(v.session.id)).toEqual([]);
  });
  it("keeps captions but stops GPU voice when the spend cap is reached", async () => {
    const v = await started();
    env.APP_MODE = "live";
    await db.prepare("UPDATE limits SET session_cents=0,daily_cents=0").run();
    const res = await bridge("turn", { sessionId: v.session.id, text: "hello Santa", history: [] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.speak).toBe(false);
    expect(body.reply.length).toBeGreaterThan(0);
  });
  it("reserves a voice cost for every spoken turn", async () => {
    const v = await started();
    await bridge("turn", { sessionId: v.session.id, text: "hello", history: [] });
    const costs = await db
      .prepare("SELECT id,kind FROM costs WHERE session_id=? AND kind='voice'")
      .bind(v.session.id)
      .all<{ id: string }>();
    expect(costs.results.map((c: { id: string }) => c.id)).toContain(
      `${v.session.id}:avatar-voice:1`,
    );
  });
  it("supports continuation turns for silence", async () => {
    const v = await started();
    const res = await bridge("turn", {
      sessionId: v.session.id,
      text: "",
      history: [],
      continuation: true,
    });
    expect((await res.json()).reply.length).toBeGreaterThan(0);
  });
});

describe("avatar bridge greeting", () => {
  beforeEach(() => enableLive());
  it("greets an active visit by first name only", async () => {
    const v = await visit("Robin Hood");
    const res = await bridge("greeting", { sessionId: v.session.id });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.greeting).toContain("Merry Christmas, Robin!");
    expect(body.greeting).not.toContain("PRIVATE-PARENT-NOTE");
    expect(body.speak).toBe(true);
  });
  it("falls back to the standard greeting for unusual names", () => {
    expect(safeFirstName("<script>")).toBe("");
    expect(safeFirstName("A".repeat(30))).toBe("");
    expect(personalizedGreeting("")).toBe(GREETING);
  });
  it("requires the bearer secret and an active visit", async () => {
    const v = await visit();
    expect((await bridge("greeting", { sessionId: v.session.id }, "Bearer nope")).status).toBe(401);
    await db.prepare("UPDATE sessions SET status='complete' WHERE id=?").bind(v.session.id).run();
    expect((await bridge("greeting", { sessionId: v.session.id })).status).toBe(409);
  });
});

describe("live provider gate (paid GPU work)", () => {
  for (const [label, setup] of [
    ["mock mode", () => (env.APP_MODE = "mock")],
    ["live mode without LIVE_TESTING or LAUNCH_APPROVED", () => (env.APP_MODE = "live")],
  ] as const)
    it(`blocks bridge turns, greetings and GPU admission in ${label}`, async () => {
      const v = await visit();
      await beginSession(env, v.session);
      env.AVATAR_SERVICE_URL = GPU;
      setup();
      const fetcher = vi.fn();
      vi.stubGlobal("fetch", fetcher);
      for (const path of ["turn", "greeting"]) {
        const res = await bridge(path, { sessionId: v.session.id, text: "hi", history: [] });
        expect(res.status).toBe(503);
        expect((await res.json()).error).toBe("avatar_bridge_disabled");
      }
      if (env.APP_MODE === "live") {
        expect((await parentCall(`/sessions/${v.session.id}/avatar/config`, v.cookie)).status).toBe(
          503,
        );
        expect(
          (await parentCall(`/sessions/${v.session.id}/avatar/offer`, v.cookie, offer)).status,
        ).toBe(503);
      }
      expect(fetcher).not.toHaveBeenCalled();
      expect(await voiceCosts(v.session.id)).toEqual([]);
    });
  it("allows GPU work with LAUNCH_APPROVED instead of LIVE_TESTING", async () => {
    const v = await visit();
    await beginSession(env, v.session);
    env.APP_MODE = "live";
    env.LAUNCH_APPROVED = "true";
    const body = await (await bridge("greeting", { sessionId: v.session.id })).json();
    expect(body.speak).toBe(true);
  });
});

describe("revocation during an in-flight answer", () => {
  for (const [label, revoke] of [
    ["deleted", "UPDATE sessions SET deleted_at=1 WHERE id=?"],
    ["refunded", "UPDATE sessions SET status='failed',setup='{}' WHERE id=?"],
    ["ended by the parent", "UPDATE sessions SET status='workshop' WHERE id=?"],
  ] as const)
    it(`never voices or delivers a reply when the visit is ${label} mid-turn`, async () => {
      const v = await visit();
      await beginSession(env, v.session);
      enableLive();
      const real = adapters.providers(env, config);
      vi.spyOn(adapters, "providers").mockReturnValue({
        ...real,
        conversation: async () => {
          await db.prepare(revoke).bind(v.session.id).run();
          return { text: "A reply that must not be spoken", usage: {} };
        },
      });
      const res = await bridge("turn", { sessionId: v.session.id, text: "hello", history: [] });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ done: true, speak: false, readyForWorkshop: false });
      expect(body.reply).not.toContain("must not be spoken");
      expect(await voiceCosts(v.session.id)).toEqual([]);
    });
});

describe("greeting idempotency", () => {
  it("reserves the greeting voice once even when the client retries", async () => {
    const v = await visit();
    await beginSession(env, v.session);
    enableLive();
    const first = await (await bridge("greeting", { sessionId: v.session.id })).json();
    const retry = await (await bridge("greeting", { sessionId: v.session.id })).json();
    expect(first.speak).toBe(true);
    expect(retry.speak).toBe(true);
    expect(await voiceCosts(v.session.id)).toEqual([`${v.session.id}:avatar-greeting`]);
  });
});

describe("GPU fetch hardening", () => {
  it("accepts only https or loopback http origins", () => {
    expect(avatarServiceOrigin("https://gpu.example.test/")).toBe("https://gpu.example.test");
    expect(avatarServiceOrigin("http://127.0.0.1:8282")).toBe("http://127.0.0.1:8282");
    expect(avatarServiceOrigin("http://localhost:8282")).toBe("http://localhost:8282");
    expect(avatarServiceOrigin("http://[::1]:8282")).toBe("http://[::1]:8282");
    for (const bad of [
      "http://gpu.example.test",
      "ftp://gpu.example.test",
      "https://user:pass@gpu.example.test",
      "https://gpu.example.test/?x=1",
      "not a url",
      "https://REPLACE_WITH_AVATAR_SERVICE_URL",
    ])
      expect(avatarServiceOrigin(bad)).toBeNull();
  });
  it("refuses a non-loopback http pod URL without contacting it", async () => {
    const v = await visit();
    enableLive();
    env.AVATAR_SERVICE_URL = "http://gpu.example.test";
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect((await parentCall(`/sessions/${v.session.id}/avatar/config`, v.cookie)).status).toBe(
      503,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("refuses redirects", async () => {
    const v = await visit();
    liveAvatar();
    const fetcher = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(null, { status: 302, headers: { Location: "https://other.example" } }),
    );
    vi.stubGlobal("fetch", fetcher);
    const r = await parentCall(`/sessions/${v.session.id}/avatar/config`, v.cookie);
    expect(fetcher.mock.calls[0]![1].redirect).toBe("manual");
    expect(r.status).toBe(503);
    expect((await r.json()).error).toBe("avatar_unavailable");
  });
  it("caps the GPU response body and does not start the visit", async () => {
    const v = await visit();
    liveAvatar();
    const huge = JSON.stringify({ sdp: "v".repeat(70 * 1024), type: "answer" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(huge, { headers: { "Content-Type": "application/json" } })),
    );
    const res = await parentCall(`/sessions/${v.session.id}/avatar/offer`, v.cookie, offer);
    expect(res.status).toBe(503);
    expect((await getSession(env, v.session.id)).started_at).toBeNull();
  });
  it("times out a stalled response body", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const v = await visit();
      liveAvatar();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          const body = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"sdp":"'));
              init.signal?.addEventListener("abort", () =>
                controller.error(new DOMException("aborted", "AbortError")),
              );
            },
          });
          return new Response(body);
        }),
      );
      const pending = parentCall(`/sessions/${v.session.id}/avatar/config`, v.cookie);
      for (let i = 0; i < 25; i++) await vi.advanceTimersByTimeAsync(500);
      expect((await pending).status).toBe(503);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("reports GPU readiness by configuration presence", () => {
  const missing = serviceReadiness({}).services.find((s) => s.name.includes("OpenAvatarChat"));
  expect(missing?.configured).toBe(false);
  const ok = serviceReadiness({
    AVATAR_SERVICE_URL: GPU,
    AVATAR_SERVICE_SECRET: SECRET,
  }).services.find((s) => s.name.includes("OpenAvatarChat"));
  expect(ok?.configured).toBe(true);
});
