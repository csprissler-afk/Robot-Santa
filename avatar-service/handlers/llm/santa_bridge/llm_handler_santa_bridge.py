"""SantaBridgeLLM: OpenAvatarChat v0.6.0 LLM handler that delegates every reply to the
Cloudflare Worker (`POST /api/avatar/turn`) instead of calling a model directly.

Pattern mirrors upstream `llm_handler_openai_compatible.py`:
  HUMAN_TEXT in  ->  AVATAR_TEXT out (cancelable stream, STREAM_CANCEL aware).

Output per reply:
  0. no AVATAR_TEXT stream is opened until the Worker has answered (and none at all for late
     speech after Santa's closing, so it can never supersede the closing being spoken);
  1. one non-final AVATAR_TEXT bundle carrying the full reply (stream_meta `speak`), then
  2. one empty final bundle (finish_stream=True) carrying `done`, `readyForWorkshop`, `speak`
     via DataBundle.add_meta, which ClientHandlerRtc forwards in EchoAvatarText.metadata.

There is deliberately no direct-LLM fallback: missing configuration fails closed at load().
Nothing here logs child speech, replies or secrets.
"""
import os
import sys
from typing import Dict, Optional, cast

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

from santa_bridge_core import SantaApiClient, SantaBridge  # noqa: E402


class SantaBridgeConfig(HandlerBaseConfigModel, BaseModel):
    # Secrets come from the environment only, never from YAML.
    santa_api_base_url: str = Field(default_factory=lambda: os.getenv("SANTA_API_BASE_URL", ""))
    request_timeout: float = Field(default=12.0)
    history_length: int = Field(default=8)


class SantaBridgeContext(HandlerContext):
    def __init__(self, session_id: str):
        super().__init__(session_id)
        self.input_texts = ""
        # Replies still waiting on the Worker: token -> key of the HUMAN_TEXT stream they answer.
        # No AVATAR_TEXT stream exists until a reply is in hand, so cancellation is tracked here.
        self.pending: Dict[int, Optional[str]] = {}
        self.next_token = 0


class HandlerSantaBridgeLLM(HandlerBase):
    def __init__(self):
        super().__init__()
        self.bridge: Optional[SantaBridge] = None

    def get_handler_info(self) -> HandlerBaseInfo:
        return HandlerBaseInfo(config_model=SantaBridgeConfig)

    def load(self, engine_config: ChatEngineConfigModel, handler_config: Optional[BaseModel] = None):
        config = handler_config if isinstance(handler_config, SantaBridgeConfig) else SantaBridgeConfig()
        secret = os.getenv("AVATAR_SERVICE_SECRET", "")
        try:
            client = SantaApiClient(config.santa_api_base_url, secret, timeout=config.request_timeout)
        except ValueError:
            message = "SantaBridgeLLM requires SANTA_API_BASE_URL (https) and AVATAR_SERVICE_SECRET"
            logger.error(message)
            raise ValueError(message) from None
        self.bridge = SantaBridge(client, history_length_or_default(config.history_length))

    def create_context(self, session_context, handler_config=None):
        return SantaBridgeContext(session_context.session_info.session_id)

    def start_context(self, session_context, handler_context):
        pass

    def get_handler_detail(self, session_context: SessionContext, context: HandlerContext) -> HandlerDetail:
        definition = DataBundleDefinition()
        definition.add_entry(DataBundleEntry.create_text_entry("avatar_text"))
        return HandlerDetail(
            inputs={ChatDataType.HUMAN_TEXT: HandlerDataInfo(type=ChatDataType.HUMAN_TEXT)},
            outputs={ChatDataType.AVATAR_TEXT: HandlerDataInfo(type=ChatDataType.AVATAR_TEXT, definition=definition)},
            signal_filters=[
                SignalFilterRule(ChatSignalType.STREAM_CANCEL, None, None),
                # "Stop Santa" while he is still thinking: no playback stream exists yet, so the
                # upstream InterruptHandler cancels nothing; drop the pending reply here.
                SignalFilterRule(ChatSignalType.INTERRUPT, None, None),
            ],
        )

    def handle(self, context: HandlerContext, inputs: ChatData,
               output_definitions: Dict[ChatDataType, HandlerDataInfo]):
        context = cast(SantaBridgeContext, context)
        if inputs.type != ChatDataType.HUMAN_TEXT or self.bridge is None:
            return
        text = inputs.data.get_main_data() if inputs.data is not None else None
        if text:
            context.input_texts += str(text)
        if not inputs.is_last_data:
            return
        chat_text, context.input_texts = context.input_texts, ""

        context.next_token += 1
        token = context.next_token
        context.pending[token] = (inputs.stream_id.stream_key_str
                                  if inputs.stream_id is not None else None)
        try:
            reply = self.bridge.respond(
                context.session_id, chat_text,
                is_cancelled=lambda: token not in context.pending,
            )
            if token not in context.pending:
                return  # Interrupted while the Worker was answering: say nothing.
        finally:
            context.pending.pop(token, None)
        if reply is None and self.bridge.is_terminal(context.session_id):
            return  # Late speech after Santa's closing: no reply stream at all.

        meta = (reply.metadata() if reply is not None
                else {"done": False, "readyForWorkshop": False, "speak": False})
        output_definition = output_definitions.get(ChatDataType.AVATAR_TEXT).definition
        streamer = context.data_submitter.get_streamer(ChatDataType.AVATAR_TEXT)
        if streamer.current_stream is None:
            sources = [inputs.stream_id] if inputs.stream_id is not None else []
            streamer.new_stream(sources=sources, name="santa_bridge",
                                config=ChatStreamConfig(cancelable=True))
        if reply is not None and reply.text:
            body = DataBundle(output_definition)
            body.set_main_data(reply.text)
            streamer.stream_data(body, stream_meta={"speak": meta["speak"]})
        end = DataBundle(output_definition)
        end.set_main_data("")
        for name, value in meta.items():
            end.add_meta(name, value)
        streamer.stream_data(end, finish_stream=True)

    def on_signal(self, context: HandlerContext, signal: ChatSignal):
        context = cast(SantaBridgeContext, context)
        if signal.type == ChatSignalType.INTERRUPT:
            context.pending.clear()
            return
        if signal.type == ChatSignalType.STREAM_CANCEL and signal.related_stream:
            key = signal.related_stream.stream_key_str
            if key is not None:
                for token, source in list(context.pending.items()):
                    if source == key:
                        context.pending.pop(token, None)

    def destroy_context(self, context: HandlerContext):
        if self.bridge is not None:
            self.bridge.forget(getattr(context, "session_id", None))


def history_length_or_default(value: int) -> int:
    return value if isinstance(value, int) and 0 < value <= 8 else 8
