// Quem pede a diarização: roda o modelo num Worker (src/diarize-worker.js) e
// devolve o mesmo que `diarize()` devolveria. Ver o worker pro porquê.
//
// O áudio é TRANSFERIDO (sem cópia: uma reunião de 1 h são ~230 MB): depois da
// chamada, o Float32Array de quem chamou fica vazio. Quem chama não pode usá-lo
// de novo — no motor, a diarização é o último uso.

const WORKER_PATH = "dist/diarize-worker.js";

/**
 * @param makeWorker injetável (teste): devolve algo com postMessage/onmessage/onerror/terminate.
 */
export function diarizeInWorker(audio, local, { onProgress = () => {}, makeWorker = defaultWorker } = {}) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = makeWorker();
    } catch (err) {
      reject(err);
      return;
    }
    const finish = (fn, value) => {
      try {
        worker.terminate();
      } catch {}
      fn(value);
    };
    worker.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === "progress") onProgress(msg.progress);
      else if (msg.type === "done") finish(resolve, msg.result);
      else if (msg.type === "error") finish(reject, new Error(msg.error || "a diarização falhou"));
    };
    // Erro de carga do script (arquivo ausente, CSP) ou exceção fora do try do worker.
    worker.onerror = (e) => finish(reject, new Error(`o worker da diarização falhou: ${e?.message || "erro ao carregar"}`));
    worker.postMessage({ audio, local }, [audio.buffer]);
  });
}

function defaultWorker() {
  return new Worker(chrome.runtime.getURL(WORKER_PATH), { type: "module" });
}
