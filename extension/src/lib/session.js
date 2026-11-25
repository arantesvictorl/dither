// A Sessão: o ciclo de vida de uma gravação, do primeiro chunk à transcrição.
//
// Duas metades, um dono só:
//
//  1. O registro — o que fica no IndexedDB. As transições de status
//     (recording → stopped → transcribing → done|failed) só acontecem por aqui;
//     nenhum contexto escreve `status` na mão.
//  2. A gravação viva — o estado que só existe enquanto se grava (aba, relógio,
//     falas ativas, watchdog de fim de reunião). Roda no background, mas não
//     depende dele: recebe relógio, storage e timer, então dá pra rodar num teste.

import { createSession, updateSession, saveTranscript } from "./db.js";

export const STATUS = {
  RECORDING: "recording",
  STOPPED: "stopped",
  TRANSCRIBING: "transcribing",
  DONE: "done",
  FAILED: "failed",
};

// === O registro ===

export function beginRecord({ id, meetUrl, meetName, startedAt }) {
  return createSession({
    id,
    meetUrl,
    meetName: meetName || null,
    startedAt,
    status: STATUS.RECORDING,
    chunkCount: 0,
    lastAckAt: null,
  });
}

// O t=0 do áudio — que NÃO é o `startedAt` da Sessão (o clique). Entre um e outro
// acontecem a criação do documento offscreen, o tabCapture e a abertura do mic (que
// pode tentar vários devices em sequência): de ~100 ms a vários segundos.
//
// Os eventos de Fala vêm em relógio de parede e os trechos da transcrição vêm em
// segundos desde o início do áudio. Alinhar contra o `startedAt` adiantava TODAS as
// falas por esse delta. É contra este relógio que `align.js` cruza os dois.
export function markAudioStarted(id, audioStartedAt) {
  return updateSession(id, { audioStartedAt });
}

// `stopDetail` é o porquê em texto ("A reunião terminou", "A aba da reunião foi
// fechada"...): `stopReason` só diz manual/auto, e uma gravação que parou no
// meio da reunião precisa contar qual gatilho disparou.
export function markStopped(id, stopReason = null, stopDetail = null) {
  return updateSession(id, { status: STATUS.STOPPED, stoppedAt: Date.now(), stopReason, stopDetail });
}

// `transcribeStartedAt` é o que diz à recuperação se uma transcrição
// interrompida é recente: a reunião pode ser de semanas atrás e a transcrição
// (refeita) de agora há pouco.
export function markTranscribing(id) {
  return updateSession(id, { status: STATUS.TRANSCRIBING, error: null, transcribeStartedAt: Date.now() });
}

// O texto vai pra store de transcripts (não pro registro da sessão): a lista do
// popup lê todas as sessões a cada refresh, e não pode pagar o peso do texto.
// No registro fica só o segmentCount, que é o que a lista mostra.
export async function markTranscribed(id, transcript) {
  await saveTranscript(id, transcript);
  return updateSession(id, {
    status: STATUS.DONE,
    finishedAt: Date.now(),
    segmentCount: transcript?.segments?.length ?? 0,
  });
}

export function markFailed(id, error) {
  return updateSession(id, { status: STATUS.FAILED, error: String(error) });
}

// Uma transcrição REFEITA que falhou não apaga a anterior: a Sessão volta a
// "pronta" com a transcrição que já tinha, e o erro fica registrado.
export function markRetranscribeFailed(id, error) {
  return updateSession(id, { status: STATUS.DONE, error: String(error) });
}

// === A gravação viva ===

// Sem heartbeat "em call" por esse tempo → considera a reunião encerrada.
// Precisa ser > 60s: abas ocultas têm timers throttled pra 1x/min, então o
// heartbeat do content script pode chegar nesse ritmo.
export const MEETING_END_WATCHDOG_MS = 75_000;
const WATCHDOG_TICK_MS = 5_000;

// O subconjunto que precisa sobreviver a um restart do service worker (MV3 mata
// o SW ocioso). Falas e timers são voláteis de propósito.
const PERSISTED = ["sessionId", "tabId", "startedAt", "lastAck", "recording", "lastInCallAt", "sawInCall", "lastMeetingName"];

/**
 * @param onMeetingEnded chamado pelo watchdog quando os heartbeats somem —
 *        é aqui que o background para a gravação.
 */
export function createRecordingState({
  now = () => Date.now(),
  storage = chrome.storage.session,
  setTimer = (fn, ms) => setInterval(fn, ms),
  clearTimer = (t) => clearInterval(t),
  onMeetingEnded = () => {},
} = {}) {
  const s = {
    sessionId: null,
    tabId: null,
    startedAt: null,
    lastAck: null,
    recording: false,
    lastInCallAt: null,
    sawInCall: false, // o watchdog só arma depois da 1ª confirmação de call ativa
    lastMeetingName: null,
  };
  const activeSpeakers = new Set();
  const knownSpeakers = new Map(); // nome → última fala
  const seenInCall = new Set(); // abas que já confirmaram estar numa call
  const namesByTab = new Map(); // aba → o nome da reunião que ela mandou por último
  let watchdog = null;

  function persist() {
    const snap = {};
    for (const k of PERSISTED) snap[k] = s[k];
    Promise.resolve(storage.set({ recState: snap })).catch(() => {});
  }

  function checkMeetingEnd() {
    if (!s.recording || !s.sawInCall) return false;
    if (now() - s.lastInCallAt > MEETING_END_WATCHDOG_MS) {
      onMeetingEnded();
      return true;
    }
    return false;
  }

  function startWatchdog() {
    if (watchdog) return;
    watchdog = setTimer(checkMeetingEnd, WATCHDOG_TICK_MS);
  }

  function stopWatchdog() {
    if (watchdog) clearTimer(watchdog);
    watchdog = null;
  }

  return {
    // Reidrata depois de um restart do SW. Toda entrada (mensagem, atalho, evento
    // de aba) espera isso antes de decidir com base em `recording`.
    async restore() {
      try {
        const { recState } = await storage.get("recState");
        if (recState?.recording) {
          Object.assign(s, recState);
          startWatchdog();
        }
      } catch {}
    },

    isRecording: () => s.recording,
    isRecordingTab: (tabId) => s.recording && s.tabId === tabId,
    sessionId: () => s.sessionId,
    tabId: () => s.tabId,
    startedAt: () => s.startedAt,
    // O nome que ESTA aba mandou. Com um Meet e um Teams abertos, o último sinal
    // de vida antes de gravar pode ser o da outra aba, e a Sessão sairia com o
    // nome dela. Sem nome da aba (o service worker acabou de acordar), vale o
    // último que chegou.
    meetingName: (tabId) => (tabId != null && namesByTab.has(tabId) ? namesByTab.get(tabId) : s.lastMeetingName),
    elapsedSec: () => Math.floor((now() - s.startedAt) / 1000),
    // O último chunk demorou demais pra ser salvo: sinal de que o disco (ou o
    // offscreen) está engasgando.
    isStalled: (limitMs = 15_000) => now() - (s.lastAck || 0) > limitMs,

    begin({ sessionId, tabId, startedAt = now() }) {
      s.sessionId = sessionId;
      s.tabId = tabId;
      s.startedAt = startedAt;
      s.lastAck = startedAt;
      s.recording = true;
      s.lastInCallAt = startedAt;
      s.sawInCall = false;
      persist();
      startWatchdog();
    },

    end() {
      const sessionId = s.sessionId;
      s.recording = false;
      s.sawInCall = false;
      s.lastInCallAt = null;
      activeSpeakers.clear();
      knownSpeakers.clear();
      persist();
      stopWatchdog();
      return sessionId;
    },

    // Falha ao iniciar a captura: desfaz o begin sem passar por stop.
    // `forget` é pra tentativa cujo registro vai ser apagado: sem o id, as
    // falas que o content script ainda mandar não viram linhas de uma Sessão
    // que não existe mais.
    abandon({ forget = false } = {}) {
      s.recording = false;
      if (forget) s.sessionId = null;
      persist();
      stopWatchdog();
    },

    ackChunk() {
      s.lastAck = now();
      persist();
    },

    // O sinal de vida do content script. `firstInCall` é true só na primeira vez
    // que uma aba confirma estar numa call — é o gancho do pré-aquecimento e do
    // aviso "pronto pra gravar".
    heartbeat({ tabId, inCall, meetingName }) {
      if (meetingName !== undefined) {
        s.lastMeetingName = meetingName || null;
        if (tabId != null) namesByTab.set(tabId, meetingName || null);
      }

      let firstInCall = false;
      if (s.recording) {
        if (tabId === s.tabId && inCall) {
          s.lastInCallAt = now();
          s.sawInCall = true;
          persist();
        }
      } else if (inCall && tabId != null && !seenInCall.has(tabId)) {
        seenInCall.add(tabId);
        firstInCall = true;
      }

      return {
        firstInCall,
        recording: s.recording && tabId === s.tabId,
        anyRecording: s.recording,
        startedAt: s.startedAt,
      };
    },

    forgetTab(tabId) {
      seenInCall.delete(tabId);
      namesByTab.delete(tabId);
    },

    // A mesma checagem do timer interno, exposta pro alarm de backup do
    // background: o setInterval morre com o service worker, mas o chrome.alarms
    // sobrevive — se a aba travar e os heartbeats sumirem junto, é o alarm que
    // acorda o SW e encerra a sessão órfã.
    checkMeetingEnd,

    applySpeakerEvents(events) {
      for (const ev of events) {
        if (ev.type === "start") {
          activeSpeakers.add(ev.speaker);
          knownSpeakers.set(ev.speaker, ev.ts_ms);
        } else if (ev.type === "stop") {
          activeSpeakers.delete(ev.speaker);
        }
      }
    },

    snapshot() {
      return {
        recording: s.recording,
        sessionId: s.sessionId,
        startedAt: s.startedAt,
        lastAck: s.lastAck,
        activeSpeakers: [...activeSpeakers],
        knownSpeakers: [...knownSpeakers.entries()].map(([name, lastSeen]) => ({ name, lastSeen })),
      };
    },
  };
}
