import { register } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
import { localDatabase } from "./sqlite-d1.mjs";
register("./ts-loader.mjs", import.meta.url);
const { handleRequest } = await import("../worker/api.ts");
const { processJob, maintenance } = await import("../worker/jobs.ts");
await mkdir(".local/media", { recursive: true });
const DB = localDatabase(".local/santa.sqlite");
const mediaPath = (key) => {
  if (!/^[a-zA-Z0-9/_.-]+$/.test(key) || key.includes("..")) throw new Error("Invalid key");
  return ".local/media/" + key.replaceAll("/", "_");
};
const env = {
  DB,
  APP_MODE: "mock",
  APP_ORIGIN: process.env.APP_ORIGIN || "http://localhost:8080",
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || "local-demo-admin",
  MEDIA_SIGNING_SECRET:
    process.env.MEDIA_SIGNING_SECRET || "local-demo-signing-secret-not-for-deployment",
  MEDIA: {
    async put(key, bytes, options) {
      await writeFile(mediaPath(key), bytes);
      await writeFile(mediaPath(key) + ".json", JSON.stringify(options?.httpMetadata ?? {}));
    },
    async get(key) {
      try {
        const bytes = await readFile(mediaPath(key));
        const metadata = JSON.parse(await readFile(mediaPath(key) + ".json", "utf8"));
        return {
          body: new Response(bytes).body,
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          httpMetadata: metadata,
        };
      } catch {
        return null;
      }
    },
    async delete(key) {
      await unlink(mediaPath(key)).catch(() => {});
      await unlink(mediaPath(key) + ".json").catch(() => {});
    },
  },
  JOBS: {
    async send(body, options) {
      setTimeout(
        () => void processJob(env, body.sessionId).catch(() => {}),
        Math.min(options?.delaySeconds ?? 0, 2) * 1000,
      );
    },
  },
};
const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) {
      chunks.push(c);
      if (chunks.reduce((n, b) => n + b.length, 0) > 100000) {
        res.writeHead(413);
        res.end();
        return;
      }
    }
    const body = Buffer.concat(chunks);
    const request = new Request(`http://127.0.0.1:8788${req.url}`, {
      method: req.method,
      headers: req.headers,
      ...(body.length ? { body, duplex: "half" } : {}),
    });
    const response = await handleRequest(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    res.writeHead(500);
    res.end("Local API unavailable");
  }
});
server.listen(8788, "127.0.0.1", () =>
  console.log(
    `Mock Santa API on http://127.0.0.1:8788; frontend origin ${env.APP_ORIGIN}. No external calls.`,
  ),
);
const interval = setInterval(() => void maintenance(env).catch(() => {}), 15000);
process.on("SIGINT", () => {
  clearInterval(interval);
  server.close();
  DB.close();
  process.exit(0);
});
