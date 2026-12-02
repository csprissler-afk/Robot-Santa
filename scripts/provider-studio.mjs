import { register } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { createStudio, validRunId } from "./provider-studio-core.mjs";
register("./ts-loader.mjs", import.meta.url);
const { providers } = await import("../worker/providers.ts");
const { configSchema } = await import("../worker/config.ts");
const { identifyGift, surpriseGift, GREETING } = await import("../src/lib/santa/experience.ts");
const port = 8789;
const origin = `http://127.0.0.1:${port}`;
const token = randomBytes(32).toString("hex");
const configured = (name) =>
  Boolean(process.env[name] && !/^(replace_|select_|https:\/\/your-)/.test(process.env[name]));
const config = configSchema.parse({
  voiceModel: process.env.ELEVENLABS_MODEL || "eleven_v3",
  videoModel: "gen4_turbo",
});
const env = {
  ...process.env,
  APP_ORIGIN: origin,
  APP_MODE: "live",
  LIVE_TESTING: "true",
  LAUNCH_APPROVED: "false",
};
const maxRuns = Number(process.env.STUDIO_MAX_RUNS || 10);
if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 100)
  throw new Error("STUDIO_MAX_RUNS must be 1–100");
const studio = createStudio({
  root: resolve(".local/provider-studio"),
  provider: providers(env, config),
  maxRuns,
});
const state = () => ({
  token,
  greeting: GREETING,
  maxRuns,
  voiceReady: configured("ELEVENLABS_API_KEY"),
  imageReady: ["IMAGE_API_KEY", "IMAGE_BASE_URL", "IMAGE_MODEL"].every(configured),
  videoReady: configured("RUNWAY_API_KEY"),
  voiceModel: config.voiceModel,
  videoModel: config.videoModel,
});
const server = createServer(async (request, response) => {
  const send = (status, data) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(data));
  };
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  if (request.headers.host !== `127.0.0.1:${port}`)
    return send(403, { error: "Open the studio using its 127.0.0.1 address." });
  const url = new URL(request.url, origin);
  try {
    if (request.method === "GET" && url.pathname === "/") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'",
      });
      return response.end(await readFile(new URL("./provider-studio.html", import.meta.url)));
    }
    if (request.method === "GET" && url.pathname === "/api/status")
      return send(200, { ...state(), runs: await studio.list() });
    const asset = /^\/assets\/([a-f0-9-]{36})\/(speech\.mp3|workshop\.png|workshop\.mp4)$/.exec(
      url.pathname,
    );
    if (request.method === "GET" && asset) {
      const report = await studio.read(asset[1]);
      if (report.status !== "ready" || report.asset !== asset[2])
        return send(404, { error: "Asset is not ready" });
      response.writeHead(200, {
        "Content-Type": {
          "speech.mp3": "audio/mpeg",
          "workshop.png": "image/png",
          "workshop.mp4": "video/mp4",
        }[asset[2]],
      });
      return response.end(await readFile(studio.path(asset[1], asset[2])));
    }
    if (
      request.method !== "POST" ||
      request.headers.origin !== origin ||
      request.headers["x-studio-token"] !== token
    )
      return send(403, { error: "Local studio access required" });
    const chunks = [];
    let length = 0;
    for await (const chunk of request) {
      length += chunk.length;
      if (length > 7000000) return send(413, { error: "Use an image smaller than 5 MB" });
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (url.pathname === "/api/poll") return send(200, await studio.poll(body.id));
    if (url.pathname !== "/api/generate" || body.approveCharge !== true || !validRunId(body.id))
      return send(400, { error: "Confirm this paid test first" });
    const ready = state();
    if (!ready[`${body.kind}Ready`])
      return send(400, {
        error:
          "Add the provider key to .dev.vars, then restart the studio. Never enter keys on this page.",
      });
    const gift = body.gift ? identifyGift(String(body.gift), true) : surpriseGift();
    if (!gift)
      return send(400, {
        error: "Enter one short gift description, such as a blue tyrannosaurus.",
      });
    let image = body.image;
    if (body.kind === "video") {
      if (body.imageRun) {
        const source = await studio.read(body.imageRun);
        if (source.kind !== "image" || source.status !== "ready")
          throw new Error("Select a finished workshop image");
        image = `data:image/png;base64,${(await readFile(studio.path(source.id, "workshop.png"))).toString("base64")}`;
      }
      if (
        typeof image !== "string" ||
        !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(image) ||
        image.length > 6900000
      )
        throw new Error("Choose a PNG, JPEG or WebP workshop image under 5 MB");
    }
    const text = String(body.text || GREETING).trim();
    if (text.length > 430) throw new Error("Keep the voice sample below 430 characters");
    const report = await studio.submit({
      id: body.id,
      kind: body.kind,
      gift,
      image,
      text,
      model:
        body.kind === "voice"
          ? config.voiceModel
          : body.kind === "video"
            ? config.videoModel
            : process.env.IMAGE_MODEL,
    });
    return send(200, report);
  } catch (error) {
    // Never return provider response bodies or environment values to the page.
    const safe =
      error.code === "ENOENT"
        ? "Test result not found"
        : /^Invalid|^Use |^Choose |^Select |^Keep |^A generation|^Local test/.test(error.message)
          ? error.message
          : "Could not finish this step. Saved Runway tasks can be checked again without generating a replacement.";
    return send(400, { error: safe });
  }
});
server.listen(port, "127.0.0.1", () =>
  console.log(
    `Owner provider studio: ${origin}. Opening the page is free; only confirmed Generate buttons call paid providers. Unreviewed outputs stay local.`,
  ),
);
