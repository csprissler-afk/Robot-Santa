export interface Statement {
  bind(...values: unknown[]): Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}
export interface Database {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<unknown[]>;
}
export interface Bucket {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | string,
    options?: { httpMetadata?: { contentType: string } },
  ): Promise<unknown>;
  get(key: string): Promise<{
    body: ReadableStream;
    arrayBuffer(): Promise<ArrayBuffer>;
    httpMetadata?: { contentType?: string };
  } | null>;
  delete(key: string): Promise<void>;
}
export interface Env {
  DB: Database;
  MEDIA: Bucket;
  JOBS: { send(body: { sessionId: string }, options?: { delaySeconds?: number }): Promise<void> };
  APP_ORIGIN: string;
  APP_MODE: "mock" | "live";
  ALLOW_MOCK?: string;
  LIVE_TESTING?: string;
  PAYMENTS_ENABLED?: string;
  LAUNCH_APPROVED?: string;
  STAGING_FREE_TEST?: string;
  STAGING_QUICK_TEST?: string;
  ADULT_TESTING_UNREVIEWED_VIDEO?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  RESEND_API_KEY?: string;
  RESEND_WEBHOOK_SECRET?: string;
  EMAIL_FROM?: string;
  AI_API_KEY?: string;
  AI_BASE_URL?: string;
  AI_MODEL?: string;
  ELEVENLABS_API_KEY?: string;
  ELEVENLABS_VOICE_ID?: string;
  ELEVENLABS_MODEL?: string;
  RUNWAY_API_KEY?: string;
  IMAGE_API_KEY?: string;
  IMAGE_BASE_URL?: string;
  IMAGE_MODEL?: string;
  MODERATION_PROVIDER?: string;
  MODERATION_URL?: string;
  MODERATION_API_KEY?: string;
  SIGHTENGINE_API_USER?: string;
  SIGHTENGINE_API_SECRET?: string;
  MODERATION_MAX_INLINE_BYTES?: string;
  ADMIN_TOKEN?: string;
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_SITE_KEY?: string;
  MEDIA_SIGNING_SECRET?: string;
  BUSINESS_NAME?: string;
  SUPPORT_EMAIL?: string;
  /** HTTPS base URL of the OpenAvatarChat + SoulX-FlashHead GPU service (no trailing slash). */
  AVATAR_SERVICE_URL?: string;
  /** Shared bearer secret between this Worker and the GPU avatar service (Wrangler secret). */
  AVATAR_SERVICE_SECRET?: string;
}
export type Purchase = {
  id: string;
  email: string;
  package: "single" | "family";
  amount: number;
  credits: number;
  refunded: number;
  created_at: number;
};
export type Session = {
  id: string;
  purchase_id: string;
  credit_id: string;
  status: "reserved" | "conversation" | "workshop" | "complete" | "failed";
  setup: string;
  started_at: number | null;
  duration: number;
  silence: number;
  fallback_at: number;
  created_at: number;
  ended_at: number | null;
  turn_count: number;
  turn_lock: string | null;
  last_reply: string | null;
  gift: string | null;
  deleted_at: number | null;
};
export type Job = {
  session_id: string;
  state: string;
  gift: string;
  image_key: string | null;
  video_key: string | null;
  task_id: string | null;
  locked_until: number;
  attempts: number;
  created_at: number;
  image_ms: number | null;
  video_ms: number | null;
  email_state: string;
  email_attempts: number;
  email_next_at: number;
  email_html: string | null;
  error: string | null;
};
