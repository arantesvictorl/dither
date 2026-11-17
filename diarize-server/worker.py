"""O processo do modelo. Só o `server.py` o cria; ver lá o porquê de ser à parte.

Protocolo pelo pipe: manda `{"ready": True, "device": ...}` quando o modelo está
carregado; depois, pra cada `job` recebido devolve um resultado; `None` encerra.
Os imports pesados (torch, pyannote) ficam DENTRO de `main`, pra o servidor poder
importar este módulo sem carregá-los.
"""

import os
import subprocess

SAMPLE_RATE = 16000


def decode(path):
    """Qualquer formato → mono 16 kHz float32, pelo ffmpeg."""
    import numpy as np

    proc = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "f32le", "-"],
        capture_output=True,
    )
    if proc.returncode != 0 or not proc.stdout:
        raise ValueError(f"não consegui ler o áudio: {proc.stderr.decode(errors='replace')[:200].strip() or 'arquivo vazio'}")
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def main(conn, model_name):
    try:
        import torch
        from pyannote.audio import Pipeline

        pipe = Pipeline.from_pretrained(model_name, token=os.environ.get("HF_TOKEN") or None)
        device = "cuda" if torch.cuda.is_available() else "cpu"
        if device == "cuda":
            try:
                pipe.to(torch.device("cuda"))
            except Exception as err:  # placa sem suporte ou sem memória: segue na CPU
                print(f"[diarize-model] GPU indisponível ({err}); usando a CPU", flush=True)
                device = "cpu"
    except Exception as err:
        conn.send({"ready": False, "error": f"não carregou o modelo: {err}"})
        return
    conn.send({"ready": True, "device": device})

    def diarize(job):
        nonlocal device
        audio = decode(job["path"])
        duration = len(audio) / SAMPLE_RATE
        if duration < 0.05:
            raise ValueError("áudio vazio")
        kwargs = {k: job[k] for k in ("num_speakers", "min_speakers", "max_speakers") if job.get(k)}
        wave = {"waveform": torch.from_numpy(audio).unsqueeze(0), "sample_rate": SAMPLE_RATE}
        try:
            out = pipe(wave, **kwargs)
        except torch.OutOfMemoryError:
            # Sem VRAM (outro programa ocupou a placa): termina este pedido na CPU.
            print("[diarize-model] sem memória na GPU; refazendo na CPU", flush=True)
            torch.cuda.empty_cache()
            pipe.to(torch.device("cpu"))
            device = "cpu"
            out = pipe(wave, **kwargs)
        # A versão "exclusiva" não tem falas sobrepostas: é a que serve pra dar um
        # nome a cada palavra. Pipelines antigas só têm a anotação comum.
        ann = getattr(out, "exclusive_speaker_diarization", None) or getattr(out, "speaker_diarization", out)
        ids = {}
        segments = []
        for turn, _, label in ann.itertracks(yield_label=True):
            if label not in ids:
                ids[label] = f"SPEAKER_{len(ids):02d}"
            segments.append({"start": round(turn.start, 3), "end": round(turn.end, 3), "speaker": ids[label]})
        segments.sort(key=lambda s: s["start"])
        return {"ok": True, "duration": round(duration, 3), "segments": segments, "speakers": len(ids), "device": device}

    while True:
        try:
            job = conn.recv()
        except EOFError:
            return
        if job is None:
            return
        try:
            conn.send(diarize(job))
        except ValueError as err:
            conn.send({"ok": False, "bad_audio": True, "error": str(err)})
        except Exception as err:
            conn.send({"ok": False, "error": f"{type(err).__name__}: {err}"})
