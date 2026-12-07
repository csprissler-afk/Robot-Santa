import { act, render, screen, fireEvent, cleanup } from "@testing-library/react";
import { afterEach, it, expect, vi } from "vitest";
import { Workshop } from "../components/CommercialSanta";
vi.mock("../components/SantaCall", () => ({ SantaCall: () => null }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const state = {
  id: "test",
  status: "complete",
  startedAt: 0,
  duration: 180,
  silence: 6,
  mediaState: "ready",
  mock: false,
  image: "/private-image",
  video: "/private-video",
  emailState: "sent",
};
it("reveals the video before the still image, then farewell", () => {
  const { container } = render(<Workshop state={state} onReturn={() => {}} />);
  expect(container.querySelector("video")).not.toBeNull();
  expect(container.querySelector("img")).toBeNull();
  fireEvent.ended(container.querySelector("video")!);
  expect(container.querySelector("img")?.getAttribute("src")).toBe("/private-image");
  fireEvent.click(screen.getByText("Say goodbye to Santa"));
  expect(screen.getByText("Merry Christmas!")).toBeDefined();
});
it("shows a labeled five-second mock animation, never a fake generated video", () => {
  vi.useFakeTimers();
  const { container } = render(<Workshop state={{ ...state, mock: true }} onReturn={() => {}} />);
  expect(screen.getByText(/Demo animation/)).toBeDefined();
  expect(container.querySelector("img")).toBeNull();
  act(() => vi.advanceTimersByTime(4999));
  expect(container.querySelector("img")).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(container.querySelector("img")).not.toBeNull();
});
it("shows a friendly waiting state while generation is slow", () => {
  render(
    <Workshop
      state={{ ...state, status: "workshop", mediaState: "video_pending" }}
      onReturn={() => {}}
    />,
  );
  expect(screen.getByRole("status")).toBeDefined();
  expect(screen.queryByRole("img")).toBeNull();
});
it("accurately explains a failure and restored credit to the parent", () => {
  render(
    <Workshop state={{ ...state, status: "failed", mediaState: "failed" }} onReturn={() => {}} />,
  );
  expect(screen.getByText(/credit has been restored/)).toBeDefined();
});
it("does not claim credit restoration after a refunded failure", () => {
  render(
    <Workshop
      state={{ ...state, status: "failed", mediaState: "failed", creditRestored: false }}
      onReturn={() => {}}
    />,
  );
  expect(screen.getByText(/refunded purchase/)).toBeDefined();
  expect(screen.queryByText(/credit has been restored/)).toBeNull();
});
it("offers a picture fallback if video playback errors", () => {
  const { container } = render(<Workshop state={state} onReturn={() => {}} />);
  fireEvent.error(container.querySelector("video")!);
  fireEvent.click(screen.getByText("Continue to your workshop picture"));
  expect(container.querySelector("img")?.getAttribute("src")).toBe("/private-image");
  fireEvent.click(screen.getByText("Say goodbye to Santa"));
  expect(screen.getByText("Merry Christmas!")).toBeDefined();
});
