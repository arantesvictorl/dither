import test from "node:test";
import assert from "node:assert/strict";
import { diarizeInWorker } from "../src/lib/diarize-client.js";

// Um worker de mentira: guarda o que recebeu e deixa o teste responder.
function fakeWorker() {
  const w = { posted: null, transfer: null, terminated: false };
  w.postMessage = (msg, transfer) => {
    w.posted = msg;
    w.transfer = transfer;
  };
  w.terminate = () => {
    w.terminated = true;
  };
  return w;
}

test("diarizeInWorker transfere o áudio, repassa o progresso e devolve o resultado", async () => {
  const w = fakeWorker();
  const audio = new Float32Array(16000);
  const seen = [];
  const p = diarizeInWorker(audio, { model: "m", precision: "auto" }, { onProgress: (x) => seen.push(x), makeWorker: () => w });

  assert.equal(w.posted.audio, audio);
  assert.deepEqual(w.posted.local, { model: "m", precision: "auto" });
  assert.deepEqual(w.transfer, [audio.buffer]); // sem cópia de centenas de MB

  w.onmessage({ data: { type: "progress", progress: { status: "diarize", progress: 50 } } });
  w.onmessage({ data: { type: "done", result: { segments: [{ start: 0, end: 1, voice: 0 }], voices: 1 } } });
  assert.deepEqual(await p, { segments: [{ start: 0, end: 1, voice: 0 }], voices: 1 });
  assert.deepEqual(seen, [{ status: "diarize", progress: 50 }]);
  assert.equal(w.terminated, true);
});

test("diarizeInWorker rejeita com o erro do modelo e encerra o worker", async () => {
  const w = fakeWorker();
  const p = diarizeInWorker(new Float32Array(8), {}, { makeWorker: () => w });
  w.onmessage({ data: { type: "error", error: "não consegui baixar o modelo" } });
  await assert.rejects(p, /não consegui baixar o modelo/);
  assert.equal(w.terminated, true);
});

test("diarizeInWorker rejeita quando o script do worker não carrega", async () => {
  const w = fakeWorker();
  const p = diarizeInWorker(new Float32Array(8), {}, { makeWorker: () => w });
  w.onerror({ message: "NetworkError" });
  await assert.rejects(p, /worker da diarização falhou: NetworkError/);

  await assert.rejects(
    diarizeInWorker(new Float32Array(8), {}, {
      makeWorker: () => {
        throw new Error("Worker is not defined");
      },
    }),
    /Worker is not defined/
  );
});
