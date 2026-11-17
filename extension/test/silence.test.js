import test from "node:test";
import assert from "node:assert/strict";
import { createSilenceWatch } from "../src/lib/silence.js";

// Um relógio de mentira e 20 s de amostras de nível, uma por segundo.
function setup({ mic = -30, remote = -30, self = "Ana" } = {}) {
  let t = 1_000_000;
  const watch = createSilenceWatch({ now: () => t });
  if (self) watch.setSelf(self);
  const levelsFor = (fromSec, toSec, values) => {
    const out = [];
    for (let s = fromSec; s < toSec; s++) out.push({ ts: t - (toSec - s) * 1000 + 1000, ...values });
    return out;
  };
  return {
    watch,
    advance: (ms) => (t += ms),
    now: () => t,
    levels: (values = { mic, remote }) => watch.addLevels(levelsFor(0, 20, values)),
    speak: (speaker, n = 4) =>
      watch.addSpeech(Array.from({ length: n }, (_, i) => ({ ts_ms: t - 15_000 + i * 2000, speaker, type: "start" }))),
  };
}

test("sua fala nas legendas com o mic mudo acusa o mic, e só ele", () => {
  const s = setup();
  s.levels({ mic: -120, remote: -85 });
  s.speak("Ana");
  assert.deepEqual(s.watch.check(), { mic: true, remote: false, all: false });
});

test("você falando com o mic chegando e a sala quieta: nada a acusar", () => {
  const s = setup();
  s.levels({ mic: -25, remote: -85 });
  s.speak("Ana");
  assert.deepEqual(s.watch.check(), { mic: false, remote: false, all: false });
});

test("fala dos outros com o som da reunião mudo acusa o ramo remoto", () => {
  const s = setup();
  s.levels({ mic: -88, remote: -120 });
  s.speak("Bruno");
  assert.deepEqual(s.watch.check(), { mic: false, remote: true, all: false });
});

test("uma legenda solta não basta", () => {
  const s = setup();
  s.levels({ mic: -120, remote: -120 });
  s.speak("Ana", 2);
  assert.equal(s.watch.check().mic, false);
});

test("sem amostras de nível cobrindo a janela, não acusa nada", () => {
  const s = setup();
  s.watch.addLevels([{ ts: s.now(), mic: -120, remote: -120 }]);
  s.speak("Ana");
  assert.deepEqual(s.watch.check(), { mic: false, remote: false, all: false });
});

test("sem saber quem é você, compara qualquer fala com o mix inteiro", () => {
  const s = setup({ self: null });
  s.levels({ mic: -120, remote: -120 });
  s.speak("Ana");
  assert.deepEqual(s.watch.check(), { mic: false, remote: false, all: true });

  const ok = setup({ self: null });
  ok.levels({ mic: -120, remote: -30 });
  ok.speak("Ana");
  assert.equal(ok.watch.check().all, false);
});

test("só inícios de fala contam; paradas não", () => {
  const s = setup();
  s.levels({ mic: -120, remote: -120 });
  s.watch.addSpeech([1, 2, 3, 4].map((i) => ({ ts_ms: s.now() - i * 1000, speaker: "Ana", type: "stop" })));
  assert.equal(s.watch.check().mic, false);
});

test("fala antiga sai da janela", () => {
  const s = setup();
  s.speak("Ana");
  s.advance(60_000);
  s.levels({ mic: -120, remote: -120 });
  assert.equal(s.watch.check().mic, false);
});
