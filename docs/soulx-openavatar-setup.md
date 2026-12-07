# Live Santa: SoulX-FlashHead + OpenAvatarChat setup

The commercial visit shows a real-time, lip-synced Santa. The child's microphone streams over
encrypted WebRTC to a GPU pod running OpenAvatarChat 0.6.0 with SoulX-FlashHead 1.3B Lite.
The pod **never decides what Santa says**: every utterance is sent to the Cloudflare Worker,
which keeps all guardrails, gift commitment, spend caps and timing rules.

```text
Browser (SoulXSantaCall)                 Cloudflare Worker                     GPU pod (avatar-service/)
  GET  /api/sessions/:id/avatar/config ─► parent cookie ─► GET /openavatarchat/initconfig (Bearer)
  POST /api/sessions/:id/avatar/offer  ─► parent cookie ─► POST /webrtc/offer (Bearer, webrtc_id = visit id)
                                          starts the visit clock ONLY after the pod answers
  ◄════ WebRTC: mic audio ► Silero VAD ► SenseVoice ASR ► SantaBridgeLLM ════►
                                          POST /api/avatar/turn|greeting ◄── (Bearer) SantaBridgeLLM
                                          guardrails, gift, spend caps → {reply, done, readyForWorkshop, speak}
  ◄════ ElevenLabs PCM 24 kHz ► FlashHead 25 fps video + audio, captions on the `chat` data channel ════
  Workshop: browser fetches signed image/video from GET /api/sessions/:id (never via the pod)
```

## Privacy and safety properties

- No audio touches disk. Upstream SenseVoice (0.6.0) hardcodes `dump_audio = True` and writes
  `dump_talk_audio.pcm`; the pipeline uses `asr/santa_sensevoice` instead, which never opens
  that file, and `server.py` also neutralises the upstream `ASRContext` at boot.
- Paid GPU work follows the same gate as every live provider: `/api/avatar/*` and live GPU
  admission are refused (503) in mock mode or unless `APP_MODE=live` with `LIVE_TESTING=true`
  or `LAUNCH_APPROVED=true`, and voice is never authorized otherwise.

- Audio is processed in memory on the pod; nothing records it. The pod logs at WARNING with no
  file sink, and the RTC, VAD, ASR, LLM and TTS modules are silenced below ERROR so child speech
  never reaches logs (`server.py` `log_filter`).
- Every pod route except `GET /healthz` requires `Authorization: Bearer AVATAR_SERVICE_SECRET`.
  Only the Worker has the secret; browsers never call the pod over HTTP.
- `webrtc_id` is always the server-side visit id, so a browser cannot attach to another visit.
- The bridge has no direct-LLM fallback. If the Worker is unreachable, Santa shows a gentle
  caption without voice (`speak=false`) so ElevenLabs spend never bypasses the caps.
- Each voiced reply reserves `voiceReserve` cents under the per-visit, daily and aggregate caps.
  When a cap is reached the conversation continues with captions only.
- Signed workshop media URLs are never sent to the pod.

## 1. Build the image (or boot directly on a stock RunPod pod)

### Option A: Zero-Docker direct boot on a stock RunPod CUDA 12.8 pod (fastest from Windows)
Pick any **RunPod RTX 4090 / L40S** template with **PyTorch / CUDA 12.8**, attach a **≥50 GB persistent Volume mounted at `/workspace`**, expose HTTP port **`8282`**, set the environment variables in Section 2, and run:

```bash
curl -fsSL https://raw.githubusercontent.com/csprissler-afk/Robot-Santa/development/commercial-experience/avatar-service/scripts/bootstrap-runpod-direct.sh | bash
```

First boot installs OpenAvatarChat `0.6.0` (`b28cc347`) + our Santa overlay into `/workspace/oac` and caches model weights in `/workspace/models`; subsequent pod starts reuse `/workspace` and launch quickly.

### Option B: Pre-built Docker image

```bash
docker build -t santa-avatar:0.6.0 -f avatar-service/Dockerfile avatar-service
```

The Dockerfile pins OpenAvatarChat tag `0.6.0` (commit `b28cc347…`), installs the FlashHead,
SenseVoice and Silero dependencies with the upstream installer, then overlays
`handlers/llm/santa_bridge`, `handlers/tts/elevenlabs_tts`, `handlers/asr/santa_sensevoice`,
`config/santa_soulx_openavatar.yaml`, `server.py` and `assets/santa_reference.jpg`. Push it to a private registry.

## 2. Create the GPU pod (RunPod example)

- GPU with ≥24 GB VRAM (e.g. RTX 4090 / L40S / A6000). One live call per GPU
  (`concurrent_limit: 1`); additional calls see "Santa's video line is busy" and their visit
  clock does **not** start.
- Persistent volume mounted at `/workspace` (first boot downloads `SoulX-FlashHead-1_3B` and
  `wav2vec2-base-960h` there; later boots reuse it).
- Expose HTTP port `8282` through the RunPod HTTPS proxy. Health check: `GET /healthz` →
  `{"ok":true,"model":"soulx-flashhead-lite","fps":25}`.
- Environment (secrets via the pod's secret store, never in the image):

| Variable | Purpose |
| --- | --- |
| `AVATAR_SERVICE_SECRET` | Same value as the Worker secret, ≥24 random characters. |
| `SANTA_API_BASE_URL` | The API Worker origin, `https://…` (no trailing slash). |
| `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID` | Santa's voice. |
| `ELEVENLABS_MODEL` | Optional. Defaults to `eleven_flash_v2_5` for low latency; set `eleven_v3` to match recorded clips if latency is acceptable. |
| `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` | **Recommended.** Cloudflare Realtime TURN key (dashboard → Realtime → TURN Server). The key stays on the pod; `server.py` mints a fresh 30-minute credential (reused for 5 min) into every `/openavatarchat/initconfig` response and drops browser-blocked port-53 URLs. If minting fails, calls fall back to STUN only. Most RunPod pods cannot accept inbound UDP, so a relay is strongly recommended. |
| `TURN_SERVER_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` | Alternative static relay (comma-separated URLs), e.g. Twilio or coturn. Not allowed together with `TURN_KEY_ID`; Cloudflare credentials expire, so do not paste minted ones here. |
| `AVATAR_CERT_FILE`, `AVATAR_KEY_FILE` | Optional direct TLS. Leave unset behind the RunPod proxy. |

The start script refuses to boot if any required variable is missing, the secret is short, or
`SANTA_API_BASE_URL` is not HTTPS.

## 3. Configure the Worker

```bash
npx wrangler secret put AVATAR_SERVICE_SECRET --config wrangler.api.jsonc
```

Set `AVATAR_SERVICE_URL` in `wrangler.api.jsonc` vars to the pod's HTTPS URL. On staging behind
Cloudflare Access, add Access **bypass** policies for `/api/avatar/turn` and
`/api/avatar/greeting` (they are self-authenticated by the bearer secret). Check
`GET /api/admin/readiness` shows "SoulX / OpenAvatarChat GPU" configured.

## 4. Verify

1. `curl https://POD/healthz` → 200; `curl https://POD/openavatarchat/initconfig` → 401;
   with `-H "Authorization: Bearer …"` → 200.
2. Start a staging visit, press **Start call with Santa**, allow the microphone. Santa greets the
   child by first name, listens, replies with lip-sync, and the status badge follows
   speaking/listening.
3. Press **Stop Santa talking** while Santa is speaking AND while he is still "thinking"; both
   must stop him (pending Worker reply, ElevenLabs synthesis and FlashHead playback are all
   cancelled). Deny the microphone and confirm typing works.
4. Stop the pod and confirm the parent sees a friendly retry and the visit stays "Ready to start".
5. Confirm the workshop handoff waits for Santa's last sentence, then the 5-second Runway video,
   still image and parent email follow as before.

## Local development

`APP_MODE=mock` needs no GPU: `/avatar/config` returns `mode: "mock"` and the browser drives the
same UI from `/api/sessions/:id/turn`. Offline Python tests for the pod overlay:

```bash
python -m unittest discover -s avatar-service/tests -v
```

## Turn taking (half-duplex)

Upstream Silero VAD pauses the microphone while Santa's playback is active. This is echo-safe
for children using speakers (Santa never "hears himself" and interrupts), but it means a child
cannot interrupt Santa by talking over him. The parent uses **Stop Santa talking**, which sends
`Interrupt`: the upstream InterruptHandler cancels active playback, and SantaBridgeLLM and
ElevenLabsTTS also listen for `INTERRUPT`, so a reply still being prepared is dropped too.

## Known limits

- Reconnecting immediately after a dropped call can be refused for a few seconds until the pod
  notices the old WebRTC connection closed; the Retry button handles this.
- `assets/santa_reference.jpg` is cropped from the workshop poster (512×512). A dedicated
  high-resolution, front-facing Santa portrait will improve FlashHead realism.
- If the browser blocks autoplay with sound, the call shows **Tap to hear Santa**.
