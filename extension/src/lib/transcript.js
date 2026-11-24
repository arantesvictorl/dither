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

// Um silêncio maior que isto separa dois turnos de fala. Compartilhado entre a
// herança de voz (aqui) e o agrupamento visual (viewer), para que a mesma unidade
// de "fala contínua" valha nos dois.
export const TURN_GAP_SEC = 3;

// A voz de cada trecho, preenchendo os órfãos DENTRO de um turno com a voz que o
// Meet chegou a detectar ali. O indicador de fala do Meet é intermitente — pisca
// a cada pausa —, então uma fala contínua costuma ter voz atribuída só em alguns
// pedaços; herdar da âncora real mais próxima do mesmo turno recompõe o resto.
//
// O que NÃO se faz: herdar através do silêncio entre turnos. Se um turno inteiro
// não teve nenhuma detecção (a pessoa falou e o indicador dela nunca acendeu), não
// há de quem herdar — e chutar a voz do turno vizinho atribui a fala à pessoa
// errada, o que é pior do que admitir que não se sabe. Esses trechos ficam vazios,
// e quem lê vê "voz não identificada" em vez de um nome inventado.
export function resolveSpeakers(segments) {
  const segs = segments || [];
  const own = segs.map(segmentSpeakers);
  const out = own.map((s) => s.slice());

  // Preenche os órfãos de um turno [from, to) com a âncora mais próxima no tempo.
  // Turno sem âncora nenhuma: não mexe (fica vazio).
  const fill = (from, to) => {
    const anchors = [];
    for (let i = from; i < to; i++) if (own[i].length) anchors.push(i);
    if (!anchors.length) return;
    const at = (i) => segs[i].start || 0;
    for (let i = from; i < to; i++) {
      if (own[i].length) continue;
      let best = anchors[0];
      for (const a of anchors) {
        if (Math.abs(at(a) - at(i)) < Math.abs(at(best) - at(i))) best = a;
      }
      out[i] = own[best].slice();
    }
  };

  let start = 0;
  for (let i = 1; i < segs.length; i++) {
    const gap = (segs[i].start || 0) - (segs[i - 1].end ?? segs[i - 1].start ?? 0);
    if (gap > TURN_GAP_SEC) {
      fill(start, i);
      start = i;
    }
  }
  fill(start, segs.length);
  return out;
}

export function formatTranscript(session) {
  const t = session.transcript;
  const segments = t.segments || [];
  const header =
    `Reunião: ${session.meetName || session.meetUrl || "sem nome"}\n` +
    `Início: ${new Date(session.startedAt).toLocaleString("pt-BR")}\n` +
    `Duração: ${Math.round((session.audioDurationSec || 0) / 60)} min\n\n`;
  const speakers = resolveSpeakers(segments);
  const lines = segments.map((s, i) => {
    const speaker = speakers[i].join(" + ") || "Não identificado";
    return `[${fmtClock(s.start)} a ${fmtClock(s.end)}] ${speaker}: ${s.text}`;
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
