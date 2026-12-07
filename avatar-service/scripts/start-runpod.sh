#!/usr/bin/env bash
# Start the Santa avatar service on a RunPod (or any NVIDIA) GPU pod.
# Downloads model weights into the persistent volume once, validates env, launches server.py.
# Never echoes secret values.
set -euo pipefail

OAC_DIR="${OPEN_AVATAR_CHAT_DIR:-/opt/oac}"
MODELS_DIR="${MODELS_DIR:-/workspace/models}"
cd "$OAC_DIR"

missing=()
for name in AVATAR_SERVICE_SECRET SANTA_API_BASE_URL ELEVENLABS_API_KEY ELEVENLABS_VOICE_ID; do
  if [ -z "${!name:-}" ]; then missing+=("$name"); fi
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "Refusing to start: missing required environment: ${missing[*]}" >&2
  exit 1
fi
if [ "${#AVATAR_SERVICE_SECRET}" -lt 24 ]; then
  echo "Refusing to start: AVATAR_SERVICE_SECRET must be at least 24 characters." >&2
  exit 1
fi
case "$SANTA_API_BASE_URL" in
  https://*) ;;
  *) echo "Refusing to start: SANTA_API_BASE_URL must be https://" >&2; exit 1 ;;
esac
if [ -n "${TURN_SERVER_URLS:-}" ] && { [ -z "${TURN_USERNAME:-}" ] || [ -z "${TURN_CREDENTIAL:-}" ]; }; then
  echo "Refusing to start: TURN_SERVER_URLS needs TURN_USERNAME and TURN_CREDENTIAL." >&2
  exit 1
fi
if { [ -n "${TURN_KEY_ID:-}" ] && [ -z "${TURN_KEY_API_TOKEN:-}" ]; } || { [ -z "${TURN_KEY_ID:-}" ] && [ -n "${TURN_KEY_API_TOKEN:-}" ]; }; then
  echo "Refusing to start: TURN_KEY_ID and TURN_KEY_API_TOKEN must be set together." >&2
  exit 1
fi
if [ -z "${TURN_SERVER_URLS:-}" ] && [ -z "${TURN_KEY_ID:-}" ]; then
  echo "Warning: no TURN relay configured; many RunPod pods cannot accept direct UDP media." >&2
fi

mkdir -p "$MODELS_DIR"
# shellcheck disable=SC1091
. "$OAC_DIR/.venv/bin/activate"
# Base Runpod PyTorch images set HF_HUB_ENABLE_HF_TRANSFER=1 globally even when hf_transfer isn't in the venv.
if ! python -c "import hf_transfer" >/dev/null 2>&1; then
  export HF_HUB_ENABLE_HF_TRANSFER=0
fi
download() {
  local repo="$1" target="$2"
  if [ ! -f "$target/.santa-complete" ]; then
    echo "Downloading $repo (first boot only)…"
    huggingface-cli download "$repo" --local-dir "$target"
    touch "$target/.santa-complete"
  fi
}
download "Soul-AILab/SoulX-FlashHead-1_3B" "$MODELS_DIR/SoulX-FlashHead-1_3B"
download "facebook/wav2vec2-base-960h" "$MODELS_DIR/wav2vec2-base-960h"
# Upstream ships a real models/ dir (put_models_here.txt only), so replace it with the link.
if [ "$(readlink -f "$OAC_DIR/models" 2>/dev/null)" != "$(readlink -f "$MODELS_DIR")" ]; then
  rm -rf "$OAC_DIR/models"
  ln -s "$MODELS_DIR" "$OAC_DIR/models"
fi

exec python "$OAC_DIR/server.py"
