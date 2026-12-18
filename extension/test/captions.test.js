import test from "node:test";
import assert from "node:assert/strict";
import { createCaptionTracker } from "../src/lib/captions.js";

function collector() {
  const events = [];
  return { emit: (e) => events.push(e), events };
}

test("createCaptionTracker emite start quando a legenda de um falante aparece", () => {
  const t = createCaptionTracker();
  const { emit, events } = collector();
  t.update([{ speaker: "Ana", text: "olá" }], 1000, emit);
  assert.deepEqual(events, [{ ts_ms: 1000, speaker: "Ana", type: "start" }]);
});

// A legenda é reescrita crescendo enquanto a pessoa fala — um start só.
test("createCaptionTracker não re-emite start enquanto o texto do mesmo falante cresce", () => {
  const t = createCaptionTracker();
  const { emit, events } = collector();
  t.update([{ speaker: "Ana", text: "olá" }], 1000, emit);
  t.update([{ speaker: "Ana", text: "olá pessoal" }], 1200, emit);
  t.update([{ speaker: "Ana", text: "olá pessoal tudo bem" }], 1400, emit);
  assert.equal(events.filter((e) => e.type === "start").length, 1);
  assert.equal(events.filter((e) => e.type === "stop").length, 0);
});

// Quando o texto para de crescer por silenceMs, a fala termina — e o stop é datado
// no instante em que ela de fato parou, não em quando o timer percebeu.
test("createCaptionTracker fecha a fala quando o texto estabiliza, datando no fim real", () => {
  const t = createCaptionTracker({ silenceMs: 2500 });
  const { emit, events } = collector();
  t.update([{ speaker: "Ana", text: "olá pessoal" }], 1000, emit); // último crescimento em 1000
  t.tick(2000, emit); // ainda dentro da janela
  assert.equal(events.filter((e) => e.type === "stop").length, 0);
  t.tick(3600, emit); // passou de 2500ms desde 1000
  assert.deepEqual(events.at(-1), { ts_ms: 1000, speaker: "Ana", type: "stop" });
});

test("createCaptionTracker lida com dois falantes ao mesmo tempo", () => {
  const t = createCaptionTracker();
  const { emit, events } = collector();
  t.update([{ speaker: "Ana", text: "oi" }, { speaker: "Bruno", text: "opa" }], 1000, emit);
  const starts = events.filter((e) => e.type === "start").map((e) => e.speaker).sort();
  assert.deepEqual(starts, ["Ana", "Bruno"]);
});

test("createCaptionTracker ignora blocos sem nome ou sem texto", () => {
  const t = createCaptionTracker();
  const { emit, events } = collector();
  t.update([{ speaker: "", text: "sem nome" }, { speaker: "Ana", text: "" }], 1000, emit);
  assert.deepEqual(events, []);
});

test("createCaptionTracker.flush fecha as falas abertas", () => {
  const t = createCaptionTracker();
  const { emit, events } = collector();
  t.update([{ speaker: "Ana", text: "oi" }], 1000, emit);
  events.length = 0;
  t.flush(5000, emit);
  assert.deepEqual(events, [{ ts_ms: 1000, speaker: "Ana", type: "stop" }]);
});

// A mesma pessoa falando de novo depois de parar reabre a fala (novo start).
test("createCaptionTracker reabre a fala quando o falante volta depois de parar", () => {
  const t = createCaptionTracker({ silenceMs: 1000 });
  const { emit, events } = collector();
  t.update([{ speaker: "Ana", text: "primeira fala" }], 1000, emit);
  t.tick(2500, emit); // passa de 1000ms → stop
  t.update([{ speaker: "Ana", text: "segunda fala" }], 3000, emit); // volta → novo start
  const types = events.map((e) => e.type);
  assert.deepEqual(types, ["start", "stop", "start"]);
});

// A mesma pessoa com dois blocos na tela ("Pode passar" acima de uma fala
// anterior) não pode continuar "falando" enquanto outra pessoa apresenta.
test("createCaptionTracker não mantém falando quem só tem blocos antigos na tela", () => {
  const t = createCaptionTracker({ silenceMs: 2500 });
  const { emit, events } = collector();
  t.update([{ speaker: "Ana", text: "Boa tarde" }], 0, emit);
  t.update([{ speaker: "Ana", text: "Boa tarde" }, { speaker: "Bruno", text: "Hoje" }], 3000, emit);
  t.update(
    [{ speaker: "Ana", text: "Boa tarde" }, { speaker: "Bruno", text: "Hoje eu" }, { speaker: "Ana", text: "Pode passar" }],
    6000,
    emit,
  );
  let presentation = "Hoje eu trouxe";
  for (let ts = 9000; ts <= 29000; ts += 1000) {
    presentation += " mais";
    t.update(
      [
        { speaker: "Ana", text: "Boa tarde" },
        { speaker: "Bruno", text: "Hoje eu" },
        { speaker: "Ana", text: "Pode passar" },
        { speaker: "Bruno", text: presentation },
      ],
      ts,
      emit,
    );
  }
  const anaStops = events.filter((e) => e.speaker === "Ana" && e.type === "stop");
  assert.deepEqual(anaStops.map((e) => e.ts_ms), [0, 6000]);
});

test("createCaptionTracker não conta como fala o bloco que sai da tela", () => {
  const t = createCaptionTracker({ silenceMs: 2500 });
  const { emit, events } = collector();
  t.update([{ speaker: "Ana", text: "primeira" }, { speaker: "Ana", text: "segunda" }], 1000, emit);
  t.tick(4000, emit);
  t.update([{ speaker: "Ana", text: "segunda" }], 5000, emit);
  assert.deepEqual(events.map((e) => e.type), ["start", "stop"]);
});

test("createCaptionTracker conta a mesma frase dita de novo num bloco novo", () => {
  const t = createCaptionTracker({ silenceMs: 1000 });
  const { emit, events } = collector();
  t.update([{ speaker: "Ana", text: "Pode passar" }], 1000, emit);
  t.tick(2500, emit);
  t.update([{ speaker: "Ana", text: "Pode passar" }, { speaker: "Ana", text: "Pode passar" }], 3000, emit);
  assert.deepEqual(events.map((e) => e.type), ["start", "stop", "start"]);
});

test("createCaptionTracker não conta como fala os blocos que voltam depois de uma leitura vazia", () => {
  const t = createCaptionTracker({ silenceMs: 1000 });
  const { emit, events } = collector();
  t.update([{ speaker: "Ana", text: "oi" }], 1000, emit);
  t.tick(2500, emit);
  t.update([], 3000, emit);
  t.update([{ speaker: "Ana", text: "oi" }], 3500, emit);
  assert.deepEqual(events.map((e) => e.type), ["start", "stop"]);
});

// Lista virtualizada (Teams) ou região recriada: o bloco antigo de quem já
// falou sai do DOM e volta enquanto outra pessoa fala.
test("createCaptionTracker não conta como fala o bloco de outra pessoa que some e volta", () => {
  const t = createCaptionTracker({ silenceMs: 2500 });
  const { emit, events } = collector();
  t.update([{ speaker: "Ana", text: "oi" }], 0, emit);
  let presentation = "Hoje";
  for (let ts = 4000; ts <= 15000; ts += 1000) {
    presentation += " mais";
    const anaVisible = ts % 2000 === 0;
    t.update([...(anaVisible ? [{ speaker: "Ana", text: "oi" }] : []), { speaker: "Bruno", text: presentation }], ts, emit);
  }
  assert.deepEqual(events.filter((e) => e.speaker === "Ana").map((e) => [e.type, e.ts_ms]), [["start", 0], ["stop", 0]]);
});
