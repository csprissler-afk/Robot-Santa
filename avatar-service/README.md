# Santa avatar service (OpenAvatarChat 0.6.0 + SoulX-FlashHead Lite)

GPU overlay for the live Santa video call. Full setup: [`docs/soulx-openavatar-setup.md`](../docs/soulx-openavatar-setup.md).

| Path | What it is |
| --- | --- |
| `server.py` | Authenticated entrypoint: bearer auth on every route except `GET /healthz`, fail-closed secret check, transcript-safe logging, TURN from env, optional TLS. |
| `handlers/llm/santa_bridge/` | `SantaBridgeLLM`: forwards each utterance to the Worker `/api/avatar/turn` (or `/greeting`), serialized per visit, bounded history, no direct-LLM fallback. |
| `handlers/tts/elevenlabs_tts/` | `ElevenLabsTTS`: streams `pcm_24000` from ElevenLabs, odd-byte-safe decoding, instant cancel on interrupt, skips synthesis when `speak=false`. |
| `handlers/asr/santa_sensevoice/` | `SantaSenseVoice`: upstream SenseVoice with the hardcoded `dump_talk_audio.pcm` child-audio dump removed. Always use this, never `asr/sensevoice`. |
| `config/santa_soulx_openavatar.yaml` | Pipeline: RtcClient (25 fps) → Interrupt → Silero VAD (half-duplex) → SantaSenseVoice → SantaBridgeLLM → ElevenLabsTTS → FlashHead (25 fps, lite). |
| `assets/santa_reference.jpg` | FlashHead condition image. |
| `Dockerfile`, `scripts/start-runpod.sh` | Pinned image build and RunPod boot (model download to `/workspace/models`, env validation). |
| `tests/` | Offline unit tests with OpenAvatarChat stubs: `python -m unittest discover -s avatar-service/tests -v`. |

Never put secrets in the YAML or image; they come from the pod environment only.
