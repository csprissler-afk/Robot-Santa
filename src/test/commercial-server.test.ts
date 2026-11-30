// @vitest-environment node
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
// @ts-ignore Node-only development/test helper.
import { localDatabase } from "../../scripts/sqlite-d1.mjs";
import { configSchema } from "../../worker/config";
import { handleRequest, fulfillPayment } from "../../worker/api";
import {
  reserveSession,
  beginSession,
  turn,
  tickSession,
  commitGift,
  reserveCost,
} from "../../worker/service";
import { processJob, maintenance, deleteSession } from "../../worker/jobs";
import { hash, hmac, stripeEvent, parentCookie, token } from "../../worker/security";
import { identifyGift, surpriseGift } from "../lib/santa/experience";
import type { Env, Session, Job } from "../../worker/types";
import * as adapters from "../../worker/providers";

let env: Env, db: ReturnType<typeof localDatabase>, now: number;
const setup = {
  name: "Test nickname",
  age: "",
  approvedGift: "",
  notes: "temporary parent context",
  language: "en" as const,
};
const config = configSchema.parse({});
beforeEach(() => {
  now = 1796000000000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  db = localDatabase();
  const assets = new Map<string, { bytes: Uint8Array; type: string }>();
  env = {
    DB: db,
    APP_ORIGIN: "http://localhost:8080",
    APP_MODE: "mock",
    MEDIA_SIGNING_SECRET: "test-signing-secret",
    ADMIN_TOKEN: "test-admin",
    JOBS: { send: vi.fn(async () => {}) },
    MEDIA: {
      async put(key, value, options) {
        assets.set(key, {
          bytes:
            typeof value === "string"
              ? new TextEncoder().encode(value)
              : new Uint8Array(value as ArrayBuffer),
          type: options?.httpMetadata?.contentType ?? "",
        });
      },
      async get(key) {
        const a = assets.get(key);
        return a
          ? {
              body: new Response(a.bytes.buffer as ArrayBuffer).body!,
              arrayBuffer: async () => a.bytes.buffer as ArrayBuffer,
              httpMetadata: { contentType: a.type },
            }
          : null;
      },
      async delete(key) {
        assets.delete(key);
      },
    },
  };
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});
async function purchase(credits = 1) {
  const id = token();
  await db
    .prepare(
      "INSERT INTO orders(id,package,amount,credits,consent_version,created_at) VALUES(?,?,?,?,?,?)",
    )
    .bind(id, credits === 1 ? "single" : "family", credits === 1 ? 349 : 1199, credits, "test", now)
    .run();
  const event = {
    id: `event-${id}`,
    type: "checkout.session.completed",
    data: {
      object: {
        id: `checkout-${id}`,
        payment_status: "paid",
        mode: "payment",
        metadata: { order_id: id },
        amount_total: credits === 1 ? 349 : 1199,
        currency: "cad",
        customer_details: { email: "parent@example.test" },
      },
    },
  };
  await fulfillPayment(env, event);
  return { id, event };
}
async function session(credits = 1) {
  const p = await purchase(credits);
  return { purchase: p.id, session: await reserveSession(env, p.id, token(), setup, config) };
}
async function call(path: string, data?: unknown, cookie = "") {
  return handleRequest(
    new Request(env.APP_ORIGIN + "/api" + path, {
      method: data === undefined ? "GET" : "POST",
      headers: { Origin: env.APP_ORIGIN, "Content-Type": "application/json", Cookie: cookie },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    }),
    env,
  );
}

describe("purchase credits", () => {
  for (const quantity of [1, 6])
    it(`issues exactly ${quantity} credits on verified payment`, async () => {
      await purchase(quantity);
      expect((await db.prepare("SELECT * FROM credits").all()).results).toHaveLength(quantity);
    });
  it("handles repeated and differently identified duplicate webhooks once", async () => {
    const p = await purchase(6);
    await fulfillPayment(env, p.event);
    await fulfillPayment(env, { ...p.event, id: "other-event" });
    expect((await db.prepare("SELECT * FROM credits").all()).results).toHaveLength(6);
  });
  it("rejects payment amount tampering", async () => {
    const p = await purchase();
    await expect(
      fulfillPayment(env, {
        ...p.event,
        data: { object: { ...p.event.data.object, amount_total: 1 } },
      }),
    ).rejects.toThrow("payment_mismatch");
  });
  it("reserves once under simultaneous redemptions", async () => {
    const p = await purchase(6);
    const results = await Promise.all([
      reserveSession(env, p.id, token(), setup, config),
      reserveSession(env, p.id, token(), setup, config),
    ]);
    expect(results[0].id).toBe(results[1].id);
    expect(
      (await db.prepare("SELECT * FROM credits WHERE state='reserved'").all()).results,
    ).toHaveLength(1);
  });
  it("refreshes the same reservation without consuming another credit", async () => {
    const p = await purchase(6),
      key = token();
    const first = await reserveSession(env, p.id, key, setup, config);
    const second = await reserveSession(env, p.id, key, setup, config);
    expect(second.id).toBe(first.id);
  });
  it("requires a parent cookie", async () => expect((await call("/parent")).status).toBe(401));
  it("blocks cross-origin writes", async () => {
    const r = await handleRequest(
      new Request(env.APP_ORIGIN + "/api/checkout", {
        method: "POST",
        headers: { Origin: "https://evil.test" },
      }),
      env,
    );
    expect(r.status).toBe(403);
  });
});
describe("durable experience", () => {
  it("starts only on greeting, and never restarts its allowance", async () => {
    const { session: s } = await session();
    expect(s.started_at).toBeNull();
    const first = await beginSession(env, s);
    now += 120000;
    const resumed = await beginSession(env, first);
    expect(resumed.started_at).toBe(first.started_at);
    expect((await tickSession(env, resumed)).phase.remaining).toBe(60);
  });
  it("rejects server turns at three minutes", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    now += 180000;
    await expect(turn(env, started, "I want a dragon", [])).rejects.toThrow("conversation_ended");
  });
  it("uses a wrapped surprise at 90 seconds without a browser", async () => {
    const { session: s } = await session();
    await beginSession(env, s);
    now += 90000;
    await maintenance(env);
    const job = await db.prepare("SELECT * FROM jobs").first();
    expect(JSON.parse(job.gift).surprise).toBe(true);
  });
  it("does not regenerate for a late or changed gift", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    await commitGift(env, started, identifyGift("I want a dragon")!);
    const rows = (await db.prepare("SELECT * FROM jobs").all()).results;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].gift).surprise).toBe(true);
  });
  it("commits a parent-approved gift first", async () => {
    const p = await purchase();
    const s = await reserveSession(
      env,
      p.id,
      token(),
      { ...setup, approvedGift: "red skeleton" },
      config,
    );
    await beginSession(env, s);
    const job = await db.prepare("SELECT gift FROM jobs").first();
    expect(JSON.parse(job.gift)).toMatchObject({ parentApproved: true, category: "skeleton" });
  });
  it("keeps one conversation turn in flight", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await db.prepare("UPDATE sessions SET turn_lock='inflight' WHERE id=?").bind(s.id).run();
    await expect(turn(env, started, "Hello", [])).rejects.toThrow("turn_busy_or_limit");
  });
  it("does not persist full transcripts", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await turn(env, started, "PRIVATE_CONVERSATION_MARKER", []);
    expect(
      JSON.stringify((await db.prepare("SELECT * FROM sessions").all()).results),
    ).not.toContain("PRIVATE_CONVERSATION_MARKER");
  });
});
describe("asynchronous workshop", () => {
  it("handles duplicate queue delivery with a single image call", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    const provider = adapters.providers(env, config);
    const image = vi.fn(provider.image);
    vi.spyOn(adapters, "providers").mockReturnValue({ ...provider, image });
    await Promise.all([processJob(env, s.id), processJob(env, s.id)]);
    expect(image).toHaveBeenCalledTimes(1);
  });
  it("restores credit after an image provider failure", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    const provider = adapters.providers(env, config);
    vi.spyOn(adapters, "providers").mockReturnValue({
      ...provider,
      image: async () => {
        throw new Error("provider failed");
      },
    });
    await processJob(env, s.id);
    expect((await db.prepare("SELECT state FROM credits").first()).state).toBe("available");
  });
  it("blocks unsafe image output before video generation", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    const provider = adapters.providers(env, config);
    const video = vi.fn(provider.submitVideo);
    vi.spyOn(adapters, "providers").mockReturnValue({
      ...provider,
      moderate: async () => false,
      submitVideo: video,
    });
    await processJob(env, s.id);
    expect(video).not.toHaveBeenCalled();
    expect((await db.prepare("SELECT status FROM sessions").first()).status).toBe("failed");
  });
  it("restores a credit if Runway reports failure", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    const provider = adapters.providers(env, config);
    vi.spyOn(adapters, "providers").mockReturnValue({
      ...provider,
      pollVideo: async () => ({ state: "failed" }),
    });
    for (let i = 0; i < 3; i++) await processJob(env, s.id);
    expect((await db.prepare("SELECT state FROM credits").first()).state).toBe("available");
  });
  it("retries email with stable content and idempotency key without regenerating media", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    for (let i = 0; i < 3; i++) await processJob(env, s.id);
    now += 180001;
    await tickSession(env, started);
    const provider = adapters.providers(env, config);
    const email = vi
      .fn()
      .mockRejectedValueOnce(new Error("network ambiguity"))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(adapters, "providers").mockReturnValue({ ...provider, email });
    await processJob(env, s.id);
    expect((await db.prepare("SELECT email_state FROM jobs").first()).email_state).toBe("retry");
    now += 300001;
    await processJob(env, s.id);
    expect(email).toHaveBeenCalledTimes(2);
    expect(email.mock.calls[0]).toEqual(email.mock.calls[1]);
    expect((await db.prepare("SELECT state FROM credits").first()).state).toBe("consumed");
  });
  it("deletion during image generation does not resurrect private assets", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    const provider = adapters.providers(env, config);
    vi.spyOn(adapters, "providers").mockReturnValue({
      ...provider,
      image: async () => {
        await deleteSession(env, s.id);
        return provider.image(surpriseGift());
      },
    });
    await processJob(env, s.id);
    expect(await env.MEDIA.get(`${s.id}/image.svg`)).toBeNull();
  });
  it("finishes exactly one sequence and consumes one credit", async () => {
    const { session: s } = await session(6);
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    for (let i = 0; i < 4; i++) await processJob(env, s.id);
    expect((await db.prepare("SELECT state FROM jobs").first()).state).toBe("ready");
    now += 180001;
    await maintenance(env);
    await processJob(env, s.id);
    expect((await db.prepare("SELECT status FROM sessions").first()).status).toBe("complete");
    expect(
      (await db.prepare("SELECT * FROM credits WHERE state='consumed'").all()).results,
    ).toHaveLength(1);
    expect((await db.prepare("SELECT email_state FROM jobs").first()).email_state).toBe("demo");
  });
  it("slow generation is kept separate from the conversation allowance", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    now += 180000;
    expect((await tickSession(env, started)).session.status).toBe("workshop");
    expect((await db.prepare("SELECT state FROM credits").first()).state).toBe("reserved");
  });
  it("timeout restores a credit once", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    now += 601000;
    await processJob(env, s.id);
    await processJob(env, s.id);
    expect((await db.prepare("SELECT state FROM credits").first()).state).toBe("available");
    expect((await db.prepare("SELECT status FROM sessions").first()).status).toBe("failed");
  });
  for (const state of ["image_submitting", "video_submitting"])
    it(`never repeats ambiguous ${state}`, async () => {
      const { session: s } = await session();
      const started = await beginSession(env, s);
      await commitGift(env, started, surpriseGift());
      await db
        .prepare("UPDATE jobs SET state=?,locked_until=?")
        .bind(state, now - 1)
        .run();
      await processJob(env, s.id);
      expect((await db.prepare("SELECT status FROM sessions").first()).status).toBe("failed");
      expect((await db.prepare("SELECT state FROM credits").first()).state).toBe("available");
    });
  it("denies unsigned media", async () =>
    expect((await call("/media/" + token() + "/image")).status).toBe(403));
  it("deletion removes child details and private media", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    await processJob(env, s.id);
    await deleteSession(env, s.id);
    expect((await db.prepare("SELECT * FROM jobs").all()).results).toHaveLength(0);
    expect(await db.prepare("SELECT setup,gift FROM sessions").first()).toMatchObject({
      setup: "{}",
      gift: null,
    });
  });
});
describe("authorization and costs", () => {
  it("checks Stripe signature and timestamp", async () => {
    const raw = '{"id":"evt_test"}',
      t = String(Math.floor(now / 1000)),
      sig = await hmac("secret", `${t}.${raw}`);
    expect((await stripeEvent(raw, `t=${t},v1=${sig}`, "secret", now)).id).toBe("evt_test");
    await expect(stripeEvent(raw, `t=${t},v1=${sig}`, "secret", now + 301000)).rejects.toThrow(
      "invalid_signature",
    );
  });
  it("enforces daily and session spend atomically", async () => {
    const { session: s } = await session();
    env.APP_MODE = "live";
    await db.prepare("UPDATE limits SET session_cents=5,daily_cents=5").run();
    expect(await reserveCost(env, s.id, "one", "image", 5)).toBe(true);
    await expect(reserveCost(env, s.id, "two", "video", 1)).rejects.toThrow("spending_limit");
  });
  it("a duplicated cost reservation at the budget limit is idempotent", async () => {
    const { session: s } = await session();
    env.APP_MODE = "live";
    await db.prepare("UPDATE limits SET session_cents=5,daily_cents=5").run();
    await reserveCost(env, s.id, "one", "image", 5);
    expect(await reserveCost(env, s.id, "one", "image", 5)).toBe(false);
  });
  it("requires admin authorization", async () => expect((await call("/admin")).status).toBe(401));
  it("isolates parent purchases", async () => {
    const a = await session(),
      b = await session();
    const cookie = await parentCookie(env, a.purchase);
    expect((await call(`/sessions/${b.session.id}`, undefined, cookie)).status).toBe(404);
  });
  it("rotates recovery links into private cookies once", async () => {
    const p = await purchase();
    const raw = token();
    await db
      .prepare(
        "INSERT INTO access_tokens(hash,purchase_id,purpose,expires_at) VALUES(?,?,'recovery',?)",
      )
      .bind(await hash(raw), p.id, now + 10000)
      .run();
    expect((await call("/access", { token: raw })).status).toBe(200);
    expect((await call("/access", { token: raw })).status).toBe(401);
  });
});
