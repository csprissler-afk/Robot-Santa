import {
  CLOSING,
  FILLERS,
  GREETING,
  conversationPhase,
  identifyGift,
  surpriseGift,
  type Gift,
  type ParentSetup,
} from "../src/lib/santa/experience";
import { storybook, retrieve, type Turn } from "../src/lib/santa/storybook";
import type { Config } from "./config";
import { configuration, mockMode } from "./config";
import type { Env, Session, Job } from "./types";
import { HttpError, token } from "./security";
import { providers } from "./providers";

export async function reserveCost(
  env: Env,
  sessionId: string,
  id: string,
  kind: string,
  cents: number,
) {
  try {
    const result = await env.DB.prepare(
      "INSERT OR IGNORE INTO costs(id,session_id,day,kind,reserved_cents,created_at) VALUES(?,?,?,?,?,?)",
    )
      .bind(
        id,
        sessionId,
        new Date().toISOString().slice(0, 10),
        kind,
        mockMode(env) ? 0 : cents,
        Date.now(),
      )
      .run();
    return result.meta.changes === 1;
  } catch {
    throw new HttpError(429, "spending_limit");
  }
}
export async function recordUsage(env: Env, id: string, usage: unknown) {
  await env.DB.prepare("UPDATE costs SET usage_json=? WHERE id=?")
    .bind(JSON.stringify(usage ?? {}), id)
    .run();
}
export async function getSession(env: Env, id: string, purchaseId?: string) {
  const s = await env.DB.prepare(
    "SELECT * FROM sessions WHERE id=?" + (purchaseId ? " AND purchase_id=?" : ""),
  )
    .bind(...(purchaseId ? [id, purchaseId] : [id]))
    .first<Session>();
  if (!s || s.deleted_at) throw new HttpError(404, "visit_not_found");
  return s;
}
export async function reserveSession(
  env: Env,
  purchaseId: string,
  requestId: string,
  setup: ParentSetup,
  config: Config,
) {
  if (config.maintenance) throw new HttpError(503, "maintenance");
  const existing = await env.DB.prepare(
    "SELECT * FROM sessions WHERE purchase_id=? AND (request_id=? OR status IN ('reserved','conversation','workshop')) ORDER BY created_at DESC LIMIT 1",
  )
    .bind(purchaseId, requestId)
    .first<Session>();
  if (existing) return existing;
  const id = token();
  try {
    await env.DB.prepare(
      "INSERT INTO sessions(id,purchase_id,credit_id,request_id,setup,duration,silence,fallback_at,created_at) SELECT ?,?,id,?,?,?,?,?,? FROM credits WHERE purchase_id=? AND state='available' AND (expires_at IS NULL OR expires_at>?) ORDER BY ordinal LIMIT 1",
    )
      .bind(
        id,
        purchaseId,
        requestId,
        JSON.stringify(setup),
        config.duration,
        config.silence,
        Math.min(config.fallbackAt, config.duration - 10),
        Date.now(),
        purchaseId,
        Date.now(),
      )
      .run();
  } catch {
    const winner = await env.DB.prepare(
      "SELECT * FROM sessions WHERE purchase_id=? AND status IN ('reserved','conversation','workshop')",
    )
      .bind(purchaseId)
      .first<Session>();
    if (winner) return winner;
    throw new HttpError(409, "credit_unavailable");
  }
  const s = await getSession(env, id, purchaseId);
  return s;
}
export async function beginSession(env: Env, s: Session) {
  if (s.status === "reserved")
    await env.DB.prepare(
      "UPDATE sessions SET started_at=?,status='conversation' WHERE id=? AND started_at IS NULL AND status='reserved'",
    )
      .bind(Date.now(), s.id)
      .run();
  s = await getSession(env, s.id);
  const approved = JSON.parse(s.setup).approvedGift;
  if (approved) await commitGift(env, s, identifyGift(approved, true) ?? surpriseGift());
  try {
    await env.JOBS.send({ sessionId: s.id }, { delaySeconds: s.fallback_at });
  } catch {
    /* Cron is the enqueue recovery path. */
  }
  return s;
}
export async function commitGift(env: Env, s: Session, gift: Gift) {
  const config = await configuration(env);
  if (s.status === "failed") return;
  if (!config.generationEnabled) {
    await failSession(env, s.id, "generation_paused");
    return;
  }
  // In one transaction the immutable media choice and durable outbox job are committed.
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO jobs(session_id,gift,created_at) SELECT id,?,? FROM sessions WHERE id=? AND status IN ('conversation','workshop')",
    ).bind(JSON.stringify(gift), Date.now(), s.id),
    env.DB.prepare(
      "UPDATE sessions SET gift=(SELECT gift FROM jobs WHERE session_id=?) WHERE id=? AND gift IS NULL",
    ).bind(s.id, s.id),
  ]);
  // Cron republishes pending jobs if enqueue fails after the database commit.
  try {
    await env.JOBS.send({ sessionId: s.id });
  } catch {
    /* Durable jobs table is the outbox. */
  }
}
export async function tickSession(env: Env, s: Session) {
  const phase = conversationPhase(
    s.started_at,
    Date.now(),
    s.duration,
    Math.min(150, s.duration - 15),
  );
  if (s.status === "conversation" && phase.elapsed >= s.fallback_at && !s.gift)
    await commitGift(env, s, surpriseGift());
  if (s.status === "conversation" && phase.ended) {
    await env.DB.prepare(
      "UPDATE sessions SET status='workshop',ended_at=started_at+duration*1000,last_reply=NULL,turn_lock=NULL WHERE id=? AND status='conversation'",
    )
      .bind(s.id)
      .run();
    if (!s.gift) await commitGift(env, await getSession(env, s.id), surpriseGift());
  }
  s = await getSession(env, s.id);
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE session_id=?").bind(s.id).first<Job>();
  if (s.status === "workshop" && job?.state === "ready") {
    await env.DB.prepare(
      "UPDATE sessions SET status='complete',setup=?,last_reply=NULL WHERE id=? AND status='workshop'",
    )
      .bind(JSON.stringify({ name: JSON.parse(s.setup).name ?? "" }), s.id)
      .run();
    s = await getSession(env, s.id);
  }
  return { session: s, job, phase };
}
export async function turn(
  env: Env,
  s: Session,
  text: string,
  history: Turn[],
  continuation = false,
) {
  const config = await configuration(env);
  s = (await tickSession(env, s)).session;
  const phase = conversationPhase(
    s.started_at,
    Date.now(),
    s.duration,
    Math.min(config.conclusion, s.duration - 15),
  );
  if (s.status !== "conversation" || phase.ended) throw new HttpError(409, "conversation_ended");
  const lock = token();
  const acquired = await env.DB.prepare(
    "UPDATE sessions SET turn_lock=?,turn_locked_at=?,turn_count=turn_count+1 WHERE id=? AND turn_lock IS NULL AND turn_count<? AND status='conversation'",
  )
    .bind(lock, Date.now(), s.id, config.maxTurns)
    .run();
  if (!acquired.meta.changes) throw new HttpError(409, "turn_busy_or_limit");
  try {
    const setup = JSON.parse(s.setup) as ParentSetup;
    const answeringGiftQuestion =
      s.turn_count === 0 ||
      /(?:what|which).*(?:christmas|gift|wish|most excited)/i.test(s.last_reply ?? "");
    let candidate: Gift | null = null;
    if (!s.gift && !setup.approvedGift && !continuation) {
      candidate = identifyGift(text, false, answeringGiftQuestion);
      if (candidate && candidate.confidence >= 0.8) {
        await commitGift(env, s, candidate);
        // Give Santa the actual committed scene on this same turn, including if
        // the background fallback won the race to choose the gift.
        s.gift = (await getSession(env, s.id)).gift;
      }
    }
    let answer = phase.ending
      ? CLOSING
      : continuation
        ? FILLERS[s.turn_count % FILLERS.length]
        : "";
    if (
      !answer &&
      !s.gift &&
      !candidate &&
      /\b(and|or)\b/i.test(text) &&
      (answeringGiftQuestion || /\b(want|wish|like)\b/i.test(text))
    )
      answer = "Those sound like wonderful ideas. Which one are you most excited about?";
    if (!answer) {
      try {
        if (
          !(await reserveCost(
            env,
            s.id,
            `${s.id}:turn:${s.turn_count}`,
            "conversation",
            config.conversationReserve,
          ))
        )
          throw new HttpError(409, "duplicate_turn");
        const result = await providers(env, config).conversation(
          text,
          history,
          setup,
          phase.ending,
          s.gift ? JSON.parse(s.gift) : null,
        );
        answer = result.text;
        await recordUsage(env, `${s.id}:turn:${s.turn_count}`, result.usage);
      } catch {
        answer = storybook(text, history, retrieve(text, ""));
      }
    }
    if (conversationPhase(s.started_at, Date.now(), s.duration).remaining < 8) answer = CLOSING;
    if (conversationPhase(s.started_at, Date.now(), s.duration).ended)
      throw new HttpError(409, "conversation_ended");
    await env.DB.prepare(
      "UPDATE sessions SET last_reply=? WHERE id=? AND turn_lock=? AND status='conversation'",
    )
      .bind(answer, s.id, lock)
      .run();
    return { text: answer, mode: mockMode(env) ? "storybook" : "ai" };
  } finally {
    await env.DB.prepare("UPDATE sessions SET turn_lock=NULL WHERE id=? AND turn_lock=?")
      .bind(s.id, lock)
      .run();
  }
}
export async function voice(env: Env, s: Session, text: string) {
  const config = await configuration(env);
  const fixed = [GREETING, CLOSING, ...FILLERS].includes(text);
  const phase = conversationPhase(s.started_at, Date.now(), s.duration);
  if (s.status !== "conversation" && !(s.status === "reserved" && text === GREETING))
    throw new HttpError(409, "conversation_ended");
  if (phase.ended || (!fixed && text !== s.last_reply))
    throw new HttpError(403, "voice_not_authorized");
  if (phase.remaining < 8 && text !== CLOSING) return { audio: "", mode: "browser" };
  // Optional owner-generated static ElevenLabs clips: stored privately, never generated on a cache miss.
  if (fixed) {
    const index = [GREETING, CLOSING, ...FILLERS].indexOf(text);
    const clip = await env.MEDIA.get(`fillers/${index}.mp3`);
    if (clip) {
      const bytes = new Uint8Array(await clip.arrayBuffer());
      let raw = "";
      for (const b of bytes) raw += String.fromCharCode(b);
      return { audio: btoa(raw), mode: "elevenlabs" };
    }
  }
  const { hash } = await import("./security");
  const operation = `${s.id}:voice:${await hash(text)}`;
  // Replayed requests never purchase a second synthesis. Browser voice remains a safe fallback.
  try {
    if (!(await reserveCost(env, s.id, operation, "voice", config.voiceReserve)))
      return { audio: "", mode: "browser" };
    const result = await providers(env, config).voice(text);
    await recordUsage(env, operation, result.usage);
    return result;
  } catch {
    return { audio: "", mode: "browser" };
  }
}
export async function failSession(env: Env, id: string, reason: string) {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE jobs SET state='failed',error=?,locked_until=0 WHERE session_id=? AND state<>'ready'",
    ).bind(reason, id),
    env.DB.prepare(
      "UPDATE sessions SET status='failed',ended_at=?,last_reply=NULL,setup='{}' WHERE id=? AND status NOT IN ('complete','failed')",
    ).bind(Date.now(), id),
  ]);
}
