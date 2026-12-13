/**
 * SoulX-FlashHead + OpenAvatarChat bridge.
 *
 * Two kinds of routes live here:
 *  - Parent/browser routes (`/api/sessions/:id/avatar/config|offer`), called from the
 *    signed-in parent's browser after `parent()` + `sameOrigin` checks in api.ts.
 *  - Server-to-server routes (`/api/avatar/turn|greeting`), called only by the GPU pod with
 *    `Authorization: Bearer AVATAR_SERVICE_SECRET`. They never return signed media URLs;
 *    the browser fetches those itself from `GET /api/sessions/:id`.
 *
 * Nothing here logs child speech, setup notes, SDP bodies or secrets.
 */
import { z } from "zod";
import { CLOSING, GREETING, WORKSHOP_TRANSITION } from "../src/lib/santa/experience";
import { configuration, mockMode } from "./config";
import { equal, HttpError, rateLimit } from "./security";
import { beginSession, getSession, reserveCost, tickSession, turn } from "./service";
import type { Env, Session } from "./types";

const PLACEHOLDER = /^(replace_|select_|https:\/\/your-|https:\/\/REPLACE_)/i;
const ACTIVE = ["reserved", "conversation"];
export const OFFER_BODY_LIMIT = 32000;
export const GPU_RESPONSE_LIMIT = 64 * 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Paid GPU work (live avatar admission and ElevenLabs voice on the pod) follows the same
 * gate as every other live provider: never in mock mode, and only with LIVE_TESTING or
 * LAUNCH_APPROVED explicitly enabled (mirrors `requireLive`).
 */
export function liveAvatarAllowed(env: Env) {
  try {
    if (mockMode(env)) return false;
  } catch {
    return false;
  }
  return env.APP_MODE === "live" && (env.LIVE_TESTING === "true" || env.LAUNCH_APPROVED === "true");
}

/** Origin of the GPU pod: https, or plain http only on loopback for local development. */
export function avatarServiceOrigin(raw: string | undefined) {
  const value = (raw ?? "").trim();
  if (!value || PLACEHOLDER.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname)))
    return null;
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

export function avatarService(env: Env) {
  const url = avatarServiceOrigin(env.AVATAR_SERVICE_URL);
  const secret = (env.AVATAR_SERVICE_SECRET ?? "").trim();
  if (!url || !secret || PLACEHOLDER.test(secret)) return null;
  return { url, secret };
}

/** Bounded body read: aborts past `limit` bytes; the caller's timeout keeps running. */
async function readLimited(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new HttpError(503, "avatar_unavailable");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Authenticated JSON call to the pod. Timeout covers headers AND body; redirects are refused. */
async function gpuJson(
  service: { url: string; secret: string },
  path: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${service.url}${path}`, {
      ...init,
      // Cloudflare Workers rejects `redirect: "error"` at runtime; `manual` + `!response.ok`
      // refuses all 3xx redirects without following them (and works in both Workers & Node).
      redirect: "manual",
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        Authorization: `Bearer ${service.secret}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      console.warn(`avatar_gpu_http path=${path} status=${response.status}`);
      await response.body?.cancel().catch(() => {});
      throw new HttpError(503, "avatar_unavailable");
    }
    return JSON.parse(await readLimited(response, GPU_RESPONSE_LIMIT));
  } catch (error) {
    if (!(error instanceof HttpError)) {
      const kind =
        error instanceof Error ? `${error.name}:${error.message.slice(0, 80)}` : "unknown";
      console.warn(`avatar_gpu_err path=${path} err=${kind}`);
    }
    throw new HttpError(503, "avatar_unavailable");
  } finally {
    clearTimeout(timer);
  }
}

const iceServerSchema = z.object({
  urls: z.union([z.string().max(300), z.array(z.string().max(300)).max(8)]),
  username: z.string().max(300).optional(),
  credential: z.string().max(300).optional(),
});
const DEFAULT_ICE = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] };
const DEFAULT_TRACK = {
  audio: {
    sampleRate: 16000,
    channelCount: 1,
    autoGainControl: false,
    noiseSuppression: false,
    echoCancellation: true,
  },
};

/** Keep only the fields a browser RTCPeerConnection needs; drop anything else the pod returns. */
export function sanitizeInitConfig(raw: unknown) {
  const data = (raw ?? {}) as {
    rtc_configuration?: { iceServers?: unknown } | null;
    track_constraints?: {
      audio?: { sampleRate?: unknown; autoGainControl?: unknown; noiseSuppression?: unknown };
    };
  };
  const servers = z.array(iceServerSchema).max(8).safeParse(data.rtc_configuration?.iceServers);
  const rtcConfiguration =
    servers.success && servers.data.length
      ? {
          iceServers: servers.data.map((s) => ({
            urls: s.urls,
            ...(s.username ? { username: s.username } : {}),
            ...(s.credential ? { credential: s.credential } : {}),
          })),
        }
      : DEFAULT_ICE;
  const audio = data.track_constraints?.audio ?? {};
  const sampleRate = typeof audio.sampleRate === "number" ? audio.sampleRate : 16000;
  const trackConstraints = {
    audio: {
      ...DEFAULT_TRACK.audio,
      sampleRate: sampleRate >= 8000 && sampleRate <= 48000 ? sampleRate : 16000,
      ...(typeof audio.autoGainControl === "boolean"
        ? { autoGainControl: audio.autoGainControl }
        : {}),
      ...(typeof audio.noiseSuppression === "boolean"
        ? { noiseSuppression: audio.noiseSuppression }
        : {}),
    },
  };
  return { rtcConfiguration, trackConstraints };
}

function requireActive(s: Session) {
  if (!ACTIVE.includes(s.status)) throw new HttpError(409, "conversation_ended");
}

export async function avatarConfig(env: Env, s: Session) {
  requireActive(s);
  if (mockMode(env))
    return {
      mode: "mock" as const,
      sessionId: s.id,
      rtcConfiguration: { iceServers: [] },
      trackConstraints: { audio: { sampleRate: 16000, channelCount: 1, echoCancellation: true } },
    };
  const service = liveAvatarAllowed(env) ? avatarService(env) : null;
  if (!service) throw new HttpError(503, "avatar_unavailable");
  const raw = await gpuJson(service, "/openavatarchat/initconfig", { method: "GET" }, 10000);
  return { mode: "webrtc" as const, sessionId: s.id, ...sanitizeInitConfig(raw) };
}

export const offerSchema = z.object({
  sdp: z.string().min(10).max(OFFER_BODY_LIMIT),
  type: z.literal("offer"),
});

/** fastrtc frees its single slot ~30 s after an abandoned peer; one short retry rides out races. */
export const AVATAR_BUSY_RETRY_MS = 3000;
type GpuAnswer = {
  sdp?: unknown;
  type?: unknown;
  status?: unknown;
  meta?: { error?: unknown } | null;
} | null;
const gpuBusy = (answer: GpuAnswer) =>
  answer?.status === "failed" && answer.meta?.error === "concurrency_limit_reached";

export async function avatarOffer(
  env: Env,
  s: Session,
  data: z.infer<typeof offerSchema>,
  options: { busyRetryMs?: number } = {},
) {
  requireActive(s);
  await rateLimit(env, `avatar-offer:${s.id}`, 10);
  if (mockMode(env)) {
    const started = await beginSession(env, s);
    return {
      mode: "mock" as const,
      sdp: "mock-sdp-answer",
      type: "answer" as const,
      sessionId: s.id,
      startedAt: started.started_at,
      duration: started.duration,
    };
  }
  const service = liveAvatarAllowed(env) ? avatarService(env) : null;
  if (!service) throw new HttpError(503, "avatar_unavailable");
  // The GPU must accept the call BEFORE the visit clock starts, so a busy or offline pod
  // never consumes the child's visit. webrtc_id is always the server-side session id.
  const offer = () =>
    gpuJson(
      service,
      "/webrtc/offer",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sdp: data.sdp, type: "offer", webrtc_id: s.id }),
      },
      15000,
    ) as Promise<GpuAnswer>;
  let answer = await offer();
  if (gpuBusy(answer)) {
    // A busy pod never starts the visit clock; wait once for a stale peer to be released.
    await new Promise((resolve) =>
      setTimeout(resolve, options.busyRetryMs ?? AVATAR_BUSY_RETRY_MS),
    );
    answer = await offer();
    if (gpuBusy(answer)) throw new HttpError(503, "avatar_busy");
  }
  if (
    answer?.type !== "answer" ||
    typeof answer.sdp !== "string" ||
    answer.sdp.length < 10 ||
    answer.sdp.length > 64000 ||
    answer.status === "failed"
  )
    throw new HttpError(503, "avatar_unavailable");
  // Re-read: a reconnect may arrive after the session already started.
  const current = await getSession(env, s.id);
  requireActive(current);
  const started = await beginSession(env, current);
  return {
    mode: "webrtc" as const,
    sdp: answer.sdp,
    type: "answer" as const,
    sessionId: s.id,
    startedAt: started.started_at,
    duration: started.duration,
  };
}

/** Fail-closed bearer check for the server-to-server bridge routes. */
export function requireAvatarBridge(request: Request, env: Env) {
  const secret = (env.AVATAR_SERVICE_SECRET ?? "").trim();
  if (!secret || PLACEHOLDER.test(secret)) throw new HttpError(503, "avatar_bridge_disabled");
  const header = request.headers.get("Authorization") ?? "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!supplied || !equal(supplied, secret)) throw new HttpError(401, "avatar_unauthorized");
  // Authenticated, but paid GPU work is off unless live providers are explicitly enabled.
  if (!liveAvatarAllowed(env)) throw new HttpError(503, "avatar_bridge_disabled");
}

const sessionId = z.string().regex(/^[a-f0-9]{64}$/);
export const bridgeTurnSchema = z.object({
  sessionId,
  text: z.string().max(350),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(430) }))
    .max(8),
  continuation: z.boolean().default(false),
});
export const bridgeGreetingSchema = z.object({ sessionId });

/**
 * Reserve ElevenLabs spend for audio synthesized on the GPU pod. Never throws.
 * `reuse` makes the key idempotent: an already-reserved key still authorizes voice
 * (used for greeting retries) instead of reserving a second time.
 */
async function reserveVoice(env: Env, sessionId: string, key: string, reuse = false) {
  if (!liveAvatarAllowed(env)) return false;
  const config = await configuration(env);
  try {
    if (await reserveCost(env, sessionId, key, "voice", config.voiceReserve)) return true;
    if (!reuse) return false;
    const existing = await env.DB.prepare("SELECT id FROM costs WHERE id=? AND session_id=?")
      .bind(key, sessionId)
      .first();
    return Boolean(existing);
  } catch {
    // 429 spending_limit: captions continue, voice stops. Caps are never exceeded.
    return false;
  }
}

async function freshSession(env: Env, id: string) {
  try {
    return await getSession(env, id);
  } catch {
    return null; // deleted or missing
  }
}

async function remainingSeconds(env: Env, id: string) {
  try {
    const state = await tickSession(env, await getSession(env, id));
    return Math.max(0, Math.round(state.phase.remaining));
  } catch {
    return 0;
  }
}

const closingReply = (speak: boolean) => ({
  reply: CLOSING,
  done: true,
  readyForWorkshop: false,
  speak,
  remaining: 0,
});

export async function bridgeTurn(env: Env, data: z.infer<typeof bridgeTurnSchema>) {
  const s = await getSession(env, data.sessionId);
  await rateLimit(env, `turn:${s.id}`, 30);
  // Santa already said goodbye (or the workshop line): never start another turn, never re-voice.
  if (s.last_reply === CLOSING || s.last_reply === WORKSHOP_TRANSITION)
    return {
      reply: "",
      done: true,
      readyForWorkshop: s.last_reply === WORKSHOP_TRANSITION,
      speak: false,
      remaining: 0,
    };
  let result: Awaited<ReturnType<typeof turn>>;
  try {
    result = await turn(env, s, data.text, data.history, data.continuation);
  } catch (error) {
    if (error instanceof HttpError && error.code === "conversation_ended") {
      // Ended, refunded or deleted while the model was answering: silent closing only.
      if ((error as HttpError & { revoked?: boolean }).revoked) return closingReply(false);
      // Re-read: a refunded, failed or deleted visit never gets a voiced closing. A naturally
      // ended visit is voiced at most once (fixed idempotent cost id).
      const current = await freshSession(env, s.id);
      const speak =
        current !== null && ["conversation", "workshop"].includes(current.status)
          ? await reserveVoice(env, s.id, `${s.id}:avatar-voice:closing`)
          : false;
      return closingReply(speak);
    }
    throw error;
  }
  // Revocation (delete, refund, parent end) can land while the model was answering.
  const current = await freshSession(env, s.id);
  if (!current || current.status !== "conversation") return closingReply(false);
  const closing = "closing" in result && result.closing === true;
  // The closing line shares the conversation_ended key, so it is voiced at most once per visit.
  const speak = await reserveVoice(
    env,
    s.id,
    closing ? `${s.id}:avatar-voice:closing` : `${s.id}:avatar-voice:${current.turn_count}`,
  );
  return {
    reply: result.text,
    done: closing,
    readyForWorkshop: Boolean(result.transitionToWorkshop),
    speak,
    remaining: await remainingSeconds(env, s.id),
  };
}

/** First name only, letters/spaces/hyphens/apostrophes; never parent notes. */
export function safeFirstName(name: unknown) {
  if (typeof name !== "string") return "";
  const cleaned = name.trim().split(/\s+/)[0] ?? "";
  return /^[\p{L}][\p{L}'-]{0,19}$/u.test(cleaned) ? cleaned : "";
}

export function personalizedGreeting(name: string) {
  return name ? GREETING.replace("Merry Christmas!", `Merry Christmas, ${name}!`) : GREETING;
}

export async function bridgeGreeting(env: Env, data: z.infer<typeof bridgeGreetingSchema>) {
  const s = await getSession(env, data.sessionId);
  requireActive(s);
  await rateLimit(env, `avatar-greeting:${s.id}`, 3, 600000);
  let name = "";
  try {
    name = safeFirstName((JSON.parse(s.setup) as { name?: unknown }).name);
  } catch {
    name = "";
  }
  // One idempotent reservation per visit: client retries and reconnects never double-reserve.
  const speak = await reserveVoice(env, s.id, `${s.id}:avatar-greeting`, true);
  return { greeting: personalizedGreeting(name), speak };
}
