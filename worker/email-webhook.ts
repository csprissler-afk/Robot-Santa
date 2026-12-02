import { z } from "zod";
import { equal, HttpError } from "./security";
import type { Env } from "./types";

// Svix signing protocol used by Resend; verify the original bytes before parsing.
export async function verifyEmailEvent(
  raw: string,
  headers: Headers,
  secret: string,
  now = Date.now(),
) {
  const id = headers.get("svix-id") ?? "";
  const timestamp = headers.get("svix-timestamp") ?? "";
  if (
    !id ||
    id.length > 200 ||
    !/^\d+$/.test(timestamp) ||
    Math.abs(now / 1000 - Number(timestamp)) > 300
  )
    throw new HttpError(400, "invalid_email_signature");
  let secretBytes: Uint8Array<ArrayBuffer>;
  try {
    secretBytes = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  } catch {
    throw new HttpError(503, "email_webhook_configuration");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${raw}`)),
  );
  const expected = btoa(String.fromCharCode(...bytes));
  if (
    !(headers.get("svix-signature") ?? "")
      .split(" ")
      .some((part) => part.startsWith("v1,") && equal(part.slice(3), expected))
  )
    throw new HttpError(400, "invalid_email_signature");
  return { id, event: JSON.parse(raw) };
}
export async function receiveEmailEvent(request: Request, env: Env) {
  if (!env.RESEND_WEBHOOK_SECRET || env.APP_MODE !== "live")
    throw new HttpError(503, "webhook_disabled");
  const raw = await request.text();
  if (raw.length > 100000) throw new HttpError(413, "request_too_large");
  const { id, event } = await verifyEmailEvent(raw, request.headers, env.RESEND_WEBHOOK_SECRET);
  const parsed = z
    .object({
      type: z.string(),
      created_at: z.string(),
      data: z.object({ email_id: z.string().min(1).max(200) }),
    })
    .parse(event);
  if (
    ![
      "email.sent",
      "email.delivered",
      "email.delivery_delayed",
      "email.bounced",
      "email.complained",
      "email.failed",
      "email.suppressed",
    ].includes(parsed.type)
  )
    return;
  const occurred = Date.parse(parsed.created_at);
  if (!Number.isFinite(occurred)) throw new HttpError(400, "invalid_email_event");
  // Retain delivery metadata only, never recipient addresses, subjects or content.
  await env.DB.prepare(
    "INSERT OR IGNORE INTO email_events(id,email_id,type,occurred_at,received_at) VALUES(?,?,?,?,?)",
  )
    .bind(id, parsed.data.email_id, parsed.type, occurred, Date.now())
    .run();
}
