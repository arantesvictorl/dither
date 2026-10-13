import test from "node:test";
import assert from "node:assert/strict";
import { SORTFORMER as C, makeMelExtractor, SpeakerCache, runSortformer, toVoiceSegments } from "../src/lib/sortformer.js";

const nBins = C.nFft / 2 + 1;

// Banco de filtros de brinquedo (cada banda soma uma faixa de bins): o teste é do
// STFT, não dos filtros — esses vêm prontos do repo do modelo.
function toyFilters() {
  const f = new Float32Array(C.nMels * nBins);
  for (let m = 0; m < C.nMels; m++) for (let k = 2 * m; k < Math.min(nBins, 2 * m + 3); k++) f[m * nBins + k] = 1;
  return f;
}

// Referência ingênua, direto da definição: pré-ênfase, zero-padding centrado,
// Hann simétrica de 400 dentro de 512, DFT O(n²), potência, filtro, log.
function naiveMel(audio, filters, frame) {
  const x = (j) => (j < 0 || j >= audio.length ? 0 : j === 0 ? audio[0] : Math.fround(audio[j] - C.preemphasis * audio[j - 1]));
  const off = (C.nFft - C.winLength) / 2;
  const w = (i) => (i < off || i >= off + C.winLength ? 0 : 0.5 - 0.5 * Math.cos((2 * Math.PI * (i - off)) / (C.winLength - 1)));
  const s = frame * C.hop - C.nFft / 2;
  const pow = [];
  for (let k = 0; k < nBins; k++) {
    let re = 0, im = 0;
    for (let i = 0; i < C.nFft; i++) {
      const v = x(s + i) * w(i);
      re += v * Math.cos((2 * Math.PI * k * i) / C.nFft);
      im -= v * Math.sin((2 * Math.PI * k * i) / C.nFft);
    }
    pow.push(re * re + im * im);
  }
  const out = [];
  for (let m = 0; m < C.nMels; m++) {
    let acc = 0;
    for (let k = 0; k < nBins; k++) acc += filters[m * nBins + k] * pow[k];
    out.push(Math.log(acc + 2 ** -24));
  }
  return out;
}

test("makeMelExtractor bate com a definição do STFT, inclusive nas bordas", () => {
  const audio = new Float32Array(16000 * 0.2);
  for (let i = 0; i < audio.length; i++) audio[i] = Math.sin(i * 0.05) * 0.3 + Math.sin(i * 0.31) * 0.1;
  const filters = toyFilters();
  const mel = makeMelExtractor(filters);
  const nFrames = Math.floor(audio.length / C.hop);
  // Primeiro quadro (padding à esquerda), um do meio e o último (padding à direita).
  for (const f of [0, 7, nFrames - 1]) {
    const got = mel(audio, f, f + 1);
    const want = naiveMel(audio, filters, f);
    for (let m = 0; m < C.nMels; m++) assert.ok(Math.abs(got[m] - want[m]) < 1e-3, `quadro ${f}, banda ${m}: ${got[m]} ≠ ${want[m]}`);
  }
});

test("makeMelExtractor por faixa dá o mesmo que de uma vez só", () => {
  const audio = new Float32Array(16000 * 0.1).map((_, i) => Math.sin(i / 7));
  const mel = makeMelExtractor(toyFilters());
  const all = mel(audio, 0, 10);
  const part = mel(audio, 4, 6);
  assert.deepEqual([...part], [...all.slice(4 * C.nMels, 6 * C.nMels)]);
});

// === Pós-processamento ===

function probsFrom(perVoice, numFrames) {
  const p = new Float32Array(numFrames * C.maxSpeakers);
  for (const [voice, from, to] of perVoice) for (let t = from; t < to; t++) p[t * C.maxSpeakers + voice] = 0.9;
  return p;
}

test("toVoiceSegments converte quadros de 10 ms em intervalos por voz", () => {
  const probs = probsFrom([[0, 0, 100], [1, 150, 300]], 400);
  assert.deepEqual(toVoiceSegments(probs, 400), [
    { start: 0, end: 1, voice: 0 },
    { start: 1.5, end: 3, voice: 1 },
  ]);
});

// Um respiro de 100 ms no meio da frase não pode virar duas falas.
test("toVoiceSegments fecha buracos curtos e descarta estalos", () => {
  const probs = probsFrom([[0, 0, 100], [0, 110, 200], [1, 300, 305]], 400);
  assert.deepEqual(toVoiceSegments(probs, 400), [{ start: 0, end: 2, voice: 0 }]);
});

test("toVoiceSegments mantém separadas falas com pausa de verdade", () => {
  const probs = probsFrom([[0, 0, 100], [0, 200, 300]], 400);
  assert.equal(toVoiceSegments(probs, 400).length, 2);
});

test("toVoiceSegments aceita fala sobreposta", () => {
  const probs = probsFrom([[0, 0, 200], [1, 100, 300]], 300);
  assert.deepEqual(
    toVoiceSegments(probs, 300).map((s) => s.voice),
    [0, 1]
  );
});

// === Cache de falantes ===

const emb = (v) => new Float32Array(C.hidden).fill(v);

// Uma voz que falou no começo e se calou não pode sumir do cache só porque
// a outra falou mais depois — é o cache que mantém a "voz 0" sendo a voz 0.
test("SpeakerCache comprime até o limite sem perder nenhuma voz", () => {
  const cache = new SpeakerCache(emb(-1));
  const N = 400;
  const embeds = Array.from({ length: N }, (_, t) => emb(t));
  const probs = Array.from({ length: N }, (_, t) => {
    const p = new Float32Array(C.maxSpeakers);
    p[t < 60 ? 0 : 1] = 0.95;
    return p;
  });
  const [outE, outP] = cache.compress(embeds, probs);
  assert.equal(outE.length, C.cacheLen);
  assert.equal(outP.length, C.cacheLen);
  const count = (s) => outP.filter((p) => p[s] > 0.5).length;
  assert.ok(count(0) >= cache.minPositive, `voz 0 ficou com ${count(0)} quadros`);
  assert.ok(count(1) >= cache.minPositive, `voz 1 ficou com ${count(1)} quadros`);
  // Os quadros escolhidos saem na ordem do tempo.
  const times = outE.map((e) => e[0]).filter((v) => v >= 0);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

// === Inferência com sessões falsas ===

function fakeModel({ voiceOf = () => 0 } = {}) {
  const Tensor = class {
    constructor(type, data, dims) { Object.assign(this, { type, data, dims }); }
  };
  const stepInputs = [];
  const embed = {
    async run({ features }) {
      const F = features.dims[1];
      const T = Math.ceil(F / C.subsampling);
      return { embeds: { data: new Float32Array(T * C.hidden), dims: [1, T, C.hidden] } };
    },
  };
  const step = {
    async run({ embeds }) {
      const T = embeds.dims[1];
      stepInputs.push(T);
      const logits = new Float32Array(T * C.subsampling * C.maxSpeakers).fill(-10);
      for (let f = 0; f < T * C.subsampling; f++) logits[f * C.maxSpeakers + voiceOf(f)] = 10;
      return { logits: { data: logits } };
    },
  };
  return { model: { ort: { Tensor }, embed, step, melFilters: toyFilters(), silence: emb(0) }, stepInputs };
}

test("runSortformer devolve uma linha de 8 vozes a cada 10 ms do áudio", async () => {
  const { model } = fakeModel();
  const audio = new Float32Array(16000 * 5);
  const progress = [];
  const { probs, numFrames } = await runSortformer(audio, model, { onProgress: (p) => progress.push(p) });
  assert.equal(numFrames, 500);
  assert.equal(probs.length, 500 * C.maxSpeakers);
  assert.ok(probs[0] > 0.99 && probs[1] < 0.01);
  assert.equal(progress.at(-1), 1);
});

// Áudio longo: o encoder nunca pode ver mais que cache + fifo + bloco + contexto,
// senão uma reunião de 2 h estoura a memória da GPU.
test("runSortformer limita a entrada do encoder em reuniões longas", async () => {
  const { model, stepInputs } = fakeModel({ voiceOf: (f) => (f % 1000 < 500 ? 0 : 1) });
  const audio = new Float32Array(16000 * 200); // 2500 quadros do encoder → 8 blocos
  const { numFrames } = await runSortformer(audio, model);
  assert.equal(numFrames, 20000);
  assert.ok(stepInputs.length >= 8);
  const cap = C.cacheLen + C.fifoLen + C.chunkLen + C.rightContext;
  for (const T of stepInputs) assert.ok(T <= cap, `entrada de ${T} quadros (limite ${cap})`);
});
