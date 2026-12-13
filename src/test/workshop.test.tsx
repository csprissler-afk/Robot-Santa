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
it("shows a labeled eight-second mock animation, never a fake generated video", () => {
  vi.useFakeTimers();
  const { container } = render(<Workshop state={{ ...state, mock: true }} onReturn={() => {}} />);
  expect(screen.getByText(/Demo animation/)).toBeDefined();
  expect(container.querySelector("img")).toBeNull();
  act(() => vi.advanceTimersByTime(7999));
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

function mediaSpies() {
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockImplementation(() => Promise.resolve());
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  return { play, pause };
}

it("plays the sleigh or workshop soundtrack for the matching scene", () => {
  for (const [scene, file] of [
    ["sleigh", "/santa-scene/sleigh-music.mp3"],
    ["workshop", "/santa-scene/workshop-music.mp3"],
    [undefined, "/santa-scene/workshop-music.mp3"],
  ] as const) {
    const { container, unmount } = render(
      <Workshop state={{ ...state, ...(scene ? { scene } : {}) }} onReturn={() => {}} />,
    );
    const audio = container.querySelector("audio.workshop-music")!;
    expect(audio.getAttribute("src")).toBe(file);
    expect(audio.getAttribute("aria-hidden")).toBe("true");
    expect(audio.hasAttribute("controls")).toBe(false);
    unmount();
  }
});

it("keeps the music in step with the film: play, pause, seek, volume, end", () => {
  const { play, pause } = mediaSpies();
  try {
    const { container } = render(
      <Workshop state={{ ...state, scene: "sleigh" }} onReturn={() => {}} />,
    );
    const video = container.querySelector("video")!;
    const audio = container.querySelector("audio")!;
    Object.defineProperty(video, "currentTime", { configurable: true, value: 3, writable: true });
    fireEvent.play(video);
    expect(play.mock.contexts).toContain(audio);
    expect(audio.currentTime).toBe(3);
    fireEvent.pause(video);
    expect(pause.mock.contexts).toContain(audio);
    video.currentTime = 5;
    fireEvent.seeked(video);
    expect(audio.currentTime).toBe(5);
    video.volume = 0.4;
    fireEvent.volumeChange(video);
    expect(audio.volume).toBeCloseTo(0.4);
    pause.mockClear();
    fireEvent.ended(video);
    expect(pause.mock.contexts).toContain(audio);
    expect(audio.currentTime).toBe(0);
    // The film is over: the music element is gone with it.
    expect(container.querySelector("audio")).toBeNull();
  } finally {
    vi.restoreAllMocks();
  }
});

it("offers a Mute music / Unmute music button below the film", () => {
  const { container } = render(<Workshop state={state} onReturn={() => {}} />);
  const audio = container.querySelector("audio")!;
  const toggle = screen.getByRole("button", { name: "Mute music" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(toggle);
  expect(audio.muted).toBe(true);
  expect(screen.getByRole("button", { name: "Unmute music" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  // Changing the film's volume keeps the parent's mute choice.
  fireEvent.volumeChange(container.querySelector("video")!);
  expect(audio.muted).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Unmute music" }));
  expect(audio.muted).toBe(false);
});

it("never breaks the film when autoplay is blocked or media calls throw", async () => {
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockImplementation(() => Promise.reject(new Error("NotAllowedError")));
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
    throw new Error("not implemented");
  });
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => rejections.push(e);
  process.on("unhandledRejection", onRejection);
  try {
    const { container } = render(<Workshop state={state} onReturn={() => {}} />);
    const video = container.querySelector("video")!;
    expect(() => {
      fireEvent.play(video);
      fireEvent.pause(video);
      fireEvent.seeked(video);
      fireEvent.volumeChange(video);
    }).not.toThrow();
    expect(play).toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 0));
    expect(rejections).toEqual([]);
    expect(() => fireEvent.ended(video)).not.toThrow();
    expect(container.querySelector("img")).not.toBeNull();
  } finally {
    process.off("unhandledRejection", onRejection);
    vi.restoreAllMocks();
  }
});

it("pauses the music on unmount and plays it gently in the mock film", () => {
  vi.useFakeTimers();
  const { play, pause } = mediaSpies();
  try {
    const { container, unmount } = render(
      <Workshop state={{ ...state, mock: true, scene: "sleigh" }} onReturn={() => {}} />,
    );
    const audio = container.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe("/santa-scene/sleigh-music.mp3");
    expect(play.mock.contexts).toContain(audio);
    expect(audio.volume).toBeCloseTo(0.6);
    expect(screen.getByRole("button", { name: "Mute music" })).toBeDefined();
    unmount();
    expect(pause.mock.contexts).toContain(audio);
    expect(audio.currentTime).toBe(0);
  } finally {
    vi.restoreAllMocks();
  }
});

it("stops the music when the mock film hands over to the picture", () => {
  vi.useFakeTimers();
  const { pause } = mediaSpies();
  try {
    const { container } = render(<Workshop state={{ ...state, mock: true }} onReturn={() => {}} />);
    const audio = container.querySelector("audio")!;
    act(() => vi.advanceTimersByTime(8000));
    expect(container.querySelector("img")).not.toBeNull();
    expect(container.querySelector("audio")).toBeNull();
    expect(pause.mock.contexts).toContain(audio);
  } finally {
    vi.restoreAllMocks();
  }
});

it("keeps the music muted on the new audio element after Try playback again", async () => {
  vi.useFakeTimers();
  const { pause } = mediaSpies();
  try {
    const { container } = render(<Workshop state={state} onReturn={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Mute music" }));
    const first = container.querySelector("audio")!;
    expect(first.muted).toBe(true);
    fireEvent.error(container.querySelector("video")!);
    expect(pause.mock.contexts).toContain(first); // the error pauses the soundtrack at once
    fireEvent.click(screen.getByRole("button", { name: "Try playback again" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const second = container.querySelector("audio")!;
    expect(second).not.toBe(first);
    expect(second.muted).toBe(true);
    expect(screen.getByRole("button", { name: "Unmute music" })).toBeDefined();
  } finally {
    vi.restoreAllMocks();
  }
});

it("pauses the music while the film buffers and resyncs it when playback resumes", () => {
  const { play, pause } = mediaSpies();
  try {
    const { container } = render(<Workshop state={state} onReturn={() => {}} />);
    const video = container.querySelector("video")!;
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio, "duration", { configurable: true, value: 10 });
    Object.defineProperty(video, "currentTime", { configurable: true, value: 2, writable: true });
    fireEvent.play(video);
    pause.mockClear();
    play.mockClear();
    fireEvent.waiting(video);
    expect(pause.mock.contexts).toContain(audio);
    expect(play).not.toHaveBeenCalled();
    video.currentTime = 4.5;
    fireEvent.playing(video);
    expect(audio.currentTime).toBe(4.5);
    expect(play.mock.contexts).toContain(audio);
    // Clamped to the soundtrack's length.
    video.currentTime = 12;
    fireEvent.playing(video);
    expect(audio.currentTime).toBe(10);
  } finally {
    vi.restoreAllMocks();
  }
});

/** Live film whose playback state the test controls; the first audio.play() is refused. */
async function blockedFilm() {
  const refused = Object.assign(new Error("blocked"), { name: "NotAllowedError" });
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockImplementationOnce(() => Promise.reject(refused))
    .mockImplementation(() => Promise.resolve());
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const view = render(<Workshop state={state} onReturn={() => {}} />);
  const video = view.container.querySelector("video")!;
  const audio = view.container.querySelector("audio")!;
  const film = { time: 0, paused: false, ended: false };
  Object.defineProperty(video, "currentTime", { configurable: true, get: () => film.time });
  Object.defineProperty(video, "paused", { configurable: true, get: () => film.paused });
  Object.defineProperty(video, "ended", { configurable: true, get: () => film.ended });
  Object.defineProperty(audio, "duration", { configurable: true, value: 10 });
  await act(async () => {
    fireEvent.play(video); // autoplay at t=0: the soundtrack is refused
  });
  const tap = await screen.findByRole("button", { name: "Play music" });
  play.mockClear();
  pause.mockClear();
  return { play, pause, video, audio, film, tap };
}

it("Play music while the film is playing starts the soundtrack synced to the film", async () => {
  try {
    const { play, audio, film, tap } = await blockedFilm();
    film.time = 4; // the film kept playing silently
    await act(async () => {
      fireEvent.click(tap);
    });
    expect(audio.currentTime).toBe(4);
    expect(play.mock.contexts).toEqual([audio]); // straight from the tap
    expect(screen.queryByRole("button", { name: "Play music" })).toBeNull();
  } finally {
    vi.restoreAllMocks();
  }
});

it("Play music while the film is paused waits and resumes in sync when the film plays", async () => {
  try {
    const { play, pause, video, audio, film, tap } = await blockedFilm();
    film.time = 4;
    film.paused = true;
    fireEvent.pause(video);
    await act(async () => {
      fireEvent.click(tap);
    });
    expect(play).not.toHaveBeenCalled();
    expect(pause.mock.contexts).toContain(audio);
    expect(screen.queryByRole("button", { name: "Play music" })).toBeNull();
    film.paused = false;
    await act(async () => {
      fireEvent.playing(video);
    });
    expect(audio.currentTime).toBe(4);
    expect(play.mock.contexts).toEqual([audio]);
  } finally {
    vi.restoreAllMocks();
  }
});

it("Play music while the film is buffering waits for it to play again", async () => {
  try {
    const { play, video, audio, film, tap } = await blockedFilm();
    film.time = 3;
    fireEvent.waiting(video);
    await act(async () => {
      fireEvent.click(tap);
    });
    expect(play).not.toHaveBeenCalled();
    film.time = 3.5;
    await act(async () => {
      fireEvent.playing(video);
    });
    expect(audio.currentTime).toBe(3.5);
    expect(play.mock.contexts).toEqual([audio]);
  } finally {
    vi.restoreAllMocks();
  }
});

it("Play music and Unmute never start the soundtrack after a playback error", async () => {
  try {
    const { play, video, tap } = await blockedFilm();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Mute music" }));
    });
    expect(tap.isConnected).toBe(false);
    fireEvent.error(video);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Unmute music" }));
    });
    expect(play).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});

it("ignores AbortError and never shows Play music while the parent has muted it", async () => {
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockImplementation(() => Promise.reject(abort));
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  try {
    const { container } = render(<Workshop state={state} onReturn={() => {}} />);
    await act(async () => {
      fireEvent.play(container.querySelector("video")!);
    });
    expect(screen.queryByRole("button", { name: "Play music" })).toBeNull();
    play.mockImplementation(() => Promise.reject(new Error("NotAllowedError")));
    fireEvent.click(screen.getByRole("button", { name: "Mute music" }));
    await act(async () => {
      fireEvent.play(container.querySelector("video")!);
    });
    expect(screen.queryByRole("button", { name: "Play music" })).toBeNull();
  } finally {
    vi.restoreAllMocks();
  }
});

it("starts a blocked soundtrack when the parent taps Unmute music during the film", async () => {
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  try {
    const { container } = render(<Workshop state={state} onReturn={() => {}} />);
    const video = container.querySelector("video")!;
    const audio = container.querySelector("audio")!;
    fireEvent.click(screen.getByRole("button", { name: "Mute music" }));
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    play.mockClear();
    await act(async () => {
      fireEvent.play(video); // muted: the soundtrack is not started
    });
    expect(play).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Unmute music" }));
    });
    expect(play.mock.contexts).toEqual([audio]);
    expect(audio.muted).toBe(false);
  } finally {
    vi.restoreAllMocks();
  }
});
