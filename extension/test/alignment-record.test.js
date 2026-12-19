import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { alignRecord, assertAlignmentRecord, buildAlignmentRecord } from "../src/lib/alignment-record.js";
import { formatTranscript } from "../src/lib/transcript.js";

const T0 = 1_000_000;
const REPLAY_SCRIPT = fileURLToPath(new URL("../scripts/replay-alignment.mjs", import.meta.url));
const SESSION = { meetName: "Planejamento", startedAt: T0 - 2000, engine: "local", engineModel: "whisper" };
// O terceiro trecho cai num buraco do modelo, longe dos outros: só a legenda sabe quem falou.
const RAW = {
  text: "oi pessoal tudo bem minha pergunta é outra",
  chunks: [
    { timestamp: [0, 2], text: "oi pessoal" },
    { timestamp: [3, 5], text: "tudo bem" },
    { timestamp: [20, 24], text: "minha pergunta é outra" },
  ],
};
const EVENTS = [
  { ts_ms: T0, speaker: "Ana", type: "start" },
  { ts_ms: T0 + 2500, speaker: "Ana", type: "stop" },
  { ts_ms: T0 + 3000, speaker: "Bruno", type: "start" },
  { ts_ms: T0 + 5000, speaker: "Bruno", type: "stop" },
  { ts_ms: T0 + 19500, speaker: "Carla", type: "start" },
  { ts_ms: T0 + 24500, speaker: "Carla", type: "stop" },
];
const VOICES = [
  { start: 0, end: 2.2, voice: 0 },
  { start: 3, end: 5, voice: 1 },
];

const recordFor = (voiceSegments) =>
  buildAlignmentRecord({
    session: SESSION, raw: RAW, speakerEvents: EVENTS, audioStartMs: T0, durationSec: 30,
    voiceSegments, diarization: voiceSegments ? "local" : "meet",
  });

test("buildAlignmentRecord guarda as entradas do alinhamento", () => {
  const record = recordFor(VOICES);
  assert.equal(assertAlignmentRecord(record), record);
  assert.deepEqual(record.speakerEvents, EVENTS);
  assert.deepEqual(record.voiceSegments, VOICES);
  assert.deepEqual(record.transcript.chunks, RAW.chunks);
  assert.equal(record.diarization.method, "local");
  assert.equal(typeof record.meeting.timeZone, "string");
});

test("assertAlignmentRecord recusa outro formato e outra versão", () => {
  assert.throws(() => assertAlignmentRecord({ format: "outro", version: 1 }));
  assert.throws(() => assertAlignmentRecord({ ...recordFor(VOICES), version: 99 }));
});

test("alignRecord nomeia as vozes pelas legendas e usa a legenda onde o modelo não ouviu voz", () => {
  const { transcript, timeline } = alignRecord(recordFor(VOICES));
  assert.deepEqual(transcript.segments.map((s) => s.speakers[0]), ["Ana", "Bruno", "Carla"]);
  assert.equal(timeline.names.get(0), "Ana");
});

// O registro só serve se basta para refazer a transcrição que a extensão salvou.
test("replay-alignment escreve a mesma transcrição que a extensão salva", () => {
  const dir = mkdtempSync(join(tmpdir(), "dither-replay-"));
  try {
    for (const voiceSegments of [VOICES, null]) {
      const record = recordFor(voiceSegments);
      const expected = formatTranscript({ ...SESSION, audioDurationSec: 30, transcript: alignRecord(record).transcript });
      const input = join(dir, "reuniao.alignment.json");
      const output = join(dir, "reuniao.txt");
      writeFileSync(input, JSON.stringify(record));
      assert.equal(execFileSync(process.execPath, [REPLAY_SCRIPT, input], { encoding: "utf8" }), expected);
      execFileSync(process.execPath, [REPLAY_SCRIPT, input, "--out", output]);
      assert.equal(readFileSync(output, "utf8"), expected);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
