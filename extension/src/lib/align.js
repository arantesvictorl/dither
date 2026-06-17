export function buildIntervals(speakerEvents, sessionStartMs) {
  const opens = new Map();
  const intervals = [];
  const sorted = [...speakerEvents].sort((a, b) => a.ts_ms - b.ts_ms);

  for (const ev of sorted) {
    const ts = (ev.ts_ms - sessionStartMs) / 1000;
    if (ts < 0) continue;
    if (ev.type === "start") {
      if (!opens.has(ev.speaker)) opens.set(ev.speaker, ts);
    } else if (ev.type === "stop") {
      const start = opens.get(ev.speaker);
      if (start != null && ts > start) {
        intervals.push({ start, end: ts, speaker: ev.speaker });
        opens.delete(ev.speaker);
      }
    }
  }
  for (const [speaker, start] of opens) {
    intervals.push({ start, end: Infinity, speaker });
  }
  return intervals;
}

const SECONDARY_SPEAKER_MIN_RATIO = 0.2;

export function assignSpeaker(segStart, segEnd, intervals) {
  const totals = new Map();
  for (const it of intervals) {
    const overlap = Math.max(0, Math.min(segEnd, it.end) - Math.max(segStart, it.start));
    if (overlap > 0) totals.set(it.speaker, (totals.get(it.speaker) || 0) + overlap);
  }
  if (totals.size === 0) return null;
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const main = sorted[0][0];
  const segLen = Math.max(0.001, segEnd - segStart);
  const others = sorted
    .slice(1)
    .filter(([, t]) => t / segLen >= SECONDARY_SPEAKER_MIN_RATIO)
    .map(([name]) => name);
  return others.length > 0 ? [main, ...others].join(" + ") : main;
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

export function attachSpeakers(transcript, speakerEvents, sessionStartMs) {
  const intervals = buildIntervals(speakerEvents, sessionStartMs);
  let segments = (transcript.chunks || []).map((c) => {
    const [start, end] = c.timestamp || [0, 0];
    return {
      start: start ?? 0,
      end: end ?? start ?? 0,
      text: (c.text || "").trim(),
      speaker: assignSpeaker(start ?? 0, end ?? start ?? 0, intervals),
    };
  }).filter((s) => s.text.length > 0);

  segments = dedupAdjacent(segments);

  const cleanText = segments.map((s) => s.text).join(" ");
  return { text: cleanText || transcript.text, segments };
}
