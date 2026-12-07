import { mkdir, readFile, writeFile } from "node:fs/promises";
import ts from "typescript";
import { z } from "zod";

// This writes reviewable configs only. It never creates resources or deploys.
const hostname = z
  .string()
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/)
  .refine((v) => !v.endsWith(".example"));
const resource = z.string().regex(/^[a-z0-9][a-z0-9-]{2,62}$/);
const schema = z
  .object({
    accountId: z.string().regex(/^[a-f0-9]{32}$/),
    hostname,
    zoneName: hostname,
    databaseId: z.uuid(),
    databaseName: resource,
    bucketName: resource,
    queueName: resource,
    deadLetterQueueName: resource,
    businessName: z.string().min(1).max(100),
    supportEmail: z.union([z.email(), z.literal("")]),
    turnstileSiteKey: z.string().max(120).optional().default(""),
    emailFrom: z.string().max(200).optional().default(""),
    aiBaseUrl: z.string().max(200).optional().default(""),
    aiModel: z.string().max(100).optional().default(""),
    imageBaseUrl: z.string().max(200).optional().default(""),
    imageModel: z.string().max(100).optional().default(""),
    moderationProvider: z.string().max(40).optional().default(""),
  })
  .refine(
    (v) => v.hostname === v.zoneName || v.hostname.endsWith("." + v.zoneName),
    "Hostname must belong to the configured zone",
  );
const modeFlagIndex = process.argv.indexOf("--mode");
const requestedMode = modeFlagIndex >= 0 ? process.argv[modeFlagIndex + 1] : "mock";
if (!["mock", "live-testing", "live-testing-free"].includes(requestedMode))
  throw new Error(
    "Unsupported --mode. Use 'mock' (default), 'live-testing', or 'live-testing-free'.",
  );
const liveTesting = requestedMode === "live-testing" || requestedMode === "live-testing-free";
const freeTestPass = requestedMode === "live-testing-free";
const adultUnreviewedVideo = freeTestPass && process.argv.includes("--adult-unreviewed-video");

try {
  const settings = schema.parse(JSON.parse(await readFile(".local/staging.json", "utf8")));
  const load = async (file) => {
    const result = ts.parseConfigFileTextToJson(file, await readFile(file, "utf8"));
    if (result.error) throw new Error("Invalid base Wrangler configuration");
    return result.config;
  };
  const api = await load("wrangler.api.jsonc");
  const web = await load("wrangler.frontend.jsonc");
  for (const config of [api, web]) {
    config.account_id = settings.accountId;
    config.workers_dev = false;
    config.preview_urls = false;
    config.$schema = "../../node_modules/wrangler/config-schema.json";
    config.main = "../../" + config.main;
  }
  api.routes = [{ pattern: `${settings.hostname}/api/*`, zone_name: settings.zoneName }];
  web.routes = [{ pattern: `${settings.hostname}/*`, zone_name: settings.zoneName }];
  web.assets.directory = "../../.output/public";
  web.vars = {
    ...web.vars,
    ENABLE_LEGACY_UNMETERED_DEMO: "false",
    LAUNCH_APPROVED: "false",
  };
  api.vars = {
    ...api.vars,
    APP_ORIGIN: `https://${settings.hostname}`,
    APP_MODE: liveTesting ? "live" : "mock",
    ALLOW_MOCK: liveTesting ? "false" : "true",
    LIVE_TESTING: liveTesting ? "true" : "false",
    PAYMENTS_ENABLED: requestedMode === "live-testing" ? "true" : "false",
    STAGING_FREE_TEST: freeTestPass ? "true" : "false",
    ADULT_TESTING_UNREVIEWED_VIDEO: adultUnreviewedVideo ? "true" : "false",
    LAUNCH_APPROVED: "false",
    BUSINESS_NAME: settings.businessName,
    SUPPORT_EMAIL: settings.supportEmail,
    ...(settings.turnstileSiteKey ? { TURNSTILE_SITE_KEY: settings.turnstileSiteKey } : {}),
    ...(settings.emailFrom ? { EMAIL_FROM: settings.emailFrom } : {}),
    ...(settings.aiBaseUrl ? { AI_BASE_URL: settings.aiBaseUrl } : {}),
    ...(settings.aiModel ? { AI_MODEL: settings.aiModel } : {}),
    ...(settings.imageBaseUrl ? { IMAGE_BASE_URL: settings.imageBaseUrl } : {}),
    ...(settings.imageModel ? { IMAGE_MODEL: settings.imageModel } : {}),
    ...(settings.moderationProvider ? { MODERATION_PROVIDER: settings.moderationProvider } : {}),
  };
  api.d1_databases = [
    {
      binding: "DB",
      database_name: settings.databaseName,
      database_id: settings.databaseId,
      migrations_dir: "../../migrations",
    },
  ];
  api.r2_buckets = [{ binding: "MEDIA", bucket_name: settings.bucketName }];
  api.queues.producers[0].queue = settings.queueName;
  api.queues.consumers[0].queue = settings.queueName;
  api.queues.consumers[0].dead_letter_queue = settings.deadLetterQueueName;
  await mkdir(".local/deployment", { recursive: true });
  await writeFile(".local/deployment/api.json", JSON.stringify(api, null, 2));
  await writeFile(".local/deployment/frontend.json", JSON.stringify(web, null, 2));
  console.log(
    `Prepared .local/deployment/api.json and frontend.json (mode: ${requestedMode}, LAUNCH_APPROVED=false). No resources created and nothing deployed. Protect the staging hostname with Cloudflare Access before publishing.`,
  );
  console.log(
    `Review existing resources and proxied DNS for ${settings.hostname}, then apply D1 migrations before deploying the API.`,
  );
} catch (error) {
  console.error(
    error.code === "ENOENT"
      ? "Copy staging.example.json to .local/staging.json and fill in your existing Cloudflare resource identifiers first."
      : error instanceof z.ZodError
        ? "Staging settings are incomplete or invalid. Check account ID, hostname, zone, D1 UUID and resource names."
        : error.message,
  );
  process.exitCode = 1;
}
