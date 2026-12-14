"""SantaSileroVAD: the microphone stays paused ~300 ms after Santa's playback ends."""
import os
import sys
import types
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import oac_stubs  # noqa: E402

oac_stubs.install()

import vad_handler_santa_silero as santa_vad  # noqa: E402

ROOT = oac_stubs.ROOT
T = oac_stubs.ChatSignalType
PLAYBACK = oac_stubs.ChatStreamIdentity(oac_stubs.ChatDataType.CLIENT_PLAYBACK, 7, 1)
HUMAN = oac_stubs.ChatStreamIdentity(oac_stubs.ChatDataType.HUMAN_AUDIO, 3, 1)
UPSTREAM = sys.modules["vad.silerovad.vad_handler_silero"]


class Fixture(unittest.TestCase):
    handler_class = santa_vad.HandlerSantaSileroVAD

    def setUp(self):
        self.now = [100.0]
        self.handler = self.handler_class()
        self.handler.clock = lambda: self.now[0]
        self.context = self.handler.create_context(oac_stubs.FakeSessionContext("s"))

    def signal(self, kind, stream=PLAYBACK):
        self.handler.on_signal(self.context, oac_stubs.ChatSignal(type=kind, related_stream=stream))

    def mic(self, seconds=0.0, speech=False):
        """Advance time, then deliver one microphone chunk; True if VAD processed it."""
        self.now[0] += seconds
        before = self.context.heard
        self.handler.handle(self.context, types.SimpleNamespace(speech=speech), {})
        return self.context.heard > before

    def enter_post_end(self):
        """The child just finished a turn: upstream is monitoring in POST_END with input off
        and the finished stream + audio buffered for a possible reconnection."""
        self.context.speaking_status = UPSTREAM.SpeakingStatus.POST_END
        self.context.input_enabled = False
        self.context.previous_stream_id = HUMAN
        self.context.previous_stream_audio.append("turn-audio")
        self.context.accumulated_speech_audio.append("turn-audio")
        self.context.post_end_counter = 4096
        self.context.speech_length = 9000
        self.context.slice_context.pending.append("partial-clip")


class UpstreamControlTests(Fixture):
    handler_class = UPSTREAM.HandlerAudioVAD

    def test_upstream_listens_the_instant_playback_ends(self):
        self.signal(T.STREAM_BEGIN)
        self.assertFalse(self.mic())
        self.signal(T.STREAM_END)
        self.assertTrue(self.mic(0.0), "upstream re-enables with no holdoff (the echo risk)")


class UpstreamPostEndControlTests(Fixture):
    handler_class = UPSTREAM.HandlerAudioVAD

    def test_upstream_post_end_hears_santa_echo_during_playback(self):
        self.enter_post_end()
        self.signal(T.STREAM_BEGIN)
        self.assertTrue(self.mic(0.1, speech=True), "upstream bypasses the pause in POST_END")
        self.assertEqual(len(self.context.reconnects), 1, "echo cancels the child's finished turn")
        self.assertTrue(self.context.input_enabled, "and reconnection re-opens the mic mid-playback")


class PostEndTests(Fixture):
    def assert_clean(self):
        c = self.context
        self.assertEqual(c.speaking_status, UPSTREAM.SpeakingStatus.END)
        self.assertIsNone(c.previous_stream_id)
        self.assertEqual(c.previous_stream_audio, [])
        self.assertEqual(c.accumulated_speech_audio, [])
        self.assertEqual(c.current_stream_audio, [])
        self.assertEqual(c.post_end_counter, 0)
        self.assertEqual(c.speech_length, 0)
        self.assertEqual(c.slice_context.pending, [])
        self.assertEqual(c.model_state, "zeros")

    def test_stream_begin_during_post_end_suppresses_the_mic(self):
        self.enter_post_end()
        self.signal(T.STREAM_BEGIN)
        self.assertTrue(self.context.santa_playback_active)
        self.assert_clean()
        for _ in range(5):
            self.assertFalse(self.mic(0.5, speech=True))
        self.assertEqual(self.context.reconnects, [], "Santa's echo never reaches upstream")
        self.assertFalse(self.context.input_enabled)

    def test_post_end_still_suppressed_if_reset_state_is_reentered_during_playback(self):
        # Even if something (another thread, a future upstream) puts the VAD back in
        # POST_END while Santa is talking, the gate does not depend on the status.
        self.signal(T.STREAM_BEGIN)
        self.enter_post_end()
        self.assertFalse(self.mic(0.1, speech=True))
        self.assertEqual(self.context.reconnects, [])

    def test_stream_end_inside_the_holdoff_during_post_end_suppresses_the_mic(self):
        self.signal(T.STREAM_BEGIN)
        self.signal(T.STREAM_END)
        self.assertFalse(self.context.santa_playback_active)
        self.enter_post_end()
        self.assertFalse(self.mic(0.0, speech=True))
        self.assertFalse(self.mic(0.299, speech=True))
        self.assertEqual(self.context.reconnects, [])
        self.assertFalse(self.context.input_enabled)

    def test_pre_playback_post_end_reconnection_passes_through(self):
        self.enter_post_end()  # child paused mid-sentence; Santa has not started yet
        self.assertTrue(self.mic(0.1, speech=True))
        self.assertEqual(self.context.reconnects, [(HUMAN, ["turn-audio"])])
        self.assertTrue(self.context.input_enabled)
        self.assertEqual(self.context.speaking_status, UPSTREAM.SpeakingStatus.START)

    def test_normal_turn_after_the_holdoff_starts_clean(self):
        self.enter_post_end()
        self.signal(T.STREAM_BEGIN)
        self.assertFalse(self.mic(1.0, speech=True))
        self.signal(T.STREAM_END)
        self.enter_post_end()  # stale state somehow left behind
        self.assertFalse(self.mic(0.2, speech=True))
        self.assertTrue(self.mic(0.1))
        self.assert_clean()
        self.assertTrue(self.context.input_enabled)
        self.assertEqual(self.context.reconnects, [], "no stale reconnection after resuming")
        self.assertTrue(self.mic(0.02, speech=True))
        self.assertTrue(self.mic(0.02))

    def test_cancel_during_post_end_resets_and_listens(self):
        self.enter_post_end()
        self.signal(T.STREAM_BEGIN)
        self.signal(T.STREAM_CANCEL)
        self.assert_clean()
        self.assertFalse(self.context.santa_playback_active)
        self.assertTrue(self.mic(0.0, speech=True))
        self.assertEqual(self.context.reconnects, [])

    def test_reset_skips_slicer_flush_before_create_context(self):
        bare = types.SimpleNamespace(speaking_status=None, slice_context=None, calls=[])
        bare.reset = lambda: bare.calls.append("reset")
        bare.reset_model = lambda: bare.calls.append("model")
        bare.reset_reconnect_state = lambda: bare.calls.append("reconnect")
        santa_vad.HandlerSantaSileroVAD._reset_vad_state(bare)
        self.assertEqual(bare.calls, ["reconnect", "model"])
        self.assertEqual(bare.speaking_status, UPSTREAM.SpeakingStatus.END)


class HoldoffTests(Fixture):
    def test_holds_off_300ms_after_stream_end(self):
        self.assertEqual(santa_vad.PLAYBACK_HOLDOFF_S, 0.3)
        self.signal(T.STREAM_BEGIN)
        self.assertTrue(self.context.santa_playback_active)
        self.assertFalse(self.mic(0.5))
        self.signal(T.STREAM_END)
        self.assertFalse(self.context.santa_playback_active)
        self.assertFalse(self.context.input_enabled)
        self.assertFalse(self.mic(0.0))
        self.assertFalse(self.mic(0.299))
        self.assertTrue(self.mic(0.001))
        self.assertTrue(self.context.input_enabled)
        self.assertIsNone(self.context.santa_resume_at)
        self.assertTrue(self.mic(0.02))

    def test_next_stream_begin_cancels_a_pending_holdoff(self):
        self.signal(T.STREAM_BEGIN)
        self.signal(T.STREAM_END)
        self.now[0] += 0.1
        self.signal(T.STREAM_BEGIN)  # Santa's next utterance starts within the holdoff
        self.assertIsNone(self.context.santa_resume_at)
        self.assertFalse(self.mic(1.0), "a stale holdoff must not re-open the mic mid-utterance")
        self.signal(T.STREAM_END)
        self.assertFalse(self.mic(0.2))
        self.assertTrue(self.mic(0.1))

    def test_interrupt_cancel_resumes_at_once(self):
        self.signal(T.STREAM_BEGIN)
        self.signal(T.STREAM_END)
        self.signal(T.STREAM_CANCEL)  # "Stop Santa" / interruption
        self.assertIsNone(self.context.santa_resume_at)
        self.assertTrue(self.context.input_enabled)
        self.assertTrue(self.mic(0.0))

    def test_cancel_without_pending_holdoff_behaves_like_upstream(self):
        self.signal(T.STREAM_BEGIN)
        self.signal(T.STREAM_CANCEL)
        self.assertTrue(self.mic(0.0))

    def test_repeated_stream_end_extends_from_the_latest(self):
        self.signal(T.STREAM_BEGIN)
        self.signal(T.STREAM_END)
        self.now[0] += 0.2
        self.signal(T.STREAM_END)
        self.assertFalse(self.mic(0.2))
        self.assertTrue(self.mic(0.1))

    def test_non_playback_signals_do_not_touch_the_holdoff(self):
        self.signal(T.STREAM_BEGIN)
        self.signal(T.STREAM_END)
        pending = self.context.santa_resume_at
        self.signal(T.STREAM_END, stream=HUMAN)
        self.signal(T.STREAM_BEGIN, stream=None)
        self.assertEqual(self.context.santa_resume_at, pending)
        self.assertTrue(self.mic(0.3))

    def test_destroy_drops_a_pending_holdoff(self):
        self.signal(T.STREAM_BEGIN)
        self.signal(T.STREAM_END)
        self.handler.destroy_context(self.context)
        self.assertIsNone(self.context.santa_resume_at)
        self.assertFalse(self.context.santa_playback_active)
        self.assertFalse(self.context.input_enabled)
        self.assertFalse(self.mic(5.0), "nothing re-opens a destroyed session's mic")

    def test_no_timer_threads_are_created(self):
        import threading
        before = threading.active_count()
        self.signal(T.STREAM_BEGIN)
        self.signal(T.STREAM_END)
        self.assertEqual(threading.active_count(), before)


class LoadingTests(unittest.TestCase):
    def test_engine_picks_the_santa_class(self):
        chosen = oac_stubs.import_class_choice(santa_vad, oac_stubs.HandlerBase)
        self.assertIs(chosen, santa_vad.HandlerSantaSileroVAD)
        self.assertFalse(hasattr(santa_vad, "HandlerAudioVAD"))

    def test_model_loads_from_the_upstream_handler_folder(self):
        handler = santa_vad.HandlerSantaSileroVAD()
        handler.handler_root = os.path.join(ROOT, "handlers", "vad", "santa_silero")
        handler.load(None, None)
        upstream_root = os.path.dirname(os.path.abspath(UPSTREAM.__file__))
        self.assertEqual(handler.model_path, os.path.join(upstream_root, "silero_vad", "src", "silero_vad",
                                                          "data", "silero_vad.onnx"))

    def test_config_uses_the_overlay(self):
        with open(os.path.join(ROOT, "config", "santa_soulx_openavatar.yaml"), encoding="utf-8") as f:
            raw = f.read()
        self.assertIn("module: vad/santa_silero/vad_handler_santa_silero", raw)
        self.assertNotIn("module: vad/silerovad/vad_handler_silero", raw)


if __name__ == "__main__":
    unittest.main()
