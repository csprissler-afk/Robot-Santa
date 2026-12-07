import json
import os
import struct
import sys
import threading
import time
import unittest
from unittest import mock

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import oac_stubs  # noqa: E402

oac_stubs.install()

import elevenlabs_core as core  # noqa: E402
import tts_handler_elevenlabs as tts  # noqa: E402

API_KEY = "xi-test-key-should-never-leak"


def pcm(*samples):
    return struct.pack("<" + "h" * len(samples), *samples)


class ChunkedResponse:
    def __init__(self, chunks, gate=None):
        self.chunks = list(chunks)
        self.closed = False
        self.reads = 0
        self.gate = gate

    def read(self, size=-1):
        self.reads += 1
        if self.gate is not None:
            self.gate.wait(1)
        return self.chunks.pop(0) if self.chunks else b""

    def close(self):
        self.closed = True


class DecoderTests(unittest.TestCase):
    def test_full_scale_values_and_shape(self):
        out = core.Pcm16Decoder().feed(pcm(0, 32767, -32768, 16384))
        self.assertEqual(out.dtype, np.float32)
        self.assertEqual(out.shape, (1, 4))
        np.testing.assert_allclose(out[0], [0.0, 32767 / 32768, -1.0, 0.5], atol=1e-6)
        self.assertTrue(np.all(out <= 1.0) and np.all(out >= -1.0))

    def test_odd_byte_boundaries_are_carried(self):
        raw = pcm(1000, -2000, 3000)
        decoder = core.Pcm16Decoder()
        parts = [decoder.feed(raw[:1]), decoder.feed(raw[1:4]), decoder.feed(raw[4:5]), decoder.feed(raw[5:])]
        joined = np.concatenate([p[0] for p in parts])
        np.testing.assert_allclose(joined * 32768, [1000, -2000, 3000], atol=1e-3)
        self.assertEqual(parts[0].shape, (1, 0))
        self.assertEqual(decoder.pending_bytes, 0)

    def test_clean_text(self):
        self.assertEqual(core.clean_tts_text("<|en|> Ho,  ho! "), "Ho, ho!")


class StreamerTests(unittest.TestCase):
    def test_request_shape(self):
        streamer = core.ElevenLabsStreamer(API_KEY, "voice/id", "eleven_flash_v2_5")
        request = streamer.request_for("Ho ho")
        self.assertEqual(request.full_url,
                         "https://api.elevenlabs.io/v1/text-to-speech/voice%2Fid/stream?output_format=pcm_24000")
        self.assertEqual(request.get_header("Xi-api-key"), API_KEY)
        self.assertEqual(json.loads(request.data), {"text": "Ho ho", "model_id": "eleven_flash_v2_5"})

    def test_requires_key_and_voice(self):
        with self.assertRaises(ValueError):
            core.ElevenLabsStreamer("", "voice", "m")
        with self.assertRaises(ValueError):
            core.ElevenLabsStreamer(API_KEY, "", "m")

    def test_cancel_closes_http_and_stops_emitting(self):
        response = ChunkedResponse([pcm(1, 2), pcm(3, 4), pcm(5, 6)])
        cancel = threading.Event()
        got = []

        def on_audio(audio):
            got.append(audio)
            cancel.set()

        streamer = core.ElevenLabsStreamer(API_KEY, "v", "m", opener=lambda r, t: response)
        self.assertFalse(streamer.stream("hi", cancel, on_audio))
        self.assertEqual(len(got), 1)
        self.assertTrue(response.closed)
        self.assertLessEqual(response.reads, 2)

    def test_network_failure_returns_false(self):
        def boom(request, timeout):
            raise OSError("down")
        streamer = core.ElevenLabsStreamer(API_KEY, "v", "m", opener=boom)
        self.assertFalse(streamer.stream("hi", threading.Event(), lambda a: None))


class HandlerTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.response_chunks = [pcm(100, 200, 300)[:3], pcm(100, 200, 300)[3:], pcm(400)]
        self.handler = tts.HandlerTTSElevenLabs()
        self.handler.streamer = core.ElevenLabsStreamer(API_KEY, "voice", "model", opener=self._opener)
        self.context = oac_stubs.make_context(self.handler, "s")
        self.input = oac_stubs.ChatStreamIdentity(oac_stubs.ChatDataType.AVATAR_TEXT, 7, 1)

    def _opener(self, request, timeout):
        self.calls.append(json.loads(request.data))
        return ChunkedResponse(list(self.response_chunks))

    def feed(self, text, last, metadata=None, stream=None):
        chunk = oac_stubs.text_chunk(text, stream or self.input, last, metadata)
        self.handler.handle(self.context, chunk, {})

    def wait_finished(self, count=1):
        deadline = time.time() + 2
        while time.time() < deadline:
            finished = [s for s in self.context.data_submitter.submitted if s["finish"]]
            if len(finished) >= count:
                return
            time.sleep(0.01)
        self.fail("synthesis did not finish")

    def audio(self):
        return [s for s in self.context.data_submitter.submitted if not s["finish"]]

    def test_load_fails_closed_without_credentials(self):
        with mock.patch.dict(os.environ, {"ELEVENLABS_API_KEY": "", "ELEVENLABS_VOICE_ID": ""}):
            with self.assertRaises(ValueError):
                tts.HandlerTTSElevenLabs().load(None, tts.ElevenLabsTTSConfig())

    def test_load_uses_env_model_override(self):
        with mock.patch.dict(os.environ, {"ELEVENLABS_API_KEY": API_KEY, "ELEVENLABS_VOICE_ID": "v",
                                          "ELEVENLABS_MODEL": "eleven_v3"}):
            handler = tts.HandlerTTSElevenLabs()
            handler.load(None, tts.ElevenLabsTTSConfig())
            self.assertEqual(handler.streamer.model_id, "eleven_v3")

    def test_rejects_non_24k_sample_rate(self):
        with mock.patch.dict(os.environ, {"ELEVENLABS_API_KEY": API_KEY, "ELEVENLABS_VOICE_ID": "v"}):
            with self.assertRaises(ValueError):
                tts.HandlerTTSElevenLabs().load(None, tts.ElevenLabsTTSConfig(sample_rate=16000))

    def test_single_final_chunk_is_spoken(self):
        self.feed("Ho, ho, ho!", last=True)
        self.wait_finished()
        self.assertEqual(self.calls, [{"text": "Ho, ho, ho!", "model_id": "model"}])
        samples = np.concatenate([a["data"].get_main_data()[0] for a in self.audio()])
        np.testing.assert_allclose(samples * 32768, [100, 200, 300, 400], atol=1e-3)
        for item in self.audio():
            self.assertEqual(item["data"].get_main_data().shape[0], 1)

    def test_multi_chunk_stream_is_spoken_once_as_a_whole(self):
        self.feed("Ho, ho! ", last=False, metadata={"speak": True})
        self.feed("Merry Christmas!", last=False)
        self.feed("", last=True, metadata={"done": False, "readyForWorkshop": False, "speak": True})
        self.wait_finished()
        self.assertEqual([c["text"] for c in self.calls], ["Ho, ho! Merry Christmas!"])
        finished = [s for s in self.context.data_submitter.submitted if s["finish"]]
        self.assertEqual(len(finished), 1)

    def test_speak_false_never_calls_elevenlabs_but_closes_stream(self):
        self.feed("Captions only.", last=False, metadata={"speak": False})
        self.feed("", last=True, metadata={"speak": False})
        self.assertEqual(self.calls, [])
        finished = [s for s in self.context.data_submitter.submitted if s["finish"]]
        self.assertEqual(len(finished), 1)
        self.assertEqual(self.audio(), [])

    def test_stream_cancel_aborts_running_synthesis(self):
        gate = threading.Event()
        responses = []

        def slow_opener(request, timeout):
            response = ChunkedResponse([pcm(1)] * 50, gate=gate)
            responses.append(response)
            return response

        self.handler.streamer = core.ElevenLabsStreamer(API_KEY, "voice", "model", opener=slow_opener)
        self.feed("A long reply", last=True)
        output_key = self.context.data_submitter.get_streamer(oac_stubs.ChatDataType.AVATAR_AUDIO).streams[0].key
        related = mock.Mock()
        related.key = output_key
        self.handler.on_signal(self.context, oac_stubs.ChatSignal(type=oac_stubs.ChatSignalType.STREAM_CANCEL,
                                                                  related_stream=related))
        gate.set()
        deadline = time.time() + 2
        while time.time() < deadline and not (responses and responses[0].closed):
            time.sleep(0.01)
        self.assertTrue(responses[0].closed)
        self.assertLess(responses[0].reads, 50)
        self.assertEqual([s for s in self.context.data_submitter.submitted if s["finish"]], [])

    def test_new_reply_supersedes_old_one(self):
        self.feed("first", last=False)
        second = oac_stubs.ChatStreamIdentity(oac_stubs.ChatDataType.AVATAR_TEXT, 7, 2)
        self.feed("second", last=True, stream=second)
        self.wait_finished()
        self.feed(" more", last=True)  # late end of the superseded stream
        time.sleep(0.05)
        self.assertEqual([c["text"] for c in self.calls], ["second"])

    def test_never_logs_key_or_text(self):
        oac_stubs.LOGGER.records.clear()
        self.feed("secret pony wish", last=True)
        self.wait_finished()
        joined = " ".join(message for _, message in oac_stubs.LOGGER.records)
        self.assertNotIn("pony", joined)
        self.assertNotIn(API_KEY, joined)


if __name__ == "__main__":
    unittest.main()
