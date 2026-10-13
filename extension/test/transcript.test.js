import test from "node:test";
import assert from "node:assert/strict";
import { segmentSpeakers, speakerLabel, resolveSpeakers, formatTranscript, filenameFor } from "../src/lib/transcript.js";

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

// O indicador de fala do Meet é intermitente, então uma fala contínua costuma
// deixar trechos órfãos no meio. Herdar a âncora do mesmo turno os recompõe.
test("resolveSpeakers preenche os órfãos de um turno com a âncora mais próxima", () => {
  const segs = [
    { start: 0, end: 3, speakers: ["Ana"] },
    { start: 3, end: 6, speakers: [] }, // pisca no meio da fala da Ana
    { start: 6, end: 9, speakers: [] },
    { start: 9, end: 12, speakers: ["Bruno"] }, // Bruno emenda no mesmo turno
    { start: 12, end: 15, speakers: [] }, // mais perto do Bruno
  ];
  assert.deepEqual(resolveSpeakers(segs), [["Ana"], ["Ana"], ["Bruno"], ["Bruno"], ["Bruno"]]);
});

// O caso do bug real: um turno inteiro sem nenhuma detecção. Não há âncora de quem
// herdar — herdar do turno vizinho atribuiria a fala à pessoa errada.
test("resolveSpeakers NÃO herda através do silêncio entre turnos", () => {
  const segs = [
    { start: 0, end: 3, speakers: ["Victor"] },
    // 27s de silêncio → turno novo, e este bloco não teve nenhuma detecção
    { start: 30, end: 33, speakers: [] },
    { start: 33, end: 36, speakers: [] },
    { start: 36, end: 39, speakers: [] },
  ];
  assert.deepEqual(resolveSpeakers(segs), [["Victor"], [], [], []]);
});

test("resolveSpeakers deixa vazio um turno inteiro sem âncora", () => {
  assert.deepEqual(resolveSpeakers([{ start: 0, end: 3, speakers: [] }, { start: 3, end: 6, speakers: [] }]), [[], []]);
});

test("formatTranscript herda dentro do turno e marca 'Não identificado' no turno sem voz", () => {
  const session = {
    meetName: "Alinhamento",
    startedAt: Date.UTC(2026, 0, 5, 12, 0),
    audioDurationSec: 600,
    transcript: {
      segments: [
        { start: 0, end: 4, text: "oi", speakers: ["Ana"] },
        { start: 4, end: 9, text: "continuo eu", speakers: [] }, // mesmo turno → Ana
        { start: 60, end: 64, text: "quem fala agora?", speakers: [] }, // turno isolado sem âncora → ?
      ],
    },
  };
  const out = formatTranscript(session);
  assert.match(out, /\] Ana: oi/);
  assert.match(out, /\] Ana: continuo eu/);
  assert.match(out, /\] Não identificado: quem fala agora\?/);
});

test("filenameFor limpa acento e espaço do nome da reunião", () => {
  const name = filenameFor({ startedAt: Date.UTC(2026, 6, 13, 12, 0), meetName: "Revisão de Preços" }, "txt");
  assert.match(name, /_Revisao-de-Precos\.txt$/);
});
