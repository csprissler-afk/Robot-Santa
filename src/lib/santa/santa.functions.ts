import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { santaReply } from "./santa.server";
import { santaAudio } from "./voice.server";

const input = z.object({
  text: z.string().trim().min(1).transform((s) => s.slice(0, 350)),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().transform((s) => s.slice(0, 350)) }))
    .max(20)
    .transform((h) => h.slice(-8)),
});

export const talkToSanta = createServerFn({ method: "POST" })
  .inputValidator((d) => input.parse(d))
  .handler(async ({ data }) => {
    if (process.env['ENABLE_LEGACY_UNMETERED_DEMO'] !== "true") throw new Error("Use an authorized Santa experience");
    return santaReply(data.text, data.history);
  });

const voiceInput = z.object({ text: z.string().trim().min(1).transform((s) => s.slice(0, 500)) });

export const speakSantaVoice = createServerFn({ method: "POST" })
  .inputValidator((d) => voiceInput.parse(d))
  .handler(async ({ data }) => {
    if (process.env['ENABLE_LEGACY_UNMETERED_DEMO'] !== "true") throw new Error("Use an authorized Santa experience");
    return santaAudio(data.text);
  });
