// A captura NA PÁGINA, do lado do background: o áudio é gravado dentro da aba
// do Meet (capture-probe.js, via capture-bridge.js) e os chunks chegam aqui por
// port, já numerados, pra serem gravados no IndexedDB.
//
// Nasceu como o backend do Firefox, que não tem tabCapture nem offscreen. Virou
// fábrica porque o Chrome também precisa dele: o tabCapture exige um gesto na
// barra da extensão, e gravar sozinho ao entrar na reunião não tem gesto nenhum
// (ver capture/router.js). O transporte é o mesmo nos dois; o que muda é onde o
// motor de transcrição mora, e por isso ele é injetado:
//
//   Firefox: o background é uma event page com DOM, o motor roda aqui mesmo;
//   Chrome:  o service worker não tem DOM, então o "motor" injetado só repassa
//            os pedidos pro documento offscreen, que lê os chunks do mesmo
//            IndexedDB.
//
// `keepAwake` também vem de fora: só o Firefox precisa de pulso pra event page
// não morrer no meio do trabalho do motor. Sem ele, não segura nada.

import { callTab } from "../lib/bus.js";
import { appendSpeakers, updateSession, appendCaptureEvent } from "../lib/db.js";
import { markAudioStarted } from "../lib/session.js";
import { createChunkSink } from "../lib/chunk-sink.js";
import { CAPTURE_BRIDGE, CAPTURE_PORT } from "./protocol.js";

// Chunks que chegam antes de o background saber qual sessão está gravando: o
// background renasceu, a ponte reconectou e reenviou a fila enquanto ele ainda
// lia o storage. Descartá-los deixaria buraco no áudio: a ponte só reenvia ao
// reconectar, e o port continua de pé. `resume` os consome; sem gravação a
// retomar, somem depois de um tempo.
const UNCLAIMED_MAX = 240; // 20 min de chunks de 5 s
const UNCLAIMED_TTL_MS = 60_000;

function b64ToBlob(b64, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime || "audio/webm" });
}

const noKeepAwake = () => () => {};

/**
 * `engine` = { runTranscription(id), saveAudio(id), warmModel() }.
 * `keepAwake()` devolve a função que solta a trava.
 */
export function createPageCapture({ engine, keepAwake = noKeepAwake }) {
  let handlers = {};
  const portsByTab = new Map();
  let activeTabId = null;
  let activeSessionId = null;

  let unclaimed = []; // [{ tabId, sessionId, index, b64, mime }]
  let unclaimedTimer = null;

  function holdUnclaimed(tabId, msg) {
    if (unclaimed.length >= UNCLAIMED_MAX) return;
    unclaimed.push({ tabId, sessionId: msg.sessionId, index: msg.index, b64: msg.b64, mime: msg.mime });
    if (!unclaimedTimer) unclaimedTimer = setTimeout(dropUnclaimed, UNCLAIMED_TTL_MS);
  }

  function dropUnclaimed() {
    unclaimed = [];
    clearTimeout(unclaimedTimer);
    unclaimedTimer = null;
  }

  // O chunk gravado vira duas coisas: o sinal de vida pra Sessão (handler do
  // background, chamada direta, sem seam) e o ack que deixa a ponte soltar o
  // chunk da fila dela.
  const sink = createChunkSink({
    emit: (type, payload = {}) => {
      if (type !== "chunkAck") return;
      handlers.onChunkAck?.();
      try {
        portsByTab.get(activeTabId)?.postMessage({ type: "ack", index: payload.index });
      } catch {}
    },
  });

  async function awake(work) {
    const release = keepAwake();
    try {
      return await work();
    } finally {
      release();
    }
  }

  return {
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
            if (activeSessionId === null) {
              holdUnclaimed(tabId, msg);
              return;
            }
            if (tabId !== activeTabId || msg.sessionId !== activeSessionId) return;
            // Primeiro chunk + um por minuto: prova de vida sem inundar o console.
            if (msg.index === 0 || msg.index % 12 === 0) {
              console.log(`[meet-whisper] capture: chunk ${msg.index} recebido (${msg.b64?.length ?? 0} chars b64)`);
            }
            sink.push(b64ToBlob(msg.b64, msg.mime), msg.index);
          } else if (msg?.type === "levels") {
            if (tabId !== activeTabId || msg.sessionId !== activeSessionId) return;
            handlers.onLevels?.(msg.samples || []);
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
      // O probe grava o track que o Meet transmite, que já é o device certo
      // por definição.
      dropUnclaimed();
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
      // O t=0 vem da página (mesmo relógio de parede): o papel do
      // markAudioStarted que na captura da aba é do offscreen.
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
      awake(() => engine.runTranscription(sessionId)); // roda solto: ninguém espera a transcrição
    },

    saveAudio(sessionId) {
      return awake(() => engine.saveAudio(sessionId));
    },

    /** Com o track do Meet no ramo do mic, o mudo já vem nele. O recado só
     *  importa quando o probe caiu pro getUserMedia próprio (sem track pra seguir). */
    setMicMuted(muted, tabId) {
      return callTab(tabId ?? activeTabId, "micMuted", { muted: Boolean(muted) }, CAPTURE_BRIDGE);
    },

    /** Pede pro probe plugar de novo o track que o Meet está transmitindo agora. */
    rearmMic(tabId) {
      return callTab(tabId ?? activeTabId, "rearmMic", {}, CAPTURE_BRIDGE);
    },

    /**
     * O background renasceu no meio de uma gravação (o probe na página nem
     * percebeu e segue mandando chunks): readota a sessão em vez de descartar o
     * que chega. A ponte reenvia o que ficou sem ack (o que chegou antes desta
     * chamada ficou guardado e entra agora); a escrita é idempotente.
     */
    resume({ tabId, sessionId }) {
      if (tabId == null || !sessionId || activeSessionId === sessionId) return;
      console.warn(`[meet-whisper] capture: retomando a sessão ${sessionId} na aba ${tabId} depois de o background reiniciar`);
      activeTabId = tabId;
      activeSessionId = sessionId;
      sink.begin(sessionId);
      const held = unclaimed.filter((c) => c.tabId === tabId && c.sessionId === sessionId);
      dropUnclaimed();
      for (const c of held) sink.push(b64ToBlob(c.b64, c.mime), c.index);
      appendCaptureEvent(sessionId, { type: "backgroundRestarted", replayed: held.length }).catch(() => {});
    },

    appendSpeakers(sessionId, events) {
      return appendSpeakers(sessionId, events);
    },

    warm() {
      return engine.warmModel();
    },

    /** A extensão não abre mic nenhum aqui: o probe usa o track que o Meet já
     *  transmite, com a permissão que o Meet tem. Nada a autorizar. */
    async micPermission() {
      return "granted";
    },
  };
}
