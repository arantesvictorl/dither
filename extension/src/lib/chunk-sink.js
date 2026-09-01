// A fila de persistência dos chunks de áudio: recebe blobs na ordem em que o
// MediaRecorder os produz e grava no IndexedDB com retentativa finita.
//
// Vive onde o IndexedDB da extensão vive: no Chrome dentro do offscreen (que
// também captura), no Firefox no background — os chunks chegam lá pela ponte do
// content script, já numerados pela página. Por isso `push` aceita um índice
// explícito: com reenvio após reconexão de port, o número da página é a verdade
// (o appendChunk é um put idempotente por [sessionId, index]).
//
// `emit("chunkAck", { index })` sai a cada chunk gravado: alimenta o watchdog de
// stall da Sessão e, no Firefox, o ack que deixa a ponte soltar o chunk da fila.

import { appendChunk, updateSession } from "./db.js";

const MAX_CHUNK_RETRIES = 3;
const CHUNK_RETRY_DELAY_MS = 1000;

// `persist`/`touchSession`/`retryDelayMs` injetáveis, mesmo padrão do
// createRecordingState: em produção ninguém passa nada; num teste entram fakes
// e o delay de retentativa vira zero.
export function createChunkSink({
  emit,
  persist = appendChunk,
  touchSession = updateSession,
  retryDelayMs = CHUNK_RETRY_DELAY_MS,
} = {}) {
  let sessionId = null;
  let chunkIndex = 0;
  let pending = [];
  let writing = false;
  let droppedChunks = 0;

  function begin(sid) {
    sessionId = sid;
    chunkIndex = 0;
    pending = [];
    writing = false;
    droppedChunks = 0;
  }

  async function persistChunk(idx, blob) {
    for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
      try {
        await persist(sessionId, idx, blob);
        return true;
      } catch (err) {
        console.error(`[meet-whisper] chunk ${idx} não persistiu (tentativa ${attempt}/${MAX_CHUNK_RETRIES}):`, err);
        if (attempt < MAX_CHUNK_RETRIES) await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
    return false;
  }

  // Retentativa FINITA: quota estourada não pode virar loop eterno — o stop da
  // captura espera este drain esvaziar, e um chunk que nunca grava travaria a
  // parada da gravação inteira em "Parando...". Esgotou as tentativas: descarta
  // os CHUNK_MS de áudio e registra a perda na sessão.
  async function drain() {
    if (writing || pending.length === 0) return;
    writing = true;
    while (pending.length > 0) {
      const item = pending.shift();
      const idx = item.index ?? chunkIndex++;
      if (await persistChunk(idx, item.blob)) {
        await touchSession(sessionId, { lastAckAt: Date.now() }).catch(() => {});
        emit("chunkAck", { index: idx });
      } else {
        droppedChunks++;
        await touchSession(sessionId, { droppedChunks }).catch(() => {});
      }
    }
    writing = false;
  }

  /** Enfileira um blob. `index` explícito quando quem numera é a outra ponta. */
  function push(blob, index = null) {
    pending.push({ blob, index });
    drain();
  }

  /** Espera tudo que já chegou estar gravado (ou descartado). */
  async function drainAll() {
    while (pending.length > 0 || writing) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  return { begin, push, drainAll };
}
