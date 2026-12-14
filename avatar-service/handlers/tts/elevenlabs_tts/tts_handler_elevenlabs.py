"""ElevenLabsTTS: OpenAvatarChat v0.6.0 TTS handler using Santa's ElevenLabs voice.

Pattern mirrors upstream `tts_handler_cosyvoice_bailian.py`:
  AVATAR_TEXT in -> AVATAR_AUDIO (24 kHz mono float32) out, one output stream per reply.

Concurrency contract (one live reply per session):
  * Creating a reply's output stream, emitting audio, finishing the stream and cancelling
    all happen under `context.lock`, and every emission re-checks that its reply is still
    the active one AND still owns the streamer's current stream. A superseded or cancelled
    synthesis thread therefore can never write to, or finish, a newer reply's stream.
  * Cancelling closes the open ElevenLabs HTTP response, so a blocked `read()` returns at
    once and ElevenLabs stops generating (and billing) the rest of the utterance.
  * Both STREAM_CANCEL and INTERRUPT (the parent's "Stop Santa" button) cancel, including
    work that is still pending before any audio reached FlashHead.

When the bridge marks a reply `speak=False` (spend cap reached or Worker unreachable),
ElevenLabs is never called; a short silent end frame closes the stream so FlashHead's
CLIENT_PLAYBACK lifecycle still completes and the browser can move on.
"""
import os
import sys
import threading
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Dict, Optional, cast

import numpy as np
from loguru import logger
from pydantic import BaseModel, Field

from chat_engine.common.handler_base import HandlerBase, HandlerBaseInfo, HandlerDataInfo, HandlerDetail
from chat_engine.contexts.handler_context import HandlerContext
from chat_engine.contexts.session_context import SessionContext
from chat_engine.data_models.chat_data.chat_data_model import ChatData
from chat_engine.data_models.chat_data_type import ChatDataType
from chat_engine.data_models.chat_engine_config_data import ChatEngineConfigModel, HandlerBaseConfigModel
from chat_engine.data_models.chat_signal import ChatSignal, SignalFilterRule
from chat_engine.data_models.chat_signal_type import ChatSignalType
from chat_engine.data_models.chat_stream_config import ChatStreamConfig
from chat_engine.data_models.runtime_data.data_bundle import DataBundle, DataBundleDefinition, DataBundleEntry

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from elevenlabs_core import SAMPLE_RATE, ElevenLabsStreamer, abort_response, clean_tts_text  # noqa: E402

END_FRAME_SAMPLES = 240


class ElevenLabsTTSConfig(HandlerBaseConfigModel, BaseModel):
    sample_rate: int = Field(default=SAMPLE_RATE)
    # Low-latency default for live lip-sync; set ELEVENLABS_MODEL=eleven_v3 to match other clips.
    model_id: str = Field(default="eleven_flash_v2_5")
    request_timeout: float = Field(default=20.0)


@dataclass
class TTSReply:
    input_stream_key: Any
    output_stream_key: Any = None
    text: str = ""
    speak: bool = True
    final: bool = False
    cancel: threading.Event = field(default_factory=threading.Event)
    response: Any = None
    worker: Optional[threading.Thread] = None


class ElevenLabsTTSContext(HandlerContext):
    def __init__(self, session_id: str):
        super().__init__(session_id)
        self.lock = threading.RLock()
        self.active: Optional[TTSReply] = None
        self.output_definition = None
        # Replies that were superseded, cancelled or finished; late chunks are ignored.
        self.retired = deque(maxlen=64)


class HandlerTTSElevenLabs(HandlerBase):
    def __init__(self):
        super().__init__()
        self.sample_rate = SAMPLE_RATE
        self.streamer: Optional[ElevenLabsStreamer] = None

    def get_handler_info(self) -> HandlerBaseInfo:
        return HandlerBaseInfo(config_model=ElevenLabsTTSConfig)

    def load(self, engine_config: ChatEngineConfigModel, handler_config: Optional[BaseModel] = None):
        config = handler_config if isinstance(handler_config, ElevenLabsTTSConfig) else ElevenLabsTTSConfig()
        if config.sample_rate != SAMPLE_RATE:
            raise ValueError("ElevenLabsTTS streams pcm_24000; sample_rate must be 24000")
        self.sample_rate = config.sample_rate
        try:
            self.streamer = ElevenLabsStreamer(
                api_key=os.getenv("ELEVENLABS_API_KEY", ""),
                voice_id=os.getenv("ELEVENLABS_VOICE_ID", ""),
                model_id=os.getenv("ELEVENLABS_MODEL", "") or config.model_id,
                timeout=config.request_timeout,
            )
        except ValueError:
            message = "ElevenLabsTTS requires ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID"
            logger.error(message)
            raise ValueError(message) from None

    def create_context(self, session_context, handler_config=None):
        return ElevenLabsTTSContext(session_context.session_info.session_id)

    def start_context(self, session_context, handler_context):
        pass

    def get_handler_detail(self, session_context: SessionContext, context: HandlerContext) -> HandlerDetail:
        definition = DataBundleDefinition()
        definition.add_entry(DataBundleEntry.create_audio_entry("avatar_audio", 1, self.sample_rate))
        return HandlerDetail(
            inputs={ChatDataType.AVATAR_TEXT: HandlerDataInfo(type=ChatDataType.AVATAR_TEXT)},
            outputs={ChatDataType.AVATAR_AUDIO: HandlerDataInfo(type=ChatDataType.AVATAR_AUDIO, definition=definition)},
            signal_filters=[
                SignalFilterRule(ChatSignalType.STREAM_CANCEL, None, None),
                SignalFilterRule(ChatSignalType.INTERRUPT, None, None),
            ],
        )

    # ------------------------------------------------------------------ emission
    def _owns_stream(self, context: ElevenLabsTTSContext, reply: TTSReply) -> bool:
        if reply.cancel.is_set() or context.active is not reply:
            return False
        streamer = context.data_submitter.get_streamer(ChatDataType.AVATAR_AUDIO)
        current = streamer.current_stream
        return current is not None and current.identity.key == reply.output_stream_key

    def _emit(self, context: ElevenLabsTTSContext, reply: TTSReply, audio: np.ndarray,
              finish: bool = False) -> bool:
        """Atomically emit onto this reply's own stream; refuses if superseded or cancelled."""
        with context.lock:
            if not self._owns_stream(context, reply):
                return False
            bundle = DataBundle(context.output_definition)
            bundle.set_main_data(audio.astype(np.float32))
            context.submit_data(bundle, finish_stream=finish)
            if finish:
                context.active = None
                context.retired.append(reply.input_stream_key)
            return True

    def _finish(self, context: ElevenLabsTTSContext, reply: TTSReply):
        self._emit(context, reply, np.zeros((1, END_FRAME_SAMPLES), dtype=np.float32), finish=True)

    def _synthesize(self, context: ElevenLabsTTSContext, reply: TTSReply, text: str):
        def on_open(response):
            with context.lock:
                reply.response = response
                cancelled = reply.cancel.is_set()
            if cancelled:
                abort_response(response)

        try:
            if self.streamer is not None:
                self.streamer.stream(text, reply.cancel, lambda audio: self._emit(context, reply, audio),
                                     on_open=on_open)
        finally:
            self._finish(context, reply)

    # ------------------------------------------------------------------ cancellation
    def _cancel(self, context: ElevenLabsTTSContext, reply: Optional[TTSReply]):
        if reply is None:
            return
        with context.lock:
            reply.cancel.set()
            context.retired.append(reply.input_stream_key)
            if context.active is reply:
                context.active = None
            response = reply.response
        abort_response(response)  # unblocks a stalled read() immediately

    # ------------------------------------------------------------------ engine API
    def handle(self, context: HandlerContext, inputs: ChatData,
               output_definitions: Dict[ChatDataType, HandlerDataInfo]):
        context = cast(ElevenLabsTTSContext, context)
        if inputs.type != ChatDataType.AVATAR_TEXT or inputs.stream_id is None:
            return
        key = inputs.stream_id.key
        metadata = getattr(inputs.data, "metadata", None) or {}
        text = inputs.data.get_main_data() if inputs.data is not None else None
        superseded = None
        with context.lock:
            streamer = context.data_submitter.get_streamer(ChatDataType.AVATAR_AUDIO)
            if context.output_definition is None:
                context.output_definition = streamer.data_definition
            reply = context.active
            if reply is not None and reply.input_stream_key == key:
                if reply.final:
                    return  # data after the end of an already-final reply
            elif key in context.retired:
                return  # late data for a superseded, cancelled or finished reply
            elif reply is not None and inputs.is_last_data and (
                    metadata.get("speak") is False or not clean_tts_text(str(text or ""))):
                # While Santa is speaking, a whole reply with nothing to say (e.g. a duplicate
                # terminal acknowledgment after late child speech) must never supersede or abort
                # him: open no audio stream for it. With nothing active it still takes the normal
                # path below (a silent stream finished with an end frame), so the
                # CLIENT_PLAYBACK lifecycle completes and the microphone is re-enabled.
                context.retired.append(key)
                return
            else:
                superseded = reply
                if superseded is not None:
                    superseded.cancel.set()
                    context.retired.append(superseded.input_stream_key)
                reply = TTSReply(input_stream_key=key)
                output = streamer.new_stream(sources=[inputs.stream_id], name="elevenlabs_tts",
                                             config=ChatStreamConfig(cancelable=True))
                reply.output_stream_key = output.key
                context.active = reply
        if superseded is not None:
            abort_response(superseded.response)

        if metadata.get("speak") is False:
            reply.speak = False
        if text:
            reply.text += str(text)
        if not inputs.is_last_data:
            return

        reply.final = True
        spoken = clean_tts_text(reply.text)
        if reply.cancel.is_set():
            return
        if not reply.speak or not spoken:
            self._finish(context, reply)
            return
        reply.worker = threading.Thread(target=self._synthesize, args=(context, reply, spoken),
                                        name="elevenlabs-tts", daemon=True)
        reply.worker.start()

    def on_signal(self, context: HandlerContext, signal: ChatSignal):
        context = cast(ElevenLabsTTSContext, context)
        if signal.type == ChatSignalType.INTERRUPT:
            # "Stop Santa": cancel whatever is pending or speaking, even before playback began.
            self._cancel(context, context.active)
            return
        if signal.type != ChatSignalType.STREAM_CANCEL or not signal.related_stream:
            return
        key = signal.related_stream.key
        reply = context.active
        if key is not None and reply is not None and key in (reply.input_stream_key, reply.output_stream_key):
            self._cancel(context, reply)

    def destroy_context(self, context: HandlerContext):
        context = cast(ElevenLabsTTSContext, context)
        self._cancel(context, context.active)
