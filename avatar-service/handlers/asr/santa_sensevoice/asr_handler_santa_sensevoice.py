"""SantaSenseVoice: upstream SenseVoice ASR with child-audio disk dumping removed.

Upstream OpenAvatarChat 0.6.0 `ASRContext.__init__` hardcodes `dump_audio = True` and opens
`<project>/dump_talk_audio.pcm`, then `handle()` appends every utterance to it. For a child-
facing product audio must never touch disk, so:

  * `SafeASRContext` re-implements the context WITHOUT calling the upstream constructor, so
    the dump file is never opened, and pins `dump_audio` / `audio_dump_file` off.
  * `HandlerSantaSenseVoice.handle()` re-asserts that before delegating every utterance.
  * `harden_upstream_module()` replaces the upstream `ASRContext.__init__` itself, so even a
    direct construction elsewhere cannot open the file. `server.py` calls it at boot.

The upstream module is imported under a private alias on purpose: OpenAvatarChat's
`import_class` picks the FIRST non-abstract HandlerBase subclass in alphabetical order, and a
module-level `HandlerASR` name would make it load the unsafe upstream class instead of ours.
"""
import importlib
from typing import Optional

from chat_engine.contexts.handler_context import HandlerContext

UPSTREAM_MODULES = ("asr.sensevoice.asr_handler_sensevoice", "handlers.asr.sensevoice.asr_handler_sensevoice")


def _import_upstream():
    last_error: Optional[Exception] = None
    for name in UPSTREAM_MODULES:
        try:
            return importlib.import_module(name)
        except ImportError as error:  # pragma: no cover - depends on sys.path layout
            last_error = error
    raise ImportError("upstream SenseVoice handler not found") from last_error


def _safe_context_init(self, session_id: str):
    from engine_utils.general_slicer import SliceContext

    HandlerContext.__init__(self, session_id)
    self.config = None
    self.local_session_id = 0
    self.output_audios = []
    self.audio_slice_context = SliceContext.create_numpy_slice_context(slice_size=16000, slice_axis=0)
    self.cache = {}
    self.dump_audio = False
    self.audio_dump_file = None


def _close_dump(context) -> None:
    dump = getattr(context, "audio_dump_file", None)
    if dump is not None:
        try:
            dump.close()
        except Exception:
            pass
    context.dump_audio = False
    context.audio_dump_file = None


def harden_upstream_module(module=None):
    """Make upstream ASRContext construction side-effect free (idempotent)."""
    module = module or _import_upstream()
    context_class = getattr(module, "ASRContext", None)
    if context_class is not None and getattr(context_class, "_santa_hardened", False) is not True:
        context_class.__init__ = _safe_context_init
        context_class._santa_hardened = True
    return module


_upstream = harden_upstream_module()


class SafeASRContext(_upstream.ASRContext):
    def __init__(self, session_id: str):  # never calls the upstream constructor
        _safe_context_init(self, session_id)


class HandlerSantaSenseVoice(_upstream.HandlerASR):
    def create_context(self, session_context, handler_config=None):
        return SafeASRContext(session_context.session_info.session_id)

    def handle(self, context, inputs, output_definitions):
        _close_dump(context)
        return super().handle(context, inputs, output_definitions)

    def destroy_context(self, context):
        _close_dump(context)
        super().destroy_context(context)
