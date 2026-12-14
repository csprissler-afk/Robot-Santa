"""A/V sync: stale WebRTC audio backlog is dropped so Santa's voice stays with his lips.

The fastrtc audio track is simulated on a virtual clock: a producer pushes one 20 ms frame
per 20 ms of virtual time (exactly like FlashHead's real-time audio), the track's recv()
paces playout, and "latency" is how long ago the returned frame was produced.
"""
import asyncio
import os
import re
import sys
import types
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import oac_stubs  # noqa: E402

oac_stubs.install()

import av_sync  # noqa: E402

ROOT = oac_stubs.ROOT
SR = 24000
FRAME = 480  # fastrtc output frame: 20 ms at 24 kHz
FRAME_S = FRAME / SR


class VirtualClock:
    def __init__(self):
        self.now = 1000.0
        self.producer = None

    def time(self):
        return self.now

    async def sleep(self, seconds):
        self.advance(max(0.0, seconds))
        await asyncio.sleep(0)

    def advance(self, seconds):
        self.now += seconds
        if self.producer is not None:
            self.producer.fill()


class Frame:
    def __init__(self, index, produced_at):
        self.samples = FRAME
        self.sample_rate = SR
        self.time = index * FRAME_S  # fastrtc: pts * time_base
        self.produced_at = produced_at


class CloseStream:
    def __init__(self, msg=""):
        self.msg = msg


class Producer:
    """Real-time producer: frame i is produced at start + i*20ms."""

    def __init__(self, clock, queue):
        self.clock = clock
        self.queue = queue
        self.start = clock.now
        self.next_index = 0

    def fill(self):
        while self.start + self.next_index * FRAME_S <= self.clock.now + 1e-9:
            self.queue.put_nowait(Frame(self.next_index, self.start + self.next_index * FRAME_S))
            self.next_index += 1

    def next_due(self):
        return self.start + self.next_index * FRAME_S


class Channel:
    def __init__(self):
        self.sent = []

    def send(self, message):
        self.sent.append(message)


class CurrentChannel:
    def __init__(self):
        self.value = None

    def get(self):
        return self.value

    def set(self, value):
        self.value = value


def make_track(clock):
    channel_set = asyncio.Event()
    channel_set.set()
    handler = types.SimpleNamespace(channel_set=channel_set, channel=Channel(),
                                    output_frame_size=FRAME, output_sample_rate=SR)
    track = types.SimpleNamespace(readyState="live", event_handler=handler, queue=asyncio.Queue(),
                                  _start=None, last_timestamp=0, channel=handler.channel,
                                  stopped=False)

    async def start():
        return None

    def stop():
        track.stopped = True

    track.start = start
    track.stop = stop
    return track


def upstream_recv_factory(clock, current_channel):
    """fastrtc 0.0.34 AudioCallback.recv pacing, verbatim apart from the injected clock."""

    async def recv(self):
        if not self.event_handler.channel_set.is_set():
            await self.event_handler.channel_set.wait()
        if current_channel.get() != self.event_handler.channel:
            current_channel.set(self.event_handler.channel)
        await self.start()
        frame = await self.queue.get()
        data_time = frame.time
        if clock.time() - self.last_timestamp > 10 * (
            self.event_handler.output_frame_size / self.event_handler.output_sample_rate
        ):
            self._start = None
        if self._start is None:
            self._start = clock.time() - data_time
        else:
            wait = self._start + data_time - clock.time()
            await clock.sleep(wait)
        self.last_timestamp = clock.time()
        return frame

    return recv


def patched_recv_factory(clock, current_channel, logs=None):
    telemetry = av_sync.DropTelemetry("webrtc audio track", log=(logs.append if logs is not None else None),
                                      clock=clock.time)
    return av_sync.make_audio_recv(close_stream_type=CloseStream,
                                   create_message=lambda kind, msg: {"type": kind, "data": msg},
                                   current_channel=current_channel, media_stream_error=RuntimeError("x"),
                                   telemetry=telemetry, clock=clock.time, sleep=clock.sleep)


def play(make_recv, seconds_before=2.0, stall=1.0, seconds_after=3.0):
    """Run the track: steady playout, one event-loop stall, then steady playout again.
    make_recv(clock) builds the recv under test on this scenario's virtual clock.
    Returns (latencies before the stall, latencies after it), in seconds."""
    clock = VirtualClock()
    recv = make_recv(clock)
    track = make_track(clock)
    producer = Producer(clock, track.queue)
    clock.producer = producer

    async def pull_until(deadline, latencies):
        while clock.now < deadline:
            if track.queue.empty():
                clock.advance(producer.next_due() - clock.now)
            frame = await recv(track)
            latencies.append(clock.now - frame.produced_at)

    async def scenario():
        producer.fill()
        warm = []
        await pull_until(clock.now + seconds_before, warm)
        clock.advance(stall)  # event loop / GIL stall: recv not called, producer keeps going
        after = []
        await pull_until(clock.now + seconds_after, after)
        return warm, after

    return asyncio.run(scenario())


class AudioTrackStallTests(unittest.TestCase):
    def test_upstream_turns_a_stall_into_permanent_latency(self):
        # Control: reproduces the live bug (lips lead the voice by about the stall length).
        warm, after = play(lambda clock: upstream_recv_factory(clock, CurrentChannel()))
        self.assertLess(max(warm), 0.03)
        self.assertGreater(min(after[-50:]), 0.9, "upstream never recovers from the stall")

    def _patched_play(self, logs=None, **kwargs):
        return play(lambda clock: patched_recv_factory(clock, CurrentChannel(), logs), **kwargs)

    def test_patch_bounds_latency_after_a_stall(self):
        logs = []
        warm, after = self._patched_play(logs)
        self.assertLess(max(warm), 0.03, "normal real-time playback is untouched")
        self.assertLessEqual(max(after[5:]), 0.12, "latency must settle at <=120 ms")
        self.assertLessEqual(max(after[-50:]), 0.08 + FRAME_S)
        self.assertTrue(logs, "drops are reported")
        self.assertRegex(logs[0], r"^A/V sync \(webrtc audio track\): dropped \d+ stale audio chunks "
                                  r"\(\d+ ms\); max backlog \d+ ms, max queue depth \d+$")

    def test_patch_never_drops_during_steady_playback(self):
        logs = []
        warm, after = self._patched_play(logs, stall=0.0, seconds_after=5.0)
        self.assertLess(max(warm + after), 0.03)
        self.assertEqual(logs, [])

    def test_short_hiccups_below_the_threshold_are_not_dropped(self):
        logs = []
        warm, after = self._patched_play(logs, stall=0.1)
        self.assertEqual(logs, [])
        self.assertLessEqual(max(after), 0.12)

    def test_close_stream_marker_is_never_dropped(self):
        async def scenario():
            clock = VirtualClock()
            track = make_track(clock)
            for i in range(20):
                track.queue.put_nowait(Frame(i, clock.now - 1.0))
            track.queue.put_nowait(CloseStream("bye"))
            recv = patched_recv_factory(clock, CurrentChannel())
            first = await recv(track)
            self.assertIsInstance(first, Frame)
            result = None
            while not track.stopped:
                result = await recv(track)
            return track, result

        track, result = asyncio.run(scenario())
        self.assertIsNone(result)
        self.assertTrue(track.stopped)
        self.assertEqual(track.channel.sent, [{"type": "end_stream", "data": "bye"}])


class Chunk:
    """Engine ChatData stand-in: data.get_main_data() -> array with samples on the last axis."""

    def __init__(self, index, samples=960):
        self.index = index
        self.data = types.SimpleNamespace(get_main_data=lambda: types.SimpleNamespace(shape=(1, samples)))


def filled_queue(n):
    q = asyncio.Queue()
    for i in range(n):
        q.put_nowait(Chunk(i))
    return q


class EngineQueueTrimTests(unittest.TestCase):
    duration = staticmethod(av_sync.chat_audio_seconds(SR))  # 960 samples = 40 ms

    def test_keeps_a_normal_queue(self):
        for n in (0, 1, 2, 3):  # <= 120 ms
            q = filled_queue(n)
            self.assertEqual(av_sync.trim_queue(q, self.duration)[0], 0)
            self.assertEqual(q.qsize(), n)

    def test_drops_oldest_chunks_down_to_80ms(self):
        q = filled_queue(10)  # 400 ms waiting
        dropped, dropped_s, backlog, depth = av_sync.trim_queue(q, self.duration)
        self.assertEqual((dropped, depth), (8, 10))
        self.assertAlmostEqual(dropped_s, 0.32)
        self.assertAlmostEqual(backlog, 0.40)
        self.assertEqual([q.get_nowait().index for _ in range(q.qsize())], [8, 9])

    def test_just_over_the_threshold(self):
        q = filled_queue(4)  # 160 ms
        self.assertEqual(av_sync.trim_queue(q, self.duration)[0], 2)
        self.assertEqual([q.get_nowait().index for _ in range(q.qsize())], [2, 3])

    def test_stops_at_a_control_item(self):
        q = filled_queue(2)
        marker = object()
        q.put_nowait(marker)
        for i in range(10):
            q.put_nowait(Chunk(100 + i))
        dropped = av_sync.trim_queue(q, self.duration, is_droppable=lambda item: item is not marker)[0]
        self.assertEqual(dropped, 0)  # only 80 ms before the marker
        self.assertEqual(q.qsize(), 13)

    def test_unknown_queue_layout_is_left_alone(self):
        self.assertEqual(av_sync.trim_queue(object(), self.duration), (0, 0.0, 0.0, 0))

    def test_emit_wrapper_trims_audio_then_delegates(self):
        logs = []
        audio_key = "AUDIO"
        q = filled_queue(25)  # 1 s of stale audio

        async def original_emit(self):
            return SR, q.get_nowait().index

        telemetry = av_sync.DropTelemetry("engine audio queue", log=logs.append)
        emit = av_sync.make_emit_wrapper(original_emit, audio_key=audio_key,
                                         sample_rate_of=lambda s: SR, telemetry=telemetry)
        stream = types.SimpleNamespace(client_session_delegate=types.SimpleNamespace(
            output_queues={audio_key: q, "VIDEO": filled_queue(25)}))
        rate, first = asyncio.run(emit(stream))
        self.assertEqual((rate, first), (SR, 23))  # oldest 23 dropped, newest 80 ms kept
        self.assertEqual(stream.client_session_delegate.output_queues["VIDEO"].qsize(), 25)
        self.assertEqual(len(logs), 1)
        self.assertRegex(logs[0], r"^A/V sync \(engine audio queue\): dropped 23 stale audio chunks "
                                  r"\(920 ms\); max backlog 1000 ms, max queue depth 25$")
        self.assertTrue(getattr(emit, "_santa_av_sync", False))

    def test_emit_wrapper_tolerates_missing_delegate(self):
        async def original_emit(self):
            return "ok"

        emit = av_sync.make_emit_wrapper(original_emit, audio_key="AUDIO", sample_rate_of=lambda s: SR,
                                         telemetry=av_sync.DropTelemetry("x"))
        self.assertEqual(asyncio.run(emit(types.SimpleNamespace(client_session_delegate=None))), "ok")


class TelemetryTests(unittest.TestCase):
    def test_numeric_only_and_rate_limited(self):
        now = [0.0]
        logs = []
        t = av_sync.DropTelemetry("engine audio queue", log=logs.append, interval=5.0, clock=lambda: now[0])
        t.record(3, 0.12, 0.2, 5)
        now[0] = 1.0
        t.record(2, 0.08, 0.3, 7)  # aggregated, not logged yet
        now[0] = 6.0
        t.record(1, 0.04, 0.1, 2)
        self.assertEqual(len(logs), 2)
        self.assertIn("dropped 3 stale audio chunks (120 ms)", logs[0])
        self.assertIn("dropped 3 stale audio chunks (120 ms); max backlog 300 ms, max queue depth 7",
                      logs[1])
        for line in logs:
            self.assertIsNone(re.search(r"[0-9a-f]{16,}|session|speech|text", line))
        t.record(0, 0.0, 0.0, 0)
        self.assertEqual(len(logs), 2)
        self.assertEqual(t.total_dropped_chunks, 6)


class BootWiringTests(unittest.TestCase):
    def read(self, rel):
        with open(os.path.join(ROOT, rel), encoding="utf-8") as f:
            return f.read()

    def test_server_installs_the_patch_at_boot(self):
        source = self.read("server.py")
        self.assertIn("import av_sync", source)
        self.assertIn("av_sync.install()", source)
        # Installed before the engine (and its RTC client) is created.
        self.assertLess(source.index("av_sync.install()"), source.index("engine = ChatEngine()"))

    def test_av_sync_and_silero_overlay_are_deployed(self):
        bootstrap = self.read("scripts/bootstrap-runpod-direct.sh")
        self.assertIn('cp "$AVATAR/av_sync.py" "$OAC_DIR/av_sync.py"', bootstrap)
        self.assertIn('cp -r "$AVATAR/handlers/vad/santa_silero/." "$OAC_DIR/src/handlers/vad/santa_silero/"',
                      bootstrap)
        docker = self.read("Dockerfile")
        self.assertIn("COPY av_sync.py /opt/oac/av_sync.py", docker)
        self.assertIn("COPY handlers/vad/santa_silero/ /opt/oac/src/handlers/vad/santa_silero/", docker)


if __name__ == "__main__":
    unittest.main()
