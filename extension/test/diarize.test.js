import test from "node:test";
import assert from "node:assert/strict";
import { createSpeakerMap, createDiarizer } from "../src/lib/diarize.js";

// Coleta os eventos emitidos, para conferir a sequência de start/stop.
function collector() {
  const events = [];
  return { emit: (e) => events.push(e), events };
}

// === speaker map ===

test("createSpeakerMap aprende CSRC→nome quando há um par 1:1", () => {
  const m = createSpeakerMap();
  m.observe([1001], ["Ana"]);
  m.observe([1001], ["Ana"]);
  assert.equal(m.nameFor(1001), "Ana");
  assert.equal(m.nameFor(9999), null);
});

// Cruzamentos ambíguos (dois falando ao mesmo tempo) não podem fixar identidade.
test("createSpeakerMap ignora amostras ambíguas", () => {
  const m = createSpeakerMap();
  m.observe([1001, 1002], ["Ana"]); // dois CSRCs, um nome → ambíguo
  m.observe([1001], ["Ana", "Bruno"]); // um CSRC, dois nomes → ambíguo
  assert.equal(m.nameFor(1001), null);
});

// A votação faz o nome mais coincidente vencer um cruzamento espúrio isolado.
test("createSpeakerMap deixa o voto majoritário vencer", () => {
  const m = createSpeakerMap();
  m.observe([1001], ["Ana"]);
  m.observe([1001], ["Ana"]);
  m.observe([1001], ["Bruno"]); // um cruzamento espúrio
  assert.equal(m.nameFor(1001), "Ana");
});

// === diarizer: caminho normal (aba visível, DOM manda) ===

test("diarizer emite start/stop a partir do DOM", () => {
  const d = createDiarizer();
  const { emit, events } = collector();
  d.setDomSpeakers(["Ana"], 1000, emit);
  d.setDomSpeakers([], 2000, emit);
  assert.deepEqual(events, [
    { ts_ms: 1000, speaker: "Ana", type: "start" },
    { ts_ms: 2000, speaker: "Ana", type: "stop" },
  ]);
});

// === diarizer: aprende com a aba visível, atribui com a aba oculta ===

test("diarizer aprende a voz pelo DOM e a atribui sozinho quando o DOM some", () => {
  const d = createDiarizer({ stopSamples: 1 }); // stop imediato para simplificar o teste
  const { emit, events } = collector();

  // Aba visível: DOM e áudio concordam → aprende CSRC 1001 = Ana.
  d.setDomSpeakers(["Ana"], 1000, emit);
  d.setAudioLevels([{ csrc: 1001, level: 0.5 }], 1000, emit);
  d.setDomSpeakers([], 1500, emit); // Ana parou (DOM)
  d.setAudioLevels([{ csrc: 1001, level: 0 }], 1500, emit);
  events.length = 0;

  // Aba em segundo plano: o DOM congela (nada chega), mas o áudio detecta a voz.
  d.setAudioLevels([{ csrc: 1001, level: 0.6 }], 3000, emit);
  d.setAudioLevels([{ csrc: 1001, level: 0 }], 4000, emit);

  assert.deepEqual(events, [
    { ts_ms: 3000, speaker: "Ana", type: "start" }, // atribuído pelo áudio, com o nome aprendido
    { ts_ms: 4000, speaker: "Ana", type: "stop" },
  ]);
});

// Uma voz que nunca apareceu no DOM não pode virar um nome real — vira rótulo neutro.
test("diarizer rotula voz desconhecida como 'Interlocutor N', sem inventar nome", () => {
  const d = createDiarizer();
  const { emit, events } = collector();
  d.setAudioLevels([{ csrc: 7777, level: 0.4 }], 1000, emit);
  assert.deepEqual(events, [{ ts_ms: 1000, speaker: "Interlocutor 1", type: "start" }]);
});

// O DOM é a fonte primária: quando ele diz um nome, o áudio não o duplica nem o substitui.
test("diarizer não duplica a fala quando DOM e áudio apontam a mesma pessoa", () => {
  const d = createDiarizer();
  const { emit, events } = collector();
  d.setDomSpeakers(["Ana"], 1000, emit);
  d.setAudioLevels([{ csrc: 1001, level: 0.5 }], 1000, emit); // mesma pessoa pelo áudio
  const starts = events.filter((e) => e.type === "start");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].speaker, "Ana");
});

test("diarizer ignora áudio abaixo do limiar", () => {
  const d = createDiarizer({ speakThreshold: 0.05 });
  const { emit, events } = collector();
  d.setAudioLevels([{ csrc: 1001, level: 0.02 }], 1000, emit);
  assert.deepEqual(events, []);
});

// A histerese evita que a oscilação do nível em torno do limiar vire flapping:
// a voz só "para" depois de stopSamples amostras seguidas em silêncio.
test("diarizer segura a fala por stopSamples amostras antes de parar", () => {
  const d = createDiarizer({ stopSamples: 3 });
  const { emit, events } = collector();
  d.setAudioLevels([{ csrc: 1001, level: 0.4 }], 1000, emit); // start
  d.setAudioLevels([{ csrc: 1001, level: 0 }], 1200, emit); // silêncio 1 — ainda falando
  d.setAudioLevels([{ csrc: 1001, level: 0.3 }], 1400, emit); // voltou — zera o contador
  d.setAudioLevels([{ csrc: 1001, level: 0 }], 1600, emit); // silêncio 1
  d.setAudioLevels([{ csrc: 1001, level: 0 }], 1800, emit); // silêncio 2
  d.setAudioLevels([{ csrc: 1001, level: 0 }], 2000, emit); // silêncio 3 → para
  const types = events.map((e) => e.type);
  assert.deepEqual(types, ["start", "stop"]);
  assert.equal(events[1].ts_ms, 2000);
});

test("diarizer.flush fecha as falas abertas", () => {
  const d = createDiarizer();
  const { emit, events } = collector();
  d.setDomSpeakers(["Ana", "Bruno"], 1000, emit);
  events.length = 0;
  d.flush(5000, emit);
  assert.equal(events.length, 2);
  assert.ok(events.every((e) => e.type === "stop"));
});
