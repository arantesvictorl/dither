// O backend de captura do FIREFOX: sem tabCapture e sem documento offscreen.
//
// A captura acontece DENTRO da página do Meet (capture-probe.js, via
// capture-bridge.js) e os chunks chegam aqui por port, já numerados. Este
// contexto é uma event page (não service worker): tem DOM, então o motor de
// transcrição compartilhado (lib/engine.js) e o IndexedDB rodam direto aqui —
// o papel que o offscreen faz no Chrome.

import { callTab } from "../lib/bus.js";
import { appendSpeakers, updateSession, listSessions, getSession, appendCaptureEvent } from "../lib/db.js";
import { markAudioStarted, markStopped, markFailed, markRetranscribeFailed } from "../lib/session.js";
import { planRecovery } from "../lib/recovery.js";
import { getSettings } from "../lib/settings.js";
import { createChunkSink } from "../lib/chunk-sink.js";
import { createEngine } from "../lib/engine.js";
import { downloadBlob, savedPathOf } from "../lib/download.js";
import { CAPTURE_BRIDGE, CAPTURE_PORT } from "./protocol.js";

let handlers = {};
const portsByTab = new Map();
let activeTabId = null;
let activeSessionId = null;

// Chunks que chegam antes de o background saber qual sessão está gravando: a
// event page renasceu, a ponte reconectou e reenviou a fila enquanto o
// background ainda lia o storage. Descartá-los deixaria buraco no áudio: a ponte
// só reenvia ao reconectar, e o port continua de pé. `resume` os consome; sem
// gravação a retomar, somem depois de um tempo.
const UNCLAIMED_MAX = 240; // 20 min de chunks de 5 s
const UNCLAIMED_TTL_MS = 60_000;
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
// sem a ida e volta que o Chrome precisa fazer a partir do offscreen. Devolve o
// caminho em que o arquivo ficou (ver autosave.js).
const engine = createEngine({
  emit,
  saveFile: async (blob, path, opts) => savedPathOf(await downloadBlob(blob, path, opts), path),
});

// === Acordado enquanto trabalha ===
// O Firefox encerra a event page depois de 30 s sem atividade de extensão
// (`extensions.background.idle.timeout`), e "atividade" é evento recebido ou
// chamada de API que vai ao processo pai. Rede, IndexedDB, decodificar áudio e
// rodar modelo NÃO contam. Um envio de 24 MB mais o tempo do serviço, ou a
// decodificação de uma reunião longa, passam fácil de 30 s — e a página morria
// no meio da transcrição, deixando a Sessão "transcrevendo" para sempre (foi o
// que travou a maioria das sessões sem .txt). Durante a gravação o port dos
// chunks já segura a página; durante o trabalho do motor, é este pulso.
const KEEP_AWAKE_MS = 10_000;
let awakeHolds = 0;
let awakeTimer = null;

function keepAwake() {
  if (awakeHolds++ === 0) {
    const pulse = () => chrome.runtime.getPlatformInfo().catch(() => {});
    pulse();
    awakeTimer = setInterval(pulse, KEEP_AWAKE_MS);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--awakeHolds === 0) {
      clearInterval(awakeTimer);
      awakeTimer = null;
    }
  };
}

async function awake(work) {
  const release = keepAwake();
  try {
    return await work();
  } finally {
    release();
  }
}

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
    // O probe grava o clone do track que o Meet transmite — que já é o device
    // certo por definição.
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
    awake(() => engine.runTranscription(sessionId)); // roda solto, como o post() do Chrome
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
   * A event page renasceu no meio de uma gravação (o probe na página nem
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

  /**
   * O que um background anterior deixou pela metade (ver lib/recovery.js).
   * Aqui o motor mora neste mesmo contexto, então nada está rodando: transcrição
   * interrompida volta a rodar, gravação órfã vira arquivo e transcrição.
   */
  async recover(activeId = null) {
    let sessions = [];
    try {
      sessions = await listSessions();
    } catch (err) {
      console.error("[meet-whisper] recuperação: não deu pra listar as sessões:", err);
      return;
    }
    const plan = planRecovery(sessions, activeId);
    if (plan.length === 0) return;
    console.warn(`[meet-whisper] recuperação: ${plan.length} sessão(ões) interrompida(s)`, plan);
    const { autoTranscribe } = await getSettings().catch(() => ({ autoTranscribe: true }));
    const release = keepAwake();
    try {
      await this.runRecovery(plan, autoTranscribe);
    } finally {
      release();
    }
  },

  async runRecovery(plan, autoTranscribe) {
    for (const item of plan) {
      try {
        await appendCaptureEvent(item.id, { type: "recovered", action: item.action });
        if (item.action === "giveUp") {
          const why = "A transcrição foi interrompida antes de terminar. Tente de novo pelo ícone da extensão.";
          // Era uma transcrição refeita: a anterior continua valendo.
          if (item.hadTranscript) await markRetranscribeFailed(item.id, why);
          else await markFailed(item.id, why);
          continue;
        }
        if (item.action === "closeRecording") {
          await markStopped(item.id, "auto", "A gravação foi interrompida (o navegador ou a extensão reiniciou)");
          continue;
        }
        if (item.action === "finishRecording") {
          const s = await getSession(item.id);
          await updateSession(item.id, { resumes: item.resumes + 1 });
          await markStopped(item.id, "auto", "A gravação foi interrompida (o navegador ou a extensão reiniciou)");
          await engine.saveAudio(item.id).catch((e) => console.error("[meet-whisper] recuperação: áudio não salvou:", e));
          // Uma por vez: decodificar várias reuniões longas juntas estoura a memória.
          if (autoTranscribe && s) await engine.runTranscription(item.id);
          continue;
        }
        await updateSession(item.id, { resumes: item.resumes + 1 });
        await engine.runTranscription(item.id);
      } catch (err) {
        console.error(`[meet-whisper] recuperação da sessão ${item.id} falhou:`, err);
      }
    }
  },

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
