import { resolveSpeakers } from "./transcript.js";

export function buildIntervals(speakerEvents, sessionStartMs) {
  const opens = new Map();
  const intervals = [];
  const sorted = [...speakerEvents].sort((a, b) => a.ts_ms - b.ts_ms);

  for (const ev of sorted) {
    const ts = (ev.ts_ms - sessionStartMs) / 1000;
    if (ev.type === "start") {
      // Fala que já estava em curso quando o áudio começou entra ancorada em 0.
      // Descartá-la (o que este código fazia) fazia sumir a pessoa que estava
      // falando na hora em que a gravação começou — e ela some até parar e
      // recomeçar a falar.
      if (!opens.has(ev.speaker)) opens.set(ev.speaker, Math.max(0, ts));
    } else if (ev.type === "stop") {
      const start = opens.get(ev.speaker);
      if (start == null) continue;
      opens.delete(ev.speaker);
      // Fala que terminou antes do áudio começar não cobre nada: descarta.
      if (ts > start) intervals.push({ start, end: ts, speaker: ev.speaker });
    }
  }
  for (const [speaker, start] of opens) {
    intervals.push({ start, end: Infinity, speaker });
  }
  return intervals;
}

// === Vozes do modelo → nomes ===
//
// O modelo de diarização (lib/sortformer.js) sabe QUANDO cada voz fala, com
// precisão de 10 ms, mas não sabe QUEM ela é: as vozes saem como 0, 1, 2… por
// ordem de chegada. As legendas do Meet sabem quem é, mas erram o quando. Os dois
// se completam: cruzando os intervalos, cada voz fica com o nome da legenda com
// que mais coincide.
//
// O atraso da legenda é sistemático: o texto aparece depois de a pessoa falar
// (~0,5 a 2 s, o tempo do reconhecimento nos servidores do Google). Comparar sem
// compensar põe a fala de quem respondeu rápido na conta de quem perguntou. Em vez
// de chutar um número, testa-se uma grade de atrasos e fica o que mais casa.

export const UNKNOWN_VOICE_PREFIX = "Pessoa ";
const CAPTION_LAGS_SEC = [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5];
// Abaixo disto de coincidência, um nome não é atribuído: uma legenda solta de um
// segundo não basta pra batizar uma voz.
const MIN_NAME_OVERLAP_SEC = 1;
// Uma voz só herda um nome se ao menos esta fração da fala dela estiver coberta
// por aquele nome — senão é um casamento por exclusão, não por evidência.
const MIN_NAME_SHARE = 0.2;
// O modelo às vezes parte uma pessoa em duas vozes (trocou de microfone, foi
// pro corredor). Voz que sobrou sem nome, mas cuja fala é majoritariamente de
// alguém já nomeado, é essa pessoa.
const ADOPT_NAME_SHARE = 0.5;

// Soma das sobreposições entre duas listas de intervalos [start, end] ordenadas por início.
function overlapSec(a, b) {
  let total = 0;
  let j0 = 0;
  for (const x of a) {
    while (j0 < b.length && b[j0][1] <= x[0]) j0++;
    for (let j = j0; j < b.length && b[j][0] < x[1]; j++) {
      total += Math.max(0, Math.min(x[1], b[j][1]) - Math.max(x[0], b[j][0]));
    }
  }
  return total;
}

function groupBy(items, keyOf, toSpan) {
  const out = new Map();
  for (const it of items) {
    const k = keyOf(it);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(toSpan(it));
  }
  for (const spans of out.values()) spans.sort((p, q) => p[0] - q[0]);
  return out;
}

// Casamento guloso 1:1 pelo maior tempo em comum. Devolve Map(voz → nome) e o
// tempo total casado (a nota usada pra escolher o atraso).
function matchVoices(voiceSpans, nameSpans) {
  const voiceTotal = new Map([...voiceSpans].map(([v, spans]) => [v, spans.reduce((t, [a, b]) => t + b - a, 0)]));
  const pairs = [];
  for (const [voice, vs] of voiceSpans) {
    for (const [name, ns] of nameSpans) {
      const sec = overlapSec(vs, ns);
      if (sec > 0) pairs.push({ voice, name, sec, share: sec / (voiceTotal.get(voice) || 1) });
    }
  }
  pairs.sort((p, q) => q.sec - p.sec);

  const names = new Map();
  const taken = new Set();
  let score = 0;
  for (const p of pairs) {
    if (names.has(p.voice) || taken.has(p.name)) continue;
    if (p.sec < MIN_NAME_OVERLAP_SEC || p.share < MIN_NAME_SHARE) continue;
    names.set(p.voice, p.name);
    taken.add(p.name);
    score += p.sec;
  }
  for (const p of pairs) {
    if (names.has(p.voice) || p.share < ADOPT_NAME_SHARE || p.sec < MIN_NAME_OVERLAP_SEC) continue;
    names.set(p.voice, p.name);
    score += p.sec;
  }
  return { names, score };
}

/**
 * Dá nome às vozes do modelo a partir dos intervalos das legendas.
 *
 * `voiceSegments`: `[{ start, end, voice }]` (segundos, relógio do áudio).
 * `nameIntervals`: `[{ start, end, speaker }]` — o que `buildIntervals` devolve.
 *
 * Devolve `{ names: Map(voz → nome), lagSec }`. Toda voz que falou ganha um nome:
 * a da legenda, ou "Pessoa N" (N pela ordem de chegada entre as sem nome) —
 * honesto e estável, nunca um nome inventado.
 */
export function nameVoices(voiceSegments, nameIntervals, { durationSec = null } = {}) {
  const voiceSpans = groupBy(voiceSegments, (s) => s.voice, (s) => [s.start, s.end]);
  const horizon = durationSec ?? Math.max(0, ...voiceSegments.map((s) => s.end));

  let best = { names: new Map(), score: 0, lagSec: 0 };
  if (nameIntervals.length) {
    for (const lag of CAPTION_LAGS_SEC) {
      // A legenda chega atrasada: o intervalo real começou `lag` segundos antes.
      const shifted = groupBy(
        nameIntervals,
        (it) => it.speaker,
        (it) => [Math.max(0, it.start - lag), Math.min(it.end, horizon) - lag]
      );
      const m = matchVoices(voiceSpans, shifted);
      if (m.score > best.score) best = { ...m, lagSec: lag };
    }
  }

  const names = new Map();
  let unknown = 0;
  for (const voice of [...voiceSpans.keys()].sort((a, b) => a - b)) {
    names.set(voice, best.names.get(voice) ?? `${UNKNOWN_VOICE_PREFIX}${++unknown}`);
  }
  return { names, lagSec: best.lagSec };
}

/** As Falas das legendas no relógio do áudio, descontado o atraso da legenda. */
export function shiftIntervals(intervals, lagSec = 0) {
  return intervals.map((it) => ({ ...it, start: Math.max(0, it.start - lagSec), end: it.end - lagSec }));
}

/**
 * Quem fala quando, pronto para `attachSpeakers`: as vozes do modelo nomeadas
 * pelas legendas, ou só as legendas quando não há vozes.
 *
 * `fallbackIntervals` são as legendas (com o atraso compensado), para os trechos
 * em que o modelo não ouviu voz nenhuma.
 */
export function speakerTimeline(speakerEvents, audioStartMs, { voiceSegments = null, durationSec = null } = {}) {
  const fromCaptions = buildIntervals(speakerEvents, audioStartMs);
  if (!voiceSegments?.length) {
    return { intervals: fromCaptions, perWord: false, fallbackIntervals: null, names: null, lagSec: null };
  }
  const { names, lagSec } = nameVoices(voiceSegments, fromCaptions, { durationSec });
  return {
    intervals: turnIntervals(voiceSegments, fromCaptions, { names, lagSec }),
    perWord: true,
    fallbackIntervals: shiftIntervals(fromCaptions, lagSec),
    names,
    lagSec,
  };
}

/** Os intervalos do modelo no formato que `assignSpeakers` consome. */
export function voiceIntervals(voiceSegments, names) {
  return voiceSegments.map((s) => ({ start: s.start, end: s.end, speaker: names.get(s.voice) }));
}

// Fração de um turno que a legenda de uma pessoa precisa cobrir pra dar o nome
// dela a ESSE turno, por cima do nome da voz.
const TURN_NAME_SHARE = 0.5;

/**
 * Como `voiceIntervals`, mas cada TURNO (intervalo contínuo de uma voz) pode ter
 * um nome próprio: o da legenda que cobre ao menos metade dele, com o atraso da
 * legenda compensado. Sem legenda que cubra, fica o nome da voz.
 *
 * Por quê: o modelo junta pessoas diferentes numa voz só quando a reunião tem
 * muita gente (o Nemotron segura bem até ~6). Com um nome por voz, todo turno da
 * segunda pessoa sai com o nome da primeira. Medido contra as transcrições do
 * Gemini (4 reuniões de nov/2026, ~30 mil palavras): na de 11 pessoas, 89,5% →
 * 94,5% de palavras com o nome certo, sem piorar as outras.
 */
export function turnIntervals(voiceSegments, nameIntervals, { names, lagSec = 0 } = {}) {
  const captions = groupBy(nameIntervals, (it) => it.speaker, (it) => [it.start - lagSec, it.end - lagSec]);
  return voiceSegments.map((seg) => {
    let best = null;
    let bestSec = 0;
    for (const [name, spans] of captions) {
      const sec = overlapSec([[seg.start, seg.end]], spans);
      if (sec > bestSec) {
        best = name;
        bestSec = sec;
      }
    }
    const own = bestSec >= TURN_NAME_SHARE * (seg.end - seg.start) ? best : null;
    return { start: seg.start, end: seg.end, speaker: own ?? names.get(seg.voice) };
  });
}

// Palavra que cai num silêncio entre dois turnos (o modelo de diarização não
// marcou voz ali) fica com o turno mais perto, até esta distância.
const NEAREST_TURN_SEC = 2;

// Quem fala no instante `t`: o intervalo que contém `t` (o que começou por
// último, se houver mais de um) ou o mais perto, até NEAREST_TURN_SEC.
function speakerNear(t, intervals) {
  let inside = null;
  let near = null;
  let nearDist = NEAREST_TURN_SEC;
  for (const it of intervals) {
    if (it.start <= t && t <= it.end) {
      if (!inside || it.start > inside.start) inside = it;
    } else {
      const d = t < it.start ? it.start - t : t - it.end;
      if (d <= nearDist) {
        near = it;
        nearDist = d;
      }
    }
  }
  return (inside || near)?.speaker ?? null;
}

/**
 * Parte um trecho com horário por palavra onde quem fala muda: cada palavra fica
 * com quem a diarização diz que estava falando, e palavras seguidas da mesma
 * pessoa formam um trecho. Devolve null quando não há como (sem palavras, ou
 * nenhuma palavra perto de uma voz) — aí vale um nome por trecho.
 */
function splitByWords(seg, intervals) {
  if (!Array.isArray(seg.words) || seg.words.length === 0) return null;
  const who = seg.words.map((w) => speakerNear((w.start + w.end) / 2, intervals));
  if (who.every((x) => x == null)) return null;
  // Palavra sem voz por perto herda da vizinha dentro do mesmo trecho.
  for (let i = 0; i < who.length; i++) if (who[i] == null) who[i] = who[i - 1] ?? null;
  for (let i = who.length - 1; i >= 0; i--) if (who[i] == null) who[i] = who[i + 1];
  const out = [];
  seg.words.forEach((w, i) => {
    const last = out[out.length - 1];
    if (last && last.speakers[0] === who[i]) {
      last.end = w.end;
      last.parts.push(w.text);
    } else {
      out.push({ start: w.start, end: w.end, parts: [w.text], speakers: [who[i]] });
    }
  });
  return out.map(({ parts, ...rest }) => ({ ...rest, text: parts.join(" ").replace(/\s+/g, " ").trim() }));
}

// Acima disto ninguém fala: o Whisper espremeu o horário do trecho (visto em
// reunião real: 39 palavras com início e fim no mesmo segundo).
const MAX_WORDS_PER_SEC = 6;
// Ritmo de fala usado para estimar quanto tempo o trecho espremido ocupou.
const TYPICAL_WORDS_PER_SEC = 3;

/**
 * O intervalo em que as palavras do trecho cabem: o do próprio trecho, ou, se o
 * horário veio espremido, estendido sobre o silêncio seguinte e depois o anterior.
 */
export function speakingSpan(seg, { prevEnd = 0, nextStart = Infinity } = {}) {
  const count = words(seg.text).length;
  if (count <= MAX_WORDS_PER_SEC * Math.max(seg.end - seg.start, 0)) return { start: seg.start, end: seg.end };
  const needed = count / TYPICAL_WORDS_PER_SEC;
  // Avança primeiro: o início é o horário mais confiável do trecho, como no fim
  // que falta, fechado pelo início do seguinte.
  const end = Math.max(seg.end, Math.min(seg.start + needed, nextStart));
  const missing = needed - (end - seg.start);
  const start = missing > 0 ? Math.min(seg.start, Math.max(seg.start - missing, prevEnd)) : seg.start;
  return { start, end };
}

// Dá nome aos trechos que sairiam "Não identificado": sem voz e sem vizinho do
// mesmo turno de quem herdar (`resolveSpeakers`). Para eles valem o horário
// reconstruído e, por último, as legendas. Os demais trechos não mudam.
function nameOrphanSegments(segments, intervals, fallbackIntervals) {
  const resolved = resolveSpeakers(segments);
  return segments.map((seg, i) => {
    if (resolved[i].length) return seg;
    const span = speakingSpan(seg, { prevEnd: segments[i - 1]?.end ?? 0, nextStart: segments[i + 1]?.start ?? Infinity });
    let speakers = assignSpeakers(span.start, span.end, intervals).slice(0, 1);
    if (!speakers.length && fallbackIntervals) speakers = assignSpeakers(span.start, span.end, fallbackIntervals).slice(0, 1);
    return speakers.length ? { ...seg, speakers } : seg;
  });
}

const SECONDARY_SPEAKER_MIN_RATIO = 0.2;

// As vozes que falam no trecho, da que mais fala pra que menos. Vozes
// secundárias só entram se cobrirem uma fatia mínima do trecho — senão um
// "uhum" de fundo roubaria a atribuição.
//
// Devolve a lista, não um rótulo: como escrever "Ana + Bruno" é decisão de
// apresentação e mora em transcript.js.
export function assignSpeakers(segStart, segEnd, intervals) {
  // Um trecho de duração zero não cruza com fala nenhuma e sairia sem locutor.
  // A janela mínima garante que ele ainda pegue quem estava falando naquele ponto.
  const end = Math.max(segEnd, segStart + 0.001);
  const totals = new Map();
  for (const it of intervals) {
    const overlap = Math.max(0, Math.min(end, it.end) - Math.max(segStart, it.start));
    if (overlap > 0) totals.set(it.speaker, (totals.get(it.speaker) || 0) + overlap);
  }
  if (totals.size === 0) return [];
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const segLen = Math.max(0.001, end - segStart);
  const [main] = sorted[0];
  const others = sorted
    .slice(1)
    .filter(([, t]) => t / segLen >= SECONDARY_SPEAKER_MIN_RATIO)
    .map(([name]) => name);
  return [main, ...others];
}

// === Duplicatas de borda de janela ===
//
// De onde elas vêm: o Whisper transcreve em janelas de 30 s com 5 s de
// sobreposição (`stride_length_s`). Esses 5 s são decodificados DUAS vezes, e o
// transformers.js costura as duas decodificações pela maior subsequência comum de
// tokens. Quando elas discordam — "já já *funciona* bastante" numa janela,
// "já já *ganhou* bastante" na outra — a costura não acha a emenda e as duas
// sobrevivem, com timestamps a um ou dois segundos de distância.
//
// Duas consequências pro dedup, e o código antigo errava as duas:
//
//  1. A duplicata NÃO é necessariamente o trecho vizinho: pode vir com o trecho de
//     outra pessoa no meio (e vem — foi assim que apareceu na transcrição real).
//     Por isso comparamos com tudo que estiver dentro da janela de sobreposição.
//  2. Similaridade por caractere pune prefixo: "E assim, para esse cenário…" e
//     "Para esse cenário…" são a mesma frase e davam 0,846 — abaixo do limiar de
//     0,85 por quatro milésimos. Contando PALAVRAS em comum sobre o trecho mais
//     curto, dá 1,0.
//
// Fora da janela de sobreposição, frase repetida é frase repetida de verdade —
// gente repete o que diz, e isso não é para ser apagado.
const STRIDE_SEC = 5;
const DUP_MIN_RATIO = 0.8;

function words(s) {
  return (s || "")
    .toLowerCase()
    .replace(/[.,!?;:'"…\-—]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

// Fração das palavras do trecho mais curto que aparecem, na mesma ordem, no outro.
// 1.0 = o curto está inteiro contido no longo.
export function textOverlap(a, b) {
  const A = words(a), B = words(b);
  if (!A.length || !B.length) return 0;

  const prev = new Array(B.length + 1).fill(0);
  const curr = new Array(B.length + 1).fill(0);
  for (let i = 1; i <= A.length; i++) {
    for (let j = 1; j <= B.length; j++) {
      curr[j] = A[i - 1] === B[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1]);
    }
    for (let j = 0; j <= B.length; j++) prev[j] = curr[j];
  }
  return prev[B.length] / Math.min(A.length, B.length);
}

function dedupNearby(segments, { windowSec = STRIDE_SEC, threshold = DUP_MIN_RATIO } = {}) {
  const out = [];
  for (const seg of segments) {
    let dup = null;
    for (let i = out.length - 1; i >= 0; i--) {
      const prev = out[i];
      if (seg.start - prev.start > windowSec) break; // saiu da janela de sobreposição
      const a = words(prev.text), b = words(seg.text);
      // Trecho de 1-2 palavras casa com qualquer coisa por contenção ("sim" está
      // dentro de "sim, claro"). Aí só duplicata literal vale.
      const isDup =
        Math.min(a.length, b.length) >= 3
          ? textOverlap(prev.text, seg.text) >= threshold
          : a.join(" ") === b.join(" ");
      if (isDup) {
        dup = prev;
        break;
      }
    }
    if (!dup) {
      out.push({ ...seg });
      continue;
    }
    // Fica a decodificação mais completa (com as palavras dela); o intervalo cobre as duas.
    if (words(seg.text).length > words(dup.text).length) {
      dup.text = seg.text;
      if (seg.words) dup.words = seg.words;
      else delete dup.words;
    }
    dup.start = Math.min(dup.start, seg.start);
    dup.end = Math.max(dup.end, seg.end);
  }
  return out;
}

// `intervals`, quando vem, substitui as Falas das legendas: é por onde entram as
// vozes do modelo de diarização (já nomeadas por `turnIntervals`).
//
// Cada trecho sai com UM nome. A versão anterior listava todo mundo que se
// sobrepunha ao trecho ("Ana + Bruno + Carlos"), e o benchmark contra o Gemini
// mostrou que listar é pior do que escolher: 87,5% → 94,7% de palavras com o nome
// certo só por ficar com o principal.
//
// `perWord`: os intervalos vêm de uma diarização (tempo preciso) e os trechos têm
// horário por palavra → o trecho é partido onde quem fala muda (97,5% no mesmo
// benchmark). Com intervalos só das legendas, não: o horário delas é grosseiro
// demais pra decidir palavra a palavra (70–84%).
//
// `fallbackIntervals`: as legendas, para o trecho que sairia "Não identificado"
// (nenhuma voz sobre ele e nenhum vizinho do turno com nome), mesmo com a
// legenda dizendo quem falava.
export function attachSpeakers(
  transcript,
  speakerEvents,
  sessionStartMs,
  { durationSec = null, intervals = null, perWord = false, fallbackIntervals = null } = {},
) {
  intervals ??= buildIntervals(speakerEvents, sessionStartMs);

  // O Whisper entrega o último trecho com `timestamp: [start, null]` quando não
  // emite o timestamp de fechamento. Sem clampar, esse trecho fica com duração
  // zero e sai sem locutor — justamente o fim da reunião.
  const chunks = transcript.chunks || [];
  const raw = chunks
    .map((c, i) => {
      const [rawStart, rawEnd] = c.timestamp || [0, 0];
      const start = rawStart ?? 0;
      const end = rawEnd ?? chunks[i + 1]?.timestamp?.[0] ?? durationSec ?? start;
      const seg = { start, end: Math.max(start, end), text: (c.text || "").trim() };
      if (Array.isArray(c.words) && c.words.length) seg.words = c.words;
      return seg;
    })
    .filter((s) => s.text.length > 0)
    // Nas bordas de janela o Whisper entrega os trechos fora de ordem. Ordenar não
    // é cosmético: o dedup varre a janela de sobreposição para trás e precisa que
    // ela signifique alguma coisa.
    .sort((a, b) => a.start - b.start);

  // Dedup ANTES de atribuir: fundir dois trechos estende o intervalo, e o locutor
  // precisa ser calculado sobre o intervalo final — não sobre o trecho original,
  // mais curto.
  const assigned = dedupNearby(raw)
    .sort((a, b) => a.start - b.start) // a fusão pode ter puxado um `start` pra trás
    .flatMap(({ words: segWords, ...s }) => {
      const parts = perWord ? splitByWords({ ...s, words: segWords }, intervals) : null;
      return parts ?? [{ ...s, speakers: assignSpeakers(s.start, s.end, intervals).slice(0, 1) }];
    });
  const segments = nameOrphanSegments(assigned, intervals, fallbackIntervals);

  const cleanText = segments.map((s) => s.text).join(" ");
  return { text: cleanText || transcript.text, segments };
}
