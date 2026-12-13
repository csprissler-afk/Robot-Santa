import { z } from "zod";
import { configSchema, configuration, mockMode, requireLive } from "./config";
import {
  cookie,
  equal,
  hash,
  hmac,
  HttpError,
  parent,
  parentCookie,
  rateLimit,
  readCookie,
  recoveryLink,
  sameOrigin,
  signedMedia,
  stripeEvent,
  token,
} from "./security";
import {
  beginSession,
  failSession,
  getSession,
  reserveSession,
  tickSession,
  turn,
  voice,
} from "./service";
import { deleteSession } from "./jobs";
import {
  adultUnreviewedVideoAllowed,
  providers,
  QUICK_TEST_CONSENT,
  QUICK_TEST_EMAIL,
  stagingQuickTestAllowed,
} from "./providers";
import { receiveEmailEvent } from "./email-webhook";
import { serviceReadiness } from "./readiness";
import {
  avatarConfig,
  avatarOffer,
  bridgeGreeting,
  bridgeGreetingSchema,
  bridgeTurn,
  bridgeTurnSchema,
  OFFER_BODY_LIMIT,
  offerSchema,
  requireAvatarBridge,
} from "./avatar";
import type { Env, Job, Purchase, Session } from "./types";
import { contribution, workshopScene } from "../src/lib/santa/experience";

// The parent UI no longer collects child details; the fields stay optional (defaulting to
// empty) so older clients and stored sessions keep working without a migration.
const setupSchema = z.object({
  name: z.string().trim().max(40).default(""),
  age: z.enum(["", "3–5", "6–8", "9–12"]).default(""),
  approvedGift: z.string().trim().max(120).default(""),
  notes: z.string().trim().max(350).default(""),
  language: z.literal("en").default("en"),
});
const EMPTY_SETUP = { name: "", age: "", approvedGift: "", notes: "", language: "en" } as const;
const response = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow, noarchive",
      ...headers,
    },
  });
async function body(request: Request, limit = 16000) {
  const raw = await request.text();
  if (raw.length > limit) throw new HttpError(413, "request_too_large");
  return JSON.parse(raw);
}
async function turnstile(request: Request, env: Env, value: string) {
  if (mockMode(env)) return;
  if (!env.TURNSTILE_SECRET_KEY) throw new HttpError(503, "verification_unavailable");
  const result = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: new URLSearchParams({
      secret: env.TURNSTILE_SECRET_KEY,
      response: value,
      remoteip: request.headers.get("CF-Connecting-IP") ?? "",
    }),
  });
  const data = (await result.json()) as { success: boolean; hostname: string };
  if (!data.success || data.hostname !== new URL(env.APP_ORIGIN).hostname)
    throw new HttpError(403, "verification_failed");
}

type Checkout = {
  id: string;
  payment_status: string;
  mode: string;
  metadata?: { order_id?: string };
  amount_total: number;
  currency: string;
  customer_details?: { email?: string };
  payment_intent?: string;
};
export async function fulfillPayment(
  env: Env,
  event: { id: string; type: string; data: { object: Checkout } },
) {
  if (
    !["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)
  )
    return;
  const checkout = event.data.object;
  if (checkout.payment_status !== "paid" || checkout.mode !== "payment") return;
  const order = await env.DB.prepare("SELECT * FROM orders WHERE id=?")
    .bind(checkout.metadata?.order_id ?? "")
    .first<{ id: string; package: string; amount: number; credits: number }>();
  if (
    !order ||
    checkout.amount_total !== order.amount ||
    checkout.currency !== "cad" ||
    !z.email().safeParse(checkout.customer_details?.email).success
  )
    throw new HttpError(400, "payment_mismatch");
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO payment_events(id,received_at) VALUES(?,?)").bind(
      event.id,
      Date.now(),
    ),
    env.DB.prepare(
      "INSERT OR IGNORE INTO purchases(id,checkout_id,email,package,amount,credits,created_at,payment_intent) VALUES(?,?,?,?,?,?,?,?)",
    ).bind(
      order.id,
      checkout.id,
      checkout.customer_details!.email!.toLowerCase(),
      order.package,
      order.amount,
      order.credits,
      Date.now(),
      checkout.payment_intent ?? null,
    ),
    env.DB.prepare(
      "INSERT OR IGNORE INTO mail_outbox(id,purchase_id,kind,next_at,created_at) VALUES(?,?,'access',?,?)",
    ).bind(`purchase/${order.id}`, order.id, Date.now(), Date.now()),
  ]);
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  try {
    return await route(request, env);
  } catch (error) {
    if (error instanceof HttpError) return response({ error: error.code }, error.status);
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      return response({ error: "invalid_request" }, 400);
    // No request payload, transcript, provider exception, secret or child's information in logs.
    return response({ error: "temporarily_unavailable" }, 503);
  }
}
async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url),
    path = url.pathname;
  if (path === "/api/resend/webhook" && request.method === "POST") {
    await receiveEmailEvent(request, env);
    return response({ received: true });
  }
  if (path === "/api/stripe/webhook" && request.method === "POST") {
    if (!env.STRIPE_WEBHOOK_SECRET || mockMode(env)) throw new HttpError(503, "webhook_disabled");
    const raw = await request.text();
    if (raw.length > 100000) throw new HttpError(413, "request_too_large");
    const event = await stripeEvent(
      raw,
      request.headers.get("stripe-signature") ?? "",
      env.STRIPE_WEBHOOK_SECRET,
    );
    if (event.livemode && env.LAUNCH_APPROVED !== "true")
      throw new HttpError(403, "live_payments_disabled");
    if (event.type === "charge.refunded") {
      const charge = event.data.object;
      if (typeof charge.payment_intent !== "string" || !Number.isInteger(charge.amount_refunded))
        throw new HttpError(400, "invalid_refund");
      const p = await env.DB.prepare("SELECT id FROM purchases WHERE payment_intent=?")
        .bind(charge.payment_intent)
        .first<{ id: string }>();
      if (p) {
        await env.DB.batch([
          env.DB.prepare(
            "INSERT OR IGNORE INTO refunds(id,payment_intent,amount,created_at) VALUES(?,?,?,?)",
          ).bind(event.id, charge.payment_intent, charge.amount_refunded, Date.now()),
          env.DB.prepare("UPDATE purchases SET refunded=MAX(refunded,?) WHERE id=?").bind(
            charge.amount_refunded,
            p.id,
          ),
          env.DB.prepare(
            "UPDATE credits SET state='revoked' WHERE purchase_id=? AND state IN ('available','reserved')",
          ).bind(p.id),
          env.DB.prepare(
            "UPDATE jobs SET state='failed',error='payment_refunded' WHERE session_id IN (SELECT id FROM sessions WHERE purchase_id=? AND status IN ('reserved','conversation','workshop'))",
          ).bind(p.id),
          env.DB.prepare(
            "UPDATE sessions SET status='failed',setup='{}',last_reply=NULL WHERE purchase_id=? AND status IN ('reserved','conversation','workshop')",
          ).bind(p.id),
        ]);
      }
      return response({ received: true });
    }
    await fulfillPayment(env, event);
    return response({ received: true });
  }
  // Server-to-server bridge for the GPU avatar pod: bearer-authenticated, no cookies, no Origin.
  if (path === "/api/avatar/turn" && request.method === "POST") {
    requireAvatarBridge(request, env);
    return response(await bridgeTurn(env, bridgeTurnSchema.parse(await body(request))));
  }
  if (path === "/api/avatar/greeting" && request.method === "POST") {
    requireAvatarBridge(request, env);
    return response(await bridgeGreeting(env, bridgeGreetingSchema.parse(await body(request))));
  }
  if (!["GET", "HEAD"].includes(request.method)) sameOrigin(request, env);
  const config = await configuration(env);
  const stagingFreeTest =
    env.APP_MODE === "live" &&
    env.LIVE_TESTING === "true" &&
    env.PAYMENTS_ENABLED !== "true" &&
    env.LAUNCH_APPROVED !== "true" &&
    env.STAGING_FREE_TEST === "true";
  if (path === "/api/config")
    return response({
      mode: mockMode(env) ? "mock" : "live",
      singlePrice: config.singlePrice,
      familyPrice: config.familyPrice,
      savings: Math.round((1 - config.familyPrice / (6 * config.singlePrice)) * 100),
      maintenance: config.maintenance,
      retentionDays: config.retentionDays,
      turnstileSiteKey: env.TURNSTILE_SITE_KEY ?? "",
      paymentsEnabled: env.PAYMENTS_ENABLED === "true",
      stagingFreeTest,
      stagingQuickTest: stagingQuickTestAllowed(env),
      businessName: env.BUSINESS_NAME || "Santa Call",
      supportEmail: z.email().safeParse(env.SUPPORT_EMAIL).success ? env.SUPPORT_EMAIL : "",
    });
  // Adult-only staging shortcut: no checkout, Turnstile or email. Fails closed (403) unless
  // stagingQuickTestAllowed(); never available with payments or launch enabled.
  if (path === "/api/staging/quick-test" && request.method === "POST") {
    if (!stagingQuickTestAllowed(env)) throw new HttpError(403, "quick_test_disabled");
    if (config.maintenance) throw new HttpError(503, "maintenance");
    await rateLimit(env, `quick-test:${request.headers.get("CF-Connecting-IP") ?? "local"}`, 5);
    const setup = setupSchema.parse((await body(request)) ?? {});
    const id = token();
    const now = Date.now();
    // Purchase insert fires the issue_credits trigger (6 credits). No mail_outbox: no email.
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO orders(id,package,amount,credits,consent_version,created_at) VALUES(?,?,?,?,?,?)",
      ).bind(id, "family", 0, 6, QUICK_TEST_CONSENT, now),
      env.DB.prepare(
        "INSERT INTO purchases(id,checkout_id,email,package,amount,credits,created_at) VALUES(?,?,?,?,?,?,?)",
      ).bind(id, `staging-quick-test-${id}`, QUICK_TEST_EMAIL, "family", 0, 6, now),
    ]);
    const session = await reserveSession(env, id, token(), setup, config);
    return response({ session }, 200, { "Set-Cookie": await parentCookie(env, id) });
  }
  if (path === "/api/checkout" && request.method === "POST") {
    if (config.maintenance) throw new HttpError(503, "maintenance");
    await rateLimit(env, `checkout:${request.headers.get("CF-Connecting-IP") ?? "local"}`, 5);
    const data = z
      .object({
        package: z.enum(["single", "family"]),
        email: z.email().max(254),
        warning: z.literal(true),
        consent: z.literal(true),
        turnstile: z.string().default(""),
      })
      .parse(await body(request));
    await turnstile(request, env, data.turnstile);
    const id = token(),
      amount = data.package === "single" ? config.singlePrice : config.familyPrice,
      credits = data.package === "single" ? 1 : 6;
    await env.DB.prepare(
      "INSERT INTO orders(id,package,amount,credits,consent_version,created_at) VALUES(?,?,?,?,?,?)",
    )
      .bind(id, data.package, amount, credits, "parent-warning-and-processing-v2", Date.now())
      .run();
    if (mockMode(env) || stagingFreeTest) {
      await fulfillPayment(env, {
        id: `${mockMode(env) ? "mock" : "staging-free"}-${id}`,
        type: "checkout.session.completed",
        data: {
          object: {
            id: `${mockMode(env) ? "mock" : "staging-free"}-${id}`,
            payment_status: "paid",
            mode: "payment",
            metadata: { order_id: id },
            amount_total: amount,
            currency: "cad",
            customer_details: { email: data.email },
          },
        },
      });
      return response(
        { mock: true, ...(stagingFreeTest ? { stagingFreeTest: true } : {}), url: env.APP_ORIGIN },
        200,
        {
          "Set-Cookie": await parentCookie(env, id),
        },
      );
    }
    requireLive(env);
    if (env.PAYMENTS_ENABLED !== "true" || !env.STRIPE_SECRET_KEY)
      throw new HttpError(503, "payments_disabled");
    if (!/^(sk|rk)_(test|live)_/.test(env.STRIPE_SECRET_KEY))
      throw new HttpError(503, "stripe_key_configuration");
    if (/^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY) && env.LAUNCH_APPROVED !== "true")
      throw new HttpError(403, "live_payments_disabled");
    const form = new URLSearchParams({
      mode: "payment",
      customer_email: data.email,
      "payment_method_types[0]": "card",
      "metadata[order_id]": id,
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "cad",
      "line_items[0][price_data][unit_amount]": String(amount),
      "line_items[0][price_data][product_data][name]":
        data.package === "single" ? "Single Santa Visit" : "Family Christmas Pack",
      success_url: `${env.APP_ORIGIN}/?checkout=success`,
      cancel_url: `${env.APP_ORIGIN}/?checkout=cancelled`,
    });
    const result = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        "Idempotency-Key": `checkout-${id}`,
      },
      body: form,
    });
    if (!result.ok) throw new HttpError(503, "checkout_unavailable");
    const checkout = (await result.json()) as { url: string };
    return response({ url: checkout.url }, 200, {
      "Set-Cookie": cookie("santa_order", id, env.APP_ORIGIN, 3600),
    });
  }
  if (path === "/api/checkout/claim" && request.method === "POST") {
    const id = readCookie(request, "santa_order");
    const purchase = await env.DB.prepare("SELECT id FROM purchases WHERE id=?").bind(id).first();
    if (!id || !purchase) throw new HttpError(409, "payment_pending");
    return response({ ok: true }, 200, { "Set-Cookie": await parentCookie(env, id) });
  }
  if (path === "/api/recovery" && request.method === "POST") {
    await rateLimit(
      env,
      `recovery:${request.headers.get("CF-Connecting-IP") ?? "local"}`,
      3,
      3600000,
    );
    const data = z
      .object({ email: z.email(), turnstile: z.string().default("") })
      .parse(await body(request));
    await turnstile(request, env, data.turnstile);
    const purchases = await env.DB.prepare(
      "SELECT id,email FROM purchases WHERE email=? AND refunded=0 ORDER BY created_at DESC LIMIT 10",
    )
      .bind(data.email.toLowerCase())
      .all<Purchase>();
    if (purchases.results.length) {
      const links = [];
      for (const p of purchases.results) links.push(await recoveryLink(env, p.id));
      if (mockMode(env)) return response({ message: "Demo access link", demoAccess: links[0] });
      await providers(env, config).email(
        `recovery/${token()}`,
        data.email,
        "Your private Santa access link — Parents only",
        links
          .map(
            (link) =>
              `<p><a href="${link}">Open your Santa visits</a> — expires in 15 minutes and works once.</p>`,
          )
          .join(""),
      );
    }
    return response({ message: "If purchases match, a private access link is on its way." });
  }
  if (path === "/api/access" && request.method === "POST") {
    const data = z.object({ token: z.string().length(64) }).parse(await body(request));
    const access = await env.DB.prepare(
      "UPDATE access_tokens SET used_at=? WHERE hash=? AND purpose='recovery' AND expires_at>? AND used_at IS NULL RETURNING purchase_id",
    )
      .bind(Date.now(), await hash(data.token), Date.now())
      .first<{ purchase_id: string }>();
    if (!access) throw new HttpError(401, "link_expired");
    return response({ ok: true }, 200, {
      "Set-Cookie": await parentCookie(env, access.purchase_id),
    });
  }
  if (path.startsWith("/api/media/")) {
    const [, , , id, kind] = path.split("/");
    if (!id || !kind || !["image", "video"].includes(kind))
      throw new HttpError(404, "media_not_found");
    const expires = Number(url.searchParams.get("expires"));
    if (
      !env.MEDIA_SIGNING_SECRET ||
      !Number.isFinite(expires) ||
      expires < Date.now() ||
      !equal(
        url.searchParams.get("signature") ?? "",
        await hmac(env.MEDIA_SIGNING_SECRET, `${id}:${kind}:${expires}`),
      )
    )
      throw new HttpError(403, "private_link_required");
    const job = await env.DB.prepare("SELECT * FROM jobs WHERE session_id=?").bind(id).first<Job>();
    if (
      !job ||
      job.state === "failed" ||
      (kind === "video" && job.state !== "ready") ||
      job.created_at < Date.now() - config.retentionDays * 86400000
    )
      throw new HttpError(404, "media_not_found");
    if (kind === "video" && job.error === "video_failsafe")
      return new Response(null, {
        status: 302,
        headers: {
          Location: `${env.APP_ORIGIN}/test-failsafe.mp4`,
          "Cache-Control": "private, no-store",
          "Referrer-Policy": "no-referrer",
          "X-Robots-Tag": "noindex, nofollow, noarchive",
        },
      });
    const asset = await env.MEDIA.get((kind === "image" ? job.image_key : job.video_key) ?? "");
    if (!asset) throw new HttpError(404, "media_not_found");
    return new Response(asset.body, {
      headers: {
        "Content-Type": asset.httpMetadata?.contentType ?? "application/octet-stream",
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
        "X-Robots-Tag": "noindex, nofollow, noarchive",
      },
    });
  }
  if (path.startsWith("/api/admin")) {
    const supplied = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
    if (!env.ADMIN_TOKEN || !equal(supplied, env.ADMIN_TOKEN))
      throw new HttpError(401, "admin_required");
    if (path === "/api/admin/readiness" && request.method === "GET")
      return response(serviceReadiness(env));
    if (path === "/api/admin/cost" && request.method === "POST") {
      const data = z
        .object({
          operationId: z.string().min(1).max(200),
          actualCents: z.number().int().min(0).max(100000),
        })
        .parse(await body(request));
      const result = await env.DB.prepare("UPDATE costs SET actual_cents=? WHERE id=?")
        .bind(data.actualCents, data.operationId)
        .run();
      if (!result.meta.changes) throw new HttpError(404, "cost_operation_not_found");
      return response({ ok: true });
    }
    if (path === "/api/admin/config" && request.method === "POST") {
      const incoming = (await body(request)) as Record<string, unknown>;
      const existing = await configuration(env);
      const next = configSchema.parse({
        ...incoming,
        ...("aggregateLimitCents" in incoming
          ? {}
          : { aggregateLimitCents: existing.aggregateLimitCents }),
      });
      // Credit expiry is an owner policy gate, deliberately unavailable through routine admin edits.
      if (next.creditExpiryDays !== null)
        throw new HttpError(400, "credit_expiry_requires_owner_policy");
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO configuration(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
        ).bind(JSON.stringify(next)),
        env.DB.prepare(
          "UPDATE limits SET daily_cents=?,aggregate_cents=?,session_cents=? WHERE id=1",
        ).bind(next.dailyLimitCents, next.aggregateLimitCents, next.sessionLimitCents),
      ]);
      return response({ ok: true });
    }
    const purchases = await env.DB.prepare(
      "SELECT package,COUNT(*) count,SUM(amount) gross_revenue,SUM(amount-refunded) net_revenue,SUM(credits) credits,SUM(refunded) refunded_cents FROM purchases GROUP BY package",
    ).all();
    const credits = await env.DB.prepare(
      "SELECT state,COUNT(*) count FROM credits GROUP BY state",
    ).all();
    const sessions = await env.DB.prepare(
      "SELECT status,COUNT(*) count,AVG(MIN(duration*1000,ended_at-started_at))/1000 average_seconds FROM sessions GROUP BY status",
    ).all();
    const costs = await env.DB.prepare(
      "SELECT kind,SUM(reserved_cents) estimated_cents,SUM(actual_cents) measured_cents FROM costs GROUP BY kind",
    ).all();
    const jobMetrics = await env.DB.prepare(
      "SELECT AVG(image_ms) image_ms,AVG(video_ms) video_ms,SUM(CASE WHEN email_state IN ('retry','needs_review') THEN 1 ELSE 0 END) email_failures FROM jobs",
    ).first();
    const totals = await env.DB.prepare(
      "SELECT session_id,SUM(COALESCE(actual_cents,reserved_cents)) cents FROM costs GROUP BY session_id ORDER BY cents",
    ).all<{ cents: number }>();
    const contributionByPackage = await env.DB.prepare(
      "SELECT p.package,COUNT(*) purchases,SUM(p.amount-p.refunded-ROUND(p.amount*0.029+30)-COALESCE((SELECT SUM(COALESCE(c.actual_cents,c.reserved_cents)) FROM costs c JOIN sessions s ON c.session_id=s.id WHERE s.purchase_id=p.id),0)) contribution_cents FROM purchases p GROUP BY p.package",
    ).all();
    const numbers = totals.results.map((r) => r.cents);
    const emailDelivery = await env.DB.prepare(
      "SELECT type,COUNT(*) count FROM email_events GROUP BY type",
    ).all();
    const avg = numbers.length ? numbers.reduce((a, b) => a + b, 0) / numbers.length : 0;
    return response({
      config,
      purchases: purchases.results,
      credits: credits.results,
      sessions: sessions.results,
      costs: costs.results,
      jobMetrics,
      emailDelivery: emailDelivery.results,
      contributionByPackage: contributionByPackage.results,
      averageCostCents: avg,
      p95CostCents: numbers[Math.max(0, Math.ceil(numbers.length * 0.95) - 1)] ?? 0,
      estimatedContribution: {
        single: contribution(config.singlePrice, 1, avg),
        family: contribution(config.familyPrice, 6, avg),
      },
      costsAreEstimates: true,
      mode: env.APP_MODE,
    });
  }
  const purchase = await parent(request, env);
  if (path === "/api/parent") {
    const credits = await env.DB.prepare(
      "SELECT state,COUNT(*) count FROM credits WHERE purchase_id=? GROUP BY state",
    )
      .bind(purchase.id)
      .all<{ state: string; count: number }>();
    const visits = await env.DB.prepare(
      "SELECT id,status,created_at FROM sessions WHERE purchase_id=? AND deleted_at IS NULL ORDER BY created_at DESC",
    )
      .bind(purchase.id)
      .all();
    return response({
      package: purchase.package,
      remaining: credits.results.find((r) => r.state === "available")?.count ?? 0,
      visits: visits.results,
    });
  }
  if (path === "/api/sessions" && request.method === "POST") {
    const data = z
      .object({ requestId: z.string().min(16).max(100), setup: setupSchema.default(EMPTY_SETUP) })
      .parse(await body(request));
    return response(await reserveSession(env, purchase.id, data.requestId, data.setup, config));
  }
  const match =
    /^\/api\/sessions\/([a-f0-9]{64})(?:\/(begin|turn|voice|end|cancel|delete|avatar\/config|avatar\/offer))?$/.exec(
      path,
    );
  if (match) {
    const s = await getSession(env, match[1]!, purchase.id);
    const action = match[2];
    if (action === "avatar/config" && request.method === "GET")
      return response(await avatarConfig(env, s));
    if (action === "avatar/offer" && request.method === "POST")
      return response(
        await avatarOffer(env, s, offerSchema.parse(await body(request, OFFER_BODY_LIMIT + 1000))),
      );
    if (!action && request.method === "GET") {
      const state = await tickSession(env, s);
      const job = state.job;
      let creditRestored: boolean | undefined;
      if (state.session.status === "failed") {
        const credit = await env.DB.prepare("SELECT state FROM credits WHERE id=?")
          .bind(state.session.credit_id)
          .first<{ state: string }>();
        creditRestored = credit?.state === "available";
      }
      return response({
        id: s.id,
        status: state.session.status,
        startedAt: state.session.started_at,
        duration: state.effectiveDuration,
        silence: s.silence,
        scene: workshopScene(s.id),
        remaining: state.phase.remaining,
        mediaState: job?.state ?? "waiting",
        readyForWorkshop: Boolean(
          config.waitForVideo &&
          job?.state === "ready" &&
          state.phase.elapsed >= config.minChatSeconds,
        ),
        mock: mockMode(env),
        emailState: job?.email_state,
        image: job?.state === "ready" ? await signedMedia(env, s.id, "image") : null,
        video: job?.state === "ready" ? await signedMedia(env, s.id, "video") : null,
        gift: job ? JSON.parse(job.gift) : null,
        creditRestored,
        unreviewedAdultVideo: adultUnreviewedVideoAllowed(env),
      });
    }
    if (request.method !== "POST") throw new HttpError(405, "method_not_allowed");
    if (action === "begin") {
      const started = await beginSession(env, s);
      return response({ startedAt: started.started_at, duration: started.duration });
    }
    if (action === "turn") {
      const data = z
        .object({
          text: z.string().max(350),
          history: z
            .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(430) }))
            .max(8),
          continuation: z.boolean().default(false),
        })
        .parse(await body(request));
      await rateLimit(env, `turn:${s.id}`, 30);
      return response(await turn(env, s, data.text, data.history, data.continuation));
    }
    if (action === "voice") {
      const data = z.object({ text: z.string().min(1).max(430) }).parse(await body(request));
      await rateLimit(env, `voice:${s.id}`, 30);
      return response(await voice(env, s, data.text));
    }
    if (action === "end") {
      await env.DB.prepare(
        "UPDATE sessions SET status='workshop',ended_at=? WHERE id=? AND status='conversation'",
      )
        .bind(Date.now(), s.id)
        .run();
      const { commitGift } = await import("./service");
      const { surpriseGift } = await import("../src/lib/santa/experience");
      await commitGift(
        env,
        await getSession(env, s.id),
        s.gift ? JSON.parse(s.gift) : surpriseGift(),
      );
      return response({ ok: true });
    }
    if (action === "cancel") {
      if (s.status !== "reserved") throw new HttpError(409, "visit_already_started");
      await failSession(env, s.id, "parent_cancelled");
      return response({ ok: true });
    }
    if (action === "delete") {
      await deleteSession(env, s.id);
      return response({ ok: true });
    }
  }
  throw new HttpError(404, "not_found");
}
