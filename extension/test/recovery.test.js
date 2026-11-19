import test from "node:test";
import assert from "node:assert/strict";
import { planRecovery, MAX_RESUMES } from "../src/lib/recovery.js";

const NOW = 1_800_000_000_000;
const HOUR = 3600_000;

test("transcrição interrompida volta a rodar; gravação órfã é encerrada", () => {
  const plan = planRecovery([
    { id: "a", status: "transcribing", stoppedAt: NOW - HOUR },
    { id: "b", status: "recording", startedAt: NOW - HOUR },
    { id: "c", status: "done" },
    { id: "d", status: "failed" },
    { id: "e", status: "stopped" },
  ], null, { now: NOW });
  assert.deepEqual(plan, [
    { id: "a", action: "transcribe", resumes: 0, hadTranscript: false },
    { id: "b", action: "finishRecording", resumes: 0 },
  ]);
});

test("a gravação em andamento não é tocada", () => {
  assert.deepEqual(planRecovery([{ id: "live", status: "recording", startedAt: NOW }], "live", { now: NOW }), []);
});

test("quem já foi retomado demais vira falha em vez de laço", () => {
  const plan = planRecovery([{ id: "a", status: "transcribing", stoppedAt: NOW, resumes: MAX_RESUMES }], null, { now: NOW });
  assert.equal(plan[0].action, "giveUp");
});

test("sessão antiga não é retomada sozinha (nada de leva surpresa de envios pagos)", () => {
  const plan = planRecovery([
    { id: "velha", status: "transcribing", stoppedAt: NOW - 72 * HOUR },
    { id: "orfa", status: "recording", startedAt: NOW - 72 * HOUR, lastAckAt: NOW - 71 * HOUR },
  ], null, { now: NOW });
  assert.deepEqual(plan.map((p) => p.action), ["giveUp", "closeRecording"]);
});

test("lista vazia ou ausente não quebra", () => {
  assert.deepEqual(planRecovery(undefined), []);
  assert.deepEqual(planRecovery([]), []);
});

test("transcrição refeita hoje de uma reunião antiga é retomada (recente é a transcrição)", () => {
  const plan = planRecovery(
    [{ id: "refeita", status: "transcribing", stoppedAt: NOW - 96 * HOUR, finishedAt: NOW - 95 * HOUR, transcribeStartedAt: NOW - HOUR }],
    null,
    { now: NOW }
  );
  assert.deepEqual(plan, [{ id: "refeita", action: "transcribe", resumes: 0, hadTranscript: true }]);
});
