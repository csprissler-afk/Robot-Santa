// Run only after the owner explicitly approves the synthesis expense and voice licence.
import { register } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
register("./ts-loader.mjs", import.meta.url);
if (!process.argv.includes("--approve-paid-test") || process.env.LIVE_TESTING !== "true")
  throw new Error(
    "Requires --approve-paid-test and LIVE_TESTING=true. Uses paid ElevenLabs synthesis.",
  );
if (!process.env.ELEVENLABS_API_KEY)
  throw new Error("Configure the existing ElevenLabs account key in ignored .dev.vars.");
const { providers } = await import("../worker/providers.ts");
const { configSchema } = await import("../worker/config.ts");
const { GREETING, CLOSING, FILLERS } = await import("../src/lib/santa/experience.ts");
const provider = providers({ ...process.env, APP_MODE: "live" }, configSchema.parse({}));
await mkdir(".local/fillers", { recursive: true });
for (const [index, text] of [GREETING, CLOSING, ...FILLERS].entries()) {
  const result = await provider.voice(text);
  await writeFile(`.local/fillers/${index}.mp3`, Buffer.from(result.audio, "base64"));
}
console.log(
  "Generated local filler library. Review every clip, then upload to private R2 under fillers/<index>.mp3. No files were published.",
);
