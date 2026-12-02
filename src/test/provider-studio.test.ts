// @vitest-environment node
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
// @ts-ignore Local Node-only preview helper.
import { createStudio } from "../../scripts/provider-studio-core.mjs";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "santa-studio-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const provider = () => ({
  voice: vi.fn(async () => ({ audio: "AQID", usage: { characters: 5 } })),
  image: vi.fn(async () => new Uint8Array([1, 2])),
  submitVideo: vi.fn(async () => "persisted-task"),
  pollVideo: vi.fn(async () => ({ state: "ready", bytes: new Uint8Array([3, 4]) })),
});
it("replays a submitted request without purchasing another voice sample", async () => {
  const api = provider();
  const studio = createStudio({ root, provider: api });
  const request = { id: randomUUID(), kind: "voice", text: "Hello", model: "eleven_v3" };
  await studio.submit(request);
  await studio.submit(request);
  expect(api.voice).toHaveBeenCalledTimes(1);
  expect((await studio.read(request.id)).review).toBe("not-reviewed");
});
it("resumes a saved Runway task after restarting the preview", async () => {
  const api = provider();
  const first = createStudio({ root, provider: api });
  const id = randomUUID();
  await first.submit({
    id,
    kind: "video",
    image: "data:image/png;base64,AQID",
    gift: {},
    model: "gen4_turbo",
  });
  const restarted = createStudio({ root, provider: api });
  const result = await restarted.poll(id);
  expect(result.status).toBe("ready");
  expect(api.submitVideo).toHaveBeenCalledTimes(1);
  expect(api.pollVideo).toHaveBeenCalledWith("persisted-task");
  expect(await readFile(restarted.path(id, "workshop.mp4"))).toEqual(Buffer.from([3, 4]));
});
it("retains uncertain submissions and never silently regenerates them", async () => {
  const api = provider();
  api.submitVideo.mockRejectedValue(new Error("lost response with sensitive provider context"));
  const studio = createStudio({ root, provider: api });
  const request = { id: randomUUID(), kind: "video", gift: {}, model: "gen4_turbo" };
  expect((await studio.submit(request)).status).toBe("uncertain");
  const report = await studio.submit(request);
  expect(api.submitVideo).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(report)).not.toContain("sensitive provider");
});
it("limits paid submissions across restarts", async () => {
  const api = provider();
  const request = { id: randomUUID(), kind: "voice", text: "Hello", model: "eleven_v3" };
  await createStudio({ root, provider: api, maxRuns: 1 }).submit(request);
  await expect(
    createStudio({ root, provider: api, maxRuns: 1 }).submit({ ...request, id: randomUUID() }),
  ).rejects.toThrow("limit reached");
  expect(api.voice).toHaveBeenCalledTimes(1);
});
