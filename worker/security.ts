import type { Env, Purchase } from "./types";
export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}
export function token() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
export async function hash(value: string) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
export async function hmac(secret: string, value: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return Array.from(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
export function equal(a: string, b: string) {
  if (a.length !== b.length) return false;
  let n = 0;
  for (let i = 0; i < a.length; i++) n |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return n === 0;
}
export function cookie(name: string, value: string, origin: string, age = 604800) {
  return `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${origin.startsWith("https:") ? "; Secure" : ""}`;
}
export function readCookie(request: Request, name: string) {
  return (
    request.headers
      .get("cookie")
      ?.split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith(name + "="))
      ?.slice(name.length + 1) ?? ""
  );
}
export async function parent(request: Request, env: Env): Promise<Purchase> {
  const value = readCookie(request, "santa_parent");
  const purchase = await env.DB.prepare(
    "SELECT p.* FROM purchases p JOIN access_tokens t ON t.purchase_id=p.id WHERE t.hash=? AND t.purpose='parent' AND t.expires_at>? AND t.used_at IS NULL",
  )
    .bind(await hash(value), Date.now())
    .first<Purchase>();
  if (!value || !purchase) throw new HttpError(401, "parent_access_required");
  return purchase;
}
export async function parentCookie(env: Env, purchaseId: string) {
  const value = token();
  await env.DB.prepare(
    "INSERT INTO access_tokens(hash,purchase_id,purpose,expires_at) VALUES(?,?,'parent',?)",
  )
    .bind(await hash(value), purchaseId, Date.now() + 7 * 86400000)
    .run();
  return cookie("santa_parent", value, env.APP_ORIGIN);
}
export async function recoveryLink(env: Env, purchaseId: string) {
  const value = token();
  await env.DB.prepare(
    "INSERT INTO access_tokens(hash,purchase_id,purpose,expires_at) VALUES(?,?,'recovery',?)",
  )
    .bind(await hash(value), purchaseId, Date.now() + 15 * 60000)
    .run();
  return `${env.APP_ORIGIN}/#access=${value}`;
}
export async function signedMedia(
  env: Env,
  sessionId: string,
  kind: "image" | "video",
  ttl = 3600,
) {
  if (!env.MEDIA_SIGNING_SECRET) throw new Error("Media signing secret missing");
  const expires = Date.now() + ttl * 1000;
  const signature = await hmac(env.MEDIA_SIGNING_SECRET, `${sessionId}:${kind}:${expires}`);
  return `${env.APP_ORIGIN}/api/media/${sessionId}/${kind}?expires=${expires}&signature=${signature}`;
}
export async function rateLimit(env: Env, key: string, max = 20, windowMs = 60000) {
  const now = Date.now();
  const bucket = `${key}:${Math.floor(now / windowMs)}`;
  const result = await env.DB.prepare(
    "INSERT INTO rate_limits(key,count,expires_at) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1 WHERE count<? RETURNING count",
  )
    .bind(bucket, now + windowMs, max)
    .first();
  if (!result) throw new HttpError(429, "please_wait");
}
export function sameOrigin(request: Request, env: Env) {
  if (request.headers.get("origin") !== env.APP_ORIGIN) throw new HttpError(403, "origin_denied");
}
export async function stripeEvent(
  raw: string,
  signature: string,
  secret: string,
  now = Date.now(),
) {
  const parts = signature.split(",").map((p) => p.split("="));
  const time = parts.find((p) => p[0] === "t")?.[1] ?? "";
  if (!/^\d+$/.test(time) || Math.abs(now / 1000 - Number(time)) > 300)
    throw new HttpError(400, "invalid_signature");
  const expected = await hmac(secret, `${time}.${raw}`);
  if (!parts.some((p) => p[0] === "v1" && equal(p[1] ?? "", expected)))
    throw new HttpError(400, "invalid_signature");
  return JSON.parse(raw);
}
