import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CommercialSanta } from "../components/CommercialSanta";

vi.mock("../components/SoulXSantaCall", () => ({
  SoulXSantaCall: ({ call }: { call: { sessionId: string } }) => (
    <p>Live call for {call.sessionId}</p>
  ),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SID = "b".repeat(64);
const baseConfig = {
  mode: "live",
  singlePrice: 349,
  familyPrice: 1199,
  savings: 43,
  maintenance: false,
  retentionDays: 30,
  turnstileSiteKey: "",
  paymentsEnabled: false,
  stagingFreeTest: true,
};

function stubApi(config: Record<string, unknown>) {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/config") return Response.json(config);
    if (url === "/api/parent")
      return fetcher.mock.calls.some(([u]) => u === "/api/staging/quick-test")
        ? Response.json({ package: "family", remaining: 5, visits: [] })
        : Response.json({ error: "parent_access_required" }, { status: 401 });
    if (url === "/api/staging/quick-test" && init?.method === "POST")
      return Response.json({ session: { id: SID } });
    if (url === `/api/sessions/${SID}`)
      return Response.json({ id: SID, status: "reserved", silence: 6 });
    return Response.json({ error: "unexpected" }, { status: 500 });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

it("one click starts a live Santa call when the adult staging quick test is on", async () => {
  const fetcher = stubApi({ ...baseConfig, stagingQuickTest: true });
  render(<CommercialSanta />);
  expect(await screen.findByText("Adult Staging Quick Test")).toBeTruthy();
  // No child details are collected: the panel is a single button.
  expect(screen.queryByLabelText("Name (optional)")).toBeNull();
  expect(screen.queryByLabelText("Gift (optional)")).toBeNull();
  expect(document.querySelectorAll(".quick-test-panel input")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Quick Test Call with Santa" }));
  expect(await screen.findByText(`Live call for ${SID}`)).toBeTruthy();
  const post = fetcher.mock.calls.find(([u]) => u === "/api/staging/quick-test");
  expect(JSON.parse(post![1]!.body as string)).toEqual({});
});

it("hides the quick test panel unless the server enables it", async () => {
  stubApi({ ...baseConfig, stagingQuickTest: false });
  render(<CommercialSanta />);
  await waitFor(() => expect(screen.queryByText("Connecting to the North Pole…")).toBeNull());
  expect(screen.queryByText("Adult Staging Quick Test")).toBeNull();
  expect(screen.queryByRole("button", { name: "Quick Test Call with Santa" })).toBeNull();
});
