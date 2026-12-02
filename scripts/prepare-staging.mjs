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
  })
  .refine(
    (v) => v.hostname === v.zoneName || v.hostname.endsWith("." + v.zoneName),
    "Hostname must belong to the configured zone",
  );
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
  api.vars = {
    ...api.vars,
    APP_ORIGIN: `https://${settings.hostname}`,
    APP_MODE: "mock",
    ALLOW_MOCK: "true",
    LIVE_TESTING: "false",
    PAYMENTS_ENABLED: "false",
    LAUNCH_APPROVED: "false",
    BUSINESS_NAME: settings.businessName,
    SUPPORT_EMAIL: settings.supportEmail,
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
    "Prepared .local/deployment/api.json and frontend.json. No resources created and nothing deployed. Protect the staging hostname with Cloudflare Access before publishing.",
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
