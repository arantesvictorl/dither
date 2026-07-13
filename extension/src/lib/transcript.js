// Formatação de transcrição e nomes de arquivo, compartilhado entre popup e viewer.

export function fmtClock(totalSec) {
  const m = Math.floor((totalSec || 0) / 60);
  const s = Math.floor((totalSec || 0) % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

// As vozes de um trecho, sempre como lista. Sessões gravadas antes de
// `speakers: string[]` guardaram um rótulo já formatado ("Ana + Bruno") — esta é
// a única função que ainda sabe daquele formato, e é ela que o desfaz.
export function segmentSpeakers(seg) {
  if (Array.isArray(seg?.speakers)) return seg.speakers;
  if (typeof seg?.speaker === "string" && seg.speaker) {
    return seg.speaker.split(/\s*\+\s*/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

// O rótulo é apresentação: vozes sobrepostas viram "Ana + Bruno". Nada além
// deste módulo escreve esse formato.
export function speakerLabel(seg) {
  return segmentSpeakers(seg).join(" + ");
}

export function formatTranscript(session) {
  const t = session.transcript;
  const header =
    `Reunião: ${session.meetName || session.meetUrl || "?"}\n` +
    `Início: ${new Date(session.startedAt).toLocaleString("pt-BR")}\n` +
    `Duração: ${Math.round((session.audioDurationSec || 0) / 60)}m\n\n`;
  const lines = (t.segments || []).map((s) => {
    const speaker = speakerLabel(s) || "?";
    return `[${fmtClock(s.start)}–${fmtClock(s.end)}] ${speaker}: ${s.text}`;
  });
  return header + lines.join("\n");
}

export function filenameFor(session, ext) {
  const d = new Date(session.startedAt);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}h${pad(d.getMinutes())}`;
  const name = sanitizeFilename(session.meetName);
  return name ? `${stamp}_${name}.${ext}` : `${stamp}.${ext}`;
}

function sanitizeFilename(s) {
  if (!s) return "";
  return s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^a-zA-Z0-9 _-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 60);
}
