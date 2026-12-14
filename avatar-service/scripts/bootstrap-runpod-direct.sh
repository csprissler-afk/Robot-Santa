#!/usr/bin/env bash
# Turnkey RunPod launcher for stock NVIDIA CUDA 12.8 PyTorch pods (no local Docker required).
# Installs OpenAvatarChat 0.6.0 (pinned b28cc347) + Santa overlay into /workspace/oac once,
# caches weights in /workspace/models, and runs start-runpod.sh.
set -euo pipefail

REPO_URL="${SANTA_REPO_URL:-https://github.com/csprissler-afk/Robot-Santa.git}"
REPO_BRANCH="${SANTA_REPO_BRANCH:-development/commercial-experience}"
OAC_REPO="https://github.com/HumanAIGC-Engineering/OpenAvatarChat.git"
OAC_REF="b28cc34714660fb9bbf4d9d456c011769cc84e76"
UV_VERSION="0.13.13"
FASTRTC_VERSION="0.0.34"

WORKSPACE="${WORKSPACE:-/workspace}"
SANTA_DIR="$WORKSPACE/robot-santa"
OAC_DIR="$WORKSPACE/oac"
MODELS_DIR="$WORKSPACE/models"

echo "=== 1/4 Fetching Robot Santa overlay ($REPO_BRANCH) ==="
if [ -d "$SANTA_DIR/.git" ]; then
  git -C "$SANTA_DIR" fetch --depth 1 origin "$REPO_BRANCH"
  git -C "$SANTA_DIR" checkout -B "$REPO_BRANCH" FETCH_HEAD
else
  git clone --depth 1 --branch "$REPO_BRANCH" "$REPO_URL" "$SANTA_DIR"
fi

echo "=== 2/4 Preparing OpenAvatarChat 0.6.0 in $OAC_DIR ==="
if [ ! -f "$OAC_DIR/.santa-oac-installed" ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update && apt-get install -y --no-install-recommends \
    software-properties-common git git-lfs build-essential curl ca-certificates \
    libgl1 libglib2.0-0 libsm6 libxext6 libgomp1 libsndfile1 ffmpeg sox libsox-dev \
    libavcodec-dev libavformat-dev libswscale-dev
  if ! command -v python3.11 >/dev/null 2>&1; then
    add-apt-repository -y ppa:deadsnakes/ppa && apt-get update
    apt-get install -y --no-install-recommends python3.11 python3.11-dev python3.11-venv
  fi
  git lfs install

  rm -rf "$OAC_DIR"
  git clone --filter=blob:none "$OAC_REPO" "$OAC_DIR"
  git -C "$OAC_DIR" checkout "$OAC_REF"
  git -C "$OAC_DIR" submodule update --init --recursive \
    src/handlers/avatar/flashhead/SoulX-FlashHead \
    src/handlers/vad/silerovad/silero_vad

  export VIRTUAL_ENV="$OAC_DIR/.venv"
  export PATH="$OAC_DIR/.venv/bin:$PATH"
  export UV_PROJECT_ENVIRONMENT="$OAC_DIR/.venv"
  export UV_CACHE_DIR="$WORKSPACE/.cache/uv"
  export HF_HOME="$WORKSPACE/.cache/huggingface"
  mkdir -p "$UV_CACHE_DIR" "$HF_HOME"
  python3.11 -m venv "$OAC_DIR/.venv"
  "$OAC_DIR/.venv/bin/pip" install --no-cache-dir --upgrade pip "uv==${UV_VERSION}"
  (
    cd "$OAC_DIR"
    uv run --python "$OAC_DIR/.venv/bin/python" install.py \
      --config config/chat_with_openai_compatible_bailian_cosyvoice_flashhead.yaml
    uv pip install --python "$OAC_DIR/.venv/bin/python" \
      "fastrtc==${FASTRTC_VERSION}" "huggingface_hub[cli]>=0.23.2,<1.0"
    (uv pip uninstall --python "$OAC_DIR/.venv/bin/python" onnxruntime onnxruntime-gpu || true)
    uv pip install --python "$OAC_DIR/.venv/bin/python" "onnxruntime-gpu==1.20.2"
    "$OAC_DIR/.venv/bin/python" -c "import fastrtc, aiortc, loguru, numpy, pydantic"
  )
  rm -rf "$UV_CACHE_DIR"
  touch "$OAC_DIR/.santa-oac-installed"
fi

echo "=== 3/4 Applying Santa overlay ==="
AVATAR="$SANTA_DIR/avatar-service"
mkdir -p "$OAC_DIR/src/handlers/llm/santa_bridge" \
         "$OAC_DIR/src/handlers/tts/elevenlabs_tts" \
         "$OAC_DIR/src/handlers/asr/santa_sensevoice" \
         "$OAC_DIR/src/handlers/vad/santa_silero" \
         "$OAC_DIR/assets"
cp -r "$AVATAR/handlers/llm/santa_bridge/." "$OAC_DIR/src/handlers/llm/santa_bridge/"
cp -r "$AVATAR/handlers/tts/elevenlabs_tts/." "$OAC_DIR/src/handlers/tts/elevenlabs_tts/"
cp -r "$AVATAR/handlers/asr/santa_sensevoice/." "$OAC_DIR/src/handlers/asr/santa_sensevoice/"
cp -r "$AVATAR/handlers/vad/santa_silero/." "$OAC_DIR/src/handlers/vad/santa_silero/"
cp "$AVATAR/config/santa_soulx_openavatar.yaml" "$OAC_DIR/config/santa_soulx_openavatar.yaml"
cp "$AVATAR/assets/santa_reference.jpg" "$OAC_DIR/assets/santa_reference.jpg"
cp "$AVATAR/server.py" "$OAC_DIR/server.py"
cp "$AVATAR/av_sync.py" "$OAC_DIR/av_sync.py"
cp "$AVATAR/scripts/start-runpod.sh" "$OAC_DIR/start-runpod.sh"
chmod +x "$OAC_DIR/start-runpod.sh"

echo "=== 4/4 Starting Santa avatar server on port 8282 ==="
export OPEN_AVATAR_CHAT_DIR="$OAC_DIR"
export OPEN_AVATAR_CHAT_CONFIG="config/santa_soulx_openavatar.yaml"
export MODELS_DIR="$MODELS_DIR"
exec "$OAC_DIR/start-runpod.sh"
