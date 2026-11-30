import { handleRequest } from "./api";
import { maintenance, processJob } from "./jobs";
import type { Env } from "./types";
export default {
  fetch: handleRequest,
  async queue(
    batch: {
      messages: {
        body: { sessionId: string };
        ack(): void;
        retry(options?: { delaySeconds: number }): void;
      }[];
    },
    env: Env,
  ) {
    for (const message of batch.messages) {
      try {
        await processJob(env, message.body.sessionId);
        message.ack();
      } catch {
        message.retry({ delaySeconds: 30 });
      }
    }
  },
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) {
    ctx.waitUntil(maintenance(env));
  },
};
