// O registro do alinhamento: as entradas de "quem falou" de uma reunião. A
// extensão dá nome aos trechos a partir dele (`alignRecord`), e
// `scripts/replay-alignment.mjs` faz o mesmo fora do navegador, para medir uma
// mudança em `align.js` numa reunião real.

import { attachSpeakers, speakerTimeline } from "./align.js";

export const ALIGNMENT_FORMAT = "dither-alignment";
export const ALIGNMENT_VERSION = 1;

/** O registro de uma transcrição: legendas, vozes do modelo e trechos crus do motor. */
export function buildAlignmentRecord({
  session, raw, speakerEvents, audioStartMs, durationSec, voiceSegments = null, diarization = null, model = null,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
}) {
  return {
    format: ALIGNMENT_FORMAT,
    version: ALIGNMENT_VERSION,
    meeting: {
      name: session?.meetName ?? null,
      url: session?.meetUrl ?? null,
      startedAt: session?.startedAt ?? null,
      timeZone,
      audioStartMs,
      durationSec,
    },
    transcription: {
      engine: session?.engine ?? null,
      model: session?.engineModel ?? null,
      provider: session?.engineProvider ?? null,
    },
    diarization: { method: diarization, model },
    speakerEvents: speakerEvents.map(({ ts_ms, speaker, type }) => ({ ts_ms, speaker, type })),
    voiceSegments,
    transcript: { text: raw?.text ?? "", chunks: raw?.chunks ?? [] },
  };
}

/**
 * Quem falou em cada trecho, a partir do registro. É o cálculo da extensão;
 * devolve também o `speakerTimeline`, com os nomes dados às vozes.
 */
export function alignRecord(record) {
  const { meeting, speakerEvents, voiceSegments, transcript } = record;
  const timeline = speakerTimeline(speakerEvents, meeting.audioStartMs, { voiceSegments, durationSec: meeting.durationSec });
  const aligned = attachSpeakers(transcript, speakerEvents, meeting.audioStartMs, {
    durationSec: meeting.durationSec,
    intervals: timeline.intervals,
    perWord: timeline.perWord,
    fallbackIntervals: timeline.fallbackIntervals,
  });
  return { transcript: aligned, timeline };
}

/** Confere que o objeto lido é um registro que este código sabe refazer. */
export function assertAlignmentRecord(record) {
  if (record?.format !== ALIGNMENT_FORMAT) throw new Error("não é um registro de alinhamento do Dither");
  if (record.version !== ALIGNMENT_VERSION) {
    throw new Error(`versão ${record.version} do registro; este código lê a ${ALIGNMENT_VERSION}`);
  }
  return record;
}
