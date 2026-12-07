import type { Env } from "./types";
export function serviceReadiness(env: Partial<Env>) {
  const present = (name: keyof Env) => {
    const value = env[name];
    return (
      typeof value === "string" &&
      Boolean(value.trim()) &&
      !/^(replace_|select_|https:\/\/your-|https:\/\/REPLACE_)/i.test(value)
    );
  };
  const moderationProvider =
    (env.MODERATION_PROVIDER ?? "").trim().toLowerCase() ||
    (present("SIGHTENGINE_API_USER") && !present("MODERATION_URL") ? "sightengine" : "custom");
  const moderationKeys: (keyof Env)[] =
    moderationProvider === "sightengine"
      ? ["SIGHTENGINE_API_USER", "SIGHTENGINE_API_SECRET"]
      : moderationProvider === "custom"
        ? ["MODERATION_URL", "MODERATION_API_KEY"]
        : ["MODERATION_PROVIDER"];
  const services: [string, (keyof Env)[]][] = [
    ["ElevenLabs voice", ["ELEVENLABS_API_KEY"]],
    ["Runway video", ["RUNWAY_API_KEY"]],
    ["Workshop image", ["IMAGE_API_KEY", "IMAGE_BASE_URL", "IMAGE_MODEL"]],
    ["Santa conversation", ["AI_API_KEY", "AI_BASE_URL", "AI_MODEL"]],
    ["Stripe sandbox", ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]],
    ["Parent email", ["RESEND_API_KEY", "EMAIL_FROM", "RESEND_WEBHOOK_SECRET"]],
    ["Turnstile", ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"]],
    ["Administration", ["ADMIN_TOKEN", "MEDIA_SIGNING_SECRET"]],
    ["Media moderation", moderationKeys],
    ["SoulX / OpenAvatarChat GPU", ["AVATAR_SERVICE_URL", "AVATAR_SERVICE_SECRET"]],
  ];
  return {
    note: "Configuration presence only; does not verify account access or purchase API calls.",
    services: services.map(([name, keys]) => ({
      name,
      configured:
        name === "Media moderation" && !["custom", "sightengine"].includes(moderationProvider)
          ? false
          : keys.every(present),
      missing:
        name === "Media moderation" && !["custom", "sightengine"].includes(moderationProvider)
          ? [`unsupported MODERATION_PROVIDER=${moderationProvider}`]
          : keys.filter((key) => !present(key)),
    })),
    stripeMode: /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY ?? "")
      ? "sandbox"
      : /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? "")
        ? "live"
        : "unconfigured",
    liveTesting: env.LIVE_TESTING === "true",
    paymentsEnabled: env.PAYMENTS_ENABLED === "true",
    launchApproved: env.LAUNCH_APPROVED === "true",
    bindings: {
      database: Boolean(env.DB),
      privateMedia: Boolean(env.MEDIA),
      queue: Boolean(env.JOBS),
    },
  };
}
