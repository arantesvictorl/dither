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
    // Fica a decodificação mais completa; o intervalo cobre as duas.
    if (words(seg.text).length > words(dup.text).length) dup.text = seg.text;
    dup.start = Math.min(dup.start, seg.start);
    dup.end = Math.max(dup.end, seg.end);
  }
  return out;
}

export function attachSpeakers(transcript, speakerEvents, sessionStartMs, { durationSec = null } = {}) {
  const intervals = buildIntervals(speakerEvents, sessionStartMs);

  // O Whisper entrega o último trecho com `timestamp: [start, null]` quando não
  // emite o timestamp de fechamento. Sem clampar, esse trecho fica com duração
  // zero e sai sem locutor — justamente o fim da reunião.
  const chunks = transcript.chunks || [];
  const raw = chunks
    .map((c, i) => {
      const [rawStart, rawEnd] = c.timestamp || [0, 0];
      const start = rawStart ?? 0;
      const end = rawEnd ?? chunks[i + 1]?.timestamp?.[0] ?? durationSec ?? start;
      return { start, end: Math.max(start, end), text: (c.text || "").trim() };
    })
    .filter((s) => s.text.length > 0)
    // Nas bordas de janela o Whisper entrega os trechos fora de ordem. Ordenar não
    // é cosmético: o dedup varre a janela de sobreposição para trás e precisa que
    // ela signifique alguma coisa.
    .sort((a, b) => a.start - b.start);

  // Dedup ANTES de atribuir: fundir dois trechos estende o intervalo, e o locutor
  // precisa ser calculado sobre o intervalo final — não sobre o trecho original,
  // mais curto.
  const segments = dedupNearby(raw)
    .sort((a, b) => a.start - b.start) // a fusão pode ter puxado um `start` pra trás
    .map((s) => ({ ...s, speakers: assignSpeakers(s.start, s.end, intervals) }));

  const cleanText = segments.map((s) => s.text).join(" ");
  return { text: cleanText || transcript.text, segments };
}
