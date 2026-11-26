import test from "node:test";
import assert from "node:assert/strict";
import { createChunkSink } from "../src/lib/chunk-sink.js";

// Fakes no padrão da suíte: gravam o que aconteceu, falham quando mandados.
function harness({ failTimes = 0, alwaysFail = false } = {}) {
  const persisted = []; // { sessionId, idx, blob }
  const touches = []; // patches passados ao touchSession
  const events = []; // emit(type, payload)
  let failures = 0;

  const sink = createChunkSink({
    emit: (type, payload) => events.push({ type, ...payload }),
    persist: async (sessionId, idx, blob) => {
      if (alwaysFail || failures < failTimes) {
        failures++;
        throw new Error("quota");
      }
      persisted.push({ sessionId, idx, blob });
    },
    touchSession: async (_sid, patch) => {
      touches.push(patch);
    },
    retryDelayMs: 0, // teste não espera 1s entre tentativas
  });
  return { sink, persisted, touches, events };
}

// Silencia o console.error das retentativas — o barulho é esperado nos testes
// de falha e só polui a saída da suíte.
function quietly(fn) {
  const orig = console.error;
  console.error = () => {};
  return Promise.resolve()
    .then(fn)
    .finally(() => (console.error = orig));
}

test("numera sequencialmente e emite um ack por chunk gravado", async () => {
  const { sink, persisted, events, touches } = harness();
  sink.begin("s1");
  sink.push("blob-a");
  sink.push("blob-b");
  await sink.drainAll();

  assert.deepEqual(persisted.map((p) => [p.sessionId, p.idx, p.blob]), [
    ["s1", 0, "blob-a"],
    ["s1", 1, "blob-b"],
  ]);
  assert.deepEqual(events, [
    { type: "chunkAck", index: 0 },
    { type: "chunkAck", index: 1 },
  ]);
  // Cada gravação renova o lastAckAt — é o que alimenta o watchdog de stall.
  assert.equal(touches.filter((t) => "lastAckAt" in t).length, 2);
});

// O caminho da captura pela página: quem numera é a página, e o reenvio pós-reconexão pode
// repetir índice — a escrita é um put idempotente, então repetir não é erro.
test("respeita índice explícito, inclusive repetido", async () => {
  const { sink, persisted } = harness();
  sink.begin("s1");
  sink.push("blob-5", 5);
  sink.push("blob-5-de-novo", 5);
  sink.push("blob-6", 6);
  await sink.drainAll();

  assert.deepEqual(persisted.map((p) => p.idx), [5, 5, 6]);
});

test("retenta e grava quando a falha é passageira", async () => {
  await quietly(async () => {
    const { sink, persisted, events } = harness({ failTimes: 2 }); // falha 2, limite é 3
    sink.begin("s1");
    sink.push("blob-a");
    await sink.drainAll();

    assert.equal(persisted.length, 1);
    assert.deepEqual(events, [{ type: "chunkAck", index: 0 }]);
  });
});

// Retentativa FINITA: quota estourada não pode travar a parada da gravação em
// "Parando..." pra sempre. Esgotou: descarta o áudio e REGISTRA a perda.
test("desiste após as retentativas, registra droppedChunks e não emite ack", async () => {
  await quietly(async () => {
    const { sink, persisted, events, touches } = harness({ alwaysFail: true });
    sink.begin("s1");
    sink.push("blob-a");
    await sink.drainAll();

    assert.equal(persisted.length, 0);
    assert.deepEqual(events, []);
    assert.deepEqual(touches, [{ droppedChunks: 1 }]);
  });
});

test("um chunk perdido não derruba os seguintes", async () => {
  await quietly(async () => {
    // Falha 3 vezes = o primeiro chunk esgota as tentativas; o segundo passa.
    const { sink, persisted, events } = harness({ failTimes: 3 });
    sink.begin("s1");
    sink.push("blob-a");
    sink.push("blob-b");
    await sink.drainAll();

    assert.deepEqual(persisted.map((p) => p.idx), [1]);
    assert.deepEqual(events, [{ type: "chunkAck", index: 1 }]);
  });
});

test("begin zera a numeração e o placar de perdas da sessão anterior", async () => {
  await quietly(async () => {
    const { sink, persisted, touches } = harness({ failTimes: 3 });
    sink.begin("s1");
    sink.push("perdido"); // esgota as 3 falhas do fake
    await sink.drainAll();

    sink.begin("s2");
    sink.push("blob-a");
    await sink.drainAll();

    // Nova sessão recomeça do índice 0; o droppedChunks registrado foi só o da s1.
    assert.deepEqual(persisted.map((p) => [p.sessionId, p.idx]), [["s2", 0]]);
    assert.deepEqual(touches.filter((t) => "droppedChunks" in t), [{ droppedChunks: 1 }]);
  });
});
