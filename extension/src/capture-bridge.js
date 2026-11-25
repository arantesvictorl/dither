// A ponte da captura na página: content script ISOLADO na aba do Meet.
//
// Vale pros dois navegadores: no Firefox é o único jeito de gravar, no Chrome é
// o modo que dispensa o gesto do tabCapture (ver capture/router.js). Onde os
// comentários dizem "event page", no Chrome leia "service worker": os dois
// dormem e voltam do mesmo jeito, e o port reconecta igual.
//
// O probe (MAIN world) grava mas não tem chrome.runtime; o background persiste
// mas não enxerga a página. Isto aqui é só o fio entre os dois:
//
//   comandos  — background → callTab(CAPTURE_BRIDGE) → postMessage pro probe;
//   chunks    — probe → postMessage → port CAPTURE_PORT → background.
//
// Os chunks vão por port com ACK: o chunk só sai da fila local quando o
// background confirmou a escrita no IndexedDB. A event page pode ser derrubada
// e voltar no meio da gravação — o port cai, reconecta, e a fila reenvia o que
// ficou pendurado (a escrita é idempotente por índice, reenvio não duplica).
// O port ainda tem um efeito colateral desejado: tráfego a cada 5s segura a
// event page acordada enquanto se grava.

import { serve, post, alive, openPort, BACKGROUND } from "./lib/bus.js";
import { CAPTURE_BRIDGE, CAPTURE_PORT, CONTROL_TAG, EVENT_TAG } from "./capture/protocol.js";

if (!window.__meetWhisperCaptureBridge) {
  window.__meetWhisperCaptureBridge = true;
  console.log("[meet-whisper] ponte de captura injetada");
  start();
}

function start() {
  const PAGE_TIMEOUT_MS = 8000;
  const DRAIN_TIMEOUT_MS = 10_000;
  const ORPHAN_CHECK_MS = 5000;

  let sessionId = null;
  let port = null;
  let queue = []; // [{ index, b64, mime }] até o ack do background
  let reqSeq = 0;
  const waiters = new Map(); // reqId → resolve

  function ensurePort() {
    if (port || !alive()) return port;
    port = openPort(CAPTURE_PORT, {
      onMessage: (msg) => {
        if (msg?.type === "ack") queue = queue.filter((c) => c.index !== msg.index);
      },
      // Event page dormiu ou extensão recarregou: solta e deixa o próximo chunk
      // (ou o flush do stop) reconectar — a fila segura o que não foi confirmado.
      onDisconnect: () => {
        port = null;
      },
    });
    if (port && queue.length > 0) {
      for (const c of [...queue]) {
        if (!sendChunk(c)) break;
      }
    }
    return port;
  }

  function sendChunk(c) {
    if (!ensurePort()) return false;
    try {
      port.postMessage({ type: "chunk", sessionId, index: c.index, b64: c.b64, mime: c.mime });
      return true;
    } catch {
      port = null;
      return false;
    }
  }

  function pageRequest(action, payload = {}) {
    return new Promise((resolve) => {
      const reqId = ++reqSeq;
      const timer = setTimeout(() => {
        waiters.delete(reqId);
        resolve(null);
      }, PAGE_TIMEOUT_MS);
      waiters.set(reqId, (res) => {
        clearTimeout(timer);
        waiters.delete(reqId);
        resolve(res);
      });
      window.postMessage({ __meetWhisper: CONTROL_TAG, action, reqId, ...payload }, "*");
    });
  }

  async function waitQueueDrained() {
    const deadline = Date.now() + DRAIN_TIMEOUT_MS;
    while (queue.length > 0 && Date.now() < deadline) {
      ensurePort();
      await new Promise((r) => setTimeout(r, 100));
    }
    if (queue.length > 0) {
      console.warn(`[meet-whisper] ${queue.length} chunks sem ack no stop (background inalcançável?)`);
    }
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data?.__meetWhisper !== EVENT_TAG) return;
    const d = e.data;
    if (d.type === "chunk") {
      queue.push({ index: d.index, b64: d.b64, mime: d.mime });
      sendChunk(queue[queue.length - 1]);
    } else if (d.type === "started" || d.type === "stopped") {
      waiters.get(d.reqId)?.(d);
    } else if (d.type === "lost") {
      post(BACKGROUND, "captureLost", { reason: d.reason });
    } else if (d.type === "micLost") {
      post(BACKGROUND, "micLost");
    } else if (d.type === "micSwitched") {
      post(BACKGROUND, "micSwitched", { label: d.label ?? null, from: d.from ?? null });
    } else if (d.type === "levels") {
      // Pelo port dos chunks, não por sendMessage: chega na mesma cadência (5 s)
      // e não abre um canal por relatório.
      if (sessionId && ensurePort()) {
        try {
          port.postMessage({ type: "levels", sessionId, samples: d.samples });
        } catch {
          port = null;
        }
      }
    }
  });

  serve(CAPTURE_BRIDGE, {
    // "Tem ponte nesta aba?": é o que o roteador do Chrome pergunta antes de
    // escolher gravar pela página. Só responder já é a resposta: uma aba aberta
    // antes de a extensão ser instalada ou recarregada não tem quem atenda.
    ping: async () => ({ ok: true }),
    start: async (msg) => {
      console.log(`[meet-whisper] ponte: start recebido (sessão ${msg.sessionId}), repassando pro probe`);
      sessionId = msg.sessionId;
      queue = [];
      ensurePort();
      const res = await pageRequest("start", {
        captureMic: msg.captureMic !== false,
        meetMicLabel: msg.meetMicLabel ?? null,
        meetMicMuted: Boolean(msg.meetMicMuted),
      });
      console.log("[meet-whisper] ponte: resposta do probe:", JSON.stringify(res));
      if (!res) {
        // Sem resposta não dá pra saber se o probe chegou a gravar: manda parar
        // pra não deixar um recorder órfão rodando na página.
        pageRequest("stop");
        return { ok: false, error: "captura na página não respondeu (o probe está injetado? recarregue a aba da reunião)" };
      }
      return { ok: Boolean(res.ok), micOk: Boolean(res.micOk), micLabel: res.micLabel ?? null, audioStartedAt: res.audioStartedAt ?? null, error: res.error ?? null };
    },
    // Comandos que só repassam pro probe, sem resposta.
    micMuted: async (msg) => {
      window.postMessage({ __meetWhisper: CONTROL_TAG, action: "micMuted", muted: Boolean(msg.muted), reqId: -1 }, "*");
      return { ok: true };
    },
    rearmMic: async () => {
      window.postMessage({ __meetWhisper: CONTROL_TAG, action: "rearmMic", reqId: -1 }, "*");
      return { ok: true };
    },
    stop: async () => {
      console.log(`[meet-whisper] ponte: stop recebido (${queue.length} chunks na fila)`);
      await pageRequest("stop");
      await waitQueueDrained();
      console.log("[meet-whisper] ponte: fila drenada, stop concluído");
      return { ok: true };
    },
  });

  // === Órfão ===
  // A extensão foi recarregada: o probe continuaria gravando pra sempre na
  // página, sem ninguém pra receber os chunks. Manda parar e se desliga.
  const orphanTimer = setInterval(() => {
    if (alive()) return;
    clearInterval(orphanTimer);
    queue = [];
    window.postMessage({ __meetWhisper: CONTROL_TAG, action: "stop", reqId: -1 }, "*");
  }, ORPHAN_CHECK_MS);
}
