"""SantaSileroVAD: upstream Silero VAD with a short echo holdoff after Santa stops talking.

Upstream (OpenAvatarChat 0.6.0) re-enables the microphone the instant the server-side
CLIENT_PLAYBACK STREAM_END fires. That signal is raised when FlashHead EMITS Santa's last
frame, not when the browser has finished playing his voice, so the tail of his own speech
could still be coming out of the speakers and be heard as the child.

This overlay keeps the microphone COMPLETELY shut while Santa is playing and for
``PLAYBACK_HOLDOFF_S`` after STREAM_END. "Completely" matters: upstream handle() keeps
processing audio while its state is POST_END even when input is disabled (:434), and a
POST_END reconnection forces input_enabled=True (:558), so merely clearing input_enabled
would still let Santa's echo cancel the child's finished turn. While gated we never call the
upstream handle() at all:

  * STREAM_BEGIN -> playback active: gate shut, any pending holdoff cancelled, stale
                    VAD speech/reconnect state reset (upstream also pauses input);
  * STREAM_END   -> playback over: gate stays shut until the holdoff has elapsed (checked on
                    the next microphone chunk, so there is no timer thread to race or leak);
                    the first chunk after it resets the VAD state and listens normally;
  * STREAM_CANCEL-> interrupt ("Stop Santa"): reset and listen at once (upstream);
  * destroy      -> drop all playback state.

Outside playback/holdoff nothing changes, so a legitimate POST_END reconnection (the child
pausing mid-sentence before Santa answers) still works exactly as upstream.

The upstream module is imported under a private alias: OpenAvatarChat's ``import_class``
picks the FIRST non-abstract HandlerBase subclass in a module, so a module-level
``HandlerAudioVAD`` name would make it load the upstream class instead of ours.
Nothing here logs audio, text or session identifiers.
"""
import importlib
import os
import time
from typing import Callable, Optional

from chat_engine.data_models.chat_data_type import ChatDataType
from chat_engine.data_models.chat_signal_type import ChatSignalType

UPSTREAM_MODULES = ("vad.silerovad.vad_handler_silero", "handlers.vad.silerovad.vad_handler_silero")
PLAYBACK_HOLDOFF_S = 0.3


def _import_upstream():
    last_error: Optional[Exception] = None
    for name in UPSTREAM_MODULES:
        try:
            return importlib.import_module(name)
        except ImportError as error:  # pragma: no cover - depends on sys.path layout
            last_error = error
    raise ImportError("upstream Silero VAD handler not found") from last_error


_upstream = _import_upstream()


def _is_playback(signal) -> bool:
    stream = getattr(signal, "related_stream", None)
    return stream is not None and getattr(stream, "data_type", None) == ChatDataType.CLIENT_PLAYBACK


class HandlerSantaSileroVAD(_upstream.HandlerAudioVAD):
    holdoff_s: float = PLAYBACK_HOLDOFF_S
    clock: Callable[[], float] = staticmethod(time.monotonic)

    def load(self, engine_config, handler_config=None):
        # Upstream resolves silero_vad.onnx relative to handler_root, which the engine sets
        # to THIS overlay's folder; point it back at the upstream handler's folder.
        self.handler_root = os.path.dirname(os.path.abspath(_upstream.__file__))
        return super().load(engine_config, handler_config)

    # ---------------------------------------------------------------- playback gate
    @staticmethod
    def _clear(context) -> None:
        context.santa_playback_active = False
        context.santa_resume_at = None

    def _gated(self, context) -> bool:
        """True while Santa's audio may still reach the microphone."""
        if getattr(context, "santa_playback_active", False):
            return True
        resume_at = getattr(context, "santa_resume_at", None)
        if resume_at is None:
            return False
        if self.clock() < resume_at:
            return True
        # Holdoff over: listen again from a clean slate.
        context.santa_resume_at = None
        self._reset_vad_state(context)
        context.input_enabled = True
        return False

    @staticmethod
    def _reset_vad_state(context) -> None:
        """Drop stale speech/POST_END/reconnect buffers, as upstream does when a POST_END
        monitoring period times out (status END + reset_reconnect_state) followed by its
        end-of-speech reset (reset + reset_model), so Santa's echo can never be stitched onto
        an old turn and the next turn starts clean."""
        status = getattr(_upstream, "SpeakingStatus", None)
        if status is not None and hasattr(context, "speaking_status"):
            context.speaking_status = status.END
        for name in ("reset_reconnect_state", "reset", "reset_model"):
            method = getattr(context, name, None)
            if not callable(method):
                continue
            if name == "reset" and getattr(context, "slice_context", None) is None:
                continue  # upstream reset() flushes the slicer; not created yet
            method()

    # ---------------------------------------------------------------- engine API
    def handle(self, context, inputs, output_definitions):
        if self._gated(context):
            return None  # never reaches upstream, so POST_END cannot bypass the pause
        return super().handle(context, inputs, output_definitions)

    def on_signal(self, context, signal):
        if _is_playback(signal):
            if signal.type == ChatSignalType.STREAM_BEGIN:
                context.santa_playback_active = True
                context.santa_resume_at = None
                self._reset_vad_state(context)
            elif signal.type == ChatSignalType.STREAM_END:
                # Santa's last frame left the server; his voice may still be playing.
                context.santa_playback_active = False
                context.input_enabled = False
                context.santa_resume_at = self.clock() + self.holdoff_s
                return None
            elif signal.type == ChatSignalType.STREAM_CANCEL:
                self._clear(context)
                self._reset_vad_state(context)
        return super().on_signal(context, signal)

    def destroy_context(self, context):
        self._clear(context)
        return super().destroy_context(context)
