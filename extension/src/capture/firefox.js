// O backend de captura do FIREFOX: sem tabCapture e sem documento offscreen.
//
// A captura acontece DENTRO da página do Meet (capture-probe.js, via
// capture-bridge.js) e os chunks chegam aqui por port, já numerados. Este
// contexto é uma event page (não service worker): tem DOM, então o motor de
// transcrição compartilhado (lib/engine.js) e o IndexedDB rodam direto aqui —
// o papel que o offscreen faz no Chrome.

import { callTab } from "../lib/bus.js";
import { appendSpeakers, updateSession } from "../lib/db.js";
import { markAudioStarted } from "../lib/session.js";
import { createChunkSink } from "../lib/chunk-sink.js";
import { createEngine } from "../lib/engine.js";
import { downloadBlob } from "../lib/download.js";
import { CAPTURE_BRIDGE, CAPTURE_PORT } from "./protocol.js";

let handlers = {};
const portsByTab = new Map();
let activeTabId = null;
let activeSessionId = null;

// Os eventos que no Chrome viajariam por mensagem viram chamadas diretas nos
// handlers do background — mesmo vocabulário, sem seam.
const emit = (type, payload = {}) => {
  switch (type) {
    case "chunkAck":
      handlers.onChunkAck?.();
      try {
        portsByTab.get(activeTabId)?.postMessage({ type: "ack", index: payload.index });
      } catch {}
      break;
    case "modelProgress":
      handlers.onModelProgress?.(payload.progress);
      break;
    case "transcriptionDone":
      handlers.onTranscriptionDone?.();
      break;
    case "transcriptionFailed":
      handlers.onTranscriptionFailed?.(payload.error);
      break;
  }
};

const sink = createChunkSink({ emit });

// Aqui o background TEM DOM (event page), então o download sai daqui mesmo —
// sem a ida e volta que o Chrome precisa fazer a partir do offscreen.
const engine = createEngine({
  emit,
  saveFile: (blob, path) => downloadBlob(blob, path),
});

function b64ToBlob(b64, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime || "audio/webm" });
}

export default {
  init(h) {
    handlers = h;
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== CAPTURE_PORT) return;
      const tabId = port.sender?.tab?.id;
      if (tabId == null) return;
      console.log("[meet-whisper] capture: port da ponte conectado");
      portsByTab.set(tabId, port);
      port.onMessage.addListener((msg) => {
        if (msg?.type === "chunk") {
          if (tabId !== activeTabId || msg.sessionId !== activeSessionId) return;
          // Primeiro chunk + um por minuto: prova de vida sem inundar o console.
          if (msg.index === 0 || msg.index % 12 === 0) {
            console.log(`[meet-whisper] capture: chunk ${msg.index} recebido (${msg.b64?.length ?? 0} chars b64)`);
          }
          sink.push(b64ToBlob(msg.b64, msg.mime), msg.index);
        } else if (msg?.type === "captureLost") {
          console.warn("[meet-whisper] capture: página reportou captura perdida");
          handlers.onCaptureLost?.();
        } else if (msg?.type === "micLost") {
          handlers.onMicLost?.();
        }
      });
      port.onDisconnect.addListener(() => {
        console.log("[meet-whisper] capture: port da ponte desconectou");
        if (portsByTab.get(tabId) === port) portsByTab.delete(tabId);
      });
    });
  },

  /** Sem tabCapture não há streamId nem exigência de foco: nada a preparar. */
  async prepare() {
    return {};
  },

  async start({ tabId, sessionId, captureMic, meetMic }) {
    // micDeviceId fica de fora de propósito: é um deviceId da ORIGEM da
    // extensão, sem sentido dentro da página (deviceId é escopado por origem).
    // O probe grava o clone do track que o Meet transmite — que já é o device
    // certo por definição.
    activeTabId = tabId;
    activeSessionId = sessionId;
    sink.begin(sessionId);
    console.log(`[meet-whisper] capture: enviando start pra ponte na aba ${tabId}`);
    const res = await callTab(tabId, "start", {
      sessionId,
      captureMic,
      meetMicLabel: meetMic?.label ?? null,
      meetMicMuted: meetMic?.muted ?? false,
    }, CAPTURE_BRIDGE);
    console.log("[meet-whisper] capture: resposta da ponte:", JSON.stringify(res));
    if (!res?.ok) {
      activeTabId = null;
      activeSessionId = null;
      // res null = a mensagem nem chegou (ponte não injetada? aba antiga?);
      // o aviso do seam com a causa exata já saiu no console via callTab.
      return { ok: false, error: res?.error || "aba do Meet não respondeu (recarregue a página do Meet)" };
    }
    // O t=0 vem da página (mesmo relógio de parede) — papel do markAudioStarted
    // que no Chrome é do offscreen.
    await markAudioStarted(sessionId, res.audioStartedAt || Date.now());
    await updateSession(sessionId, { micLabel: res.micLabel ?? null, micRequestedLabel: meetMic?.label ?? null }).catch(() => {});
    return { ok: true, micOk: Boolean(res.micOk) };
  },

  async stop(tabId) {
    // A ponte só responde depois de esvaziar a fila de chunks (tudo persistido
    // e confirmado). Aba já fechada → callTab devolve null e segue: o que
    // chegou até a morte da aba já está no IndexedDB.
    await callTab(tabId, "stop", {}, CAPTURE_BRIDGE);
    await sink.drainAll();
    activeTabId = null;
    activeSessionId = null;
    return { ok: true };
  },

  transcribe(sessionId) {
    engine.runTranscription(sessionId); // roda solto, como o post() do Chrome
  },

  saveAudio(sessionId) {
    return engine.saveAudio(sessionId);
  },

  /** O probe espelha o mudo da reunião direto na página (poll no track de
   *  envio) — não há nada a fazer deste lado. */
  setMicMuted() {},

  appendSpeakers(sessionId, events) {
    return appendSpeakers(sessionId, events);
  },

  warm() {
    return engine.warmModel();
  },

  /** A extensão não abre mic nenhum aqui — o probe clona o track que o Meet já
   *  transmite, com a permissão que o Meet tem. Nada a autorizar. */
  async micPermission() {
    return "granted";
  },
};
