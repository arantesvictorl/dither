import test from "node:test";
import assert from "node:assert/strict";
import { segmentSpeakers, speakerLabel, formatTranscript, filenameFor } from "../src/lib/transcript.js";

test("segmentSpeakers devolve a lista do trecho", () => {
  assert.deepEqual(segmentSpeakers({ speakers: ["Ana", "Bruno"] }), ["Ana", "Bruno"]);
  assert.deepEqual(segmentSpeakers({ speakers: [] }), []);
  assert.deepEqual(segmentSpeakers({}), []);
});

// Sessões gravadas antes de `speakers: string[]` guardaram o rótulo já formatado.
test("segmentSpeakers ainda lê o rótulo achatado das sessões antigas", () => {
  assert.deepEqual(segmentSpeakers({ speaker: "Ana + Bruno" }), ["Ana", "Bruno"]);
  assert.deepEqual(segmentSpeakers({ speaker: "Ana" }), ["Ana"]);
});

test("speakerLabel é o único lugar que escreve 'Ana + Bruno'", () => {
  assert.equal(speakerLabel({ speakers: ["Ana", "Bruno"] }), "Ana + Bruno");
  assert.equal(speakerLabel({ speakers: [] }), "");
});

test("formatTranscript marca o trecho sem voz atribuída com '?'", () => {
  const session = {
    meetName: "Alinhamento",
    startedAt: Date.UTC(2026, 0, 5, 12, 0),
    audioDurationSec: 600,
    transcript: {
      segments: [
        { start: 0, end: 4, text: "oi", speakers: ["Ana"] },
        { start: 4, end: 9, text: "tudo bem?", speakers: [] },
      ],
    },
  };
  const out = formatTranscript(session);
  assert.match(out, /\] Ana: oi/);
  assert.match(out, /\] \?: tudo bem\?/);
});

test("filenameFor limpa acento e espaço do nome da reunião", () => {
  const name = filenameFor({ startedAt: Date.UTC(2026, 6, 13, 12, 0), meetName: "Revisão de Preços" }, "txt");
  assert.match(name, /_Revisao-de-Precos\.txt$/);
});
