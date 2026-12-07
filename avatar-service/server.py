"""Authenticated entrypoint for the Santa OpenAvatarChat + SoulX-FlashHead GPU service.

Differences from upstream `src/demo.py`:
  * Fails closed at startup unless AVATAR_SERVICE_SECRET is set.
  * Every HTTP/WebSocket route requires `Authorization: Bearer <AVATAR_SERVICE_SECRET>`
    (constant-time compare) except `GET /healthz`. Only the Cloudflare Worker holds the
    secret; browsers reach the pod only via WebRTC ICE/DTLS negotiated through the Worker.
  * Logging is forced to WARNING with no file sink, and child-facing modules (RTC data
    channel, VAD, ASR, LLM, TTS) are silenced below ERROR so transcripts never hit logs.
  * TURN relay credentials are injected from env; TLS certificates are optional
    (RunPod / reverse proxy terminates HTTPS by default).

The pure helpers at the top are importable without OpenAvatarChat installed (unit tests).
"""
from __future__ import annotations

import hmac
import json
import os
import sys
from typing import Any, Dict, Iterable, Optional

HEALTH_PATH = "/healthz"
HEALTH_BODY = {"ok": True, "model": "soulx-flashhead-lite", "fps": 25}
DEFAULT_CONFIG = "config/santa_soulx_openavatar.yaml"
SENSITIVE_MODULE_PARTS = (
    "rtc_stream", "client_handler_rtc", "ws_client", "handlers.asr", "handlers.vad",
    "handlers.llm", "handlers.tts", "asr_handler", "vad_handler", "llm_handler", "tts_handler",
    "interrupt_handler", "chat_session", "stream_manager", "rtc_provider", "fastrtc", "sensevoice",
    "funasr", "asr.", "llm.", "tts.", "vad.", "santa_bridge", "elevenlabs",
)
SENSITIVE_STDLIB_LOGGERS = ("fastrtc", "aiortc", "aioice", "funasr", "modelscope", "gradio", "httpx")


# --------------------------------------------------------------------------- config helpers
def require_secret(environ: Optional[Dict[str, str]] = None) -> str:
    environ = os.environ if environ is None else environ
    secret = (environ.get("AVATAR_SERVICE_SECRET") or "").strip()
    if len(secret) < 24:
        raise SystemExit("AVATAR_SERVICE_SECRET is missing or shorter than 24 characters; refusing to start.")
    return secret


def turn_config_from_env(environ: Optional[Dict[str, str]] = None) -> Optional[Dict[str, Any]]:
    environ = os.environ if environ is None else environ
    urls = [u.strip() for u in (environ.get("TURN_SERVER_URLS") or "").split(",") if u.strip()]
    username = (environ.get("TURN_USERNAME") or "").strip()
    credential = (environ.get("TURN_CREDENTIAL") or "").strip()
    if not urls:
        return None
    if not username or not credential:
        raise SystemExit("TURN_SERVER_URLS is set but TURN_USERNAME / TURN_CREDENTIAL are missing.")
    # Matches upstream TurnServerProvider (urls/username/credential).
    return {"turn_provider": "turn_server", "urls": urls, "username": username, "credential": credential}


def ssl_options_from_env(environ: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    environ = os.environ if environ is None else environ
    cert = (environ.get("AVATAR_CERT_FILE") or "").strip()
    key = (environ.get("AVATAR_KEY_FILE") or "").strip()
    if cert and key:
        if not (os.path.isfile(cert) and os.path.isfile(key)):
            raise SystemExit("AVATAR_CERT_FILE / AVATAR_KEY_FILE do not exist.")
        return {"ssl_certfile": cert, "ssl_keyfile": key}
    return {}


def is_sensitive_module(name: str) -> bool:
    return any(part in (name or "") for part in SENSITIVE_MODULE_PARTS)


def log_filter(record: Dict[str, Any]) -> bool:
    """loguru filter: WARNING+ in general, ERROR+ for modules that can see child text."""
    level = record["level"].no
    if is_sensitive_module(record.get("name") or ""):
        return level >= 40
    return level >= 30


def redact_record(record: Dict[str, Any]) -> None:
    """loguru patcher: modules that can see child speech never emit their message text or
    exception text at ANY level (exception strings and tracebacks can quote transcripts).
    Only the level, module and exception type survive."""
    if not is_sensitive_module(record.get("name") or ""):
        return
    exception = record.get("exception")
    kind = getattr(getattr(exception, "type", None), "__name__", None) if exception else None
    record["message"] = "[redacted]" + (f" exception={kind}" if kind else "")
    record["exception"] = None
    record["extra"] = {}


class _StdlibRedactor:
    """logging.Filter equivalent of redact_record for stdlib loggers (fastrtc, aiortc...)."""

    def filter(self, record) -> bool:
        kind = record.exc_info[0].__name__ if record.exc_info and record.exc_info[0] else None
        record.msg = "[redacted]" + (f" exception={kind}" if kind else "")
        record.args = ()
        record.exc_info = None
        record.exc_text = None
        record.stack_info = None
        return record.levelno >= 40


def install_logging():
    from loguru import logger
    logger.remove()
    logger.configure(patcher=redact_record)
    # stdout only: no file sink (upstream config_loggers adds a DEBUG-level logs/log.log).
    logger.add(sys.stdout, level="WARNING", filter=log_filter, backtrace=False, diagnose=False)
    import logging
    logging.getLogger("uvicorn.access").disabled = True
    redactor = _StdlibRedactor()
    for name in SENSITIVE_STDLIB_LOGGERS:
        std = logging.getLogger(name)
        std.setLevel(logging.ERROR)
        if not any(isinstance(f, _StdlibRedactor) for f in std.filters):
            std.addFilter(redactor)


# --------------------------------------------------------------------------- ASGI auth
def _header(scope: Dict[str, Any], name: bytes) -> str:
    for key, value in scope.get("headers") or []:
        if key.lower() == name:
            return value.decode("latin-1")
    return ""


def bearer_ok(supplied_header: str, secret: str) -> bool:
    if not supplied_header.startswith("Bearer "):
        return False
    supplied = supplied_header[7:].encode("utf-8")
    return hmac.compare_digest(supplied, secret.encode("utf-8"))


class BearerAuthMiddleware:
    """Pure-ASGI middleware: everything except `GET /healthz` needs the bearer secret."""

    def __init__(self, app, secret: str, open_paths: Iterable[str] = (HEALTH_PATH,)):
        if not secret:
            raise ValueError("secret required")
        self.app = app
        self._secret = secret
        self.open_paths = set(open_paths)

    async def __call__(self, scope, receive, send):
        kind = scope.get("type")
        if kind == "lifespan":
            return await self.app(scope, receive, send)
        path = scope.get("path") or ""
        if kind == "http" and path in self.open_paths and scope.get("method") in ("GET", "HEAD"):
            return await _json(send, 200, HEALTH_BODY)
        if bearer_ok(_header(scope, b"authorization"), self._secret):
            return await self.app(scope, receive, send)
        if kind == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        return await _json(send, 401, {"error": "avatar_unauthorized"})


async def _json(send, status: int, body: Dict[str, Any]):
    payload = json.dumps(body).encode("utf-8")
    await send({
        "type": "http.response.start",
        "status": status,
        "headers": [
            (b"content-type", b"application/json"),
            (b"content-length", str(len(payload)).encode()),
            (b"cache-control", b"no-store"),
        ],
    })
    await send({"type": "http.response.body", "body": payload})


# --------------------------------------------------------------------------- engine boot
def _project_dir() -> str:
    return os.environ.get("OPEN_AVATAR_CHAT_DIR", os.path.dirname(os.path.abspath(__file__)))


def main():  # pragma: no cover - requires the GPU image
    secret = require_secret()
    install_logging()
    project_dir = _project_dir()
    for path in (project_dir, os.path.join(project_dir, "src")):
        if path not in sys.path:
            sys.path.insert(0, path)
    os.chdir(project_dir)

    import argparse
    import gradio as gr
    import torch
    import uvicorn
    from fastapi import FastAPI
    from chat_engine.chat_engine import ChatEngine
    from service.service_utils.service_config_loader import load_configs

    original_load = torch.load

    def patched_load(*args, **kwargs):  # same compatibility shim as upstream demo.py
        if kwargs.get("weights_only") is not True:
            kwargs["weights_only"] = False
        return original_load(*args, **kwargs)

    torch.load = patched_load

    # Defense in depth for the SenseVoice disk-dump (the YAML already uses the safe wrapper).
    sys.path.insert(0, os.path.join(project_dir, "src", "handlers"))
    from asr.santa_sensevoice.asr_handler_santa_sensevoice import harden_upstream_module
    harden_upstream_module()

    args = argparse.Namespace(
        config=os.environ.get("OPEN_AVATAR_CHAT_CONFIG", DEFAULT_CONFIG),
        env="default", host=None, port=None,
    )
    _, service_config, engine_config = load_configs(args)
    install_logging()  # load_configs may log at INFO before; reassert our sinks.
    if not os.path.isabs(engine_config.model_root):
        os.environ["MODELSCOPE_CACHE"] = os.path.join(project_dir, engine_config.model_root.replace("models", ""))

    turn = turn_config_from_env()
    if turn is not None:
        engine_config.turn_config = turn
        rtc = (engine_config.handler_configs or {}).get("RtcClient")
        if isinstance(rtc, dict):
            rtc["turn_config"] = turn

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    with gr.Blocks() as ui:
        with gr.Column():
            with gr.Group() as parent_block:
                pass
    gr.mount_gradio_app(app, ui, "/gradio")

    engine = ChatEngine()
    engine.initialize(engine_config, app=app, ui=ui, parent_block=parent_block)

    protected = BearerAuthMiddleware(app, secret)
    host = os.environ.get("AVATAR_HOST", "0.0.0.0")
    port = int(os.environ.get("AVATAR_PORT", "8282"))

    class Server(uvicorn.Server):
        async def shutdown(self, sockets=None):
            engine.shutdown()
            await super().shutdown(sockets)

    config = uvicorn.Config(protected, host=host, port=port, access_log=False,
                            log_level="warning", **ssl_options_from_env())
    Server(config).run()


if __name__ == "__main__":  # pragma: no cover
    main()
