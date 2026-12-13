import io
import json
import os
import sys
import threading
import unittest
import urllib.error
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import oac_stubs  # noqa: E402

oac_stubs.install()

import santa_bridge_core as core  # noqa: E402
import llm_handler_santa_bridge as handler_module  # noqa: E402

SID = "a" * 64
SECRET = "bridge-test-secret-0123456789"


class FakeResponse:
    def __init__(self, body, status=200):
        self.status = status
        self._body = json.dumps(body).encode()

    def read(self):
        return self._body

    def close(self):
        pass


class RecordingOpener:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    def __call__(self, request, timeout):
        self.requests.append(request)
        response = self.responses.pop(0) if self.responses else FakeResponse({"reply": "Ho ho!", "speak": True})
        if isinstance(response, Exception):
            raise response
        return response

    def payload(self, index=-1):
        return json.loads(self.requests[index].data.decode())


def bridge_with(*responses):
    opener = RecordingOpener(*responses)
    client = core.SantaApiClient("https://santa.example.test", SECRET, opener=opener)
    return core.SantaBridge(client), opener


class SessionIdTests(unittest.TestCase):
    def test_plain_and_reconnect_suffix(self):
        self.assertEqual(core.normalize_session_id(SID), SID)
        self.assertEqual(core.normalize_session_id(SID + "-0a1b2c3d"), SID)

    def test_rejects_other_shapes(self):
        for bad in (None, "", "A" * 64, SID + "-xyz", SID[:-1], "../" + SID, SID + "-0a1b2c3d4"):
            self.assertIsNone(core.normalize_session_id(bad), bad)


class TextAndHistoryTests(unittest.TestCase):
    def test_clean_child_text_strips_asr_tags_and_truncates(self):
        self.assertEqual(core.clean_child_text("<|en|><|NEUTRAL|>  hello   Santa "), "hello Santa")
        self.assertEqual(len(core.clean_child_text("x" * 1000)), 350)

    def test_history_is_bounded(self):
        history = core.BoundedHistory()
        for i in range(20):
            history.add("user", f"u{i}" + "y" * 600)
        items = history.as_list()
        self.assertEqual(len(items), 8)
        self.assertTrue(all(len(item["content"]) <= 430 for item in items))
        self.assertTrue(items[-1]["content"].startswith("u19"))


class ClientTests(unittest.TestCase):
    def test_requires_https_and_secret(self):
        with self.assertRaises(ValueError):
            core.SantaApiClient("http://santa.example.test", SECRET)
        with self.assertRaises(ValueError):
            core.SantaApiClient("https://santa.example.test", "")
        core.SantaApiClient("http://localhost:8787", SECRET)

    def test_sends_bearer_secret(self):
        bridge, opener = bridge_with()
        bridge.respond(SID, "hello")
        request = opener.requests[0]
        self.assertEqual(request.full_url, "https://santa.example.test/api/avatar/turn")
        self.assertEqual(request.get_header("Authorization"), f"Bearer {SECRET}")


class BridgeTests(unittest.TestCase):
    def test_turn_payload_and_reply(self):
        bridge, opener = bridge_with(FakeResponse(
            {"reply": "A dragon!", "done": False, "readyForWorkshop": True, "speak": True, "remaining": 90}))
        reply = bridge.respond(SID + "-0a1b2c3d", "<|en|>I want a dragon")
        self.assertEqual(reply.text, "A dragon!")
        self.assertEqual(reply.metadata(), {"done": False, "readyForWorkshop": True, "speak": True})
        self.assertEqual(opener.payload(), {"sessionId": SID, "text": "I want a dragon", "history": [],
                                            "continuation": False})

    def test_history_carries_into_next_turn(self):
        bridge, opener = bridge_with(FakeResponse({"reply": "One", "speak": True}),
                                     FakeResponse({"reply": "Two", "speak": True}))
        bridge.respond(SID, "first")
        bridge.respond(SID, "second")
        self.assertEqual(opener.payload(1)["history"], [
            {"role": "user", "content": "first"}, {"role": "assistant", "content": "One"}])

    def test_greeting_marker(self):
        bridge, opener = bridge_with(FakeResponse({"greeting": "Ho, ho, ho!", "speak": True}))
        reply = bridge.respond(SID, "__santa_greeting__")
        self.assertEqual(opener.requests[0].full_url, "https://santa.example.test/api/avatar/greeting")
        self.assertEqual(opener.payload(), {"sessionId": SID})
        self.assertEqual(reply.text, "Ho, ho, ho!")
        self.assertTrue(reply.speak)

    def test_continue_marker_is_a_continuation_turn(self):
        bridge, opener = bridge_with(FakeResponse({"reply": "Rudolph loves carrots!", "speak": True}))
        bridge.respond(SID, "__santa_continue__")
        self.assertEqual(opener.payload()["continuation"], True)
        self.assertEqual(opener.payload()["text"], "")

    def test_empty_speech_produces_nothing(self):
        bridge, opener = bridge_with()
        self.assertIsNone(bridge.respond(SID, "<|en|>  "))
        self.assertEqual(opener.requests, [])

    def test_worker_failure_is_a_silent_safe_fallback(self):
        for failure in (urllib.error.HTTPError("u", 503, "x", {}, io.BytesIO(b"")), OSError("down"),
                        FakeResponse({"oops": 1}, status=500)):
            bridge, _ = bridge_with(failure)
            reply = bridge.respond(SID, "hello")
            self.assertEqual(reply.text, core.FALLBACK_REPLY)
            self.assertFalse(reply.speak, "fallback must not spend uncapped ElevenLabs credit")

    def test_done_and_speak_false_pass_through(self):
        bridge, _ = bridge_with(FakeResponse({"reply": "Bye!", "done": True, "speak": False}))
        reply = bridge.respond(SID, "hi")
        self.assertTrue(reply.done)
        self.assertFalse(reply.speak)

    def test_invalid_session_never_calls_worker(self):
        bridge, opener = bridge_with()
        reply = bridge.respond("not-a-session", "hello")
        self.assertFalse(reply.speak)
        self.assertEqual(opener.requests, [])

    def test_turns_are_serialized_per_session(self):
        active = []
        overlaps = []
        gate = threading.Event()

        def slow_opener(request, timeout):
            active.append(1)
            if len(active) > 1:
                overlaps.append(True)
            gate.wait(0.05)
            active.pop()
            return FakeResponse({"reply": "ok", "speak": True})

        bridge = core.SantaBridge(core.SantaApiClient("https://santa.example.test", SECRET, opener=slow_opener))
        threads = [threading.Thread(target=bridge.respond, args=(SID, f"t{i}")) for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(overlaps, [])

    def test_never_logs_child_text(self):
        oac_stubs.LOGGER.records.clear()
        bridge, _ = bridge_with(OSError("down"))
        bridge.respond(SID, "my secret wish is a pony")
        self.assertFalse(any("pony" in message for _, message in oac_stubs.LOGGER.records))


class HandlerTests(unittest.TestCase):
    def setUp(self):
        self.handler = handler_module.HandlerSantaBridgeLLM()
        self.opener = RecordingOpener()
        client = core.SantaApiClient("https://santa.example.test", SECRET, opener=self.opener)
        self.handler.bridge = core.SantaBridge(client)
        self.context = oac_stubs.make_context(self.handler, SID)
        self.outputs = {oac_stubs.ChatDataType.AVATAR_TEXT: oac_stubs.HandlerDataInfo(
            type=oac_stubs.ChatDataType.AVATAR_TEXT, definition=oac_stubs.DataBundleDefinition())}
        self.human = oac_stubs.ChatStreamIdentity(oac_stubs.ChatDataType.HUMAN_TEXT, 99, 1)

    def send(self, text, last=True):
        chunk = oac_stubs.text_chunk(text, self.human, last, data_type=oac_stubs.ChatDataType.HUMAN_TEXT)
        self.handler.handle(self.context, chunk, self.outputs)
        return self.context.data_submitter.get_streamer(oac_stubs.ChatDataType.AVATAR_TEXT).emitted

    def test_load_fails_closed_without_configuration(self):
        with mock.patch.dict(os.environ, {"SANTA_API_BASE_URL": "", "AVATAR_SERVICE_SECRET": ""}):
            with self.assertRaises(ValueError):
                handler_module.HandlerSantaBridgeLLM().load(None, handler_module.SantaBridgeConfig())

    def test_load_succeeds_with_configuration(self):
        with mock.patch.dict(os.environ, {"SANTA_API_BASE_URL": "https://santa.example.test",
                                          "AVATAR_SERVICE_SECRET": SECRET}):
            h = handler_module.HandlerSantaBridgeLLM()
            h.load(None, handler_module.SantaBridgeConfig())
            self.assertIsNotNone(h.bridge)

    def test_emits_text_then_final_metadata_bundle(self):
        self.opener.responses.append(FakeResponse(
            {"reply": "Ho ho ho!", "done": True, "readyForWorkshop": False, "speak": True}))
        emitted = self.send("hello")
        self.assertEqual(len(emitted), 2)
        first, last = emitted
        self.assertEqual(first["data"].get_main_data(), "Ho ho ho!")
        self.assertFalse(first["finish"])
        self.assertEqual(first["data"].metadata.get("speak"), True)
        self.assertEqual(last["data"].get_main_data(), "")
        self.assertTrue(last["finish"])
        self.assertEqual(last["data"].metadata, {"done": True, "readyForWorkshop": False, "speak": True})
        self.assertEqual(first["stream"], last["stream"])

    def test_accumulates_partial_human_text(self):
        self.send("I want ", last=False)
        self.send("a dragon")
        self.assertEqual(self.opener.payload()["text"], "I want a dragon")

    def test_cancel_during_worker_call_suppresses_output(self):
        handler, context = self.handler, self.context

        human_key = self.human.stream_key_str

        def cancelling_opener(request, timeout):
            stream = mock.Mock()
            stream.stream_key_str = "some-other-stream"
            handler.on_signal(context, oac_stubs.ChatSignal(type=oac_stubs.ChatSignalType.STREAM_CANCEL,
                                                            related_stream=stream))
            self.assertEqual(len(context.pending), 1, "unrelated cancel must not drop the reply")
            stream.stream_key_str = human_key
            handler.on_signal(context, oac_stubs.ChatSignal(type=oac_stubs.ChatSignalType.STREAM_CANCEL,
                                                            related_stream=stream))
            return FakeResponse({"reply": "late", "speak": True})

        self.handler.bridge.client._opener = cancelling_opener
        self.assertEqual(self.send("hello"), [])
        self.assertEqual(self.avatar_streamer().streams, [], "no stray empty AVATAR_TEXT stream")
        self.assertEqual(context.pending, {})

    def avatar_streamer(self):
        return self.context.data_submitter.get_streamer(oac_stubs.ChatDataType.AVATAR_TEXT)

    def test_no_avatar_text_stream_is_opened_before_the_worker_answers(self):
        seen = []

        def opener(request, timeout):
            seen.append(list(self.avatar_streamer().streams))
            return FakeResponse({"reply": "Ho ho!", "speak": True})

        self.handler.bridge.client._opener = opener
        emitted = self.send("hello")
        self.assertEqual(seen, [[]])
        self.assertEqual(len(emitted), 2)

    def test_late_speech_after_the_closing_never_reaches_the_worker_or_opens_a_stream(self):
        for terminal in ({"done": True}, {"readyForWorkshop": True}):
            with self.subTest(terminal=terminal):
                self.setUp()
                self.opener.responses.append(FakeResponse({"reply": "Goodbye!", "speak": True, **terminal}))
                self.assertEqual(len(self.send("bye santa")), 2)
                self.assertTrue(self.handler.bridge.is_terminal(SID))
                streams = list(self.avatar_streamer().streams)
                self.send("wait one more thing")  # late ASR while the closing is still playing
                self.send(core.CONTINUE_MARKER)
                self.assertEqual(len(self.opener.requests), 1, "no Worker call after the closing")
                self.assertEqual(len(self.avatar_streamer().emitted), 2)
                self.assertEqual(self.avatar_streamer().streams, streams, "no new AVATAR_TEXT stream")

    def test_cancelled_closing_is_not_terminal(self):
        handler, context = self.handler, self.context

        def opener(request, timeout):
            handler.on_signal(context, oac_stubs.ChatSignal(type=oac_stubs.ChatSignalType.INTERRUPT))
            return FakeResponse({"reply": "Goodbye!", "done": True, "speak": True})

        self.handler.bridge.client._opener = opener
        self.assertEqual(self.send("bye"), [])
        self.assertFalse(self.handler.bridge.is_terminal(SID))

    def test_empty_utterance_closes_stream_without_text(self):
        emitted = self.send("<|en|>")
        self.assertEqual(len(emitted), 1)
        self.assertTrue(emitted[0]["finish"])
        self.assertEqual(emitted[0]["data"].metadata["speak"], False)


if __name__ == "__main__":
    unittest.main()
