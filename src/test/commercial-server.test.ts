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
import { hash, hmac, stripeEvent, parentCookie, signedMedia, token } from "../../worker/security";
import { identifyGift, surpriseGift, workshopScene } from "../lib/santa/experience";
import type { Env, Session, Job } from "../../worker/types";
import * as adapters from "../../worker/providers";
import { createHmac } from "node:crypto";
import { verifyEmailEvent } from "../../worker/email-webhook";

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
  it("commits a bare opening answer and tells Santa the chosen scene immediately", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    const provider = adapters.providers(env, config);
    const conversation = vi.fn(provider.conversation);
    vi.spyOn(adapters, "providers").mockReturnValue({ ...provider, conversation });
    await turn(env, started, "Tyrannosaurus", []);
    const job = await db.prepare("SELECT gift FROM jobs").first();
    expect(JSON.parse(job.gift)).toMatchObject({ description: "tyrannosaurus", surprise: false });
    expect(conversation.mock.calls[0]?.[4]).toMatchObject({ description: "tyrannosaurus" });
    await turn(env, started, "Thank you Santa", []);
    expect(conversation).toHaveBeenCalledTimes(2);
    expect((await db.prepare("SELECT * FROM jobs").all()).results).toHaveLength(1);
  });
  it("accepts the short answer to a choice between two wishes", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    const reply = await turn(env, started, "a telescope or a moon buggy", []);
    expect(reply.text).toContain("Which one");
    expect((await db.prepare("SELECT * FROM jobs").all()).results).toHaveLength(0);
    await turn(env, started, "moon buggy", []);
    expect(JSON.parse((await db.prepare("SELECT gift FROM jobs").first()).gift).description).toBe(
      "moon buggy",
    );
  });
  it("keeps a parent's unfamiliar approved gift ahead of the child's answer", async () => {
    const p = await purchase();
    const reserved = await reserveSession(
      env,
      p.id,
      token(),
      { ...setup, approvedGift: "telescope" },
      config,
    );
    const started = await beginSession(env, reserved);
    await turn(env, started, "a tyrannosaurus", []);
    expect(JSON.parse((await db.prepare("SELECT gift FROM jobs").first()).gift)).toMatchObject({
      description: "telescope",
      parentApproved: true,
    });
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
  it("delivers the labeled test failsafe after a known Runway task failure", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    const provider = adapters.providers(env, config);
    const email = vi.fn();
    vi.spyOn(adapters, "providers").mockReturnValue({
      ...provider,
      pollVideo: async () => ({ state: "failed" }),
      email,
    });
    for (let i = 0; i < 3; i++) await processJob(env, s.id);
    const job = await db
      .prepare("SELECT state,error FROM jobs WHERE session_id=?")
      .bind(s.id)
      .first();
    expect(job).toEqual({ state: "ready", error: "video_failsafe" });
    expect((await db.prepare("SELECT state FROM credits").first()).state).toBe("reserved");
    const link = new URL(await signedMedia(env, s.id, "video"));
    const redirect = await call(link.pathname.replace("/api", "") + link.search);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe(`${env.APP_ORIGIN}/test-failsafe.mp4`);
    now += 180001;
    await processJob(env, s.id);
    expect((await db.prepare("SELECT state FROM credits").first()).state).toBe("consumed");
    expect(email.mock.calls[0]?.[3]).toContain("generic TEST FAILSAFE VIDEO");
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
    expect(email.mock.calls[1]?.[3]).toContain("Visit summary");
    expect(email.mock.calls[1]?.[3]).toContain("audio was not recorded or retained");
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
describe("background recovery and deletion", () => {
  it("reaches no-gift visits beyond the first 100 after a worker restart", async () => {
    for (let i = 0; i < 105; i++) {
      const { session: s } = await session();
      await beginSession(env, s);
    }
    now += 90000;
    await maintenance(env);
    expect((await db.prepare("SELECT * FROM jobs").all()).results).toHaveLength(100);
    await maintenance({ ...env });
    expect((await db.prepare("SELECT * FROM jobs").all()).results).toHaveLength(105);
  });

  it("rotates job recovery through a backlog even when the first page remains pending", async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 105; i++) {
      const { session: s } = await session();
      const started = await beginSession(env, s);
      await commitGift(env, started, surpriseGift());
      ids.add(s.id);
    }
    const send = vi.mocked(env.JOBS.send);
    send.mockClear();
    await maintenance(env);
    expect(send).toHaveBeenCalledTimes(100);
    await maintenance({ ...env });
    expect(send).toHaveBeenCalledTimes(105);
    expect(new Set(send.mock.calls.map(([message]) => message.sessionId))).toEqual(ids);
    send.mockClear();
    await maintenance(env);
    expect(send).toHaveBeenCalledTimes(100);
  });

  it("finishes email and cleanup work even if queue publication fails", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    const other = await session();
    await commitGift(env, await beginSession(env, other.session), surpriseGift());
    const expired = await session();
    await db
      .prepare("UPDATE sessions SET created_at=? WHERE id=?")
      .bind(now - 31 * 86400000, expired.session.id)
      .run();
    await db
      .prepare("INSERT INTO rate_limits VALUES('expired',1,?)")
      .bind(now - 1)
      .run();
    const send = vi.mocked(env.JOBS.send);
    send.mockClear();
    send.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(maintenance(env)).rejects.toThrow("recoverable failures");
    expect(send).toHaveBeenCalledTimes(2);
    expect(
      (await db.prepare("SELECT * FROM mail_outbox WHERE state='pending'").all()).results,
    ).toHaveLength(0);
    expect(
      (
        await db
          .prepare("SELECT deleted_at FROM sessions WHERE id=?")
          .bind(expired.session.id)
          .first()
      ).deleted_at,
    ).toBe(now);
    expect((await db.prepare("SELECT * FROM rate_limits").all()).results).toHaveLength(0);
  });

  it("skips leased jobs and keepsake retries that are not yet due", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    await db
      .prepare("UPDATE jobs SET locked_until=?")
      .bind(now + 60000)
      .run();
    const send = vi.mocked(env.JOBS.send);
    send.mockClear();
    await maintenance(env);
    expect(send).not.toHaveBeenCalled();
    await db
      .prepare("UPDATE jobs SET state='ready',email_state='retry',email_next_at=?")
      .bind(now + 60000)
      .run();
    await db.prepare("UPDATE sessions SET status='complete'").run();
    await maintenance(env);
    expect(send).not.toHaveBeenCalled();
    now += 60001;
    await maintenance(env);
    expect(send).toHaveBeenCalledWith({ sessionId: s.id });
  });

  it("moves exhausted purchase emails to review without a fifth send", async () => {
    await purchase();
    await db.prepare("UPDATE mail_outbox SET attempts=4").run();
    const provider = adapters.providers(env, config);
    const email = vi.fn(provider.email);
    vi.spyOn(adapters, "providers").mockReturnValue({ ...provider, email });
    await maintenance(env);
    expect(email).not.toHaveBeenCalled();
    expect((await db.prepare("SELECT state FROM mail_outbox").first()).state).toBe("needs_review");
  });

  it("ignores delayed queue messages for deleted or missing visits", async () => {
    const { session: s } = await session();
    await deleteSession(env, s.id);
    const provider = vi.spyOn(adapters, "providers");
    await expect(processJob(env, s.id)).resolves.toBeUndefined();
    await expect(processJob(env, "missing-visit")).resolves.toBeUndefined();
    expect(provider).not.toHaveBeenCalled();
  });

  it("revokes completed media immediately when storage deletion fails, then retries cleanup", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    for (let i = 0; i < 3; i++) await processJob(env, s.id);
    now += 180001;
    await tickSession(env, started);
    const url = await signedMedia(env, s.id, "image");
    expect((await handleRequest(new Request(url), env)).status).toBe(200);
    const remove = vi
      .spyOn(env.MEDIA, "delete")
      .mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(deleteSession(env, s.id)).rejects.toThrow("storage unavailable");
    expect((await handleRequest(new Request(url), env)).status).toBe(404);
    expect(
      await db.prepare("SELECT setup,gift,deleted_at,status FROM sessions").first(),
    ).toMatchObject({
      setup: "{}",
      gift: null,
      deleted_at: now,
      status: "complete",
    });
    expect((await db.prepare("SELECT state FROM credits").first()).state).toBe("consumed");
    remove.mockRestore();
    await maintenance(env);
    expect(await env.MEDIA.get(`${s.id}/image.svg`)).toBeNull();
    expect(await env.MEDIA.get(`${s.id}/video.mp4`)).toBeNull();
    expect((await db.prepare("SELECT * FROM jobs").all()).results).toHaveLength(0);
  });

  it("does not resurrect a failed video submission when deletion cleanup is interrupted", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    await processJob(env, s.id);
    const provider = adapters.providers(env, config);
    vi.spyOn(adapters, "providers").mockReturnValue({
      ...provider,
      submitVideo: async () => {
        vi.spyOn(env.MEDIA, "delete").mockRejectedValueOnce(new Error("storage unavailable"));
        await expect(deleteSession(env, s.id)).rejects.toThrow("storage unavailable");
        return "already-accepted-task";
      },
    });
    await processJob(env, s.id);
    expect(await db.prepare("SELECT state,task_id FROM jobs").first()).toMatchObject({
      state: "failed",
      task_id: null,
    });
    expect((await db.prepare("SELECT state FROM credits").first()).state).toBe("available");
  });

  it("removes a video returned after the parent deletes the visit", async () => {
    const { session: s } = await session();
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    await processJob(env, s.id);
    await processJob(env, s.id);
    const provider = adapters.providers(env, config);
    vi.spyOn(adapters, "providers").mockReturnValue({
      ...provider,
      pollVideo: async (task) => {
        await deleteSession(env, s.id);
        return provider.pollVideo(task);
      },
    });
    await processJob(env, s.id);
    expect(await env.MEDIA.get(`${s.id}/video.mp4`)).toBeNull();
    expect((await db.prepare("SELECT * FROM jobs").all()).results).toHaveLength(0);
  });
});

describe("authorization and costs", () => {
  it("verifies the published Svix signature example independently of local signing code", async () => {
    const raw = '{"event_type":"ping","data":{"success":true}}';
    const headers = new Headers({
      "svix-id": "msg_loFOjxBNrRLzqYUf",
      "svix-timestamp": "1731705121",
      "svix-signature": "v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=",
    });
    const result = await verifyEmailEvent(
      raw,
      headers,
      "whsec_plJ3nmyCDGBKInavdOK15jsl",
      1731705121000,
    );
    expect(result.event.data.success).toBe(true);
    await expect(
      verifyEmailEvent(raw + " ", headers, "whsec_plJ3nmyCDGBKInavdOK15jsl", 1731705121000),
    ).rejects.toThrow("invalid_email_signature");
    await expect(
      verifyEmailEvent(raw, headers, "whsec_plJ3nmyCDGBKInavdOK15jsl", 1731705422000),
    ).rejects.toThrow("invalid_email_signature");
  });
  it("records a verified email bounce once without storing recipient details", async () => {
    env.APP_MODE = "live";
    const key = Buffer.from("webhook-test-key");
    env.RESEND_WEBHOOK_SECRET = "whsec_" + key.toString("base64");
    const raw = JSON.stringify({
      type: "email.bounced",
      created_at: new Date(now).toISOString(),
      data: {
        email_id: "provider-email-id",
        to: ["private-parent@example.test"],
        subject: "PRIVATE_CHILD",
      },
    });
    const id = "msg_test_bounce",
      timestamp = String(Math.floor(now / 1000));
    const signature = createHmac("sha256", key)
      .update(`${id}.${timestamp}.${raw}`)
      .digest("base64");
    const request = () =>
      new Request(env.APP_ORIGIN + "/api/resend/webhook", {
        method: "POST",
        headers: {
          "svix-id": id,
          "svix-timestamp": timestamp,
          "svix-signature": `v1,wrong v1,${signature}`,
        },
        body: raw,
      });
    expect((await handleRequest(request(), env)).status).toBe(200);
    expect((await handleRequest(request(), env)).status).toBe(200);
    const events = (await db.prepare("SELECT * FROM email_events").all()).results;
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("email.bounced");
    expect(JSON.stringify(events)).not.toMatch(/private-parent|PRIVATE_CHILD/);
  });
  it("rejects an unsigned email event", async () => {
    env.APP_MODE = "live";
    env.RESEND_WEBHOOK_SECRET = "whsec_dGVzdA==";
    const request = new Request(env.APP_ORIGIN + "/api/resend/webhook", {
      method: "POST",
      body: "{}",
    });
    expect((await handleRequest(request, env)).status).toBe(400);
    expect((await db.prepare("SELECT * FROM email_events").all()).results).toHaveLength(0);
  });
  it("requires authorization for provider-readiness reports and never returns keys", async () => {
    env.RUNWAY_API_KEY = "PRIVATE_PROVIDER_KEY";
    expect((await call("/admin/readiness")).status).toBe(401);
    const r = await handleRequest(
      new Request(env.APP_ORIGIN + "/api/admin/readiness", {
        headers: { Authorization: "Bearer test-admin" },
      }),
      env,
    );
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain("PRIVATE_PROVIDER_KEY");
    expect(
      JSON.parse(text).services.find((s: { name: string }) => s.name === "Runway video").configured,
    ).toBe(true);
  });
  it("blocks restricted live Stripe keys before public launch", async () => {
    env.APP_MODE = "live";
    env.LIVE_TESTING = "true";
    env.PAYMENTS_ENABLED = "true";
    env.STRIPE_SECRET_KEY = "rk_live_testonly";
    env.TURNSTILE_SECRET_KEY = "test";
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ success: true, hostname: "localhost" }));
    const result = await call("/checkout", {
      package: "single",
      email: "parent@example.test",
      consent: true,
      warning: true,
      turnstile: "test",
    });
    expect(result.status).toBe(403);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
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
  it("enforces an aggregate reservation cap across days and sessions", async () => {
    const first = await session();
    const second = await session();
    env.APP_MODE = "live";
    await db
      .prepare("UPDATE limits SET daily_cents=500,aggregate_cents=500,session_cents=300")
      .run();
    expect(await reserveCost(env, first.session.id, "agg-1", "video", 300)).toBe(true);
    now += 86400000;
    expect(await reserveCost(env, second.session.id, "agg-2", "video", 200)).toBe(true);
    await expect(reserveCost(env, second.session.id, "agg-3", "email", 1)).rejects.toThrow(
      "spending_limit",
    );
  });
  it("preserves the aggregate reservation cap when admin config omits aggregateLimitCents", async () => {
    const res = await handleRequest(
      new Request(env.APP_ORIGIN + "/api/admin/config", {
        method: "POST",
        headers: {
          Origin: env.APP_ORIGIN,
          Authorization: "Bearer test-admin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ singlePrice: 349 }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const lim = await db
      .prepare("SELECT aggregate_cents FROM limits WHERE id=1")
      .first<{ aggregate_cents: number | null }>();
    expect(lim?.aggregate_cents).toBe(500);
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
  it("sets X-Robots-Tag noindex headers on API and signed media responses", async () => {
    const configRes = await call("/config");
    expect(configRes.headers.get("X-Robots-Tag")).toContain("noindex");
    const { session: s } = await session();
    await beginSession(env, s);
    await commitGift(
      env,
      await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first<Session>()!,
      identifyGift("a blue tyrannosaurus")!,
    );
    for (let i = 0; i < 4; i++) await processJob(env, s.id);
    const mediaUrl = await signedMedia(env, s.id, "image", 60);
    const mediaRes = await handleRequest(new Request(mediaUrl), env);
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("X-Robots-Tag")).toContain("noindex");
  });
  it("rejects tampered, wrong-kind, and expired signed media links and revokes access on deletion", async () => {
    const { session: s } = await session();
    await beginSession(env, s);
    await commitGift(
      env,
      await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first<Session>()!,
      identifyGift("a blue tyrannosaurus")!,
    );
    for (let i = 0; i < 4; i++) await processJob(env, s.id);
    const valid = new URL(await signedMedia(env, s.id, "image", 60));
    expect((await handleRequest(new Request(valid.toString()), env)).status).toBe(200);
    const tamperedSig = new URL(valid.toString());
    tamperedSig.searchParams.set("signature", "0".repeat(64));
    expect((await handleRequest(new Request(tamperedSig.toString()), env)).status).toBe(403);
    const tamperedExpiry = new URL(valid.toString());
    tamperedExpiry.searchParams.set("expires", String(now + 999999));
    expect((await handleRequest(new Request(tamperedExpiry.toString()), env)).status).toBe(403);
    const wrongKind = valid.toString().replace("/image?", "/video?");
    expect((await handleRequest(new Request(wrongKind), env)).status).toBe(403);
    now += 61000;
    expect((await handleRequest(new Request(valid.toString()), env)).status).toBe(403);
    now -= 61000;
    await deleteSession(env, s.id);
    expect((await handleRequest(new Request(valid.toString()), env)).status).toBe(404);
  });
  it("fails closed on video moderation rejection and restores the visit credit", async () => {
    const { purchase: pid, session: s } = await session();
    await beginSession(env, s);
    await commitGift(
      env,
      await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first<Session>()!,
      identifyGift("a blue tyrannosaurus")!,
    );
    vi.spyOn(adapters, "providers").mockReturnValue({
      conversation: vi.fn(),
      voice: vi.fn(),
      image: vi.fn(async () => new Uint8Array([137, 80, 78, 71])),
      submitVideo: vi.fn(async () => "task-mod-reject"),
      pollVideo: vi.fn(async () => ({
        state: "ready" as const,
        bytes: new Uint8Array([0, 0, 0, 24]),
      })),
      moderate: vi.fn(async (_bytes, kind) => kind === "image"),
      email: vi.fn(),
    });
    for (let i = 0; i < 4; i++) await processJob(env, s.id);
    const job = await db
      .prepare("SELECT state,error,video_key FROM jobs WHERE session_id=?")
      .bind(s.id)
      .first<Job>();
    expect(job?.state).toBe("failed");
    expect(job?.error).toBe("video_review_failed");
    expect(job?.video_key).toBeNull();
    const credit = await db
      .prepare("SELECT state FROM credits WHERE purchase_id=?")
      .bind(pid)
      .first<{ state: string }>();
    expect(credit?.state).toBe("available");
  });
  it("completes six sequential visits on one family-pack purchase and denies a seventh", async () => {
    const p = await purchase(6);
    const cookie = await parentCookie(env, p.id);
    for (let visitNum = 1; visitNum <= 6; visitNum++) {
      const parentBefore = await (await call("/parent", undefined, cookie)).json();
      expect(parentBefore.remaining).toBe(7 - visitNum);
      const created = await (
        await call("/sessions", { requestId: `family-visit-req-${visitNum}-000000`, setup }, cookie)
      ).json();
      // Serialized family rule: requesting a second visit while one is active returns the active visit.
      const concurrent = await (
        await call("/sessions", { requestId: `family-visit-other-${visitNum}-0000`, setup }, cookie)
      ).json();
      expect(concurrent.id).toBe(created.id);
      expect((await call(`/sessions/${created.id}/begin`, {}, cookie)).status).toBe(200);
      expect(
        (
          await call(
            `/sessions/${created.id}/turn`,
            { text: "I want a blue tyrannosaurus", history: [] },
            cookie,
          )
        ).status,
      ).toBe(200);
      for (let i = 0; i < 4; i++) await processJob(env, created.id);
      expect((await call(`/sessions/${created.id}/end`, {}, cookie)).status).toBe(200);
      const finalState = await (await call(`/sessions/${created.id}`, undefined, cookie)).json();
      expect(finalState.status).toBe("complete");
      expect(finalState.mediaState).toBe("ready");
      await processJob(env, created.id);
    }
    const parentAfter = await (await call("/parent", undefined, cookie)).json();
    expect(parentAfter.remaining).toBe(0);
    expect(parentAfter.visits).toHaveLength(6);
    const seventh = await call(
      "/sessions",
      { requestId: "family-visit-req-7-000000", setup },
      cookie,
    );
    expect(seventh.status).toBe(409);
  });
  it("tolerates transient Runway poll errors without discarding a paid task or resubmitting", async () => {
    const { session: s } = await session();
    await beginSession(env, s);
    await commitGift(
      env,
      await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first<Session>()!,
      identifyGift("a blue tyrannosaurus")!,
    );
    const submitVideo = vi.fn(async () => "paid-runway-task");
    const pollVideo = vi
      .fn()
      .mockRejectedValueOnce(new Error("provider_http_502"))
      .mockRejectedValueOnce(new Error("provider_http_503"))
      .mockResolvedValueOnce({
        state: "ready" as const,
        bytes: new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 1, 2, 3, 4]),
      });
    vi.spyOn(adapters, "providers").mockReturnValue({
      conversation: vi.fn(),
      voice: vi.fn(),
      image: vi.fn(async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])),
      submitVideo,
      pollVideo,
      moderate: vi.fn(async () => true),
      email: vi.fn(),
    });
    for (let i = 0; i < 6; i++) await processJob(env, s.id);
    const job = await db
      .prepare("SELECT state,task_id,video_key FROM jobs WHERE session_id=?")
      .bind(s.id)
      .first<Job>();
    expect(submitVideo).toHaveBeenCalledTimes(1);
    expect(pollVideo).toHaveBeenCalledTimes(3);
    expect(job?.state).toBe("ready");
    expect(job?.task_id).toBe("paid-runway-task");
    expect(job?.video_key).toBeTruthy();
  });
  it("reports creditRestored=false when a Stripe refund fails a reserved session before any job exists", async () => {
    const p = await purchase(1);
    await db
      .prepare("UPDATE purchases SET payment_intent='pi_refund_early' WHERE id=?")
      .bind(p.id)
      .run();
    const s = await reserveSession(env, p.id, token(), setup, config);
    const cookie = await parentCookie(env, p.id);
    env.APP_MODE = "live";
    env.STRIPE_WEBHOOK_SECRET = "whsec_refund";
    const raw = JSON.stringify({
      id: "evt_refund_early",
      type: "charge.refunded",
      livemode: false,
      data: { object: { payment_intent: "pi_refund_early", amount_refunded: 349 } },
    });
    const t = String(Math.floor(now / 1000));
    const sig = await hmac("whsec_refund", `${t}.${raw}`);
    const webhookRes = await handleRequest(
      new Request(env.APP_ORIGIN + "/api/stripe/webhook", {
        method: "POST",
        headers: { "stripe-signature": `t=${t},v1=${sig}` },
        body: raw,
      }),
      env,
    );
    expect(webhookRes.status).toBe(200);
    const state = await (await call(`/sessions/${s.id}`, undefined, cookie)).json();
    expect(state.status).toBe("failed");
    expect(state.creditRestored).toBe(false);
  });
  it("keeps a ready failsafe visit intact if JOBS.send fails right after marking video_failsafe", async () => {
    const { session: s } = await session();
    await beginSession(env, s);
    await commitGift(
      env,
      (await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first<Session>())!,
      identifyGift("a blue tyrannosaurus")!,
    );
    await db
      .prepare(
        "UPDATE jobs SET state='video_pending',task_id='t_fail',attempts=1 WHERE session_id=?",
      )
      .bind(s.id)
      .run();
    env.JOBS.send = vi.fn(async () => {
      throw new Error("queue_unavailable");
    });
    vi.spyOn(adapters, "providers").mockReturnValue({
      conversation: vi.fn(),
      voice: vi.fn(),
      image: vi.fn(),
      submitVideo: vi.fn(),
      pollVideo: vi.fn(async () => ({ state: "failed" as const })),
      moderate: vi.fn(),
      email: vi.fn(),
    });
    await processJob(env, s.id);
    const job = await db
      .prepare("SELECT state,error FROM jobs WHERE session_id=?")
      .bind(s.id)
      .first<Job>();
    const updated = await db
      .prepare("SELECT status FROM sessions WHERE id=?")
      .bind(s.id)
      .first<Session>();
    expect(job?.state).toBe("ready");
    expect(job?.error).toBe("video_failsafe");
    expect(updated?.status).toBe("conversation");
  });
  it("continues conversation while video is pending and transitions smoothly once ready after minChatSeconds", async () => {
    await db
      .prepare("INSERT INTO configuration(id,value) VALUES(1,?)")
      .bind(JSON.stringify({ waitForVideo: true, minChatSeconds: 35, fallbackAt: 20 }))
      .run();
    const { session: s } = await session();
    await beginSession(env, s);
    await commitGift(
      env,
      (await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first<Session>())!,
      identifyGift("a blue tyrannosaurus")!,
    );
    await db.prepare("UPDATE jobs SET state='video_pending' WHERE session_id=?").bind(s.id).run();
    now += 40000;
    const stillWaiting = await turn(
      env,
      (await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first<Session>())!,
      "How fast is your sleigh?",
      [],
    );
    expect(stillWaiting.transitionToWorkshop).toBeUndefined();
    await db
      .prepare(
        "UPDATE jobs SET state='ready', image_key='sessions/test/image.png', video_key='sessions/test/video.mp4' WHERE session_id=?",
      )
      .bind(s.id)
      .run();
    const readyTurn = await turn(
      env,
      (await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first<Session>())!,
      "Do reindeer like carrots?",
      [],
    );
    expect(readyTurn.transitionToWorkshop).toBe(true);
    expect(readyTurn.text).toContain("special peek at my workshop");
    expect(readyTurn.previewImage).toMatch(
      /\/api\/media\/.+\/image\?expires=\d+&signature=[0-9a-f]+/,
    );
    expect(readyTurn.previewVideo).toMatch(
      /\/api\/media\/.+\/video\?expires=\d+&signature=[0-9a-f]+/,
    );
  });
  it("keeps Santa talking past 180s while waitForVideo is true and the video is still rendering", async () => {
    await db
      .prepare("INSERT INTO configuration(id,value) VALUES(1,?)")
      .bind(JSON.stringify({ waitForVideo: true, minChatSeconds: 60, fallbackAt: 20 }))
      .run();
    const { session: s } = await session();
    await beginSession(env, s);
    await commitGift(
      env,
      (await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first<Session>())!,
      identifyGift("a red bicycle")!,
    );
    await db.prepare("UPDATE jobs SET state='video_pending' WHERE session_id=?").bind(s.id).run();
    now += 195000;
    const extendedTurn = await turn(
      env,
      (await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first<Session>())!,
      "Tell me about Rudolph!",
      [],
    );
    expect(extendedTurn.transitionToWorkshop).toBeUndefined();
    expect(extendedTurn.text).not.toContain("gifts are always a surprise");
    await db
      .prepare(
        "UPDATE jobs SET state='ready', image_key='sessions/test/image.png', video_key='sessions/test/video.mp4' WHERE session_id=?",
      )
      .bind(s.id)
      .run();
    const closingTurn = await turn(
      env,
      (await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first<Session>())!,
      "Is snow cold at the North Pole?",
      [],
    );
    expect(closingTurn.transitionToWorkshop).toBe(true);
    expect(closingTurn.text).toContain("special peek at my workshop");
  });
  function quickTestEnv() {
    env.APP_MODE = "live";
    env.LIVE_TESTING = "true";
    env.STAGING_FREE_TEST = "true";
    env.STAGING_QUICK_TEST = "true";
    env.PAYMENTS_ENABLED = "false";
    env.LAUNCH_APPROVED = "false";
  }
  it("staging quick test creates a 6-credit adult test purchase, reserves a visit and sets the parent cookie", async () => {
    quickTestEnv();
    const fetcher = vi.spyOn(globalThis, "fetch");
    expect((await (await call("/config")).json()).stagingQuickTest).toBe(true);
    const res = await call("/staging/quick-test", { name: "Alex", approvedGift: "a red bike" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toMatch(/^santa_parent=/);
    const { session: s } = await res.json();
    expect(s.status).toBe("reserved");
    expect(JSON.parse(s.setup)).toMatchObject({ name: "Alex", approvedGift: "a red bike" });
    const order = await db
      .prepare("SELECT * FROM orders WHERE id=?")
      .bind(s.purchase_id)
      .first<{ consent_version: string; credits: number; amount: number }>();
    expect(order).toMatchObject({
      consent_version: adapters.QUICK_TEST_CONSENT,
      credits: 6,
      amount: 0,
    });
    const p = await db
      .prepare("SELECT * FROM purchases WHERE id=?")
      .bind(s.purchase_id)
      .first<{ email: string }>();
    expect(p!.email).toBe(adapters.QUICK_TEST_EMAIL);
    const credits = await db
      .prepare("SELECT state FROM credits WHERE purchase_id=? ORDER BY ordinal")
      .bind(s.purchase_id)
      .all<{ state: string }>();
    expect(credits.results.map((c: { state: string }) => c.state)).toEqual([
      "reserved",
      ...Array(5).fill("available"),
    ]);
    // No Turnstile, Stripe or email: nothing leaves the Worker, and no access email is queued.
    expect(fetcher).not.toHaveBeenCalled();
    expect((await db.prepare("SELECT * FROM mail_outbox").all()).results).toHaveLength(0);
    const cookie = res.headers.get("Set-Cookie")!.split(";")[0]!;
    expect((await (await call("/parent", undefined, cookie)).json()).remaining).toBe(5);
  });
  for (const [label, change] of [
    ["STAGING_QUICK_TEST off", { STAGING_QUICK_TEST: "false" }],
    ["STAGING_QUICK_TEST unset", { STAGING_QUICK_TEST: undefined }],
    ["STAGING_FREE_TEST off", { STAGING_FREE_TEST: "false" }],
    ["LIVE_TESTING off", { LIVE_TESTING: "false" }],
    ["mock mode", { APP_MODE: "mock" }],
    ["PAYMENTS_ENABLED", { PAYMENTS_ENABLED: "true" }],
    ["LAUNCH_APPROVED", { LAUNCH_APPROVED: "true" }],
  ] as const)
    it(`staging quick test fails closed (403) with ${label}`, async () => {
      quickTestEnv();
      Object.assign(env, change);
      const res = await call("/staging/quick-test", {});
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe("quick_test_disabled");
      expect((await (await call("/config")).json()).stagingQuickTest).toBe(false);
      expect((await db.prepare("SELECT * FROM purchases").all()).results).toHaveLength(0);
    });
  it("staging quick test requires same origin and is rate limited", async () => {
    quickTestEnv();
    const foreign = await handleRequest(
      new Request(env.APP_ORIGIN + "/api/staging/quick-test", {
        method: "POST",
        headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
        body: "{}",
      }),
      env,
    );
    expect(foreign.status).toBe(403);
    expect((await db.prepare("SELECT * FROM purchases").all()).results).toHaveLength(0);
    for (let i = 0; i < 5; i++) expect((await call("/staging/quick-test", {})).status).toBe(200);
    expect((await call("/staging/quick-test", {})).status).toBe(429);
  });
  it("quick-test keepsakes are never emailed to the placeholder address", async () => {
    const id = token();
    await db
      .prepare(
        "INSERT INTO orders(id,package,amount,credits,consent_version,created_at) VALUES(?,?,?,?,?,?)",
      )
      .bind(id, "family", 0, 6, adapters.QUICK_TEST_CONSENT, now)
      .run();
    await db
      .prepare(
        "INSERT INTO purchases(id,checkout_id,email,package,amount,credits,created_at) VALUES(?,?,?,?,?,?,?)",
      )
      .bind(id, `staging-quick-test-${id}`, adapters.QUICK_TEST_EMAIL, "family", 0, 6, now)
      .run();
    const s = await reserveSession(env, id, token(), setup, config);
    const started = await beginSession(env, s);
    await commitGift(env, started, surpriseGift());
    for (let i = 0; i < 3; i++) await processJob(env, s.id);
    now += 180001;
    await tickSession(env, started);
    const provider = adapters.providers(env, config);
    const email = vi.fn();
    vi.spyOn(adapters, "providers").mockReturnValue({ ...provider, email });
    await processJob(env, s.id);
    expect(email).not.toHaveBeenCalled();
    expect((await db.prepare("SELECT email_state FROM jobs").first()).email_state).toBe("demo");
    expect((await db.prepare("SELECT setup FROM sessions").first()).setup).toBe("{}");
  });
  it("allows STAGING_FREE_TEST only when live testing is on and both PAYMENTS_ENABLED and LAUNCH_APPROVED are off", async () => {
    env.APP_MODE = "live";
    env.LIVE_TESTING = "true";
    env.PAYMENTS_ENABLED = "false";
    env.LAUNCH_APPROVED = "false";
    env.STAGING_FREE_TEST = "true";
    env.TURNSTILE_SECRET_KEY = "test";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ success: true, hostname: "localhost" }),
    );
    const ok = await call("/checkout", {
      package: "single",
      email: "tester@example.test",
      consent: true,
      warning: true,
      turnstile: "ok",
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()).stagingFreeTest).toBe(true);
    // Hard-blocked once LAUNCH_APPROVED=true
    env.LAUNCH_APPROVED = "true";
    const blocked = await call("/checkout", {
      package: "single",
      email: "tester@example.test",
      consent: true,
      warning: true,
      turnstile: "ok",
    });
    expect(blocked.status).toBe(503);
  });
});

describe("child-free visits and the 8-second end film", () => {
  it("reserves a visit with no setup (or an empty one) and reports the film scene", async () => {
    const p = await purchase(6);
    const cookie = await parentCookie(env, p.id);
    const created = await call("/sessions", { requestId: "no-setup-request-0000001" }, cookie);
    expect(created.status).toBe(200);
    const s = await created.json();
    expect(JSON.parse(s.setup)).toEqual({
      name: "",
      age: "",
      approvedGift: "",
      notes: "",
      language: "en",
    });
    const state = await (await call(`/sessions/${s.id}`, undefined, cookie)).json();
    expect(state.scene).toBe(workshopScene(s.id));
    expect(["workshop", "sleigh"]).toContain(state.scene);
    expect(state.silence).toBe(9);
    // An old client sending an explicit empty object still works.
    await db.prepare("UPDATE sessions SET status='complete' WHERE id=?").bind(s.id).run();
    const again = await call(
      "/sessions",
      { requestId: "empty-setup-request-00001", setup: {} },
      cookie,
    );
    expect(again.status).toBe(200);
  });
  it("defaults to child-paced silence and an 8-second film with a matching video reserve", () => {
    expect(config.silence).toBe(9);
    expect(config.videoDuration).toBe(8);
    expect(config.videoReserve).toBe(64);
    expect(configSchema.parse({ videoDuration: 5 }).videoDuration).toBe(5);
    expect(configSchema.parse({ videoDuration: 10 }).videoDuration).toBe(10);
    for (const bad of [4, 11, 7.5])
      expect(() => configSchema.parse({ videoDuration: bad })).toThrow();
    // A worst-case chatty visit (every turn voiced) still has room for the 8 s film.
    const worstCase =
      config.maxTurns * (config.conversationReserve + config.voiceReserve) +
      config.imageReserve +
      config.videoReserve +
      config.emailReserve;
    expect(worstCase).toBeLessThanOrEqual(config.sessionLimitCents);
  });
});

describe("per-visit spend cap in the migrated database (8-second film)", () => {
  const limit = async () =>
    (await db.prepare("SELECT session_cents FROM limits WHERE id=1").first<{
      session_cents: number;
    }>())!.session_cents;
  it("a fresh migrated DB allows a full 171c visit and rejects anything above 180c", async () => {
    env.APP_MODE = "live"; // real cents (mock mode reserves 0)
    expect(await limit()).toBe(180);
    expect(config.sessionLimitCents).toBe(180);
    const { session: s } = await session();
    for (let t = 1; t <= config.maxTurns; t++) {
      expect(
        await reserveCost(
          env,
          s.id,
          `${s.id}:conv:${t}`,
          "conversation",
          config.conversationReserve,
        ),
      ).toBe(true);
      expect(await reserveCost(env, s.id, `${s.id}:voice:${t}`, "voice", config.voiceReserve)).toBe(
        true,
      );
    }
    expect(await reserveCost(env, s.id, `${s.id}:image`, "image", config.imageReserve)).toBe(true);
    expect(await reserveCost(env, s.id, `${s.id}:video`, "video", config.videoReserve)).toBe(true);
    expect(await reserveCost(env, s.id, `${s.id}:email`, "email", config.emailReserve)).toBe(true);
    const total = await db
      .prepare("SELECT SUM(reserved_cents) c FROM costs WHERE session_id=?")
      .bind(s.id)
      .first<{ c: number }>();
    expect(total!.c).toBe(171);
    // 171 + 10 = 181 > 180: rejected atomically; exactly 180 is still allowed.
    await expect(reserveCost(env, s.id, `${s.id}:extra`, "voice", 10)).rejects.toThrow(
      "spending_limit",
    );
    expect(await reserveCost(env, s.id, `${s.id}:last`, "voice", 9)).toBe(true);
    await expect(reserveCost(env, s.id, `${s.id}:over`, "voice", 1)).rejects.toThrow(
      "spending_limit",
    );
  });
  it("migration 0006 upgrades only the untouched 150c default and preserves admin overrides", async () => {
    const { readFileSync } = await import("node:fs");
    const sql = readFileSync("migrations/0006_session_limit_for_8s_video.sql", "utf8");
    await db.prepare("UPDATE limits SET session_cents=120 WHERE id=1").run();
    await db.prepare(sql).run();
    expect(await limit()).toBe(120);
    await db.prepare("UPDATE limits SET session_cents=300 WHERE id=1").run();
    await db.prepare(sql).run();
    expect(await limit()).toBe(300);
    await db.prepare("UPDATE limits SET session_cents=150 WHERE id=1").run();
    await db.prepare(sql).run();
    expect(await limit()).toBe(180);
  });
  it("migration 0006 preserves an explicit admin cap of 150c persisted in the configuration", async () => {
    const { readFileSync } = await import("node:fs");
    const sql = readFileSync("migrations/0006_session_limit_for_8s_video.sql", "utf8");
    await db
      .prepare(
        "INSERT INTO configuration(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      )
      .bind(JSON.stringify({ sessionLimitCents: 150, dailyLimitCents: 5000 }))
      .run();
    await db.prepare("UPDATE limits SET session_cents=150 WHERE id=1").run();
    await db.prepare(sql).run();
    expect(await limit()).toBe(150);
    // A persisted configuration without sessionLimitCents still gets the new default.
    await db
      .prepare("UPDATE configuration SET value=? WHERE id=1")
      .bind(JSON.stringify({ dailyLimitCents: 5000 }))
      .run();
    await db.prepare(sql).run();
    expect(await limit()).toBe(180);
  });
});
