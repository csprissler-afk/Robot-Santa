// One explicit paid image -> reviewed five-second Runway video sequence. Never used by npm test.
import { register } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
register("./ts-loader.mjs", import.meta.url);
if (!process.argv.includes("--approve-paid-test") || process.env.LIVE_TESTING !== "true")
  throw new Error(
    "Requires --approve-paid-test and LIVE_TESTING=true. This purchases API generations.",
  );
for (const key of [
  "ELEVENLABS_API_KEY",
  "IMAGE_API_KEY",
  "IMAGE_BASE_URL",
  "IMAGE_MODEL",
  "RUNWAY_API_KEY",
  "MODERATION_URL",
  "MODERATION_API_KEY",
])
  if (!process.env[key])
    throw new Error(`Missing ${key}; use ignored .dev.vars, never source code.`);
const { providers } = await import("../worker/providers.ts");
const { configSchema } = await import("../worker/config.ts");
const { identifyGift, surpriseGift, GREETING } = await import("../src/lib/santa/experience.ts");
const provider = providers({ ...process.env, APP_MODE: "live" }, configSchema.parse({}));
const gift = process.argv.includes("--surprise")
  ? surpriseGift()
  : identifyGift("I want a blue dragon");
const started = Date.now();
const report = {
  mode: "live-test",
  gift: gift.description,
  startedAt: new Date().toISOString(),
  actualCostCAD: null,
  note: "Reconcile provider billing and CAD FX; timings are measured, cost is not inferred.",
};
await mkdir(".local/live", { recursive: true });
const voice = await provider.voice(GREETING);
await writeFile(".local/live/greeting.mp3", Buffer.from(voice.audio, "base64"));
const imageStarted = Date.now(),
  image = await provider.image(gift);
report.imageMs = Date.now() - imageStarted;
if (!(await provider.moderate(image, "image")))
  throw new Error("Image review failed; no video submitted.");
await writeFile(".local/live/workshop.png", image);
const videoStarted = Date.now();
const task = await provider.submitVideo(
  `data:image/png;base64,${Buffer.from(image).toString("base64")}`,
  gift,
);
report.runwayTask = task;
await writeFile(".local/live/report.json", JSON.stringify(report, null, 2));
let ready = false;
while (Date.now() - videoStarted < 600000) {
  const result = await provider.pollVideo(task);
  if (result.state === "failed")
    throw new Error("Runway task failed; do not resubmit without checking billing.");
  if (result.state === "ready") {
    if (!(await provider.moderate(result.bytes, "video"))) throw new Error("Video review failed.");
    await writeFile(".local/live/workshop.mp4", result.bytes);
    ready = true;
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 10000));
}
report.videoMs = Date.now() - videoStarted;
report.totalMs = Date.now() - started;
report.completed = ready;
await writeFile(".local/live/report.json", JSON.stringify(report, null, 2));
if (!ready)
  throw new Error(
    "Timed out. Existing Runway task ID is in report.json; do not create another task automatically.",
  );
console.log(
  "One live sequence completed. Review local media and reconcile actual invoices before making pricing recommendations.",
);
