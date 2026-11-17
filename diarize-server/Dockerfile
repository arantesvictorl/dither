# API de diarização do Meet Whisper (pyannote community-1). Ver README.md.
FROM python:3.12-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# torch vem com as bibliotecas CUDA dentro do wheel: o container só precisa do
# driver da placa, que o runtime da NVIDIA injeta.
RUN pip install --no-cache-dir \
    "pyannote.audio==4.0.7" \
    "torch==2.15.0" \
    "torchaudio==2.11.1" \
    "fastapi>=0.115" \
    "uvicorn>=0.30" \
    "python-multipart>=0.0.9"

WORKDIR /app
COPY server.py worker.py ./

# Roda com o usuário de quem sobe o compose: tudo que precisa escrever vai pra /tmp.
ENV HOME=/tmp \
    XDG_CACHE_HOME=/tmp/cache \
    MPLCONFIGDIR=/tmp/mpl \
    PYTHONUNBUFFERED=1

EXPOSE 8765
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8765", "--no-access-log"]
