# Santa live avatar: OpenAvatarChat 0.6.0 + SoulX-FlashHead 1.3B Lite + Santa overlay.
# Build:  docker build -t santa-avatar -f avatar-service/Dockerfile avatar-service
# Models are NOT baked in; scripts/start-runpod.sh downloads them to /workspace/models.
FROM nvidia/cuda:12.8.1-cudnn-devel-ubuntu22.04

ARG OAC_REPO=https://github.com/HumanAIGC-Engineering/OpenAvatarChat.git
# Pinned release tag 0.6.0 (commit b28cc34714660fb9bbf4d9d456c011769cc84e76).
ARG OAC_REF=b28cc34714660fb9bbf4d9d456c011769cc84e76
ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    OPEN_AVATAR_CHAT_DIR=/opt/oac \
    OPEN_AVATAR_CHAT_CONFIG=config/santa_soulx_openavatar.yaml \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility,video

RUN apt-get update && apt-get install -y --no-install-recommends \
        software-properties-common git git-lfs build-essential curl ca-certificates \
        libgl1 libglib2.0-0 libsm6 libxext6 libgomp1 libsndfile1 ffmpeg sox libsox-dev \
        libavcodec-dev libavformat-dev libswscale-dev && \
    add-apt-repository -y ppa:deadsnakes/ppa && apt-get update && \
    apt-get install -y --no-install-recommends python3.11 python3.11-dev python3.11-venv && \
    git lfs install && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/oac
RUN git clone --filter=blob:none "$OAC_REPO" /opt/oac && \
    git checkout "$OAC_REF" && \
    git submodule update --init --recursive \
        src/handlers/avatar/flashhead/SoulX-FlashHead src/handlers/vad/silerovad/silero_vad && \
    rm -rf .git

# Upstream installer resolves FlashHead / SenseVoice / Silero dependency pins from the
# upstream FlashHead config (same engine handlers as ours; the Santa overlay itself only
# needs numpy + pydantic, which are core dependencies).
# deadsnakes python3.11 ships without pip: bootstrap it with ensurepip, then use one pinned
# uv for everything inside one venv.
ARG UV_VERSION=0.13.13
# fastrtc is unpinned upstream; 0.0.34 is the last release before the 0.6.0 tag (2026-04-17).
ARG FASTRTC_VERSION=0.0.34
ENV VIRTUAL_ENV=/opt/oac/.venv \
    PATH=/opt/oac/.venv/bin:$PATH \
    UV_PROJECT_ENVIRONMENT=/opt/oac/.venv
RUN python3.11 -m ensurepip --upgrade && \
    python3.11 -m pip install --no-cache-dir "uv==${UV_VERSION}" && \
    uv venv --python /usr/bin/python3.11 --seed /opt/oac/.venv && \
    uv run --python /opt/oac/.venv/bin/python install.py \
        --config config/chat_with_openai_compatible_bailian_cosyvoice_flashhead.yaml && \
    uv pip install --python /opt/oac/.venv/bin/python \
        "fastrtc==${FASTRTC_VERSION}" "huggingface_hub[cli]>=0.23.2,<1.0" && \
    (uv pip uninstall --python /opt/oac/.venv/bin/python onnxruntime onnxruntime-gpu || true) && \
    uv pip install --python /opt/oac/.venv/bin/python "onnxruntime-gpu==1.20.2" && \
    /opt/oac/.venv/bin/python -c "import fastrtc, aiortc, loguru, numpy, pydantic"

# Santa overlay: custom handlers, config, authenticated server, reference portrait.
COPY handlers/llm/santa_bridge/ /opt/oac/src/handlers/llm/santa_bridge/
COPY handlers/tts/elevenlabs_tts/ /opt/oac/src/handlers/tts/elevenlabs_tts/
COPY handlers/asr/santa_sensevoice/ /opt/oac/src/handlers/asr/santa_sensevoice/
COPY handlers/vad/santa_silero/ /opt/oac/src/handlers/vad/santa_silero/
COPY config/santa_soulx_openavatar.yaml /opt/oac/config/santa_soulx_openavatar.yaml
COPY assets/santa_reference.jpg /opt/oac/assets/santa_reference.jpg
COPY server.py /opt/oac/server.py
COPY av_sync.py /opt/oac/av_sync.py
COPY scripts/start-runpod.sh /opt/oac/start-runpod.sh
RUN chmod +x /opt/oac/start-runpod.sh && useradd --create-home --uid 1000 santa && \
    mkdir -p /workspace/models && chown -R santa:santa /opt/oac /workspace

USER santa
EXPOSE 8282
HEALTHCHECK --interval=30s --timeout=5s --start-period=600s CMD curl -fsS http://127.0.0.1:8282/healthz || exit 1
ENTRYPOINT ["/opt/oac/start-runpod.sh"]
