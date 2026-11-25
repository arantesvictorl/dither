import test from "node:test";
import assert from "node:assert/strict";
import { createRecordingState, MEETING_END_WATCHDOG_MS } from "../src/lib/session.js";

// A gravação viva recebe relógio, storage e timer de fora — então dá pra rodar a
// máquina inteira aqui, sem Chrome e sem esperar 75 segundos de verdade.
function harness({ stored = {} } = {}) {
  let clock = 0;
  const saved = { ...stored };
  const ticks = [];
  const ended = [];

  const rec = createRecordingState({
    now: () => clock,
    storage: {
      get: async () => saved,
      set: async (patch) => Object.assign(saved, patch),
    },
    setTimer: (fn) => {
      ticks.push(fn);
      return ticks.length;
    },
    clearTimer: (id) => ticks.splice(id - 1, 1, () => {}),
    onMeetingEnded: () => ended.push(clock),
  });

  return {
    rec,
    ended,
    saved,
    advance: (ms) => (clock += ms),
    tick: () => ticks.forEach((fn) => fn()),
  };
}

test("begin liga a gravação e persiste o que sobrevive ao restart do SW", async () => {
  const h = harness();
  h.rec.begin({ sessionId: "s1", tabId: 7 });
  assert.equal(h.rec.isRecording(), true);
  assert.equal(h.rec.isRecordingTab(7), true);
  assert.equal(h.rec.isRecordingTab(8), false);
  await null; // deixa o persist() assíncrono assentar
  assert.equal(h.saved.recState.sessionId, "s1");
  assert.equal(h.saved.recState.recording, true);
});

test("restore reidrata a gravação depois de o service worker morrer", async () => {
  const h = harness({ stored: { recState: { recording: true, sessionId: "s9", tabId: 3, startedAt: 0 } } });
  await h.rec.restore();
  assert.equal(h.rec.isRecording(), true);
  assert.equal(h.rec.sessionId(), "s9");
});

test("end devolve a sessão encerrada e apaga as falas", () => {
  const h = harness();
  h.rec.begin({ sessionId: "s1", tabId: 7 });
  h.rec.applySpeakerEvents([{ type: "start", speaker: "Ana", ts_ms: 10 }]);
  assert.deepEqual(h.rec.snapshot().activeSpeakers, ["Ana"]);

  assert.equal(h.rec.end(), "s1");
  assert.equal(h.rec.isRecording(), false);
  assert.deepEqual(h.rec.snapshot().activeSpeakers, []);
});

test("o watchdog só arma depois de confirmar que a call está de pé", () => {
  const h = harness();
  h.rec.begin({ sessionId: "s1", tabId: 7 });

  // Nenhum heartbeat com inCall ainda: pode ser a sala de espera. Não encerra.
  h.advance(MEETING_END_WATCHDOG_MS * 2);
  h.tick();
  assert.deepEqual(h.ended, []);
});

test("o watchdog encerra quando os heartbeats da call somem", () => {
  const h = harness();
  h.rec.begin({ sessionId: "s1", tabId: 7 });
  h.rec.heartbeat({ tabId: 7, inCall: true });

  h.advance(MEETING_END_WATCHDOG_MS - 1000);
  h.tick();
  assert.deepEqual(h.ended, [], "ainda dentro da janela de tolerância");

  h.advance(2000);
  h.tick();
  assert.equal(h.ended.length, 1, "passou da janela: reunião considerada encerrada");
});

test("heartbeat de outra aba não segura o watchdog da aba gravada", () => {
  const h = harness();
  h.rec.begin({ sessionId: "s1", tabId: 7 });
  h.rec.heartbeat({ tabId: 7, inCall: true });

  h.advance(MEETING_END_WATCHDOG_MS + 1);
  h.rec.heartbeat({ tabId: 99, inCall: true }); // outra reunião, outra aba
  h.tick();
  assert.equal(h.ended.length, 1);
});

test("firstInCall só é verdadeiro uma vez por aba — é o gatilho do pré-aquecimento", () => {
  const h = harness();
  assert.equal(h.rec.heartbeat({ tabId: 7, inCall: true }).firstInCall, true);
  assert.equal(h.rec.heartbeat({ tabId: 7, inCall: true }).firstInCall, false);

  h.rec.forgetTab(7); // aba fechou ou navegou
  assert.equal(h.rec.heartbeat({ tabId: 7, inCall: true }).firstInCall, true);
});

test("checkMeetingEnd aplica a regra do watchdog quando o alarm de backup chama", () => {
  const h = harness();
  h.rec.begin({ sessionId: "s1", tabId: 7 });
  h.rec.heartbeat({ tabId: 7, inCall: true });

  h.advance(MEETING_END_WATCHDOG_MS - 1000);
  assert.equal(h.rec.checkMeetingEnd(), false, "ainda dentro da janela de tolerância");
  assert.deepEqual(h.ended, []);

  h.advance(2000);
  assert.equal(h.rec.checkMeetingEnd(), true, "passou da janela: encerra");
  assert.equal(h.ended.length, 1);
});

test("isStalled acusa quando o último chunk salvo ficou pra trás", () => {
  const h = harness();
  h.rec.begin({ sessionId: "s1", tabId: 7 });
  h.advance(20_000);
  assert.equal(h.rec.isStalled(), true);

  h.rec.ackChunk();
  assert.equal(h.rec.isStalled(), false);
});

test("abandon desfaz a gravação quando a captura nem chegou a começar", () => {
  const h = harness();
  h.rec.begin({ sessionId: "s1", tabId: 7 });
  h.rec.abandon();
  assert.equal(h.rec.isRecording(), false);
  // O registro fica (marcado como falha), então o id segue valendo.
  assert.equal(h.rec.sessionId(), "s1");
});

test("abandon com forget solta o id: a Sessão vai ser apagada", () => {
  const h = harness();
  h.rec.begin({ sessionId: "s1", tabId: 7 });
  h.rec.abandon({ forget: true });
  assert.equal(h.rec.isRecording(), false);
  assert.equal(h.rec.sessionId(), null);
  assert.equal(h.rec.snapshot().sessionId, null);
});

test("o nome da reunião é o da aba que vai ser gravada, não o do último sinal de vida", () => {
  const h = harness();
  h.rec.heartbeat({ tabId: 7, inCall: true, meetingName: "Planejamento" });
  h.rec.heartbeat({ tabId: 9, inCall: false, meetingName: "Convite do Teams" });
  assert.equal(h.rec.meetingName(7), "Planejamento");
  assert.equal(h.rec.meetingName(9), "Convite do Teams");
  // Aba sem nome próprio (reunião sem título) não herda o da outra.
  h.rec.heartbeat({ tabId: 7, inCall: true, meetingName: null });
  assert.equal(h.rec.meetingName(7), null);
  // Sinal de vida sem o campo mantém o que a aba tinha.
  h.rec.heartbeat({ tabId: 9, inCall: true });
  assert.equal(h.rec.meetingName(9), "Convite do Teams");
  // Aba que ainda não disse nada (o service worker acabou de acordar): o último nome.
  assert.equal(h.rec.meetingName(42), null);
  assert.equal(h.rec.meetingName(), null);
  h.rec.forgetTab(9);
  h.rec.heartbeat({ tabId: 3, inCall: true, meetingName: "Outra" });
  assert.equal(h.rec.meetingName(9), "Outra");
});
