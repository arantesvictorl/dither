import { pipeline, env } from "@huggingface/transformers";
import { getSettings, dtypeFor } from "./settings.js";

env.allowLocalModels = false;
env.useBrowserCache = true;
// Critical pra MV3: força ORT a carregar wasm/jsep do bundle local da extensão,
// senão ele tenta fetchar do jsdelivr CDN e a CSP bloqueia.
if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
  const ortBase = chrome.runtime.getURL("dist/ort/");
  env.backends.onnx.wasm.wasmPaths = ortBase;
  env.backends.onnx.wasm.numThreads = 1;
}

// O modelo e a precisão vêm das Configurações — o usuário troca, e o pipeline
// carregado tem que ser descartado. Sem a chave, trocar de modelo não faria nada:
// o `if (pipelinePromise) return` devolveria o modelo antigo pra sempre.
let loaded = null; // { key, promise }
let lastProgress = null;
const progressListeners = new Set();

function broadcast(p) {
  lastProgress = p;
  for (const cb of progressListeners) {
    try { cb(p); } catch {}
  }
}

export function onProgress(cb) {
  progressListeners.add(cb);
  if (lastProgress) cb(lastProgress);
  return () => progressListeners.delete(cb);
}

export async function ensureModel(local = null) {
  const cfg = local || (await getSettings()).local;
  const key = `${cfg.model}|${cfg.precision}`;
  if (loaded?.key === key) return loaded.promise;

  // Modelo grande ocupa VRAM. Trocar sem soltar o anterior vaza uma sessão de GPU
  // por troca — e o offscreen vive enquanto o browser viver.
  if (loaded) {
    const stale = loaded.promise;
    stale.then((p) => p?.dispose?.()).catch(() => {});
  }
  lastProgress = null;

  const promise = pipeline("automatic-speech-recognition", cfg.model, {
    dtype: dtypeFor(cfg.precision),
    // No Chrome sempre há navigator.gpu; no Firefox o WebGPU ainda varia por
    // plataforma — sem ele, cai pro backend WASM do ORT (lento, mas funciona).
    device: typeof navigator !== "undefined" && navigator.gpu ? "webgpu" : "wasm",
    progress_callback: broadcast,
  }).catch((err) => {
    // Um pipeline que falhou (repo inexistente, dtype que o repo não publica) não
    // pode ficar em cache: a próxima tentativa devolveria a mesma Promise rejeitada,
    // e nem corrigir a configuração salvaria a sessão.
    if (loaded?.key === key) loaded = null;
    throw err;
  });
  loaded = { key, promise };
  return promise;
}

// NÃO temos proteção contra alucinação em trechos de silêncio.
//
// Este código já passou `no_speech_threshold`, `logprob_threshold`,
// `compression_ratio_threshold` e `condition_on_previous_text` — e os quatro não
// existem no @huggingface/transformers: são descartados sem warning. `temperature`
// só é lida com `do_sample: true`. Eram teatro, e teatro é pior que nada, porque
// esconde a lacuna. Ver docs/research/transcricao-e-diarizacao.md (§A.3).
//
// O que a lib de fato suporta e agiria aqui: `num_beams` (busca em feixe) e um VAD
// antes do Whisper. Nenhum dos dois está ligado ainda — decisão consciente.
export async function transcribe(audio, { language = "portuguese", local = null } = {}) {
  const pipe = await ensureModel(local);
  return pipe(audio, {
    chunk_length_s: 30,
    stride_length_s: 5,
    return_timestamps: true,
    language,
    task: "transcribe",
  });
}

// OfflineAudioContext: só queremos decodificar, não tocar. Um AudioContext real
// abriria um device de áudio a 16 kHz à toa — e num fone Bluetooth isso é o
// gatilho do HFP.
export async function blobToMonoFloat32(blob, targetSampleRate = 16000) {
  const arrayBuffer = await blob.arrayBuffer();
  const ctx = new OfflineAudioContext({ numberOfChannels: 1, length: 1, sampleRate: targetSampleRate });
  const buf = await ctx.decodeAudioData(arrayBuffer);
  const length = buf.length;
  const out = new Float32Array(length);
  if (buf.numberOfChannels === 1) {
    out.set(buf.getChannelData(0));
  } else {
    const a = buf.getChannelData(0);
    const b = buf.getChannelData(1);
    for (let i = 0; i < length; i++) out[i] = (a[i] + b[i]) / 2;
  }
  return { audio: out, sampleRate: buf.sampleRate, durationSec: buf.duration };
}
