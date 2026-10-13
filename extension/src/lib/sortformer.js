// O Nemotron 3 Diarization (NVIDIA, set/2026) em JS puro: quem fala quando, a
// partir do ÁUDIO — sem depender do DOM do Meet.
//
// É um Streaming Sortformer: um encoder Transformer que olha 80 ms por quadro e
// devolve, a cada 10 ms, a probabilidade de cada uma de até 8 vozes estar falando.
// As vozes saem numeradas por ordem de chegada (a primeira que fala é a 0), e é
// isso que dispensa clustering: não há embedding de locutor para agrupar depois.
//
// Os grafos ONNX (NealCaren/Nemotron-3-Diarization-ONNX) cobrem só a rede neural.
// O resto mora aqui, seguindo `Nemotron3DiarizationForAudioFrameClassification` e
// `NemotronAsrStreamingFeatureExtractor` do `transformers` (Python):
//
//   1. log-mel de 128 bandas (pré-ênfase 0.97, STFT 512/400/160, sem normalizar)
//   2. `embed.onnx`: empilha 8 quadros de mel → 1 embedding de 512 (80 ms)
//   3. inferência em blocos de 340 embeddings (+40 de contexto à direita), cada
//      bloco precedido do **cache de falantes** e de uma fila FIFO
//   4. o cache guarda os quadros mais "representativos" de cada voz já vista — é
//      ele que faz a voz 2 do minuto 50 continuar sendo a voz 2 do minuto 3
//
// Os valores são os do modo offline do modelo (latência de 30,4 s): aqui o áudio
// inteiro já existe quando a diarização roda, então não há por que pagar a perda
// de qualidade dos modos de baixa latência.
//
// Nada aqui fala com rede nem com DOM: o `ort` e as sessões são injetados. É o
// que deixa testar com sessões falsas em `node --test`.
//
// Referência de implementação JS do mesmo pipeline, validada quadro a quadro
// contra o `transformers`: github.com/nealcaren/local-interview-transcriber (diar.js).

export const SORTFORMER = Object.freeze({
  sampleRate: 16000,
  nFft: 512,
  winLength: 400,
  hop: 160, // 10 ms
  nMels: 128,
  preemphasis: 0.97,
  subsampling: 8, // 8 quadros de mel = 1 quadro do encoder (80 ms)
  hidden: 512,
  maxSpeakers: 8,
  // Modo offline (config.json do modelo: chunk_length, chunk_right_context, …).
  chunkLen: 340,
  rightContext: 40,
  fifoLen: 40,
  updatePeriod: 300,
  // Cache de falantes (streaming_config).
  cacheLen: 264,
  silenceFramesPerSpeaker: 1,
  predScoreThreshold: 0.25,
  latestFramesBoost: 0.05,
  minPositiveScoresRate: 0.5,
  strongBoostRate: 0.75,
  weakBoostRate: 1.5,
});

const C = SORTFORMER;
const LOG_HALF = Math.log(0.5);
const sigmoid = (x) => 1 / (1 + Math.exp(-x));

// === Front-end: log-mel ===

function makeFFT(n) {
  const levels = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  // Radix-2 in-place.
  return (re, im) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j, b = a + half;
          const tr = re[b] * cos[k] + im[b] * sin[k];
          const ti = -re[b] * sin[k] + im[b] * cos[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  };
}

/**
 * Extrator de log-mel por faixa de quadros, direto do áudio: a pré-ênfase e o
 * zero-padding do STFT centrado são aplicados na hora, então uma reunião de 2 h
 * não precisa de um array de features do arquivo inteiro na memória.
 *
 * `melFilters`: Float32Array [nMels × (nFft/2+1)] — o `mel_filters.bin` do repo.
 * Devolve `(audio, f0, f1) => Float32Array [(f1 - f0) × nMels]`.
 */
export function makeMelExtractor(melFilters) {
  const nBins = C.nFft / 2 + 1;
  const pad = C.nFft / 2;
  // Hann simétrica de 400 centrada em 512, como o torch.stft faz com win_length < n_fft.
  const window = new Float64Array(C.nFft);
  const off = (C.nFft - C.winLength) / 2;
  for (let i = 0; i < C.winLength; i++) {
    window[off + i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (C.winLength - 1));
  }
  const fft = makeFFT(C.nFft);
  const re = new Float64Array(C.nFft);
  const im = new Float64Array(C.nFft);
  const pow = new Float64Array(nBins);
  const guard = 2 ** -24;

  // O banco de filtros é esparso: cada banda só toca uma faixa contígua de bins.
  const lo = new Int32Array(C.nMels);
  const hi = new Int32Array(C.nMels);
  for (let m = 0; m < C.nMels; m++) {
    lo[m] = nBins;
    hi[m] = 0;
    for (let k = 0; k < nBins; k++) {
      if (melFilters[m * nBins + k] !== 0) {
        lo[m] = Math.min(lo[m], k);
        hi[m] = k + 1;
      }
    }
  }

  return (audio, f0, f1) => {
    const L = audio.length;
    // Amostra pré-enfatizada j (arredondada pra float32, como a referência guarda), 0 fora do áudio.
    const x = (j) => (j < 0 || j >= L ? 0 : j === 0 ? audio[0] : Math.fround(audio[j] - C.preemphasis * audio[j - 1]));
    const out = new Float32Array((f1 - f0) * C.nMels);
    for (let f = f0; f < f1; f++) {
      const s = f * C.hop - pad;
      for (let i = 0; i < C.nFft; i++) {
        re[i] = x(s + i) * window[i];
        im[i] = 0;
      }
      fft(re, im);
      for (let k = 0; k < nBins; k++) pow[k] = re[k] * re[k] + im[k] * im[k];
      const o = (f - f0) * C.nMels;
      for (let m = 0; m < C.nMels; m++) {
        let acc = 0;
        const row = m * nBins;
        for (let k = lo[m]; k < hi[m]; k++) acc += melFilters[row + k] * pow[k];
        out[o + m] = Math.log(acc + guard);
      }
    }
    return out;
  };
}

// === Cache de falantes (Arrival-Order Speaker Cache) ===
//
// O encoder vê, a cada passo, [cache | fifo | bloco | contexto]. O cache é uma
// amostra comprimida do passado: os quadros em que cada voz aparece com mais
// confiança, até `cacheLen` no total. Quando estoura, comprime: pontua cada
// quadro por voz e fica com os melhores, garantindo um mínimo por voz e um
// quadro de silêncio aprendido por voz.
export class SpeakerCache {
  constructor(silence) {
    this.silence = silence; // Float32Array(hidden)
    this.embeds = [];
    this.probs = [];
    this.fifo = [];
    this.isCompressed = false;
    const perSpeaker = Math.floor(C.cacheLen / C.maxSpeakers) - C.silenceFramesPerSpeaker;
    this.minPositive = Math.floor(perSpeaker * C.minPositiveScoresRate);
    this.nStrong = Math.floor(perSpeaker * C.strongBoostRate);
    this.nWeak = Math.floor(perSpeaker * C.weakBoostRate);
  }

  context() {
    return this.embeds.concat(this.fifo);
  }

  // `input`: os quadros que entraram no encoder ([cache, fifo, bloco, contexto]);
  // `probs`: probabilidade média por quadro de entrada (na taxa do encoder).
  update(input, probs, nChunk) {
    const nCache = this.embeds.length;
    const chunkStart = nCache + this.fifo.length;
    let fifo = this.fifo.concat(input.slice(chunkStart, chunkStart + nChunk));
    const Lf = fifo.length;
    const popped = Lf > C.fifoLen ? Math.min(Math.max(C.updatePeriod, Lf - C.fifoLen), Lf) : 0;
    if (popped) {
      const fifoProbs = probs.slice(nCache, nCache + Lf);
      const stored = this.isCompressed ? this.probs : probs.slice(0, nCache);
      let cacheE = this.embeds.concat(fifo.slice(0, popped));
      let cacheP = stored.concat(fifoProbs.slice(0, popped));
      fifo = fifo.slice(popped);
      if (cacheE.length > C.cacheLen) {
        [cacheE, cacheP] = this.compress(cacheE, cacheP);
        this.isCompressed = true;
      }
      this.embeds = cacheE;
      this.probs = cacheP;
    }
    this.fifo = fifo;
  }

  // Pontuação de um quadro para uma voz: log-verossimilhança de "só essa voz fala
  // aqui" — alta quando ela está clara e as outras caladas.
  scores(probs) {
    const S = C.maxSpeakers;
    const th = C.predScoreThreshold;
    const out = probs.map(() => new Float64Array(S));
    const positives = new Int32Array(S);
    const lc = new Float64Array(S);
    for (let t = 0; t < probs.length; t++) {
      const p = probs[t];
      let sumLc = 0;
      for (let s = 0; s < S; s++) {
        lc[s] = Math.log(Math.max(1 - p[s], th));
        sumLc += lc[s];
      }
      for (let s = 0; s < S; s++) {
        let v = Math.log(Math.max(p[s], th)) - lc[s] + sumLc - LOG_HALF;
        if (!(p[s] > 0.5)) v = -Infinity;
        out[t][s] = v;
        if (v > 0) positives[s]++;
      }
    }
    // Voz com quadros "bons" suficientes não precisa dos ambíguos (sobreposição).
    for (let t = 0; t < probs.length; t++) {
      for (let s = 0; s < S; s++) {
        if (!(out[t][s] > 0) && probs[t][s] > 0.5 && positives[s] >= this.minPositive) out[t][s] = -Infinity;
      }
    }
    return out;
  }

  boost(scores, k, amount) {
    const N = scores.length;
    const idx = Array.from({ length: N }, (_, t) => t);
    for (let s = 0; s < C.maxSpeakers; s++) {
      idx.sort((a, b) => scores[b][s] - scores[a][s] || a - b);
      for (let i = 0; i < Math.min(k, N); i++) scores[idx[i]][s] += amount;
    }
  }

  compress(embeds, probs) {
    const S = C.maxSpeakers;
    const N = probs.length;
    const scores = this.scores(probs);
    // Os quadros recém-chegados ganham um empurrão: o cache tende a se renovar.
    for (let t = C.cacheLen; t < N; t++) for (let s = 0; s < S; s++) scores[t][s] += C.latestFramesBoost;
    // Garantia por voz: os melhores de cada uma sobem muito (strong) ou um pouco (weak).
    this.boost(scores, this.nStrong, -2 * LOG_HALF);
    this.boost(scores, this.nWeak, -LOG_HALF);

    // Top-k global sobre (voz, quadro), com uma linha de silêncio por voz (+inf).
    const nScored = N + C.silenceFramesPerSpeaker;
    const flat = [];
    for (let s = 0; s < S; s++) {
      for (let t = 0; t < nScored; t++) flat.push({ i: s * nScored + t, v: t < N ? scores[t][s] : Infinity });
    }
    flat.sort((a, b) => b.v - a.v || a.i - b.i);
    const sentinel = nScored * S;
    const picked = flat
      .slice(0, C.cacheLen)
      .map((e) => (e.v === -Infinity ? sentinel : e.i))
      .sort((a, b) => a - b);

    const zero = new Float32Array(S);
    const outE = [];
    const outP = [];
    for (const i of picked) {
      const f = i === sentinel ? N : Math.min(i % nScored, N);
      outE.push(f === N ? this.silence : embeds[f]);
      outP.push(f === N ? zero : probs[f]);
    }
    return [outE, outP];
  }
}

// === Inferência ===

/**
 * Roda o modelo sobre o áudio inteiro (16 kHz mono).
 *
 * `model`: `{ ort, embed, step, melFilters, silence }` — o módulo do ONNX Runtime,
 * as duas sessões e os dois binários auxiliares do repo.
 *
 * Devolve `{ probs, numFrames }`: `probs` é Float32Array [numFrames × 8], uma
 * linha a cada 10 ms, com a probabilidade de cada voz estar falando.
 */
export async function runSortformer(audio, model, { onProgress = () => {} } = {}) {
  const { ort, embed, step, melFilters, silence } = model;
  const mel = makeMelExtractor(melFilters);
  const numFrames = Math.floor(audio.length / C.hop);
  const nEmb = Math.ceil(numFrames / C.subsampling);
  const cache = new SpeakerCache(silence);
  const S = C.maxSpeakers;
  const out = new Float32Array(nEmb * C.subsampling * S);
  let written = 0;

  // Cada embedding depende só dos seus 8 quadros de mel: calcular por bloco dá
  // exatamente o mesmo que o arquivo inteiro, sem segurar as features de tudo.
  async function embedRange(e0, e1) {
    const f0 = e0 * C.subsampling;
    const f1 = Math.min(e1 * C.subsampling, numFrames);
    const feats = mel(audio, f0, f1);
    const r = await embed.run({ features: new ort.Tensor("float32", feats, [1, f1 - f0, C.nMels]) });
    const data = r.embeds.data;
    const rows = [];
    for (let i = 0; i < r.embeds.dims[1]; i++) rows.push(data.slice(i * C.hidden, (i + 1) * C.hidden));
    return rows;
  }

  for (let start = 0; start < nEmb; start += C.chunkLen) {
    const end = Math.min(start + C.chunkLen, nEmb);
    const nChunk = end - start;
    const chunk = await embedRange(start, Math.min(end + C.rightContext, nEmb));
    const context = cache.context();
    const input = context.concat(chunk);
    const T = input.length;

    const buf = new Float32Array(T * C.hidden);
    input.forEach((e, i) => buf.set(e, i * C.hidden));
    const r = await step.run({ embeds: new ort.Tensor("float32", buf, [1, T, C.hidden]) });
    const logits = r.logits.data; // [T × 8 quadros de 10 ms, 8 vozes]

    // Probabilidade média na taxa do encoder: é o que o cache usa para pontuar.
    const pooled = [];
    for (let t = 0; t < T; t++) {
      const p = new Float32Array(S);
      for (let k = 0; k < C.subsampling; k++) {
        for (let s = 0; s < S; s++) p[s] += sigmoid(logits[(t * C.subsampling + k) * S + s]);
      }
      for (let s = 0; s < S; s++) p[s] /= C.subsampling;
      pooled.push(p);
    }
    cache.update(input, pooled, nChunk);

    // Só o bloco vira saída: o contexto (passado e futuro) é para o modelo ver.
    const a = context.length * C.subsampling * S;
    const b = (context.length + nChunk) * C.subsampling * S;
    for (let i = a; i < b; i++) out[written++] = sigmoid(logits[i]);
    onProgress(end / nEmb);
  }

  return { probs: out.subarray(0, numFrames * S), numFrames };
}

// === Pós-processamento ===

/**
 * Probabilidades → intervalos de fala `{ start, end, voice }` em segundos.
 *
 * A saída crua pisca: a cada respiro, a probabilidade cai abaixo do limiar por
 * 30-100 ms. Sem fechar esses buracos, uma frase vira dez intervalos — e o
 * alinhamento com a transcrição não muda, mas a contagem de "quem falou quanto"
 * e o mapeamento voz→nome ficam ruidosos. Fecha-se buraco curto e descarta-se
 * pedaço curto demais para ser fala.
 */
export function toVoiceSegments(probs, numFrames, { threshold = 0.5, minGapSec = 0.3, minDurSec = 0.2 } = {}) {
  const S = C.maxSpeakers;
  const dt = C.hop / C.sampleRate;
  const out = [];
  for (let s = 0; s < S; s++) {
    const raw = [];
    let on = -1;
    for (let t = 0; t <= numFrames; t++) {
      const active = t < numFrames && probs[t * S + s] > threshold;
      if (active && on < 0) on = t;
      if (!active && on >= 0) {
        raw.push([on * dt, t * dt]);
        on = -1;
      }
    }
    const merged = [];
    for (const [a, b] of raw) {
      const last = merged[merged.length - 1];
      if (last && a - last[1] < minGapSec) last[1] = b;
      else merged.push([a, b]);
    }
    for (const [a, b] of merged) {
      if (b - a >= minDurSec) out.push({ start: round2(a), end: round2(b), voice: s });
    }
  }
  return out.sort((x, y) => x.start - y.start || x.voice - y.voice);
}

const round2 = (x) => Math.round(x * 100) / 100;
