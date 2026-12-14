"""Minimal stand-ins for the OpenAvatarChat 0.6.0 modules our handlers import.

They reproduce only the surface the Santa handlers use (verified against upstream
`data_bundle.py`, `stream_manager.py`, `handler_base.py`, `chat_signal*.py`), so the suite
runs on any machine without a GPU, OpenAvatarChat, loguru or FastAPI installed.
"""
from __future__ import annotations

import abc
import enum
import inspect
import os
import sys
import types
from collections import namedtuple
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _module(name: str, **attrs):
    mod = sys.modules.get(name) or types.ModuleType(name)
    for key, value in attrs.items():
        setattr(mod, key, value)
    sys.modules[name] = mod
    parent, _, child = name.rpartition(".")
    if parent:
        setattr(_module(parent), child, mod)
    return mod


class _Logger:
    def __init__(self):
        self.records: List[tuple] = []

    def _log(self, level, message, *args, **kwargs):
        self.records.append((level, str(message)))

    def __getattr__(self, name):
        if name in ("debug", "info", "warning", "error", "critical", "exception"):
            return lambda message, *a, **k: self._log(name, message)
        raise AttributeError(name)

    def remove(self, *args, **kwargs):
        pass

    def add(self, *args, **kwargs):
        return 0


LOGGER = _Logger()


class ChatSignalType(str, enum.Enum):
    STREAM_BEGIN = "stream_begin"
    STREAM_END = "stream_end"
    STREAM_CANCEL = "stream_cancel"
    INTERRUPT = "interrupt"


class ChatDataType(enum.Enum):
    HUMAN_TEXT = "human_text"
    AVATAR_TEXT = "avatar_text"
    AVATAR_AUDIO = "avatar_audio"
    CLIENT_PLAYBACK = "client_playback"
    MIC_AUDIO = "mic_audio"
    HUMAN_AUDIO = "human_audio"


SignalFilterRule = namedtuple("SignalFilter", ["signal_type", "source_type", "stream_type"],
                              defaults=[None, None, None])


class ChatStreamConfig(BaseModel):
    cancelable: bool = Field(default=True)


@dataclass
class ChatStreamIdentity:
    data_type: Any
    builder_id: int
    stream_id: int
    name: Optional[str] = None

    @property
    def key(self):
        return (self.data_type, self.builder_id, self.stream_id)

    @property
    def stream_key_str(self):
        return f"stream_{self.builder_id}_{self.stream_id}"


class ChatSignal(BaseModel):
    model_config = {"arbitrary_types_allowed": True}
    type: Optional[ChatSignalType] = None
    related_stream: Optional[Any] = None


class DataBundleEntry:
    def __init__(self, name, kind, channels=None, sample_rate=None):
        self.name, self.kind, self.channels, self.sample_rate = name, kind, channels, sample_rate

    @classmethod
    def create_text_entry(cls, name):
        return cls(name, "text")

    @classmethod
    def create_audio_entry(cls, name, channels, sample_rate):
        return cls(name, "audio", channels, sample_rate)


class DataBundleDefinition:
    def __init__(self):
        self.entries: List[DataBundleEntry] = []

    def add_entry(self, entry):
        self.entries.append(entry)

    def lockdown(self):
        pass


class DataBundle:
    def __init__(self, definition):
        self.definition = definition
        self.main = None
        self.metadata: Dict[str, Any] = {}

    def set_main_data(self, data):
        self.main = data

    def get_main_data(self):
        return self.main

    def add_meta(self, name, value):
        self.metadata[name] = value

    def get_meta(self, name, default=None):
        return self.metadata.get(name, default)


@dataclass
class ChatData:
    stream_id: Optional[ChatStreamIdentity] = None
    source: Optional[str] = None
    type: Any = None
    timestamp: tuple = (0, 0)
    data: Optional[DataBundle] = None
    is_first_data: bool = False
    is_last_data: bool = False


class _Stream:
    def __init__(self, identity):
        self.identity = identity


class FakeStreamer:
    """Records what a handler streams; mirrors ChatStreamer.new_stream / stream_data."""
    _ids = 0

    def __init__(self, data_type, definition=None):
        FakeStreamer._ids += 1
        self.builder = FakeStreamer._ids
        self.data_type = data_type
        self.data_definition = definition or DataBundleDefinition()
        self._next = 0
        self._current: Optional[_Stream] = None
        self.emitted: List[dict] = []
        self.streams: List[ChatStreamIdentity] = []

    @property
    def current_stream(self):
        return self._current

    def new_stream(self, sources, name=None, config=None):
        self._next += 1
        identity = ChatStreamIdentity(self.data_type, self.builder, self._next, name)
        self._current = _Stream(identity)
        self.streams.append(identity)
        return identity

    def stream_data(self, data, finish_stream=None, stream_meta=None):
        if self._current is None:
            self.new_stream([])
        if stream_meta:
            data.metadata.update(stream_meta)
        self.emitted.append({"stream": self._current.identity, "data": data,
                             "finish": bool(finish_stream)})
        if finish_stream:
            self._current = None


class FakeSubmitter:
    def __init__(self):
        self.streamers: Dict[Any, FakeStreamer] = {}
        self.submitted: List[dict] = []

    def get_streamer(self, data_type):
        if data_type not in self.streamers:
            self.streamers[data_type] = FakeStreamer(data_type)
        return self.streamers[data_type]

    def submit(self, data, finish_stream=None):
        self.submitted.append({"data": data, "finish": bool(finish_stream)})


class CommonModuleContext:
    def __init__(self, session_id: str):
        self.session_id = session_id
        self.data_submitter: Optional[FakeSubmitter] = None
        self.signal_emitter = None

    def submit_data(self, data, finish_stream=None):
        self.data_submitter.submit(data, finish_stream=finish_stream)


class HandlerBaseConfigModel(BaseModel):
    enabled: bool = Field(default=True)
    module: Optional[str] = Field(default=None)
    concurrent_limit: int = Field(default=1)


class ChatEngineConfigModel(BaseModel):
    pass


class HandlerBase(abc.ABC):
    """Abstract like upstream, so import_class() emulation skips it exactly as upstream does."""

    def __init__(self):
        self.engine = None
        self.handler_root = None

    @abc.abstractmethod
    def get_handler_info(self): ...

    @abc.abstractmethod
    def load(self, engine_config, handler_config=None): ...

    @abc.abstractmethod
    def create_context(self, session_context, handler_config=None): ...

    @abc.abstractmethod
    def start_context(self, session_context, handler_context): ...

    @abc.abstractmethod
    def get_handler_detail(self, session_context, context): ...

    @abc.abstractmethod
    def handle(self, context, inputs, output_definitions): ...

    @abc.abstractmethod
    def destroy_context(self, context): ...

    def on_signal(self, context, signal):
        pass


def import_class_choice(module, base_class=None):
    """Same selection rule as upstream engine_utils.import_utils.import_class()."""
    base_class = base_class or HandlerBase
    for _, obj in inspect.getmembers(module):
        if inspect.isclass(obj) and not inspect.isabstract(obj) and issubclass(obj, base_class):
            return obj
    return None


@dataclass
class HandlerBaseInfo:
    config_model: Any = None
    load_priority: int = 0


@dataclass
class HandlerDataInfo:
    type: Any = None
    definition: Any = None
    input_consume_mode: Any = None
    output_stream_config: Any = None


@dataclass
class HandlerDetail:
    inputs: Any = None
    outputs: Any = None
    signal_filters: list = field(default_factory=list)


class SessionContext:
    pass


class SliceContext:
    def __init__(self, slice_size):
        self.slice_size = slice_size

    @classmethod
    def create_numpy_slice_context(cls, slice_size, slice_axis=0):
        return cls(slice_size)


class DirectoryInfo:
    project_dir = os.getcwd()

    @classmethod
    def get_project_dir(cls):
        return cls.project_dir


def make_fake_sensevoice_module(name="asr.sensevoice.asr_handler_sensevoice"):
    """Faithful copy of the upstream 0.6.0 behaviour that matters: ASRContext.__init__
    hardcodes dump_audio=True and opens <project>/dump_talk_audio.pcm; handle() writes to it."""
    mod = types.ModuleType(name)

    class ASRContext(CommonModuleContext):
        def __init__(self, session_id):
            super().__init__(session_id)
            self.output_audios = []
            self.dump_audio = True
            self.audio_dump_file = None
            if self.dump_audio:
                self.audio_dump_file = open(os.path.join(DirectoryInfo.get_project_dir(),
                                                         "dump_talk_audio.pcm"), "wb")

    class HandlerASR(HandlerBase, abc.ABC):
        def get_handler_info(self):
            return HandlerBaseInfo()

        def load(self, engine_config, handler_config=None):
            pass

        def create_context(self, session_context, handler_config=None):
            return ASRContext(session_context.session_info.session_id)

        def start_context(self, session_context, handler_context):
            pass

        def get_handler_detail(self, session_context, context):
            return HandlerDetail()

        def handle(self, context, inputs, output_definitions):
            if context.audio_dump_file is not None:
                context.audio_dump_file.write(b"child-audio")
            self.handled = getattr(self, "handled", 0) + 1

        def destroy_context(self, context):
            pass

    mod.ASRContext = ASRContext
    mod.HandlerASR = HandlerASR
    return mod


def make_fake_silero_module(name="vad.silerovad.vad_handler_silero"):
    """Faithful copy of the upstream 0.6.0 Silero behaviour that matters here (see
    vad_handler_silero.py): handle() drops microphone audio while input is disabled UNLESS the
    VAD is in POST_END (:434), POST_END audio can trigger a reconnection that cancels the
    previous human stream and forces input_enabled=True (:558), and on_signal() flips
    input_enabled on CLIENT_PLAYBACK STREAM_BEGIN / STREAM_END / STREAM_CANCEL (:600-604).
    The context carries the same reset fields as upstream's HumanAudioVADContext."""
    mod = types.ModuleType(name)
    mod.__file__ = os.path.join(ROOT, "_upstream_silero", "vad_handler_silero.py")

    class SpeakingStatus(enum.Enum):
        PRE_START = enum.auto()
        START = enum.auto()
        END = enum.auto()
        POST_END = enum.auto()

    class _Slices:
        def __init__(self):
            self.pending = []

        def flush(self):
            self.pending.clear()

    class HumanAudioVADContext(CommonModuleContext):
        def __init__(self, session_id):
            super().__init__(session_id)
            self.input_enabled = True
            self.speaking_status = SpeakingStatus.END
            self.slice_context = _Slices()
            self.audio_history = []
            self.speech_length = 0
            self.silence_length = 0
            self.model_state = None
            self.post_end_counter = 0
            self.post_end_speech_counter = 0
            self.last_stream_end_time = None
            self.previous_stream_audio = []
            self.previous_stream_id = None
            self.current_stream_audio = []
            self.post_end_speech_audio = []
            self.accumulated_speech_audio = []
            self.candidate_end_received = False
            self.heard = 0
            self.reconnects = []

        def reset_model(self):
            self.model_state = "zeros"

        def reset(self):
            self.audio_history.clear()
            self.speech_length = 0
            self.silence_length = 0
            self.slice_context.flush()
            self.candidate_end_received = False
            self.post_end_counter = 0
            self.current_stream_audio.clear()

        def reset_reconnect_state(self):
            self.post_end_counter = 0
            self.post_end_speech_counter = 0
            self.last_stream_end_time = None
            self.previous_stream_audio.clear()
            self.previous_stream_id = None
            self.current_stream_audio.clear()
            self.post_end_speech_audio.clear()
            self.accumulated_speech_audio.clear()

    class HandlerAudioVAD(HandlerBase, abc.ABC):
        def get_handler_info(self):
            return HandlerBaseInfo()

        def load(self, engine_config, handler_config=None):
            self.model_path = os.path.join(self.handler_root, "silero_vad", "src", "silero_vad",
                                           "data", "silero_vad.onnx")

        def create_context(self, session_context, handler_config=None):
            return HumanAudioVADContext(session_context.session_info.session_id)

        def start_context(self, session_context, handler_context):
            pass

        def get_handler_detail(self, session_context, context):
            return HandlerDetail()

        def handle(self, context, inputs, output_definitions):
            if not context.input_enabled and context.speaking_status != SpeakingStatus.POST_END:
                return
            context.heard += 1
            if context.speaking_status == SpeakingStatus.POST_END and getattr(inputs, "speech", False):
                # Upstream _handle_reconnection: cancel the finished human stream, resend the
                # accumulated audio and force the microphone back on.
                context.reconnects.append((context.previous_stream_id,
                                           list(context.accumulated_speech_audio)))
                context.input_enabled = True
                context.speaking_status = SpeakingStatus.START

        def on_signal(self, context, signal):
            is_playback = (signal.related_stream is not None
                           and signal.related_stream.data_type == ChatDataType.CLIENT_PLAYBACK)
            if is_playback and signal.type in (ChatSignalType.STREAM_END, ChatSignalType.STREAM_CANCEL):
                context.input_enabled = True
            elif is_playback and signal.type == ChatSignalType.STREAM_BEGIN:
                context.input_enabled = False

        def destroy_context(self, context):
            pass

    mod.SpeakingStatus = SpeakingStatus
    mod.HumanAudioVADContext = HumanAudioVADContext
    mod.HandlerAudioVAD = HandlerAudioVAD
    return mod


def install():
    """Register stub modules (idempotent) and the handler directories on sys.path."""
    _module("loguru", logger=LOGGER)
    _module("chat_engine")
    _module("chat_engine.common.handler_base", HandlerBase=HandlerBase, HandlerBaseInfo=HandlerBaseInfo,
            HandlerDataInfo=HandlerDataInfo, HandlerDetail=HandlerDetail)
    _module("chat_engine.contexts.handler_context", HandlerContext=CommonModuleContext)
    _module("chat_engine.contexts.session_context", SessionContext=SessionContext)
    _module("chat_engine.data_models.chat_data.chat_data_model", ChatData=ChatData)
    _module("chat_engine.data_models.chat_data_type", ChatDataType=ChatDataType)
    _module("chat_engine.data_models.chat_engine_config_data", ChatEngineConfigModel=ChatEngineConfigModel,
            HandlerBaseConfigModel=HandlerBaseConfigModel)
    _module("chat_engine.data_models.chat_signal", ChatSignal=ChatSignal, SignalFilterRule=SignalFilterRule)
    _module("chat_engine.data_models.chat_signal_type", ChatSignalType=ChatSignalType)
    _module("chat_engine.data_models.chat_stream_config", ChatStreamConfig=ChatStreamConfig)
    _module("chat_engine.data_models.chat_stream", ChatStreamIdentity=ChatStreamIdentity)
    _module("chat_engine.data_models.runtime_data.data_bundle", DataBundle=DataBundle,
            DataBundleDefinition=DataBundleDefinition, DataBundleEntry=DataBundleEntry)
    _module("engine_utils.general_slicer", SliceContext=SliceContext)
    _module("engine_utils.directory_info", DirectoryInfo=DirectoryInfo)
    if "asr.sensevoice.asr_handler_sensevoice" not in sys.modules:
        fake = make_fake_sensevoice_module()
        _module("asr.sensevoice.asr_handler_sensevoice", ASRContext=fake.ASRContext,
                HandlerASR=fake.HandlerASR)
    if "vad.silerovad.vad_handler_silero" not in sys.modules:
        fake_vad = make_fake_silero_module()
        sys.modules["vad.silerovad.vad_handler_silero"] = fake_vad
    for rel in ("handlers/llm/santa_bridge", "handlers/tts/elevenlabs_tts",
                "handlers/asr/santa_sensevoice", "handlers/vad/santa_silero", ""):
        path = os.path.join(ROOT, rel) if rel else ROOT
        if path not in sys.path:
            sys.path.insert(0, path)


class SessionInfo:
    def __init__(self, session_id):
        self.session_id = session_id


class FakeSessionContext:
    def __init__(self, session_id):
        self.session_info = SessionInfo(session_id)


def make_context(handler, session_id):
    context = handler.create_context(FakeSessionContext(session_id))
    context.data_submitter = FakeSubmitter()
    return context


def text_chunk(text, stream_id, last, metadata=None, data_type=None):
    bundle = DataBundle(DataBundleDefinition())
    bundle.set_main_data(text)
    if metadata:
        bundle.metadata.update(metadata)
    return ChatData(stream_id=stream_id, type=data_type or ChatDataType.AVATAR_TEXT, data=bundle,
                    is_last_data=last)
