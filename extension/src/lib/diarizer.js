// O adapter da diarização por modelo: baixa os arquivos do Hugging Face, guarda
// no cache do navegador, abre as sessões do ONNX Runtime e entrega pro
// `sortformer.js`, que é quem sabe o que fazer com elas.
//
// Por que não o `pipeline()` do transformers.js, como o Whisper? Porque o
// transformers.js (até a 4.3) não conhece a arquitetura do Nemotron 3 Diarization
// — e o modelo não é só um grafo: o cache de falantes entre blocos é código, não
// ONNX. Então falamos direto com o `onnxruntime-web` — o MESMO pacote que o
// transformers.js já carrega (o esbuild resolve os dois imports pro mesmo módulo),
// então isto não traz um segundo runtime pro bundle.

import * as ort from "onnxruntime-web";
import { runSortformer, toVoiceSegments } from "./sortformer.js";
import { SORTFORMER_FILES, diarizerRuntime } from "./settings.js";

// Mesmo ajuste do whisper.js, e pelo mesmo motivo: o ORT tenta buscar o .wasm no
// CDN e a CSP da extensão bloqueia. Repetido aqui pra não depender da ordem dos imports.
if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
  ort.env.wasm.wasmPaths = chrome.runtime.getURL("dist/ort/");
  ort.env.wasm.numThreads = 1;
} else if (typeof self !== "undefined" && /-extension:$/.test(self.location?.protocol || "")) {
  // Dentro do worker (src/diarize-worker.js) não existe `chrome.runtime` no
  // Firefox: o caminho sai do endereço do próprio script, que mora em dist/.
  ort.env.wasm.wasmPaths = new URL("ort/", self.location.href).href;
  ort.env.wasm.numThreads = 1;
}

// Cache próprio, separado do `transformers-cache`: limpar um não pode levar o outro.
const CACHE_NAME = "meet-whisper-diarization";

const hfUrl = (repo, file) => `https://huggingface.co/${repo}/resolve/main/${file}`;

// Baixa (ou pega do cache) um arquivo do modelo, reportando o progresso em bytes.
async function fetchModelFile(url, onBytes = () => {}) {
  const cache = typeof caches !== "undefined" ? await caches.open(CACHE_NAME).catch(() => null) : null;
  const hit = await cache?.match(url).catch(() => null);
  if (hit) {
    const buf = new Uint8Array(await hit.arrayBuffer());
    onBytes(buf.byteLength, buf.byteLength);
    return buf;
  }

  const res = await fetch(url);
  if (!res.ok) throw new Error(`não consegui baixar ${url} (HTTP ${res.status})`);
  const total = Number(res.headers.get("content-length")) || 0;

  let bytes;
  if (res.body && total) {
    // Tamanho conhecido: escreve direto no buffer final, sem a cópia de juntar pedaços
    // — com o modelo fp32 (~400 MB), a cópia dobraria o pico de memória.
    bytes = new Uint8Array(total);
    let got = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes.set(value, got);
      got += value.byteLength;
      onBytes(got, total);
    }
    if (got !== total) bytes = bytes.subarray(0, got);
  } else {
    bytes = new Uint8Array(await res.arrayBuffer());
    onBytes(bytes.byteLength, bytes.byteLength);
  }

  // Falhar ao guardar (cota cheia, aba anônima) não é motivo pra falhar a diarização:
  // só quer dizer que o próximo uso baixa de novo.
  try {
    await cache?.put(url, new Response(bytes, { headers: { "content-type": "application/octet-stream" } }));
  } catch (err) {
    console.warn("[meet-whisper] não deu pra guardar o modelo de diarização no cache:", err);
  }
  return bytes;
}

const release = (session) => Promise.resolve(session?.release?.()).catch(() => {});

const asFloat32 = (u8) => new Float32Array(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength));

async function loadModel(repo, runtime, onProgress) {
  const F = SORTFORMER_FILES;
  const files = [F.embed, F[runtime.weights], F.melFilters, F.silence];
  const loaded = new Array(files.length).fill(0);
  const sizes = new Array(files.length).fill(0);
  const report = () => {
    const total = sizes.reduce((a, b) => a + b, 0);
    if (total) onProgress({ status: "download", what: "diarizer", progress: (100 * loaded.reduce((a, b) => a + b, 0)) / total });
  };
  const [embedBytes, stepBytes, melBytes, silenceBytes] = await Promise.all(
    files.map((f, i) =>
      fetchModelFile(hfUrl(repo, f), (got, total) => {
        loaded[i] = got;
        sizes[i] = total;
        report();
      })
    )
  );

  onProgress({ status: "diarize", what: "diarizer", progress: 0 });
  const providers = runtime.device === "webgpu" ? ["webgpu", "wasm"] : ["wasm"];
  // O `embed` é minúsculo (2 MB, uma projeção): fica no WASM, sem ida e volta pra GPU.
  const embed = await ort.InferenceSession.create(embedBytes, { executionProviders: ["wasm"] });
  let step;
  try {
    step = await ort.InferenceSession.create(stepBytes, { executionProviders: providers });
  } catch (err) {
    await release(embed);
    throw err;
  }
  return { ort, embed, step, melFilters: asFloat32(melBytes), silence: asFloat32(silenceBytes) };
}

/**
 * Diariza o áudio inteiro (Float32Array 16 kHz mono).
 *
 * `local` é `settings.diarization.local`: `{ model, precision }` — `model` é um
 * repo do Hugging Face com o layout de `SORTFORMER_FILES`. Devolve
 * `{ segments: [{ start, end, voice }], voices, model, device, file }` — `voice` é
 * o índice por ordem de chegada (0 = a primeira voz que falou).
 *
 * As sessões são soltas no fim: o Whisper já ocupa a GPU, e segurar mais 400 MB
 * de VRAM entre uma reunião e outra não compensa os poucos segundos de recarregar
 * do cache.
 */
export async function diarize(audio, local, { onProgress = () => {} } = {}) {
  const repo = local.model;
  const hasGpu = typeof navigator !== "undefined" && Boolean(navigator.gpu);
  const runtime = diarizerRuntime(local.precision, hasGpu);
  const file = SORTFORMER_FILES[runtime.weights];
  console.log(`[meet-whisper] diarizing with ${repo}/${file} on ${runtime.device}`);

  let model = null;
  try {
    model = await loadModel(repo, runtime, onProgress);
    const t0 = Date.now();
    const { probs, numFrames } = await runSortformer(audio, model, {
      onProgress: (p) => onProgress({ status: "diarize", what: "diarizer", progress: 100 * p }),
    });
    const segments = toVoiceSegments(probs, numFrames);
    const voices = new Set(segments.map((s) => s.voice)).size;
    const sec = audio.length / 16000;
    console.log(`[meet-whisper] diarization: ${voices} vozes, ${segments.length} intervalos, ${(sec / ((Date.now() - t0) / 1000)).toFixed(1)}× tempo real`);
    return { segments, voices, model: repo, device: runtime.device, file };
  } finally {
    await release(model?.embed);
    await release(model?.step);
    // Devolve o popup ao estado de repouso: sem isto, ele ficaria mostrando
    // "separando vozes 100%" até a próxima transcrição.
    onProgress({ status: "ready" });
  }
}
