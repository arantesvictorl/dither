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

function normalize(s) {
  return (s || "")
    .toLowerCase()
    .replace(/[.,!?;:'"…\-—]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Distância de Levenshtein normalizada (0 = igual, 1 = totalmente diferente).
// Implementação clássica O(n*m); ok pra strings de tamanho de segments.
function similarityRatio(a, b) {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const m = a.length, n = b.length;
  const prev = new Array(n + 1).fill(0);
  const curr = new Array(n + 1).fill(0);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  const dist = prev[n];
  return 1 - dist / Math.max(m, n);
}

// Remove segments duplicados adjacentes (text muito parecido com o anterior).
// Threshold de similaridade ajustável; 0.85 = ~85% igual = considerado duplicata.
function dedupAdjacent(segments, threshold = 0.85) {
  const out = [];
  for (const seg of segments) {
    const last = out[out.length - 1];
    if (last) {
      const sim = similarityRatio(normalize(last.text), normalize(seg.text));
      if (sim >= threshold) {
        // Mantém o intervalo combinado mas descarta o texto repetido
        last.end = Math.max(last.end, seg.end);
        continue;
      }
    }
    out.push(seg);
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
    .filter((s) => s.text.length > 0);

  // Dedup ANTES de atribuir: fundir dois trechos estende o intervalo, e o locutor
  // precisa ser calculado sobre o intervalo final — não sobre o trecho original,
  // mais curto.
  const segments = dedupAdjacent(raw).map((s) => ({
    ...s,
    speakers: assignSpeakers(s.start, s.end, intervals),
  }));

  const cleanText = segments.map((s) => s.text).join(" ");
  return { text: cleanText || transcript.text, segments };
}
