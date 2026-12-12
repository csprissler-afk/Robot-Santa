import { configuration, mockMode } from "./config";
import {
  adultUnreviewedVideoAllowed,
  providers,
  QUICK_TEST_EMAIL,
  stagingQuickTestAllowed,
} from "./providers";
import { failSession, getSession, reserveCost, tickSession } from "./service";
import { signedMedia, token } from "./security";
import { maintenanceBatch } from "./maintenance";
import type { Env, Job, Purchase, Session } from "./types";
import type { Gift } from "../src/lib/santa/experience";
const escape = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

export async function processJob(env: Env, id: string) {
  // Delayed Queue messages can outlive a parent's deletion request.
  const currentSession = await env.DB.prepare("SELECT deleted_at FROM sessions WHERE id=?")
    .bind(id)
    .first<{ deleted_at: number | null }>();
  if (!currentSession || currentSession.deleted_at !== null) return;
  const config = await configuration(env);
  const api = providers(env, config);
  const now = Date.now();
  let job = await env.DB.prepare("SELECT * FROM jobs WHERE session_id=?").bind(id).first<Job>();
  if (!job) {
    const session = await getSession(env, id);
    if (!["conversation", "workshop"].includes(session.status)) return;
    await tickSession(env, session);
    job = await env.DB.prepare("SELECT * FROM jobs WHERE session_id=?").bind(id).first<Job>();
    if (!job) return;
  }
  if (job.state === "failed") return;
  if (job.state === "ready") {
    const progress = await tickSession(env, await getSession(env, id));
    await deliverKeepsakes(env, id);
    if (progress.session.status === "conversation")
      await env.JOBS.send(
        { sessionId: id },
        { delaySeconds: Math.max(1, Math.ceil(progress.phase.remaining)) },
      );
    return;
  }
  if (!config.generationEnabled) {
    await failSession(env, id, "generation_paused");
    return;
  }
  if (now - job.created_at > config.generationTimeoutSeconds * 1000) {
    await failSession(env, id, "generation_timeout");
    return;
  }
  // A crash between provider acceptance and persisting the task ID is ambiguous. Never resubmit blindly.
  if (["image_submitting", "video_submitting"].includes(job.state)) {
    if (job.locked_until < now) await failSession(env, id, "provider_submission_uncertain");
    return;
  }
  const claim = await env.DB.prepare(
    "UPDATE jobs SET locked_until=? WHERE session_id=? AND locked_until<? AND state NOT IN ('ready','failed','image_submitting','video_submitting')",
  )
    .bind(now + 180000, id, now)
    .run();
  if (!claim.meta.changes) return;
  job = (await env.DB.prepare("SELECT * FROM jobs WHERE session_id=?").bind(id).first<Job>())!;
  const gift = JSON.parse(job.gift) as Gift;
  try {
    if (job.state === "pending") {
      await reserveCost(env, id, `${id}:image`, "image", config.imageReserve);
      const submitting = await env.DB.prepare(
        "UPDATE jobs SET state='image_submitting' WHERE session_id=? AND state='pending'",
      )
        .bind(id)
        .run();
      if (!submitting.meta.changes) return;
      const bytes = await api.image(gift, id);
      if (!(await api.moderate(bytes, "image"))) {
        await failSession(env, id, "image_review_failed");
        return;
      }
      const key = `${id}/image.${mockMode(env) ? "svg" : "png"}`;
      await env.MEDIA.put(key, bytes, {
        httpMetadata: { contentType: mockMode(env) ? "image/svg+xml" : "image/png" },
      });
      const saved = await env.DB.prepare(
        "UPDATE jobs SET state='image_ready',image_key=?,image_ms=?,locked_until=0 WHERE session_id=? AND state='image_submitting'",
      )
        .bind(key, Date.now() - now, id)
        .run();
      if (!saved.meta.changes) {
        await env.MEDIA.delete(key);
        return;
      }
    } else if (job.state === "image_ready") {
      await reserveCost(env, id, `${id}:video`, "video", config.videoReserve);
      const submitting = await env.DB.prepare(
        "UPDATE jobs SET state='video_submitting' WHERE session_id=? AND state='image_ready'",
      )
        .bind(id)
        .run();
      if (!submitting.meta.changes) return;
      const task = await api.submitVideo(await signedMedia(env, id, "image", 900), gift, id);
      await env.DB.prepare(
        "UPDATE jobs SET state='video_pending',task_id=?,locked_until=0 WHERE session_id=? AND state='video_submitting'",
      )
        .bind(task, id)
        .run();
    } else if (job.state === "video_pending") {
      const result = await api.pollVideo(job.task_id!);
      if (result.state === "failed") {
        // A known failed/cancelled Runway task may use the generic, clearly labelled
        // test clip. Ambiguous submissions and moderation failures still fail closed.
        await env.DB.prepare(
          "UPDATE jobs SET state='ready',error='video_failsafe',locked_until=0 WHERE session_id=? AND state='video_pending'",
        )
          .bind(id)
          .run();
        try {
          await env.JOBS.send({ sessionId: id }, { delaySeconds: 1 });
        } catch {
          /* Cron recovers completion and email delivery if enqueue fails. */
        }
        return;
      }
      if (result.state === "ready") {
        // Renew lease before multimodal video moderation so a slow review cannot race a second worker.
        await env.DB.prepare(
          "UPDATE jobs SET locked_until=? WHERE session_id=? AND state='video_pending'",
        )
          .bind(Date.now() + 240000, id)
          .run();
        if (!(await api.moderate(result.bytes!, "video"))) {
          await failSession(env, id, "video_review_failed");
          return;
        }
        // Write to an attempt-unique key so a lost lease race can never delete the winner's asset.
        const key = `${id}/video-${token().slice(0, 8)}.mp4`;
        await env.MEDIA.put(key, result.bytes!, { httpMetadata: { contentType: "video/mp4" } });
        const saved = await env.DB.prepare(
          "UPDATE jobs SET state='ready',video_key=?,video_ms=?,locked_until=0 WHERE session_id=? AND state='video_pending'",
        )
          .bind(key, Date.now() - job.created_at - (job.image_ms ?? 0), id)
          .run();
        if (!saved.meta.changes) {
          await env.MEDIA.delete(key);
          return;
        }
      } else
        await env.DB.prepare("UPDATE jobs SET locked_until=0 WHERE session_id=?").bind(id).run();
    }
  } catch {
    const current = await env.DB.prepare("SELECT state FROM jobs WHERE session_id=?")
      .bind(id)
      .first<{ state: string }>();
    if (current && ["image_submitting", "video_submitting"].includes(current.state)) {
      await failSession(env, id, "provider_submission_failed_or_uncertain");
      return;
    }
    // Polling a persisted Runway task never resubmits a paid generation, so give transient
    // poll errors a bounded budget (still capped overall by generationTimeoutSeconds).
    const maxAttempts =
      current?.state === "video_pending" ? Math.max(config.maxRetries, 6) : config.maxRetries;
    if (job.attempts >= maxAttempts) {
      await failSession(env, id, "generation_failed");
      return;
    }
    await env.DB.prepare("UPDATE jobs SET attempts=attempts+1,locked_until=0 WHERE session_id=?")
      .bind(id)
      .run();
  }
  await env.JOBS.send({ sessionId: id }, { delaySeconds: 10 });
}

export async function deliverKeepsakes(env: Env, id: string) {
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE session_id=? AND state='ready'")
    .bind(id)
    .first<Job>();
  const session = await getSession(env, id);
  if (
    !job ||
    session.status !== "complete" ||
    ["sent", "demo", "needs_review"].includes(job.email_state) ||
    job.email_next_at > Date.now()
  )
    return;
  // All retry attempts are inside Resend's 24-hour idempotency retention window.
  if (job.email_attempts >= 4 || Date.now() - job.created_at > 23 * 3600000) {
    await env.DB.prepare("UPDATE jobs SET email_state='needs_review' WHERE session_id=?")
      .bind(id)
      .run();
    return;
  }
  const lock = await env.DB.prepare(
    "UPDATE jobs SET email_state='sending',email_attempts=email_attempts+1,email_next_at=? WHERE session_id=? AND email_next_at<=? AND email_state NOT IN ('sent','demo','needs_review')",
  )
    .bind(Date.now() + 120000, id, Date.now())
    .run();
  if (!lock.meta.changes) return;
  const config = await configuration(env);
  const purchase = await env.DB.prepare("SELECT * FROM purchases WHERE id=?")
    .bind(session.purchase_id)
    .first<Purchase>();
  if (!purchase) return;
  try {
    await reserveCost(env, id, `${id}:email`, "email", config.emailReserve);
    const gift = JSON.parse(job.gift) as Gift;
    let html = job.email_html;
    if (!html) {
      const image = await signedMedia(env, id, "image", 86400),
        video = await signedMedia(env, id, "video", 86400);
      const setup = JSON.parse(session.setup);
      const name = setup.name;
      const wish = gift.surprise
        ? "Santa showed a wrapped surprise without revealing its contents."
        : `Christmas wish: ${escape(gift.description)}. This is a workshop interpretation, not a promise of delivery.`;
      const visitSummary = gift.surprise
        ? "Santa and your child shared a friendly Christmas visit and explored a general workshop scene. The keepsake image shows a wrapped surprise."
        : `Santa and your child shared a friendly Christmas visit about Christmas wishes. The workshop showed a playful, giant fantasy version of ${escape(gift.description)}.`;
      const fallbackNotice =
        job.error === "video_failsafe"
          ? "The video is a generic TEST FAILSAFE VIDEO, not a personalized Runway scene."
          : adultUnreviewedVideoAllowed(env) && stagingQuickTestAllowed(env)
            ? "Unreviewed adult staging quick test: image and video moderation were both skipped for private adult testing only."
            : adultUnreviewedVideoAllowed(env)
              ? "Unreviewed adult staging preview: the workshop still passed automated image moderation, while video moderation was skipped for private adult testing only."
              : "The workshop video was generated for this visit.";
      const expectation = gift.surprise
        ? "Your child saw a wrapped surprise; no particular contents were revealed or promised."
        : "Your child may expect something similar on Christmas morning. Please keep this in mind when planning your Christmas purchases.";
      html = `<p>Thank you for arranging a special visit with Santa${name ? ` for ${escape(name)}` : ""}!</p><h2>Visit summary</h2><p>${visitSummary}</p><p>${wish}</p><p>${fallbackNotice}</p><p>Conversation audio was not recorded or retained. This testing version does not offer audio-retention opt-in.</p><p><img src="${image}" width="640" alt="Workshop keepsake" /></p><p><a href="${video}">View and save workshop video</a></p><p><a href="${image}">Download photograph</a></p><p>${expectation}</p><p>Private links expire in 24 hours. Recover access on our website using your checkout email. Media is provisionally retained for ${config.retentionDays} days.</p><p>Merry Christmas from the North Pole!</p>`;
      const saved = await env.DB.prepare(
        "UPDATE jobs SET email_html=? WHERE session_id=? AND email_html IS NULL AND state='ready'",
      )
        .bind(html, id)
        .run();
      if (!saved.meta.changes) return;
    }
    const active = await env.DB.prepare(
      "SELECT j.session_id FROM jobs j JOIN sessions s ON s.id=j.session_id WHERE j.session_id=? AND j.state='ready' AND s.deleted_at IS NULL",
    )
      .bind(id)
      .first();
    if (!active) return;
    if (purchase.email === QUICK_TEST_EMAIL) {
      // Adult staging quick test: no real inbox; keepsake stays in the parent area only.
      await env.DB.prepare(
        "UPDATE jobs SET email_state='demo' WHERE session_id=? AND state='ready'",
      )
        .bind(id)
        .run();
      await env.DB.prepare("UPDATE sessions SET setup='{}' WHERE id=?").bind(id).run();
      return;
    }
    const receipt = await providers(env, config).email(
      `keepsake/${id}`,
      purchase.email,
      "Your child's visit to Santa's workshop — Parents only",
      html,
    );
    await env.DB.prepare(
      "UPDATE jobs SET email_state=?,email_provider_id=? WHERE session_id=? AND state='ready'",
    )
      .bind(mockMode(env) ? "demo" : "sent", receipt?.id ?? null, id)
      .run();
    await env.DB.prepare("UPDATE sessions SET setup='{}' WHERE id=?").bind(id).run();
  } catch {
    await env.DB.prepare(
      "UPDATE jobs SET email_state='retry',email_next_at=? WHERE session_id=? AND state='ready'",
    )
      .bind(Date.now() + 300000, id)
      .run();
  }
}

export async function maintenance(env: Env) {
  const config = await configuration(env);
  const now = Date.now();
  let failures = 0;
  const attempt = async (operation: () => Promise<unknown>) => {
    try {
      await operation();
    } catch {
      // Continue unrelated recovery and cleanup; report a failed cron at the end.
      // Do not log provider errors that may contain child details or private URLs.
      failures++;
    }
  };
  await attempt(async () => {
    const sessions = await maintenanceBatch<Session>(
      env,
      "sessions",
      (cursor) =>
        env.DB.prepare(
          "SELECT * FROM sessions WHERE status IN ('conversation','workshop') AND deleted_at IS NULL AND id>? ORDER BY id LIMIT 100",
        ).bind(cursor),
      (s) => s.id,
    );
    for (const s of sessions) await attempt(() => tickSession(env, s));
  });
  await attempt(async () => {
    const jobs = await maintenanceBatch<{ session_id: string }>(
      env,
      "jobs",
      (cursor) =>
        env.DB.prepare(
          "SELECT j.session_id FROM jobs j JOIN sessions s ON s.id=j.session_id WHERE s.deleted_at IS NULL AND j.state<>'failed' AND ((j.state<>'ready' AND j.locked_until<=?) OR (j.state='ready' AND s.status='complete' AND j.email_state NOT IN ('sent','demo','needs_review') AND j.email_next_at<=?)) AND j.session_id>? ORDER BY j.session_id LIMIT 100",
        ).bind(now, now, cursor),
      (j) => j.session_id,
    );
    for (const job of jobs) await attempt(() => env.JOBS.send({ sessionId: job.session_id }));
  });
  await attempt(async () => {
    const mail = await maintenanceBatch<{
      id: string;
      purchase_id: string;
      created_at: number;
      attempts: number;
    }>(
      env,
      "mail",
      (cursor) =>
        env.DB.prepare(
          "SELECT * FROM mail_outbox WHERE state='pending' AND next_at<=? AND id>? ORDER BY id LIMIT 50",
        ).bind(now, cursor),
      (item) => item.id,
    );
    for (const item of mail)
      await attempt(async () => {
        if (item.attempts >= 4 || now - item.created_at > 23 * 3600000) {
          await env.DB.prepare("UPDATE mail_outbox SET state='needs_review' WHERE id=?")
            .bind(item.id)
            .run();
          return;
        }
        const lock = await env.DB.prepare(
          "UPDATE mail_outbox SET next_at=?,attempts=attempts+1 WHERE id=? AND next_at<=? AND state='pending'",
        )
          .bind(now + 300000, item.id, now)
          .run();
        if (!lock.meta.changes) return;
        try {
          const p = await env.DB.prepare("SELECT * FROM purchases WHERE id=?")
            .bind(item.purchase_id)
            .first<Purchase>();
          if (p) {
            // Stable content for provider idempotency: recovery emails link to the recovery form.
            const receipt = await providers(env, config).email(
              item.id,
              p.email,
              "Your Santa visits — Parents only",
              `<p>Your Santa visits are ready.</p><p><a href="${env.APP_ORIGIN}">Open your parent area</a> and select Recover visits using this email address. A private access link will be sent to you.</p>`,
            );
            await env.DB.prepare("UPDATE mail_outbox SET email_provider_id=? WHERE id=?")
              .bind(receipt?.id ?? null, item.id)
              .run();
          }
          await env.DB.prepare("UPDATE mail_outbox SET state=? WHERE id=?")
            .bind(mockMode(env) ? "demo" : "sent", item.id)
            .run();
        } catch {
          /* Next cron retries within the bounded delivery window. */
        }
      });
  });
  await attempt(async () => {
    const expired = await maintenanceBatch<{ id: string }>(
      env,
      "deletion",
      (cursor) =>
        env.DB.prepare(
          "SELECT id FROM sessions WHERE ((created_at<? AND deleted_at IS NULL) OR (deleted_at IS NOT NULL AND EXISTS(SELECT 1 FROM jobs WHERE session_id=sessions.id))) AND id>? ORDER BY id LIMIT 100",
        ).bind(now - config.retentionDays * 86400000, cursor),
      (s) => s.id,
    );
    for (const s of expired) await attempt(() => deleteSession(env, s.id));
  });
  await attempt(() =>
    env.DB.batch([
      env.DB.prepare("DELETE FROM access_tokens WHERE expires_at<?").bind(now),
      env.DB.prepare("DELETE FROM rate_limits WHERE expires_at<?").bind(now),
      env.DB.prepare(
        "UPDATE sessions SET last_reply=NULL WHERE started_at<? AND last_reply IS NOT NULL",
      ).bind(now - 180000),
      env.DB.prepare(
        "UPDATE sessions SET turn_lock=NULL WHERE turn_locked_at<? AND turn_lock IS NOT NULL",
      ).bind(now - 60000),
    ]),
  );
  if (failures) throw new Error(`Maintenance completed with ${failures} recoverable failures`);
}
export async function deleteSession(env: Env, id: string) {
  // Revoke access and stop every job state before touching storage. Keep the job
  // as a cleanup receipt if storage fails, so cron can finish the deletion later.
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE sessions SET status=CASE WHEN status='complete' THEN status ELSE 'failed' END,ended_at=COALESCE(ended_at,?),setup='{}',gift=NULL,last_reply=NULL,deleted_at=COALESCE(deleted_at,?) WHERE id=?",
    ).bind(Date.now(), Date.now(), id),
    env.DB.prepare(
      "UPDATE jobs SET state='failed',gift='{}',email_html=NULL,email_state='needs_review',error='parent_deleted',locked_until=0 WHERE session_id=?",
    ).bind(id),
  ]);
  const job = await env.DB.prepare("SELECT image_key,video_key FROM jobs WHERE session_id=?")
    .bind(id)
    .first<Job>();
  const keys = new Set([`${id}/image.svg`, `${id}/image.png`, `${id}/video.mp4`]);
  if (job?.image_key) keys.add(job.image_key);
  if (job?.video_key) keys.add(job.video_key);
  for (const key of keys) await env.MEDIA.delete(key);
  // Preserve anonymized credit/accounting events; remove all child details and media references.
  await env.DB.prepare("DELETE FROM jobs WHERE session_id=?").bind(id).run();
}
