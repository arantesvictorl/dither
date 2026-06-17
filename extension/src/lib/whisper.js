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

export async function transcribe(audio, { language = "portuguese", onChunk } = {}) {
  const pipe = await ensureModel();
  const result = await pipe(audio, {
    chunk_length_s: 30,
    stride_length_s: 5,
    return_timestamps: true,
    language,
    task: "transcribe",
    no_speech_threshold: 0.6,
    logprob_threshold: -1.0,
    compression_ratio_threshold: 2.0,
    condition_on_previous_text: false,
    temperature: 0,
    callback_function: onChunk,
  });
  return result;
}

export async function blobToMonoFloat32(blob, targetSampleRate = 16000) {
  const arrayBuffer = await blob.arrayBuffer();
  const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: targetSampleRate });
  try {
    const buf = await ctx.decodeAudioData(arrayBuffer);
    const channels = buf.numberOfChannels;
    const length = buf.length;
    const out = new Float32Array(length);
    if (channels === 1) {
      out.set(buf.getChannelData(0));
    } else {
      const a = buf.getChannelData(0);
      const b = buf.getChannelData(1);
      for (let i = 0; i < length; i++) out[i] = (a[i] + b[i]) / 2;
    }
    return { audio: out, sampleRate: buf.sampleRate, durationSec: buf.duration };
  } finally {
    try { await ctx.close(); } catch {}
  }
}
