import { pipeline, env } from "@huggingface/transformers";

env.allowLocalModels = false;
env.useBrowserCache = true;
// Critical pra MV3: força ORT a carregar wasm/jsep do bundle local da extensão,
// senão ele tenta fetchar do jsdelivr CDN e a CSP bloqueia.
if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
  const ortBase = chrome.runtime.getURL("dist/ort/");
  env.backends.onnx.wasm.wasmPaths = ortBase;
  env.backends.onnx.wasm.numThreads = 1;
}

const MODEL_ID = "onnx-community/whisper-large-v3-turbo";

let pipelinePromise = null;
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

export async function ensureModel() {
  if (pipelinePromise) return pipelinePromise;
  pipelinePromise = pipeline("automatic-speech-recognition", MODEL_ID, {
    dtype: {
      encoder_model: "fp16",
      decoder_model_merged: "q4",
    },
    device: "webgpu",
    progress_callback: broadcast,
  });
  return pipelinePromise;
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
export async function transcribe(audio, { language = "portuguese" } = {}) {
  const pipe = await ensureModel();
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
