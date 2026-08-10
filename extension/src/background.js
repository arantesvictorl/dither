// Adapter dos eventos do Chrome (mensagens, atalho, abas) para a Sessão.
//
// Aqui não mora regra: o ciclo de vida da gravação está em lib/session.js, o
// vocabulário das mensagens em lib/bus.js, o que é uma reunião em lib/meet.js.
// O que sobra é efeito — tabCapture, documento offscreen, notificação, ícone.

import { beginRecord, markStopped, markFailed, createRecordingState } from "./lib/session.js";
import { serve, call, post, callTab, BACKGROUND, OFFSCREEN, HEARTBEAT_PORT } from "./lib/bus.js";
import { isMeetingUrl } from "./lib/meet.js";

const OFFSCREEN_URL = "offscreen.html";
// Backup do watchdog da Sessão: o setInterval dela morre com o service worker e
// os heartbeats morrem com o content script. O alarm sobrevive aos dois.
const WATCHDOG_ALARM = "meeting-watchdog";

const rec = createRecordingState({
  onMeetingEnded: () => autoStop("Reunião terminou"),
});

// Estado que não é da Sessão: progresso do modelo, atalho atual, timers do ícone.
let modelProgress = null;
let shortcut = "";
let warmRequested = false;

// O mic que o Meet transmite em cada aba ({ label, muted }), reportado pelo
// probe via content script. Volátil de propósito: o heartbeat repõe em 1s
// após restart do SW, e no pior caso a captura cai no fallback de sempre.
const meetMicByTab = new Map();

// Reidrata a Sessão após restart do service worker. Toda entrada espera isso
// antes de decidir se está gravando.
let restorePromise = null;
function restored() {
  if (!restorePromise) {
    restorePromise = (async () => {
      await rec.restore();
      if (rec.isRecording()) {
        startBadgeLoop();
        chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
      } else {
        // O texto do badge sobrevive ao restart do SW; os timers que o limpariam,
        // não. Sem isto, o "●" do aviso "pronto pra gravar" pode ficar preso.
        chrome.action.setBadgeText({ text: "" });
        chrome.action.setTitle({ title: "Meet Whisper" });
      }
      try {
        const { modelProgress: savedProgress } = await chrome.storage.session.get("modelProgress");
        if (savedProgress) modelProgress = savedProgress;
      } catch {}
      try {
        const commands = await chrome.commands.getAll();
        shortcut = commands.find((c) => c.name === "toggle-recording")?.shortcut || "";
      } catch {}
    })();
  }
  return restorePromise;
}

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (contexts.length > 0) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["USER_MEDIA"],
    justification: "Capturar áudio do Meet e transcrever localmente via WebGPU.",
  });
}

// Pré-aquece offscreen + modelo Whisper assim que o user entra numa reunião,
// pra que "Iniciar gravação" não pague a latência de carregar o modelo.
function warmUp() {
  if (warmRequested) return;
  warmRequested = true;
  ensureOffscreen()
    .then(() => post(OFFSCREEN, "warmModel"))
    .catch(() => {});
}

async function startRecording(tabId, meetUrl, captureMic = true, micDeviceId = null) {
  if (rec.isRecording()) return { ok: false, error: "já gravando" };
  if (tabId == null) return { ok: false, error: "aba do Meet não encontrada" };
  stopReadyBadge();

  // tabCapture exige que a aba alvo seja a ativa da janela focada quando
  // pegamos o stream — senão "Extension has not been invoked for the current page".
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && !tab.active) await chrome.tabs.update(tabId, { active: true });
    if (tab?.windowId) {
      const win = await chrome.windows.get(tab.windowId);
      if (!win.focused) await chrome.windows.update(tab.windowId, { focused: true });
    }
  } catch {}

  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });

  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const startedAt = Date.now();
  await beginRecord({ id, meetUrl, meetName: rec.meetingName(), startedAt });
  rec.begin({ sessionId: id, tabId, startedAt });

  await ensureOffscreen();
  const meetMic = meetMicByTab.get(tabId) || null;
  const res = await call(OFFSCREEN, "start", {
    streamId,
    sessionId: id,
    captureMic,
    micDeviceId,
    meetMicLabel: meetMic?.label ?? null,
    meetMicMuted: meetMic?.muted ?? false,
  });
  if (!res?.ok) {
    rec.abandon();
    const error = res?.error || "falha ao iniciar captura";
    await markFailed(id, error);
    return { ok: false, error };
  }
  post(OFFSCREEN, "warmModel");
  callTab(tabId, "recordingStarted", { startedAt });

  const micNote = captureMic && !res.micOk
    ? "SEM microfone (permita o acesso pelo popup da extensão)."
    : "A reunião está sendo gravada localmente.";
  notify("Gravação iniciada", micNote);
  startBadgeLoop();
  chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
  return { ok: true, sessionId: id };
}

async function stopRecording(reason = null) {
  if (!rec.isRecording()) return { ok: false };
  const tabId = rec.tabId();
  const sid = rec.end();

  stopBadgeLoop();
  chrome.alarms.clear(WATCHDOG_ALARM);
  await call(OFFSCREEN, "stop");
  await markStopped(sid, reason);
  callTab(tabId, "recordingStopped");

  post(OFFSCREEN, "transcribe", { id: sid });
  notify("Gravação parada", "Transcrição iniciada (rodando no browser).");
  return { ok: true, sessionId: sid };
}

async function autoStop(title) {
  notify(title, "Gravação parada automaticamente.");
  return stopRecording("auto").catch((e) => console.error("[meet-whisper] auto-stop failed:", e));
}

async function findMeetTab() {
  const tabs = await chrome.tabs.query({ url: "https://meet.google.com/*" });
  return tabs.find((t) => t.active) || tabs[0] || null;
}

// === Ícone / badge ===
// Só UI: lê o snapshot da Sessão, não decide nada. O watchdog de fim de reunião
// mora na Sessão, com timer próprio — não depende mais deste intervalo.

const ICON_DEFAULT = {
  16: "icons/icon16.png",
  32: "icons/icon32.png",
  48: "icons/icon48.png",
  128: "icons/icon128.png",
};
const ICON_REC = {
  16: "icons/icon-rec16.png",
  32: "icons/icon-rec32.png",
  48: "icons/icon-rec48.png",
  128: "icons/icon-rec128.png",
};

let badgeTimer = null;
let readyBadgeTimer = null;

function startBadgeLoop() {
  if (badgeTimer) return;
  chrome.action.setIcon({ path: ICON_REC }).catch(() => {});
  badgeTimer = setInterval(() => {
    const elapsed = fmtHMS(rec.elapsedSec());
    chrome.action.setTitle({
      title: rec.isStalled()
        ? `Meet Whisper — Gravando ${elapsed} (atenção: salvamento atrasado)`
        : `Meet Whisper — Gravando ${elapsed}`,
    });
  }, 1000);
}

function stopBadgeLoop() {
  if (badgeTimer) clearInterval(badgeTimer);
  badgeTimer = null;
  chrome.action.setBadgeText({ text: "" });
  chrome.action.setIcon({ path: ICON_DEFAULT }).catch(() => {});
  chrome.action.setTitle({ title: "Meet Whisper" });
}

function fmtHMS(totalSec) {
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

// "Ready badge": pisca um ● discreto quando o user entra numa reunião,
// lembrando de clicar no ícone (tabCapture exige um gesto no ícone/atalho).
function startReadyBadge() {
  if (readyBadgeTimer || rec.isRecording()) return;
  chrome.action.setBadgeBackgroundColor({ color: "#1a73e8" });
  chrome.action.setTitle({ title: "Meet Whisper — clique pra iniciar gravação" });
  let on = true;
  chrome.action.setBadgeText({ text: "●" });
  readyBadgeTimer = setInterval(() => {
    on = !on;
    chrome.action.setBadgeText({ text: on ? "●" : "" });
  }, 700);
  // Para depois de 30s pra não ficar piscando pra sempre.
  setTimeout(() => stopReadyBadge(), 30_000);
}

function stopReadyBadge() {
  if (readyBadgeTimer) clearInterval(readyBadgeTimer);
  readyBadgeTimer = null;
  if (!rec.isRecording()) {
    chrome.action.setBadgeText({ text: "" });
    chrome.action.setTitle({ title: "Meet Whisper" });
  }
}

function notify(title, message) {
  const iconUrl = chrome.runtime.getURL("icons/icon128.png");
  chrome.notifications.create({ type: "basic", iconUrl, title, message }, () => void chrome.runtime.lastError);
}

// === Mensagens ===

serve(BACKGROUND, {
  start: async (msg, sender) => {
    await restored();
    const tabId = msg.tabId ?? sender.tab?.id;
    const meetUrl = msg.meetUrl ?? sender.tab?.url ?? "";
    return startRecording(tabId, meetUrl, msg.captureMic !== false, msg.micDeviceId ?? null);
  },

  stop: async () => {
    await restored();
    return stopRecording("manual");
  },

  status: async () => {
    await restored();
    return { ...rec.snapshot(), modelProgress };
  },

  meetingEnded: async (msg, sender) => {
    await restored();
    if (rec.isRecordingTab(sender.tab?.id)) await autoStop("Reunião terminou");
  },

  // O offscreen viu a captura morrer por baixo (aba travou, MediaRecorder
  // errou): não adianta continuar "gravando" silêncio.
  captureLost: async () => {
    await restored();
    if (rec.isRecording()) await autoStop("Captura interrompida");
  },

  micLost: async () => {
    await restored();
    if (rec.isRecording()) notify("Microfone desconectado", "A gravação continua só com o áudio da aba.");
  },

  // O usuário (des)mutou na reunião: a gravação acompanha, silenciando ou
  // reativando o ramo do mic — o que os participantes ouvem é a referência.
  meetMicMuted: async (msg, sender) => {
    await restored();
    const tabId = sender.tab?.id;
    if (tabId != null) {
      meetMicByTab.set(tabId, { ...(meetMicByTab.get(tabId) || { label: "" }), muted: msg.muted });
    }
    if (rec.isRecordingTab(tabId)) return call(OFFSCREEN, "setMicMuted", { muted: msg.muted });
  },

  speakers: async (msg) => {
    await restored();
    const sessionId = rec.sessionId();
    if (!sessionId) return { ok: true };
    rec.applySpeakerEvents(msg.events);
    await ensureOffscreen();
    return call(OFFSCREEN, "appendSpeakers", { sessionId, events: msg.events });
  },

  chunkAck: async () => {
    await restored();
    rec.ackChunk();
  },

  // Espelhado em storage.session: a variável morre com o SW, e sem ela o popup
  // voltaria a dizer "não carregado" com o modelo já pronto na GPU do offscreen.
  modelProgress: (msg) => {
    modelProgress = msg.progress;
    chrome.storage.session.set({ modelProgress: msg.progress }).catch(() => {});
  },

  transcriptionDone: () => notify("Transcrição pronta", "Abra o popup para ver o resultado."),
  transcriptionFailed: (msg) => notify("Transcrição falhou", msg.error || "Erro desconhecido."),

  findMeetTab: () => findMeetTab(),
});

// === Heartbeat (port) ===
// O sinal de vida do content script chega por um port de longa duração: 1 msg/s
// por sendMessage criaria um canal novo a cada tick. Alimenta o watchdog da
// Sessão e o aviso de "pronto pra gravar"; a resposta volta pelo mesmo port.

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== HEARTBEAT_PORT) return;
  const tabId = port.sender?.tab?.id;

  port.onMessage.addListener(async (msg) => {
    await restored();
    if (msg.meetMic) meetMicByTab.set(tabId, msg.meetMic);
    const hb = rec.heartbeat({ tabId, inCall: msg.inCall, meetingName: msg.meetingName });
    if (hb.firstInCall) {
      warmUp();
      startReadyBadge();
    }
    try {
      port.postMessage({ recording: hb.recording, anyRecording: hb.anyRecording, shortcut });
    } catch {} // a aba fechou entre a mensagem e a resposta
  });

  // Só o content script morrendo derruba o port deste lado (o SW que morre leva
  // este listener junto e nunca chega aqui). Cobre o que tabs.onRemoved não
  // cobre: renderer crash e descarte da aba.
  port.onDisconnect.addListener(async () => {
    void chrome.runtime.lastError;
    await restored();
    if (rec.isRecordingTab(tabId)) await autoStop("Conexão com a aba perdida");
  });
});

// === Eventos do Chrome ===

// Atalho de teclado: conta como "invocação" da extensão, então o tabCapture
// funciona sem precisar abrir o popup. Só vale pra aba ativa.
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-recording") return;
  await restored();
  if (rec.isRecording()) {
    await stopRecording("manual");
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || !isMeetingUrl(tab.url)) {
    notify("Meet Whisper", "Deixe a aba da reunião do Meet ativa e use o atalho de novo.");
    return;
  }
  const { captureMic = true, micDeviceId = null } = await chrome.storage.local.get(["captureMic", "micDeviceId"]);
  const res = await startRecording(tab.id, tab.url, captureMic, micDeviceId).catch((e) => ({ ok: false, error: String(e) }));
  if (!res.ok) notify("Não deu pra iniciar", res.error || "Erro desconhecido.");
});

// Aba do Meet fechada durante a gravação → para na hora.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await restored();
  const wasRecording = rec.isRecordingTab(tabId);
  rec.forgetTab(tabId);
  meetMicByTab.delete(tabId);
  if (wasRecording) await autoStop("Aba do Meet fechada");
});

// Navegou pra fora da reunião (o Meet troca de URL ao sair da call em alguns
// fluxos) → para na hora, sem esperar o watchdog.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url) return;
  await restored();
  const leftMeeting = rec.isRecordingTab(tabId) && !isMeetingUrl(changeInfo.url);
  rec.forgetTab(tabId);
  if (leftMeeting) await autoStop("Saiu da reunião");
});

// O tick do watchdog que sobrevive ao SW dormir: acorda, reidrata e checa se os
// heartbeats "em call" sumiram há tempo demais.
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== WATCHDOG_ALARM) return;
  await restored();
  if (!rec.isRecording()) {
    chrome.alarms.clear(WATCHDOG_ALARM);
    return;
  }
  rec.checkMeetingEnd();
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.action.setBadgeText({ text: "" });
});

restored();
