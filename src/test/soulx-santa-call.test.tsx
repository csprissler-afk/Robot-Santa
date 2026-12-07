import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SoulXSantaCall, type SoulXCall } from "../components/SoulXSantaCall";
import type { AvatarConnection, ConnectOptions } from "../lib/santa/openavatar-client";
import { GREETING } from "../lib/santa/experience";

const SID = "b".repeat(64);
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mockCall(overrides: Partial<SoulXCall> = {}) {
  const api = vi.fn(async (path: string, data?: any) => {
    if (path.endsWith("/avatar/config")) return { mode: "mock" };
    if (path.endsWith("/avatar/offer")) return { mode: "mock", type: "answer" };
    if (path.endsWith("/turn"))
      return data.text.includes("sled")
        ? { text: "A shiny sled! Let's peek at my workshop.", transitionToWorkshop: true }
        : { text: "Tell me more!" };
    throw new Error("unexpected");
  });
  const call: SoulXCall = {
    sessionId: SID,
    silence: 30,
    api,
    onTick: vi.fn(async () => ({ duration: 180, readyForWorkshop: false })),
    onTransition: vi.fn(async () => true),
    onEnd: vi.fn(async () => true),
    onLeave: vi.fn(),
    ...overrides,
  };
  return { call, api };
}

it("shows the Santa poster, consent note and start button before connecting", () => {
  const { call } = mockCall();
  const { container } = render(<SoulXSantaCall call={call} />);
  expect(container.querySelector("video")?.getAttribute("poster")).toBe("/santa-scene/poster.jpg");
  expect(container.querySelector("video")?.hasAttribute("playsinline")).toBe(true);
  expect(screen.getByRole("status").textContent).toBe("Ready to call");
  expect(screen.getByText(/never recorded or stored/)).toBeDefined();
  fireEvent.click(screen.getByText(/Not now/));
  expect(call.onLeave).toHaveBeenCalled();
});

it("runs a mock conversation from greeting to the workshop handoff", async () => {
  const { call, api } = mockCall();
  render(<SoulXSantaCall call={call} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
    await vi.advanceTimersByTimeAsync(400);
  });
  expect(screen.getByText(GREETING)).toBeDefined();
  expect(screen.getByText("Send to Santa")).toBeDefined();
  // No microphone in mock mode: mute is disabled and typing is offered.
  expect((screen.getByText("Mute microphone") as HTMLButtonElement).disabled).toBe(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(8000);
  });
  fireEvent.change(screen.getByLabelText("Type a message to Santa"), {
    target: { value: "I would love a sled" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Send to Santa"));
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(screen.getByText("You said: I would love a sled")).toBeDefined();
  expect(api).toHaveBeenCalledWith(
    `/sessions/${SID}/turn`,
    expect.objectContaining({ text: "I would love a sled" }),
  );
  expect(screen.getByText(/A shiny sled/)).toBeDefined();
  expect(call.onTransition).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10000);
  });
  expect(call.onTransition).toHaveBeenCalledTimes(1);
});

it("asks Santa for the workshop when the session poll reports readiness", async () => {
  const { call, api } = mockCall({
    onTick: vi.fn(async () => ({ duration: 300, readyForWorkshop: true })),
  });
  render(<SoulXSantaCall call={call} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
    await vi.advanceTimersByTimeAsync(10);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(9000);
  });
  expect(call.onTick).toHaveBeenCalled();
  expect(api).toHaveBeenCalledWith(
    `/sessions/${SID}/turn`,
    expect.objectContaining({ continuation: true }),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(25000);
  });
  expect(call.onTransition).toHaveBeenCalledTimes(1);
});

it("shows a friendly retry when the GPU line is busy", async () => {
  const connect = vi.fn(async () => {
    throw new Error("avatar_unavailable");
  });
  const { call } = mockCall();
  render(<SoulXSantaCall call={call} connect={connect} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
  });
  expect(screen.getByRole("alert").textContent).toMatch(/video line is busy/);
  expect(screen.getByRole("alert").textContent).not.toMatch(/avatar_unavailable/);
  await act(async () => {
    fireEvent.click(screen.getByText("Try again"));
  });
  expect(connect).toHaveBeenCalledTimes(2);
});

it("ends the call on request", async () => {
  const { call } = mockCall();
  render(<SoulXSantaCall call={call} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
    await vi.advanceTimersByTimeAsync(400);
  });
  fireEvent.click(screen.getByText("End call"));
  expect(call.onEnd).toHaveBeenCalled();
});

function fakeConnection() {
  return {
    mode: "webrtc",
    micAvailable: true,
    sendText: vi.fn(),
    interrupt: vi.fn(),
    setMuted: vi.fn(),
    requestWorkshop: vi.fn(),
    conclude: vi.fn(),
    disconnect: vi.fn(),
  } satisfies AvatarConnection;
}
function deferredConnect() {
  const attempts: {
    options: ConnectOptions;
    resolve: (c: AvatarConnection) => void;
    reject: (e: Error) => void;
  }[] = [];
  const connect = vi.fn(
    (options: ConnectOptions) =>
      new Promise<AvatarConnection>((resolve, reject) => {
        attempts.push({ options, resolve, reject });
      }),
  );
  return { connect, attempts };
}

it("disconnects a connection that resolves after unmount", async () => {
  const { connect, attempts } = deferredConnect();
  const { call } = mockCall();
  const view = render(<SoulXSantaCall call={call} connect={connect} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
  });
  view.unmount();
  const late = fakeConnection();
  await act(async () => {
    attempts[0]!.resolve(late);
  });
  expect(late.disconnect).toHaveBeenCalledTimes(1);
});

it("ignores a stale attempt after Try again and keeps only the newest connection", async () => {
  const { connect, attempts } = deferredConnect();
  const { call } = mockCall();
  render(<SoulXSantaCall call={call} connect={connect} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
  });
  // The first attempt reports an error, the parent retries while it is still negotiating.
  await act(async () => {
    attempts[0]!.options.events.onError?.("connection_lost");
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Try again"));
  });
  const stale = fakeConnection();
  const fresh = fakeConnection();
  await act(async () => {
    attempts[1]!.resolve(fresh);
    attempts[0]!.resolve(stale);
  });
  expect(stale.disconnect).toHaveBeenCalledTimes(1);
  expect(fresh.disconnect).not.toHaveBeenCalled();
  // Stale callbacks can no longer change the screen or trigger a handoff.
  await act(async () => {
    attempts[0]!.options.events.onAvatarText?.("STALE CAPTION", true, null);
    attempts[0]!.options.events.onHandoff?.({ done: true, readyForWorkshop: false, speak: true });
  });
  expect(screen.queryByText("STALE CAPTION")).toBeNull();
  expect(call.onTransition).not.toHaveBeenCalled();
  await act(async () => {
    attempts[1]!.options.events.onAvatarText?.("Fresh caption", true, null);
  });
  expect(screen.getByText("Fresh caption")).toBeDefined();
});

it("offers recovery when opening the workshop fails, and retries successfully", async () => {
  const { connect, attempts } = deferredConnect();
  const onTransition = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const { call } = mockCall({ onTransition });
  render(<SoulXSantaCall call={call} connect={connect} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
  });
  const conn = fakeConnection();
  await act(async () => {
    attempts[0]!.resolve(conn);
  });
  await act(async () => {
    attempts[0]!.options.events.onHandoff?.({ done: true, readyForWorkshop: false, speak: true });
  });
  expect(conn.disconnect).toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toMatch(/couldn’t open the workshop/);
  fireEvent.click(screen.getByText("Back to parent area"));
  expect(call.onLeave).toHaveBeenCalledTimes(1);
  await act(async () => {
    fireEvent.click(screen.getByText("Try opening workshop again"));
  });
  expect(onTransition).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("Try opening workshop again")).toBeNull();
});

it("offers the same recovery when End call cannot open the workshop", async () => {
  const { call } = mockCall({ onEnd: vi.fn(async () => false) });
  render(<SoulXSantaCall call={call} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
    await vi.advanceTimersByTimeAsync(400);
  });
  await act(async () => {
    fireEvent.click(screen.getByText("End call"));
  });
  expect(screen.getByText("Try opening workshop again")).toBeDefined();
});

it("shows Tap to hear Santa when autoplay is blocked and clears it after a tap", async () => {
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockRejectedValueOnce(Object.assign(new Error("blocked"), { name: "NotAllowedError" }))
    .mockResolvedValueOnce(undefined);
  const { connect, attempts } = deferredConnect();
  const { call } = mockCall();
  render(<SoulXSantaCall call={call} connect={connect} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
  });
  await act(async () => {
    attempts[0]!.resolve(fakeConnection());
  });
  await act(async () => {
    attempts[0]!.options.events.onRemoteStream?.({} as MediaStream);
  });
  expect(screen.getByText(/Tap to hear Santa/)).toBeDefined();
  await act(async () => {
    fireEvent.click(screen.getByText(/Tap to hear Santa/));
  });
  expect(play).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/Tap to hear Santa/)).toBeNull();
  play.mockRestore();
});

it("does not show the autoplay prompt for a harmless AbortError", async () => {
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockRejectedValueOnce(Object.assign(new Error("replaced"), { name: "AbortError" }));
  const { connect, attempts } = deferredConnect();
  const { call } = mockCall();
  render(<SoulXSantaCall call={call} connect={connect} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
  });
  await act(async () => {
    attempts[0]!.resolve(fakeConnection());
    attempts[0]!.options.events.onRemoteStream?.({} as MediaStream);
  });
  expect(screen.queryByText(/Tap to hear Santa/)).toBeNull();
  play.mockRestore();
});

it("lets Santa finish when the poll reports the visit ended, instead of cutting him off", async () => {
  const { connect, attempts } = deferredConnect();
  const { call } = mockCall({ onTick: vi.fn(async () => ({ ended: true as const })) });
  render(<SoulXSantaCall call={call} connect={connect} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
  });
  const conn = fakeConnection();
  await act(async () => {
    attempts[0]!.resolve(conn);
    attempts[0]!.options.events.onState?.("speaking");
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(conn.conclude).toHaveBeenCalled();
  expect(conn.disconnect).not.toHaveBeenCalled();
  expect(call.onTransition).not.toHaveBeenCalled();
});

it("labels the interrupt control honestly for half-duplex turn taking", async () => {
  const { call } = mockCall();
  render(<SoulXSantaCall call={call} />);
  await act(async () => {
    fireEvent.click(screen.getByText("Start call with Santa"));
    await vi.advanceTimersByTimeAsync(400);
  });
  expect(screen.getByText("Stop Santa talking")).toBeDefined();
  expect(screen.getByText(/Santa listens when he finishes talking/)).toBeDefined();
});
