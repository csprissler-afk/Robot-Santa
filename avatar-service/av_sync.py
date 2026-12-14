"""Keep Santa's voice in step with his lips on the WebRTC path.

FlashHead emits every 25 fps video frame together with its own 40 ms audio slice, so the
pod produces audio and video in sync. They then travel separately:

  * video: fastrtc ``VideoCallback`` sends a late frame immediately, so a video backlog
    drains on its own;
  * audio: fastrtc 0.0.34 ``AudioCallback.recv`` paces every 20 ms frame against a fixed
    anchor and, after any >200 ms gap between ``recv`` calls (event-loop or GIL stall),
    re-anchors ``_start = now - frame.time`` WITHOUT dropping what queued up meanwhile.
    Because the producer runs at exactly real time (idle ticks send silence), that backlog
    never drains: it becomes permanent audio latency (~1 s observed: lips lead the voice,
    and the server-side CLIENT_PLAYBACK STREAM_END arrives while audio is still queued).

``install()`` patches, at boot, both places where stale audio can wait:

  1. ``RtcStream.emit`` trims the engine's AUDIO output queue (oldest chunks first) once it
     holds more than ``MAX_BACKLOG_S`` of audio, down to ``KEEP_BACKLOG_S``;
  2. ``AudioCallback.recv`` drops stale already-encoded 20 ms frames the same way and
     re-anchors on the newest kept frame, so playback continues in real time from "now".

Normal real-time playback (backlog of a frame or two) is untouched. Telemetry is numeric
only (drop counts, backlog milliseconds, queue depth) and rate limited: no speech, text,
session or stream identifiers are ever logged.

The pure helpers below run without fastrtc/aiortc installed (unit tests).
"""
from __future__ import annotations

import asyncio
import time
from typing import Any, Callable, Optional, Tuple

MAX_BACKLOG_S = 0.12   # start dropping once more than this much audio waits
KEEP_BACKLOG_S = 0.08  # ...and keep at most this much (newest) after dropping
TELEMETRY_INTERVAL_S = 5.0
UPSTREAM_STALL_FRAMES = 10  # fastrtc re-anchors after a gap of 10 output frames
EPSILON_S = 1e-6  # float tolerance: 2 x 40 ms must count as exactly 80 ms


class DropTelemetry:
    """Aggregates drops and emits at most one numeric WARNING per interval."""

    def __init__(self, where: str, log: Optional[Callable[[str], None]] = None,
                 interval: float = TELEMETRY_INTERVAL_S, clock: Callable[[], float] = time.monotonic):
        self.where = where
        self._log = log
        self.interval = interval
        self.clock = clock
        self.dropped_chunks = 0
        self.dropped_ms = 0.0
        self.max_backlog_ms = 0.0
        self.max_depth = 0
        self.total_dropped_chunks = 0
        self._last = None

    def record(self, dropped: int, dropped_s: float, backlog_s: float, depth: int) -> None:
        if dropped <= 0:
            return
        self.dropped_chunks += dropped
        self.total_dropped_chunks += dropped
        self.dropped_ms += dropped_s * 1000.0
        self.max_backlog_ms = max(self.max_backlog_ms, backlog_s * 1000.0)
        self.max_depth = max(self.max_depth, int(depth))
        now = self.clock()
        if self._last is not None and now - self._last < self.interval:
            return
        self._last = now
        message = (f"A/V sync ({self.where}): dropped {self.dropped_chunks} stale audio chunks "
                   f"({self.dropped_ms:.0f} ms); max backlog {self.max_backlog_ms:.0f} ms, "
                   f"max queue depth {self.max_depth}")
        self.dropped_chunks, self.dropped_ms, self.max_backlog_ms, self.max_depth = 0, 0.0, 0.0, 0
        if self._log is not None:
            self._log(message)


def _queue_items(q) -> Optional[Any]:
    """The live deque behind an asyncio.Queue (None if the layout is unexpected)."""
    items = getattr(q, "_queue", None)
    return items if hasattr(items, "popleft") and hasattr(items, "__len__") else None


def trim_queue(q, duration_of: Callable[[Any], Optional[float]],
               max_s: float = MAX_BACKLOG_S, keep_s: float = KEEP_BACKLOG_S,
               is_droppable: Callable[[Any], bool] = lambda item: True) -> Tuple[int, float, float, int]:
    """Drop the OLDEST queued audio while more than ``max_s`` is waiting, down to ``keep_s``.

    Stops at the first non-droppable item (e.g. a CloseStream marker) so control messages
    are never lost or reordered. Returns (dropped, dropped_seconds, backlog_before, depth).
    """
    items = _queue_items(q)
    if items is None:
        return 0, 0.0, 0.0, 0
    durations = []
    for item in items:
        if not is_droppable(item):
            break
        durations.append(duration_of(item) or 0.0)
    backlog = sum(durations)
    depth = len(items)
    if backlog <= max_s + EPSILON_S:
        return 0, 0.0, backlog, depth
    dropped, dropped_s, remaining = 0, 0.0, backlog
    for seconds in durations:
        if remaining <= keep_s + EPSILON_S:
            break
        items.popleft()
        dropped += 1
        dropped_s += seconds
        remaining -= seconds
    return dropped, dropped_s, backlog, depth


def chat_audio_seconds(sample_rate: int) -> Callable[[Any], Optional[float]]:
    """Duration of an engine ChatData audio chunk (samples on the last axis)."""
    def duration(chat_data) -> Optional[float]:
        try:
            array = chat_data.data.get_main_data()
            return float(array.shape[-1]) / float(sample_rate)
        except Exception:
            return None
    return duration


def av_frame_seconds(frame) -> Optional[float]:
    """Duration of an av.AudioFrame (or anything with samples + sample_rate)."""
    try:
        return float(frame.samples) / float(frame.sample_rate)
    except Exception:
        return None


# --------------------------------------------------------------------------- fastrtc recv
def make_audio_recv(*, close_stream_type, create_message, current_channel, media_stream_error,
                    telemetry: DropTelemetry, clock: Callable[[], float] = time.time,
                    sleep=asyncio.sleep, max_s: float = MAX_BACKLOG_S, keep_s: float = KEEP_BACKLOG_S):
    """Replacement for fastrtc 0.0.34 ``AudioCallback.recv`` (same contract), but stale queued
    frames are dropped and the pacing anchor follows the newest frame, so a stall can never
    leave permanent latency."""

    def droppable(item) -> bool:
        return not isinstance(item, close_stream_type) and item is not None

    async def recv(self):  # type: ignore[no-untyped-def]
        try:
            if self.readyState != "live":
                raise media_stream_error
            if not self.event_handler.channel_set.is_set():
                await self.event_handler.channel_set.wait()
            if current_channel.get() != self.event_handler.channel:
                current_channel.set(self.event_handler.channel)
            await self.start()

            frame = await self.queue.get()
            # Everything still queued behind this frame is audio the listener has not heard;
            # if it is more than ~120 ms, skip ahead (oldest first) to stay in step with video.
            stale = frame if droppable(frame) else None
            if stale is not None:
                waiting = (av_frame_seconds(stale) or 0.0)
                items = _queue_items(self.queue)
                if items is not None:
                    for item in items:
                        if not droppable(item):
                            break
                        waiting += av_frame_seconds(item) or 0.0
                if waiting > max_s + EPSILON_S:
                    dropped, dropped_s = 0, 0.0
                    while waiting > keep_s + EPSILON_S and items:
                        if not droppable(items[0]):
                            break
                        dropped += 1
                        dropped_s += av_frame_seconds(frame) or 0.0
                        waiting -= av_frame_seconds(frame) or 0.0
                        frame = items.popleft()
                    if dropped:
                        self._start = None  # re-anchor on the newest kept frame
                        telemetry.record(dropped, dropped_s, waiting + dropped_s,
                                         self.queue.qsize() + 1)

            if isinstance(frame, close_stream_type):
                self.channel.send(create_message("end_stream", frame.msg))
                self.stop()
                return

            data_time = frame.time
            frame_s = self.event_handler.output_frame_size / self.event_handler.output_sample_rate
            if clock() - self.last_timestamp > UPSTREAM_STALL_FRAMES * frame_s:
                self._start = None
            if self._start is None:
                self._start = clock() - data_time
            else:
                wait = self._start + data_time - clock()
                if wait > 0:
                    await sleep(wait)
            self.last_timestamp = clock()
            return frame
        except Exception as error:  # pragma: no cover - mirrors upstream's swallow + debug
            _debug("audio recv error", error)

    return recv


def make_emit_wrapper(original_emit, *, audio_key, sample_rate_of: Callable[[Any], int],
                      telemetry: DropTelemetry, max_s: float = MAX_BACKLOG_S,
                      keep_s: float = KEEP_BACKLOG_S):
    """Wrap ``RtcStream.emit``: before pulling the next chunk, trim the session's AUDIO
    output queue so pod-side audio can never wait more than ~120 ms behind its video."""

    async def emit(self):  # type: ignore[no-untyped-def]
        delegate = getattr(self, "client_session_delegate", None)
        queues = getattr(delegate, "output_queues", None)
        if isinstance(queues, dict) and audio_key in queues:
            dropped, dropped_s, backlog, depth = trim_queue(
                queues[audio_key], chat_audio_seconds(sample_rate_of(self)), max_s, keep_s)
            telemetry.record(dropped, dropped_s, backlog, depth)
        return await original_emit(self)

    emit._santa_av_sync = True  # type: ignore[attr-defined]
    return emit


def _debug(*_args) -> None:
    """Deliberately silent: upstream only logs these at DEBUG."""


def install(log: Optional[Callable[[str], None]] = None) -> bool:  # pragma: no cover - GPU image
    """Patch fastrtc + RtcStream in place (idempotent). Returns True when both are patched."""
    if log is None:
        from loguru import logger
        log = logger.warning
    import fastrtc.tracks as tracks
    from fastrtc.utils import CloseStream, create_message, current_channel
    from aiortc.mediastreams import MediaStreamError
    from service.rtc_service import rtc_stream

    ok = True
    callback = getattr(tracks, "AudioCallback", None)
    if callback is not None and not getattr(callback.recv, "_santa_av_sync", False):
        recv = make_audio_recv(close_stream_type=CloseStream, create_message=create_message,
                               current_channel=current_channel, media_stream_error=MediaStreamError,
                               telemetry=DropTelemetry("webrtc audio track", log))
        recv._santa_av_sync = True  # type: ignore[attr-defined]
        callback.recv = recv
    elif callback is None:
        ok = False
    stream = getattr(rtc_stream, "RtcStream", None)
    audio_key = getattr(getattr(rtc_stream, "EngineChannelType", None), "AUDIO", None)
    if stream is not None and audio_key is not None and not getattr(stream.emit, "_santa_av_sync", False):
        stream.emit = make_emit_wrapper(stream.emit, audio_key=audio_key,
                                        sample_rate_of=lambda s: int(s.output_sample_rate),
                                        telemetry=DropTelemetry("engine audio queue", log))
    elif stream is None or audio_key is None:
        ok = False
    if not ok:
        log("A/V sync patch could not be applied fully; audio may lag video")
    return ok
