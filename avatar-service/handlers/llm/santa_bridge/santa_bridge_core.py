"""Framework-free core of the Santa bridge.

The GPU pod never decides what Santa says. Every child utterance is forwarded to the
Cloudflare Worker (`/api/avatar/turn`), which runs the existing guardrails, gift
commitment, spend caps and timing rules, and returns only text plus booleans.

Privacy: nothing in this module logs child speech, replies, session ids or secrets.
"""
from __future__ import annotations

import json
import re
import threading
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Callable, Dict, List, Optional

GREETING_MARKER = "__santa_greeting__"
CONTINUE_MARKER = "__santa_continue__"
MAX_TEXT = 350
MAX_HISTORY = 8
MAX_HISTORY_CONTENT = 430

# Warm, child-safe lines used only when the Worker cannot be reached. They are never
# voiced (speak=False) because their ElevenLabs cost could not be reserved under the caps.
FALLBACK_REPLY = "Oh my, the North Pole snow is making my ears a little fuzzy. Could you tell me that again?"

_SESSION_RE = re.compile(r"^([a-f0-9]{64})(?:-[a-f0-9]{8})?$")
_ASR_TAG_RE = re.compile(r"<\|.*?\|>")


def normalize_session_id(session_id: Optional[str]) -> Optional[str]:
    """OpenAvatarChat appends `-xxxxxxxx` to a webrtc_id on reconnect; strip it."""
    if not isinstance(session_id, str):
        return None
    match = _SESSION_RE.match(session_id.strip())
    return match.group(1) if match else None


def clean_child_text(text: Optional[str]) -> str:
    """Remove SenseVoice control tags, collapse whitespace, and bound the length."""
    if not text:
        return ""
    cleaned = _ASR_TAG_RE.sub("", text)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned[:MAX_TEXT]


class BoundedHistory:
    """Last 8 messages, each at most 430 characters (the Worker schema limits)."""

    def __init__(self, limit: int = MAX_HISTORY):
        self.limit = max(0, min(limit, MAX_HISTORY))
        self._items: List[Dict[str, str]] = []

    def add(self, role: str, content: str) -> None:
        if role not in ("user", "assistant") or not content:
            return
        self._items.append({"role": role, "content": content[:MAX_HISTORY_CONTENT]})
        if len(self._items) > self.limit:
            self._items = self._items[-self.limit:] if self.limit else []

    def as_list(self) -> List[Dict[str, str]]:
        return [dict(item) for item in self._items]


class BridgeError(Exception):
    """Raised for any Worker communication failure. Carries no request content."""

    def __init__(self, status: int = 0, code: str = "bridge_error"):
        super().__init__(code)
        self.status = status
        self.code = code


Opener = Callable[[urllib.request.Request, float], "object"]


def _default_opener(request: urllib.request.Request, timeout: float):
    return urllib.request.urlopen(request, timeout=timeout)  # noqa: S310 - https enforced below


class SantaApiClient:
    def __init__(self, base_url: str, secret: str, timeout: float = 12.0,
                 opener: Optional[Opener] = None):
        base_url = (base_url or "").strip().rstrip("/")
        if not base_url or not secret:
            raise ValueError("SANTA_API_BASE_URL and AVATAR_SERVICE_SECRET are required")
        if not (base_url.startswith("https://") or re.match(r"^http://(localhost|127\.0\.0\.1)(:\d+)?$", base_url)):
            raise ValueError("SANTA_API_BASE_URL must use https")
        self.base_url = base_url
        self._secret = secret
        self.timeout = timeout
        self._opener = opener or _default_opener

    def post(self, path: str, payload: dict) -> dict:
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self._secret}",
                "User-Agent": "santa-avatar-bridge/1",
            },
        )
        try:
            response = self._opener(request, self.timeout)
            try:
                status = getattr(response, "status", 200)
                body = response.read()
            finally:
                close = getattr(response, "close", None)
                if close:
                    close()
        except urllib.error.HTTPError as error:
            raise BridgeError(error.code, "http_error") from None
        except Exception:
            raise BridgeError(0, "network_error") from None
        if status < 200 or status >= 300:
            raise BridgeError(status, "http_error")
        try:
            data = json.loads(body.decode("utf-8"))
        except Exception:
            raise BridgeError(status, "invalid_json") from None
        if not isinstance(data, dict):
            raise BridgeError(status, "invalid_json")
        return data


@dataclass
class BridgeReply:
    text: str
    done: bool = False
    ready_for_workshop: bool = False
    speak: bool = True

    def metadata(self) -> dict:
        return {"done": self.done, "readyForWorkshop": self.ready_for_workshop, "speak": self.speak}


class _SessionState:
    def __init__(self, history_limit: int):
        self.lock = threading.Lock()
        self.history = BoundedHistory(history_limit)
        # Set once Santa has delivered his closing or workshop line: later (late ASR) child
        # utterances must not reach the Worker or produce any new reply stream.
        self.terminal = False


class SantaBridge:
    """Per-pod bridge; keeps bounded per-session history and serializes turns per session."""

    def __init__(self, client: SantaApiClient, history_limit: int = MAX_HISTORY):
        self.client = client
        self.history_limit = history_limit
        self._sessions: Dict[str, _SessionState] = {}
        self._sessions_lock = threading.Lock()

    def _state(self, session_id: str) -> _SessionState:
        with self._sessions_lock:
            state = self._sessions.get(session_id)
            if state is None:
                state = _SessionState(self.history_limit)
                self._sessions[session_id] = state
            return state

    def forget(self, session_id: Optional[str]) -> None:
        sid = normalize_session_id(session_id)
        if sid:
            with self._sessions_lock:
                self._sessions.pop(sid, None)

    def is_terminal(self, session_id: Optional[str]) -> bool:
        sid = normalize_session_id(session_id)
        if sid is None:
            return False
        with self._sessions_lock:
            state = self._sessions.get(sid)
        return state is not None and state.terminal

    def respond(self, session_id: Optional[str], raw_text: Optional[str],
                is_cancelled: Callable[[], bool] = lambda: False) -> Optional[BridgeReply]:
        """Return Santa's reply, or None when there is nothing to say. Never raises."""
        sid = normalize_session_id(session_id)
        if sid is None:
            return BridgeReply(FALLBACK_REPLY, speak=False)
        stripped = (raw_text or "").strip()
        state = self._state(sid)
        with state.lock:
            if is_cancelled() or state.terminal:
                return None
            try:
                if stripped == GREETING_MARKER:
                    data = self.client.post("/api/avatar/greeting", {"sessionId": sid})
                    text = str(data.get("greeting") or "")[:MAX_HISTORY_CONTENT]
                    if not text:
                        return None
                    state.history.add("assistant", text)
                    return BridgeReply(text, speak=data.get("speak") is True)
                continuation = stripped == CONTINUE_MARKER
                text = "" if continuation else clean_child_text(stripped)
                if not continuation and not text:
                    return None
                data = self.client.post("/api/avatar/turn", {
                    "sessionId": sid,
                    "text": text,
                    "history": state.history.as_list(),
                    "continuation": continuation,
                })
            except BridgeError:
                return BridgeReply(FALLBACK_REPLY, speak=False)
            reply = str(data.get("reply") or "")
            result = BridgeReply(
                reply,
                done=data.get("done") is True,
                ready_for_workshop=data.get("readyForWorkshop") is True,
                speak=data.get("speak") is True,
            )
            if not is_cancelled():
                if result.done or result.ready_for_workshop:
                    state.terminal = True
                if text:
                    state.history.add("user", text)
                if reply:
                    state.history.add("assistant", reply)
            return result
