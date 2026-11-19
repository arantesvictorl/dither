"""API de diarização do Meet Whisper: quem falou quando, sem transcrever.

Fala o dialeto que a extensão já conhece ("Together / WhisperX"): recebe o áudio em
`POST /v1/audio/transcriptions` (multipart, `diarize=true`) e devolve
`speaker_segments[]` com `speaker_id`, `start` e `end`. O texto volta vazio.

Duas metades, pra não gastar placa de vídeo parado:

  - este processo: só HTTP. Não importa torch, não toca na GPU, ~50 MB de RAM.
    Fica sempre no ar.
  - o processo do modelo (`worker.py`): nasce no primeiro pedido, carrega o
    pyannote na GPU, e é ENCERRADO depois de `IDLE_UNLOAD_SECONDS` sem pedidos.
    Encerrar o processo (em vez de só apagar o modelo) é o que devolve a VRAM
    inteira: o contexto CUDA de um processo vivo segura centenas de MB mesmo
    com o modelo descarregado.
"""

import multiprocessing as mp
import os
import re
import tempfile
import threading
import time

from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

import worker

MODEL = os.environ.get("DIARIZE_MODEL", "pyannote/speaker-diarization-community-1")
IDLE_UNLOAD_SECONDS = float(os.environ.get("IDLE_UNLOAD_SECONDS", "300"))
LOAD_TIMEOUT_SECONDS = float(os.environ.get("LOAD_TIMEOUT_SECONDS", "600"))
API_KEY = os.environ.get("API_KEY", "").strip()
# Origens web que podem chamar a API, além das extensões (separadas por vírgula).
ALLOWED_ORIGINS = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "").split(",") if o.strip()]
EXTENSION_ORIGIN = r"^(moz|chrome)-extension://[^/]+$"


def log(msg):
    print(f"[diarize] {time.strftime('%H:%M:%S')} {msg}", flush=True)


class ModelProcess:
    """O processo do modelo: sobe sob demanda, um pedido por vez, morre ocioso."""

    def __init__(self):
        self.lock = threading.Lock()  # um pedido por vez; também protege subir/derrubar
        self.proc = None
        self.conn = None
        self.device = None
        self.last_used = 0.0
        self.jobs_done = 0
        self.loads = 0

    def alive(self):
        return self.proc is not None and self.proc.is_alive()

    def _start(self):
        ctx = mp.get_context("spawn")  # fork + CUDA não combinam
        parent, child = ctx.Pipe()
        proc = ctx.Process(target=worker.main, args=(child, MODEL), daemon=True, name="diarize-model")
        t0 = time.monotonic()
        proc.start()
        child.close()
        log(f"subindo o modelo ({MODEL})…")
        if not parent.poll(LOAD_TIMEOUT_SECONDS):
            proc.kill()
            raise RuntimeError("o modelo demorou demais para carregar")
        try:
            hello = parent.recv()
        except EOFError:
            proc.join(5)
            raise RuntimeError("o processo do modelo morreu ao carregar (veja o log do container)")
        if not hello.get("ready"):
            proc.join(5)
            raise RuntimeError(hello.get("error") or "o modelo não carregou")
        self.proc, self.conn, self.device = proc, parent, hello.get("device")
        self.loads += 1
        log(f"modelo no ar em {time.monotonic() - t0:.1f}s, dispositivo: {self.device}")

    def _stop(self, why):
        if self.proc is None:
            return
        try:
            self.conn.send(None)
        except Exception:
            pass
        self.proc.join(15)
        if self.proc.is_alive():
            self.proc.kill()
            self.proc.join(5)
        try:
            self.conn.close()
        except Exception:
            pass
        self.proc = self.conn = self.device = None
        log(f"modelo descarregado ({why}); GPU liberada")

    def run(self, job):
        with self.lock:
            if not self.alive():
                self._stop("processo anterior morto")
                self._start()
            self.conn.send(job)
            # Espera o resultado sem travar pra sempre se o processo morrer no meio.
            while not self.conn.poll(1.0):
                if not self.proc.is_alive():
                    self._stop("morreu durante o pedido")
                    raise RuntimeError("o processo do modelo morreu durante o pedido")
            try:
                res = self.conn.recv()
            except EOFError:
                self._stop("morreu durante o pedido")
                raise RuntimeError("o processo do modelo morreu durante o pedido")
            self.last_used = time.monotonic()
            self.jobs_done += 1
            self.device = res.get("device", self.device)
            return res

    def reap_if_idle(self):
        if not self.alive() or IDLE_UNLOAD_SECONDS <= 0:
            return
        if time.monotonic() - self.last_used < IDLE_UNLOAD_SECONDS:
            return
        if not self.lock.acquire(blocking=False):  # pedido em andamento: não é ocioso
            return
        try:
            if self.alive() and time.monotonic() - self.last_used >= IDLE_UNLOAD_SECONDS:
                self._stop(f"{IDLE_UNLOAD_SECONDS:.0f}s sem pedidos")
        finally:
            self.lock.release()


model = ModelProcess()


def reaper():
    while True:
        time.sleep(5)
        try:
            model.reap_if_idle()
        except Exception as err:  # o vigia nunca pode morrer
            log(f"vigia: {err}")


threading.Thread(target=reaper, daemon=True, name="idle-reaper").start()

app = FastAPI(title="Meet Whisper diarization", version="1.0")
# Escutar só em 127.0.0.1 não basta: qualquer site aberto no navegador consegue
# mandar um POST pra localhost, e sem chave ele carregaria o modelo na GPU e
# encheria o disco de uploads. Navegador sempre manda `Origin` num POST de
# outra origem, então pedido com `Origin` de página web é recusado antes de o
# corpo ser lido. Passam: a extensão (moz-extension://, chrome-extension://),
# quem não manda `Origin` (curl, scripts) e o que estiver em ALLOWED_ORIGINS.
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_origin_regex=EXTENSION_ORIGIN,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def reject_web_origins(request: Request, call_next):
    origin = request.headers.get("origin")
    if origin is not None and origin not in ALLOWED_ORIGINS and not re.match(EXTENSION_ORIGIN, origin):
        return JSONResponse({"detail": "origem recusada"}, status_code=403)
    return await call_next(request)


def check_key(authorization):
    if API_KEY and authorization != f"Bearer {API_KEY}":
        raise HTTPException(status_code=401, detail="chave da API recusada")


def as_int(value):
    try:
        n = int(value)
        return n if n > 0 else None
    except (TypeError, ValueError):
        return None


@app.get("/health")
def health():
    idle = time.monotonic() - model.last_used if model.last_used else None
    return {
        "status": "ok",
        "model": MODEL,
        "model_loaded": model.alive(),
        "device": model.device,
        "busy": model.lock.locked(),
        "idle_seconds": round(idle, 1) if idle is not None and model.alive() else None,
        "unload_after_seconds": IDLE_UNLOAD_SECONDS,
        "jobs_done": model.jobs_done,
        "model_loads": model.loads,
    }


@app.post("/v1/audio/transcriptions")
@app.post("/audio/transcriptions")
async def diarize(
    file: UploadFile = File(...),
    num_speakers: str | None = Form(None),
    min_speakers: str | None = Form(None),
    max_speakers: str | None = Form(None),
    authorization: str | None = Header(None),
):
    """Diariza o arquivo. Os outros campos do formato (model, language, diarize,
    response_format, timestamp_granularities[]) são aceitos e ignorados: aqui só
    se diariza, e a resposta é sempre no formato `verbose_json` + `speaker_segments`."""
    check_key(authorization)
    suffix = os.path.splitext(file.filename or "")[1][:8] or ".bin"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        path = tmp.name
        while chunk := await file.read(1 << 20):
            tmp.write(chunk)
    try:
        job = {
            "path": path,
            "num_speakers": as_int(num_speakers),
            "min_speakers": as_int(min_speakers),
            "max_speakers": as_int(max_speakers),
        }
        t0 = time.monotonic()
        try:
            res = await run_in_threadpool(model.run, job)
        except RuntimeError as err:
            raise HTTPException(status_code=503, detail=str(err))
        if not res.get("ok"):
            raise HTTPException(status_code=422 if res.get("bad_audio") else 500, detail=res.get("error") or "falhou")
        log(
            f"{res['duration']:.0f}s de áudio em {time.monotonic() - t0:.1f}s, "
            f"{res['speakers']} vozes, {len(res['segments'])} turnos, {res['device']}"
        )
        return {
            "task": "diarize",
            "text": "",
            "duration": res["duration"],
            "segments": [],
            "speaker_segments": [
                {"id": i, "speaker_id": s["speaker"], "start": s["start"], "end": s["end"], "text": ""}
                for i, s in enumerate(res["segments"])
            ],
        }
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
