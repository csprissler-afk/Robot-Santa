"""Regression tests for the Codex review fixes (P0 disk dump, interrupt, TTS races, logs)."""
import json
import logging
import os
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import oac_stubs  # noqa: E402

oac_stubs.install()

import asr_handler_santa_sensevoice as safe_asr  # noqa: E402
import elevenlabs_core as core  # noqa: E402
import llm_handler_santa_bridge as bridge_handler  # noqa: E402
import santa_bridge_core as bridge_core  # noqa: E402
import server  # noqa: E402
import tts_handler_elevenlabs as tts  # noqa: E402

ROOT = oac_stubs.ROOT
SID = "c" * 64


# --------------------------------------------------------------------------- P0: disk dump
class SenseVoiceDiskDumpTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        oac_stubs.DirectoryInfo.project_dir = self.tmp.name
        self.dump = os.path.join(self.tmp.name, "dump_talk_audio.pcm")

    def test_unpatched_upstream_really_dumps(self):
        # Control: proves the fake reproduces the upstream hazard the wrapper must prevent.
        pristine = oac_stubs.make_fake_sensevoice_module("pristine_sensevoice")
        context = pristine.ASRContext("s")
        context.audio_dump_file.close()
        self.assertTrue(os.path.exists(self.dump))

    def test_create_context_never_dumps(self):
        handler = safe_asr.HandlerSantaSenseVoice()
        context = handler.create_context(oac_stubs.FakeSessionContext("s"))
        self.assertIsInstance(context, safe_asr.SafeASRContext)
        self.assertFalse(context.dump_audio)
        self.assertIsNone(context.audio_dump_file)
        self.assertFalse(os.path.exists(self.dump))

    def test_upstream_context_class_is_hardened(self):
        upstream = sys.modules["asr.sensevoice.asr_handler_sensevoice"]
        context = upstream.ASRContext("direct")
        self.assertFalse(context.dump_audio)
        self.assertIsNone(context.audio_dump_file)
        self.assertFalse(os.path.exists(self.dump))

    def test_handle_closes_any_dump_file_before_delegating(self):
        handler = safe_asr.HandlerSantaSenseVoice()
        context = handler.create_context(oac_stubs.FakeSessionContext("s"))
        class Planted:
            def __init__(self):
                self.writes, self.closed = [], False

            def write(self, data):
                self.writes.append(data)

            def close(self):
                self.closed = True

        planted = Planted()
        context.audio_dump_file = planted
        context.dump_audio = True
        handler.handle(context, oac_stubs.ChatData(), {})
        self.assertEqual(planted.writes, [])
        self.assertTrue(planted.closed)
        self.assertIsNone(context.audio_dump_file)
        self.assertEqual(handler.handled, 1)

    def test_engine_loads_the_safe_class_not_upstream(self):
        self.assertIs(oac_stubs.import_class_choice(safe_asr), safe_asr.HandlerSantaSenseVoice)

    def test_other_overlay_modules_resolve_to_santa_classes(self):
        self.assertIs(oac_stubs.import_class_choice(bridge_handler), bridge_handler.HandlerSantaBridgeLLM)
        self.assertIs(oac_stubs.import_class_choice(tts), tts.HandlerTTSElevenLabs)

    def test_config_uses_wrapper(self):
        import yaml
        with open(os.path.join(ROOT, "config", "santa_soulx_openavatar.yaml"), encoding="utf-8") as f:
            handlers = yaml.safe_load(f)["default"]["chat_engine"]["handler_configs"]
        self.assertEqual(handlers["SenseVoice"]["module"], "asr/santa_sensevoice/asr_handler_santa_sensevoice")
        modules = [h.get("module") for h in handlers.values()]
        self.assertNotIn("asr/sensevoice/asr_handler_sensevoice", modules)

    def test_dockerfile_ships_wrapper(self):
        with open(os.path.join(ROOT, "Dockerfile"), encoding="utf-8") as f:
            docker = f.read()
        self.assertIn("COPY handlers/asr/santa_sensevoice/ /opt/oac/src/handlers/asr/santa_sensevoice/", docker)


# --------------------------------------------------------------------------- TTS helpers
class BlockingResponse:
    """read() blocks until released or closed, like a stalled socket."""

    def __init__(self, chunks):
        self.chunks = list(chunks)
        self.released = threading.Event()
        self.closed = threading.Event()
        self.reads = 0

    def read(self, size=-1):
        self.reads += 1
        while not (self.released.is_set() or self.closed.is_set()):
            time.sleep(0.005)
        if self.closed.is_set():
            return b""
        return self.chunks.pop(0) if self.chunks else b""

    def close(self):
        self.closed.set()


def wait_for(predicate, timeout=2.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.005)
    return False


class TTSFixture(unittest.TestCase):
    def setUp(self):
        self.responses = []
        self.handler = tts.HandlerTTSElevenLabs()
        self.handler.streamer = core.ElevenLabsStreamer("key", "voice", "model", opener=self._open)
        self.context = oac_stubs.make_context(self.handler, "s")
        self.a = oac_stubs.ChatStreamIdentity(oac_stubs.ChatDataType.AVATAR_TEXT, 1, 1)
        self.b = oac_stubs.ChatStreamIdentity(oac_stubs.ChatDataType.AVATAR_TEXT, 1, 2)

    def _open(self, request, timeout):
        response = BlockingResponse([b"\x10\x00\x20\x00"] * 4)
        self.responses.append(response)
        return response

    def feed(self, stream, text, last, metadata=None):
        self.handler.handle(self.context, oac_stubs.text_chunk(text, stream, last, metadata), {})

    def audio_streamer(self):
        return self.context.data_submitter.get_streamer(oac_stubs.ChatDataType.AVATAR_AUDIO)

    def submitted(self):
        return self.context.data_submitter.submitted

    def signal(self, kind, related=None):
        self.handler.on_signal(self.context, oac_stubs.ChatSignal(type=kind, related_stream=related))


class TTSRaceTests(TTSFixture):
    def test_superseded_synthesis_cannot_touch_the_new_stream(self):
        self.feed(self.a, "first reply", last=True)
        self.assertTrue(wait_for(lambda: len(self.responses) == 1))
        old = self.responses[0]
        # Snapshot what the stream looked like when B takes over.
        self.feed(self.b, "second reply", last=False)
        self.assertTrue(old.closed.is_set(), "superseded HTTP response must be closed")
        before = len(self.submitted())
        old.released.set()  # a late read() on the old socket would now return data
        time.sleep(0.1)
        self.assertEqual(len(self.submitted()), before, "old thread leaked audio/finish onto B")
        self.feed(self.b, "", last=True)
        self.assertTrue(wait_for(lambda: len(self.responses) == 2))
        self.responses[1].released.set()
        self.assertTrue(wait_for(lambda: any(s["finish"] for s in self.submitted())))
        finishes = [s for s in self.submitted() if s["finish"]]
        self.assertEqual(len(finishes), 1)
        self.assertEqual(self.audio_streamer().current_stream.identity.key,
                         self.audio_streamer().streams[-1].key)

    def test_silent_or_empty_final_reply_never_interrupts_the_spoken_closing(self):
        self.feed(self.a, "Goodbye, my friend!", last=True, metadata={"done": True, "speak": True})
        self.assertTrue(wait_for(lambda: len(self.responses) == 1))
        closing = self.context.active
        streams_before = list(self.audio_streamer().streams)
        c = oac_stubs.ChatStreamIdentity(oac_stubs.ChatDataType.AVATAR_TEXT, 1, 3)
        # Duplicate terminal acks from late child speech: speak=false, and speak=true but empty.
        self.feed(self.b, "", last=True, metadata={"done": True, "readyForWorkshop": True, "speak": False})
        self.feed(c, "   ", last=True, metadata={"done": True, "speak": True})
        self.assertFalse(self.responses[0].closed.is_set(), "closing synthesis must not be aborted")
        self.assertIs(self.context.active, closing)
        self.assertFalse(closing.cancel.is_set())
        self.assertEqual(self.audio_streamer().streams, streams_before, "no new AVATAR_AUDIO stream")
        self.assertEqual(len(self.responses), 1)
        # Late data on the ignored keys stays ignored.
        self.feed(self.b, "stray", last=True)
        self.assertEqual(len(self.responses), 1)
        self.responses[0].released.set()
        self.assertTrue(wait_for(lambda: any(s["finish"] for s in self.submitted())))
        finishes = [s for s in self.submitted() if s["finish"]]
        self.assertEqual(len(finishes), 1)
        self.assertGreater(len(self.submitted()), 1, "closing audio was emitted")

    def test_silent_final_with_nothing_active_still_completes_the_playback_lifecycle(self):
        # Upstream Silero pauses the mic after the child speaks and only resumes on a
        # CLIENT_PLAYBACK end, which FlashHead raises when an AVATAR_AUDIO stream ends. A silent
        # reply with nothing active (e.g. noise-only speech) must still open + finish a stream.
        for metadata, text in (({"speak": False}, ""), ({"speak": True}, "  ")):
            with self.subTest(metadata=metadata):
                self.setUp()
                self.feed(self.a, text, last=True, metadata=metadata)
                self.assertEqual(len(self.audio_streamer().streams), 1)
                finishes = [s for s in self.submitted() if s["finish"]]
                self.assertEqual(len(finishes), 1)
                self.assertEqual(self.responses, [], "nothing to synthesize")
                self.assertIsNone(self.context.active)

    def test_cancel_closes_a_blocked_read_immediately(self):
        self.feed(self.a, "a long reply", last=True)
        self.assertTrue(wait_for(lambda: len(self.responses) == 1))
        response = self.responses[0]
        related = mock.Mock()
        related.key = self.audio_streamer().streams[0].key
        started = time.time()
        self.signal(oac_stubs.ChatSignalType.STREAM_CANCEL, related)
        self.assertTrue(response.closed.is_set())
        self.assertLess(time.time() - started, 0.5)
        time.sleep(0.05)
        self.assertEqual(self.submitted(), [], "cancelled reply must emit nothing, not even finish")

    def test_interrupt_cancels_pending_synthesis_before_playback(self):
        self.feed(self.a, "Santa is about to talk", last=True)
        self.assertTrue(wait_for(lambda: len(self.responses) == 1))
        self.signal(oac_stubs.ChatSignalType.INTERRUPT)
        self.assertTrue(self.responses[0].closed.is_set())
        time.sleep(0.05)
        self.assertEqual(self.submitted(), [])

    def test_interrupt_while_text_still_arriving_skips_elevenlabs(self):
        self.feed(self.a, "partial", last=False)
        self.signal(oac_stubs.ChatSignalType.INTERRUPT)
        self.feed(self.a, " rest", last=True)
        time.sleep(0.05)
        self.assertEqual(self.responses, [])
        self.assertEqual(self.submitted(), [])

    def test_interrupt_is_in_signal_filters(self):
        detail = self.handler.get_handler_detail(None, self.context)
        kinds = {rule.signal_type for rule in detail.signal_filters}
        self.assertIn(oac_stubs.ChatSignalType.INTERRUPT, kinds)
        self.assertIn(oac_stubs.ChatSignalType.STREAM_CANCEL, kinds)

    def test_abort_response_shuts_down_socket(self):
        import socket
        a, b = socket.socketpair()
        self.addCleanup(b.close)
        response = mock.Mock()
        response.fp.raw._sock = a
        core.abort_response(response)
        response.close.assert_called_once()
        self.assertEqual(b.recv(1), b"")  # peer sees EOF => shutdown happened
        a.close()


# --------------------------------------------------------------------------- bridge INTERRUPT
class BridgeInterruptTests(unittest.TestCase):
    def test_interrupt_while_worker_is_answering_suppresses_reply(self):
        handler = bridge_handler.HandlerSantaBridgeLLM()
        context = oac_stubs.make_context(handler, SID)

        class Response:
            status = 200

            def read(self):
                return json.dumps({"reply": "late", "speak": True}).encode()

            def close(self):
                pass

        def opener(request, timeout):
            handler.on_signal(context, oac_stubs.ChatSignal(type=oac_stubs.ChatSignalType.INTERRUPT))
            return Response()

        handler.bridge = bridge_core.SantaBridge(
            bridge_core.SantaApiClient("https://santa.example.test", "x" * 30, opener=opener))
        outputs = {oac_stubs.ChatDataType.AVATAR_TEXT: oac_stubs.HandlerDataInfo(
            definition=oac_stubs.DataBundleDefinition())}
        human = oac_stubs.ChatStreamIdentity(oac_stubs.ChatDataType.HUMAN_TEXT, 9, 1)
        handler.handle(context, oac_stubs.text_chunk("hello", human, True,
                                                     data_type=oac_stubs.ChatDataType.HUMAN_TEXT), outputs)
        emitted = context.data_submitter.get_streamer(oac_stubs.ChatDataType.AVATAR_TEXT).emitted
        self.assertEqual(emitted, [])

    def test_interrupt_is_in_signal_filters(self):
        handler = bridge_handler.HandlerSantaBridgeLLM()
        kinds = {rule.signal_type for rule in handler.get_handler_detail(None, None).signal_filters}
        self.assertIn(oac_stubs.ChatSignalType.INTERRUPT, kinds)


# --------------------------------------------------------------------------- H2: redaction
class RedactionTests(unittest.TestCase):
    class Level:
        def __init__(self, no):
            self.no = no

    class Exc:
        def __init__(self, kind):
            self.type = kind

    def test_sensitive_messages_and_exceptions_are_redacted_at_error(self):
        for name in ("handlers.asr.sensevoice.asr_handler_sensevoice", "asr.santa_sensevoice.x",
                     "service.rtc_service.rtc_stream", "fastrtc.webrtc", "llm.santa_bridge.llm_handler_santa_bridge"):
            record = {"name": name, "level": self.Level(40), "message": "child said: my pony is Star",
                      "exception": self.Exc(ValueError), "extra": {"text": "pony"}}
            server.redact_record(record)
            self.assertEqual(record["message"], "[redacted] exception=ValueError", name)
            self.assertIsNone(record["exception"])
            self.assertEqual(record["extra"], {})

    def test_other_modules_untouched(self):
        record = {"name": "chat_engine.chat_engine", "level": self.Level(40), "message": "engine ok",
                  "exception": None, "extra": {}}
        server.redact_record(record)
        self.assertEqual(record["message"], "engine ok")

    def test_stdlib_redactor(self):
        redactor = server._StdlibRedactor()
        try:
            raise RuntimeError("pony transcript")
        except RuntimeError:
            exc_info = sys.exc_info()
        error = logging.LogRecord("fastrtc", logging.ERROR, __file__, 1, "said %s", ("pony",), exc_info)
        self.assertTrue(redactor.filter(error))
        self.assertEqual(error.getMessage(), "[redacted] exception=RuntimeError")
        self.assertIsNone(error.exc_info)
        info = logging.LogRecord("fastrtc", logging.INFO, __file__, 1, "said pony", (), None)
        self.assertFalse(redactor.filter(info))


# --------------------------------------------------------------------------- H3: Dockerfile
class DockerfileTests(unittest.TestCase):
    def setUp(self):
        with open(os.path.join(ROOT, "Dockerfile"), encoding="utf-8") as f:
            self.docker = f.read()

    def test_pip_bootstrapped_and_tools_pinned(self):
        self.assertIn("python3.11 -m ensurepip --upgrade", self.docker)
        self.assertIn('"uv==${UV_VERSION}"', self.docker)
        self.assertIn("ARG FASTRTC_VERSION=0.0.34", self.docker)
        self.assertIn('"fastrtc==${FASTRTC_VERSION}"', self.docker)
        self.assertNotIn("pip install --upgrade pip uv", self.docker)

    def test_upstream_pinned_to_release_commit(self):
        self.assertIn("ARG OAC_REF=b28cc34714660fb9bbf4d9d456c011769cc84e76", self.docker)


if __name__ == "__main__":
    unittest.main()
