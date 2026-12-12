"""Framework-free ElevenLabs streaming + PCM decoding for the Santa avatar.

Never logs the API key or the text being spoken.
"""
from __future__ import annotations

import json
import re
import socket
import threading
import urllib.parse
import urllib.request
from typing import Callable, Optional

import numpy as np

ELEVENLABS_BASE = "https://api.elevenlabs.io"
SAMPLE_RATE = 24000
READ_SIZE = 2400  # 50 ms of 16-bit mono at 24 kHz for lower TTS-to-avatar latency
_TAG_RE = re.compile(r"<\|.*?\|>")


def clean_tts_text(text: Optional[str]) -> str:
    if not text:
        return ""
    return re.sub(r"\s+", " ", _TAG_RE.sub("", text)).strip()


class Pcm16Decoder:
    """Signed 16-bit little-endian PCM bytes -> float32 (1, N) in [-1.0, 1.0].

    HTTP chunks can split a sample across two reads; the odd trailing byte is carried
    into the next call so no sample is ever misaligned.
    """

    def __init__(self):
        self._carry = b""

    def feed(self, chunk: bytes) -> np.ndarray:
        data = self._carry + (chunk or b"")
        usable = len(data) - (len(data) % 2)
        self._carry = data[usable:]
        if usable == 0:
            return np.zeros((1, 0), dtype=np.float32)
        samples = np.frombuffer(data[:usable], dtype="<i2").astype(np.float32) / 32768.0
        return np.clip(samples, -1.0, 1.0)[np.newaxis, ...]

    @property
    def pending_bytes(self) -> int:
        return len(self._carry)


def abort_response(response) -> None:
    """Force-close an HTTP response from another thread so a blocked read() returns now.

    Shutting down the underlying socket is what actually wakes a thread stuck in recv();
    close() alone may wait for the read to finish on some platforms.
    """
    if response is None:
        return
    sock = None
    for path in (("fp", "raw", "_sock"), ("fp", "_sock"), ("sock",)):
        target = response
        for name in path:
            target = getattr(target, name, None)
            if target is None:
                break
        if isinstance(target, socket.socket):
            sock = target
            break
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
    close = getattr(response, "close", None)
    if close:
        try:
            close()
        except Exception:
            pass


def _default_opener(request: urllib.request.Request, timeout: float):
    return urllib.request.urlopen(request, timeout=timeout)  # noqa: S310 - fixed https host


class ElevenLabsStreamer:
    def __init__(self, api_key: str, voice_id: str, model_id: str, timeout: float = 20.0,
                 base_url: str = ELEVENLABS_BASE,
                 opener: Optional[Callable[[urllib.request.Request, float], object]] = None):
        if not api_key or not voice_id:
            raise ValueError("ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are required")
        self._api_key = api_key
        self.voice_id = voice_id
        self.model_id = model_id
        self.timeout = timeout
        self.base_url = base_url.rstrip("/")
        self._opener = opener or _default_opener

    def request_for(self, text: str) -> urllib.request.Request:
        voice = urllib.parse.quote(self.voice_id, safe="")
        url = f"{self.base_url}/v1/text-to-speech/{voice}/stream?output_format=pcm_{SAMPLE_RATE}"
        return urllib.request.Request(
            url,
            data=json.dumps({"text": text, "model_id": self.model_id}).encode("utf-8"),
            method="POST",
            headers={"xi-api-key": self._api_key, "Content-Type": "application/json",
                     "Accept": "audio/pcm", "User-Agent": "santa-avatar-service/1.0"},
        )

    def stream(self, text: str, cancel: threading.Event,
               on_audio: Callable[[np.ndarray], object],
               on_open: Optional[Callable[[object], None]] = None) -> bool:
        """Stream speech for `text`; returns True if completed, False if cancelled or failed.

        Cancellation is checked between every read and closes the HTTP response at once,
        which stops ElevenLabs generation (and spend) for the rest of the utterance.
        `on_open` receives the live response so another thread can abort a blocked read.
        `on_audio` returning False (reply superseded) also stops the stream.
        """
        if cancel.is_set():
            return False
        decoder = Pcm16Decoder()
        try:
            response = self._opener(self.request_for(text), self.timeout)
        except Exception:
            return False
        if on_open is not None:
            on_open(response)
        try:
            while not cancel.is_set():
                chunk = response.read(READ_SIZE)
                if not chunk:
                    break
                audio = decoder.feed(chunk)
                if cancel.is_set():
                    return False
                if audio.shape[-1] and on_audio(audio) is False:
                    return False
            return not cancel.is_set()
        except Exception:
            return False
        finally:
            abort_response(response)
