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

const SID = "c".repeat(64);
const config = {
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

type Handler = (init?: RequestInit) => Response | undefined;
function stubApi(routes: { parent: () => Response; sessions?: Handler; checkout?: Handler }) {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/config") return Response.json(config);
    if (url === "/api/parent") return routes.parent();
    if (url === "/api/checkout" && init?.method === "POST")
      return routes.checkout?.(init) ?? Response.json({ mock: true });
    if (url === "/api/sessions" && init?.method === "POST")
      return routes.sessions?.(init) ?? Response.json({ id: SID, status: "reserved" });
    if (url === `/api/sessions/${SID}`)
      return Response.json({ id: SID, status: "reserved", silence: 9 });
    return Response.json({ error: "unexpected" }, { status: 500 });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
const noParent = () => Response.json({ error: "parent_access_required" }, { status: 401 });
const posted = (fetcher: ReturnType<typeof stubApi>, url: string) =>
  fetcher.mock.calls
    .filter(([u, init]) => u === url && init?.method === "POST")
    .map(([, init]) => JSON.parse(init!.body as string));

async function checkout() {
  fireEvent.change(await screen.findByLabelText("Parent’s email"), {
    target: { value: "parent@example.test" },
  });
  for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
  fireEvent.click(screen.getByRole("button", { name: /Start private staging test/ }));
}

it("collects no child details and promises an eight-second peek", async () => {
  stubApi({ parent: noParent });
  const { container } = render(<CommercialSanta />);
  expect(await screen.findByText(/an eight-second peek into Santa’s North Pole/)).toBeTruthy();
  expect(screen.queryByText(/five-second/)).toBeNull();
  for (const label of ["First name or nickname", "Age range", "Parent-approved gift"])
    expect(screen.queryByLabelText(label)).toBeNull();
  expect(container.querySelectorAll("textarea, select")).toHaveLength(0);
  expect(screen.getByText(/No child profile details are collected/)).toBeTruthy();
});

it("goes straight from the staging checkout to Santa with an empty setup", async () => {
  let paid = false;
  const fetcher = stubApi({
    parent: () =>
      paid ? Response.json({ package: "single", remaining: 0, visits: [] }) : noParent(),
    checkout: () => {
      paid = true;
      return Response.json({ mock: true });
    },
  });
  render(<CommercialSanta />);
  await checkout();
  expect(await screen.findByText(`Live call for ${SID}`)).toBeTruthy();
  expect(posted(fetcher, "/api/checkout")).toHaveLength(1);
  const [reservation] = posted(fetcher, "/api/sessions");
  expect(reservation.setup).toEqual({});
  expect(reservation.requestId.length).toBeGreaterThanOrEqual(16);
});

it("falls back to the parent area if reserving the visit fails after checkout", async () => {
  let paid = false;
  stubApi({
    parent: () =>
      paid ? Response.json({ package: "single", remaining: 1, visits: [] }) : noParent(),
    checkout: () => {
      paid = true;
      return Response.json({ mock: true });
    },
    sessions: () => Response.json({ error: "temporarily_unavailable" }, { status: 503 }),
  });
  render(<CommercialSanta />);
  await checkout();
  expect(await screen.findByText("1 Santa visit remaining.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Start a call with Santa" })).toBeTruthy();
  expect(screen.queryByText(/Live call for/)).toBeNull();
});

it("lets a returning parent start a call with one button and no child inputs", async () => {
  const fetcher = stubApi({
    parent: () => Response.json({ package: "family", remaining: 3, visits: [] }),
  });
  const { container } = render(<CommercialSanta />);
  const start = await screen.findByRole("button", { name: "Start a call with Santa" });
  const panel = container.querySelector(".parent-panel")!;
  expect(panel.querySelectorAll("input, select, textarea")).toHaveLength(0);
  expect(panel.textContent).toMatch(/Audio is never recorded, stored or retained/);
  expect(screen.queryByText("Prepare a Santa visit")).toBeNull();
  fireEvent.click(start);
  expect(await screen.findByText(`Live call for ${SID}`)).toBeTruthy();
  expect(posted(fetcher, "/api/sessions")[0].setup).toEqual({});
});

it("disables the start button when no visits remain", async () => {
  stubApi({ parent: () => Response.json({ package: "single", remaining: 0, visits: [] }) });
  render(<CommercialSanta />);
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Start a call with Santa" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true),
  );
});
