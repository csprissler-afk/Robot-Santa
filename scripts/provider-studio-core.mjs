import { mkdir, readFile, writeFile, rename, readdir } from "node:fs/promises";
import { join } from "node:path";

export const validRunId = (value) => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const terminal = new Set(["ready", "failed", "uncertain"]);

// Local owner preview only. It never marks a production media job as reviewed.
export function createStudio({ root, provider, maxRuns = 10 }) {
  let submitting = false;
  const polling = new Set();
  const path = (id, name) => {
    if (!validRunId(id)) throw new Error("Invalid test identifier");
    return join(root, id, name);
  };
  const read = async (id) => JSON.parse(await readFile(path(id, "report.json"), "utf8"));
  const save = async (report) => {
    await writeFile(path(report.id, "report.next.json"), JSON.stringify(report, null, 2));
    await rename(path(report.id, "report.next.json"), path(report.id, "report.json"));
  };
  async function list() {
    await mkdir(root, { recursive: true });
    const runs = [];
    for (const id of await readdir(root)) {
      if (!validRunId(id)) continue;
      try {
        runs.push(await read(id));
      } catch {
        /* Incomplete local writes are not replayed. */
      }
    }
    return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
  async function submit({ id, kind, gift, image, text, model }) {
    if (!validRunId(id) || !["voice", "image", "video"].includes(kind))
      throw new Error("Invalid test request");
    if (submitting)
      throw new Error("A generation is already being submitted. Wait for it to finish.");
    submitting = true;
    try {
      await mkdir(root, { recursive: true });
      try {
        return await read(id);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const existing = (await readdir(root)).filter(validRunId);
      if (existing.length >= maxRuns)
        throw new Error(
          "Local test-run limit reached. Review results and billing before increasing STUDIO_MAX_RUNS.",
        );
      // Exclusive creation also prevents a second process from replaying this request.
      await mkdir(join(root, id));
      const report = {
        id,
        kind,
        model,
        startedAt: new Date().toISOString(),
        status: "submitting",
        review: "not-reviewed",
        actualCostCAD: null,
        gift: gift?.description,
      };
      await save(report);
      const start = Date.now();
      try {
        if (kind === "voice") {
          const result = await provider.voice(text);
          await writeFile(path(id, "speech.mp3"), Buffer.from(result.audio, "base64"));
          report.asset = "speech.mp3";
          report.usage = result.usage;
          report.status = "ready";
        } else if (kind === "image") {
          const bytes = await provider.image(gift);
          await writeFile(path(id, "workshop.png"), bytes);
          report.asset = "workshop.png";
          report.status = "ready";
        } else {
          report.taskId = await provider.submitVideo(image, gift);
          report.status = "pending";
        }
        report.elapsedMs = Date.now() - start;
      } catch {
        // A provider may have accepted the request even if its response was lost.
        report.status = "uncertain";
        report.message =
          "The request could not be confirmed. Check provider billing/task history before starting another test.";
      }
      await save(report);
      return report;
    } finally {
      submitting = false;
    }
  }
  async function poll(id) {
    const report = await read(id);
    if (terminal.has(report.status) || !report.taskId || polling.has(id)) return report;
    polling.add(id);
    try {
      const result = await provider.pollVideo(report.taskId);
      if (result.state === "ready") {
        await writeFile(path(id, "workshop.mp4"), result.bytes);
        report.asset = "workshop.mp4";
        report.status = "ready";
      } else if (result.state === "failed") {
        report.status = "failed";
        report.message = "Runway reported failure. No replacement task was submitted.";
      }
      report.elapsedMs = Date.now() - Date.parse(report.startedAt);
      report.lastCheckedAt = new Date().toISOString();
      await save(report);
      return report;
    } finally {
      polling.delete(id);
    }
  }
  return { list, submit, poll, read, path };
}
