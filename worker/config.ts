import { z } from "zod";
import type { Env } from "./types";
export const configSchema = z.object({
  singlePrice: z.number().int().min(50).max(100000).default(349),
  familyPrice: z.number().int().min(50).max(100000).default(1199),
  duration: z.number().int().min(30).max(180).default(180),
  conclusion: z.number().int().min(10).max(150).default(150),
  silence: z.number().int().min(3).max(30).default(9),
  fallbackAt: z.number().int().min(10).max(150).default(90),
  waitForVideo: z.boolean().default(false),
  minChatSeconds: z.number().int().min(10).max(150).default(35),
  retentionDays: z.number().int().min(1).max(90).default(30),
  creditExpiryDays: z.number().int().positive().nullable().default(null),
  dailyLimitCents: z.number().int().min(0).default(5000),
  aggregateLimitCents: z.number().int().min(0).nullable().default(500),
  // Covers the worst-case visit: maxTurns x (conversation + voice) + image + 8 s video + email.
  sessionLimitCents: z.number().int().min(0).max(1000).default(180),
  maxTurns: z.number().int().min(1).max(40).default(24),
  maxReplyChars: z.number().int().min(80).max(430).default(280),
  videoModel: z.string().min(1).max(80).default("gen4_turbo"),
  conversationModel: z.string().max(100).default(""),
  imageModel: z.string().max(100).default(""),
  voiceModel: z.string().max(100).default(""),
  imageSize: z.enum(["1536x1024", "1280x720"]).default("1536x1024"),
  videoRatio: z.enum(["1280:720", "720:1280"]).default("1280:720"),
  videoDuration: z.number().int().min(5).max(10).default(8),
  generationTimeoutSeconds: z.number().int().min(60).max(1800).default(600),
  maxRetries: z.number().int().min(0).max(2).default(1),
  maintenance: z.boolean().default(false),
  generationEnabled: z.boolean().default(true),
  conversationReserve: z.number().int().min(0).default(1),
  voiceReserve: z.number().int().min(0).default(3),
  imageReserve: z.number().int().min(0).default(10),
  videoReserve: z.number().int().min(0).default(64),
  emailReserve: z.number().int().min(0).default(1),
});
export type Config = z.infer<typeof configSchema>;
export async function configuration(env: Env): Promise<Config> {
  const row = await env.DB.prepare("SELECT value FROM configuration WHERE id = 1").first<{
    value: string;
  }>();
  return configSchema.parse(row ? JSON.parse(row.value) : {});
}
export function mockMode(env: Env) {
  const local = ["localhost", "127.0.0.1"].includes(new URL(env.APP_ORIGIN).hostname);
  if (env.APP_MODE === "mock" && !local && env.ALLOW_MOCK !== "true")
    throw new Error("Mock deployment requires explicit staging opt-in");
  return env.APP_MODE === "mock";
}
export function requireLive(env: Env) {
  if (env.APP_MODE !== "live" || (env.LIVE_TESTING !== "true" && env.LAUNCH_APPROVED !== "true"))
    throw new Error("Live providers are disabled");
}
