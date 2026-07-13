import { createSession, getSession, listSessions, updateSession, deleteSession } from "./lib/db.js";

const OFFSCREEN_URL = "offscreen.html";
const MEETING_URL_RE = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(\?|$|\/)/i;

// Sem heartbeat "em call" por esse tempo → considera a reunião encerrada.
// Precisa ser > 60s: abas ocultas têm timers throttled pra 1x/min, então o
// heartbeat do content script pode chegar nesse ritmo.
const MEETING_END_WATCHDOG_MS = 75_000;

// Estado em memória. O subconjunto necessário pra sobreviver a um restart do
// service worker (MV3 mata o SW ocioso) é espelhado em chrome.storage.session.
const state = {
  sessionId: null,
  tabId: null,
  startedAt: null,
  lastAck: null,
  recording: false,
  lastInCallAt: null, // último heartbeat com inCall=true da aba gravada
  sawInCall: false, // watchdog só arma depois da 1ª confirmação de call ativa
  lastMeetingName: null,
  // volátil (não persiste):
  badgeTimer: null,
  readyBadgeTimer: null,
  modelProgress: null,
  activeSpeakers: new Set(),
  knownSpeakers: new Map(), // name -> last seen ts
  warmRequested: false,
  nudgedTabs: new Set(), // abas que já receberam o badge "pronto pra gravar"
  shortcut: "", // atalho de teclado atual, exibido no aviso da página
};

const PERSISTED_KEYS = ["sessionId", "tabId", "startedAt", "lastAck", "recording", "lastInCallAt", "sawInCall", "lastMeetingName"];

function persistState() {
  const snap = {};
  for (const k of PERSISTED_KEYS) snap[k] = state[k];
  chrome.storage.session.set({ recState: snap }).catch(() => {});
}

// Reidrata o estado após restart do SW. Toda entrada (mensagem, atalho,
// eventos de aba) espera isso antes de decidir com base em state.recording.
let restorePromise = null;
function restored() {
  if (!restorePromise) {
    restorePromise = (async () => {
      try {
        const { recState } = await chrome.storage.session.get("recState");
        if (recState?.recording) {
          Object.assign(state, recState);
          startBadgeLoop();
        }
      } catch {}
      try {
        const commands = await chrome.commands.getAll();
        state.shortcut = commands.find((c) => c.name === "toggle-recording")?.shortcut || "";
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
  if (state.warmRequested) return;
  state.warmRequested = true;
  ensureOffscreen()
    .then(() => chrome.runtime.sendMessage({ target: "offscreen", type: "warmModel" }))
    .catch(() => {});
}

async function startRecording(tabId, meetUrl, captureMic = true, micDeviceId = null) {
  if (state.recording) return { ok: false, error: "já gravando" };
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

  const streamId = await new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (sid) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(sid);
    });
  });

  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const startedAt = Date.now();
  await createSession({
    id,
    meetUrl,
    meetName: state.lastMeetingName || null,
    startedAt,
    status: "recording",
    chunkCount: 0,
    lastAckAt: null,
  });

  state.sessionId = id;
  state.tabId = tabId;
  state.startedAt = startedAt;
  state.lastAck = startedAt;
  state.recording = true;
  state.lastInCallAt = startedAt;
  state.sawInCall = false;
  persistState();

  await ensureOffscreen();
  const res = await chrome.runtime
    .sendMessage({ target: "offscreen", type: "start", streamId, sessionId: id, captureMic, micDeviceId })
    .catch((e) => ({ ok: false, error: String(e) }));
  if (!res?.ok) {
    state.recording = false;
    persistState();
    await updateSession(id, { status: "failed", error: res?.error || "falha ao iniciar captura" });
    return { ok: false, error: res?.error || "falha ao iniciar captura" };
  }
  chrome.runtime.sendMessage({ target: "offscreen", type: "warmModel" }).catch(() => {});
  chrome.tabs.sendMessage(tabId, { target: "content", type: "recordingStarted", startedAt }).catch(() => {});

  const micNote = captureMic && !res.micOk
    ? "SEM microfone (permita o acesso pelo popup da extensão)."
    : "A reunião está sendo gravada localmente.";
  notify("Gravação iniciada", micNote);
  startBadgeLoop();
  return { ok: true, sessionId: id };
}

async function stopRecording(reason = null) {
  if (!state.recording) return { ok: false };
  const sid = state.sessionId;
  const tabId = state.tabId;
  state.recording = false;
  state.sawInCall = false;
  state.lastInCallAt = null;
  state.activeSpeakers.clear();
  state.knownSpeakers.clear();
  persistState();

  stopBadgeLoop();
  await chrome.runtime.sendMessage({ target: "offscreen", type: "stop" }).catch(() => {});
  await updateSession(sid, { status: "stopped", stoppedAt: Date.now(), stopReason: reason });
  if (tabId != null) {
    chrome.tabs.sendMessage(tabId, { target: "content", type: "recordingStopped" }).catch(() => {});
  }

  chrome.runtime.sendMessage({ target: "offscreen", type: "transcribe", id: sid }).catch(() => {});
  notify("Gravação parada", "Transcrição iniciada (rodando no browser).");
  return { ok: true, sessionId: sid };
}

async function autoStop(title) {
  notify(title, "Gravação parada automaticamente.");
  return stopRecording("auto").catch((e) => console.error("[meet-whisper] auto-stop failed:", e));
}

async function findMeetTab() {
  const tabs = await chrome.tabs.query({ url: "https://meet.google.com/*" });
  const active = tabs.find((t) => t.active) || tabs[0];
  return active || null;
}

// === Ícone / badge ===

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

function startBadgeLoop() {
  if (state.badgeTimer) return;
  chrome.action.setIcon({ path: ICON_REC }).catch(() => {});
  state.badgeTimer = setInterval(() => {
    const elapsed = Math.floor((Date.now() - state.startedAt) / 1000);
    const sinceAck = Date.now() - (state.lastAck || 0);
    const stalled = sinceAck > 15_000;
    chrome.action.setTitle({
      title: stalled
        ? `Meet Whisper — Gravando ${fmtHMS(elapsed)} (atenção: salvamento atrasado)`
        : `Meet Whisper — Gravando ${fmtHMS(elapsed)}`,
    });

    // Watchdog de fim de reunião: cobre os casos em que o content script
    // morre sem avisar (navegação, aba travada, seletor quebrado no fim).
    if (state.sawInCall && Date.now() - state.lastInCallAt > MEETING_END_WATCHDOG_MS) {
      autoStop("Reunião terminou");
    }
  }, 1000);
}

function stopBadgeLoop() {
  if (state.badgeTimer) clearInterval(state.badgeTimer);
  state.badgeTimer = null;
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
  if (state.readyBadgeTimer || state.recording) return;
  chrome.action.setBadgeBackgroundColor({ color: "#1a73e8" });
  chrome.action.setTitle({ title: "Meet Whisper — clique pra iniciar gravação" });
  let on = true;
  chrome.action.setBadgeText({ text: "●" });
  state.readyBadgeTimer = setInterval(() => {
    on = !on;
    chrome.action.setBadgeText({ text: on ? "●" : "" });
  }, 700);
  // Para depois de 30s pra não ficar piscando pra sempre.
  setTimeout(() => stopReadyBadge(), 30_000);
}

function stopReadyBadge() {
  if (state.readyBadgeTimer) clearInterval(state.readyBadgeTimer);
  state.readyBadgeTimer = null;
  if (!state.recording) {
    chrome.action.setBadgeText({ text: "" });
    chrome.action.setTitle({ title: "Meet Whisper" });
  }
}

function notify(title, message) {
  const iconUrl = chrome.runtime.getURL("icons/icon128.png");
  chrome.notifications.create({ type: "basic", iconUrl, title, message }, () => void chrome.runtime.lastError);
}

// === Mensagens ===

function statusPayload() {
  return {
    recording: state.recording,
    sessionId: state.sessionId,
    startedAt: state.startedAt,
    lastAck: state.lastAck,
    modelProgress: state.modelProgress,
    activeSpeakers: [...state.activeSpeakers],
    knownSpeakers: [...state.knownSpeakers.entries()].map(([name, ts]) => ({ name, lastSeen: ts })),
  };
}

// Heartbeat do content script (1x/s, throttled em aba oculta). É a fonte de
// verdade pro watchdog e pro aviso de "pronto pra gravar".
function onHeartbeat(msg, sender) {
  const tabId = sender.tab?.id;
  if (msg.meetingName !== undefined) state.lastMeetingName = msg.meetingName || null;

  if (state.recording) {
    if (tabId === state.tabId && msg.inCall) {
      state.lastInCallAt = Date.now();
      state.sawInCall = true;
      persistState();
    }
  } else if (msg.inCall && tabId != null && !state.nudgedTabs.has(tabId)) {
    state.nudgedTabs.add(tabId);
    warmUp();
    startReadyBadge();
  }

  return {
    recording: state.recording && tabId === state.tabId,
    anyRecording: state.recording,
    startedAt: state.startedAt,
    shortcut: state.shortcut,
  };
}

const handlers = {
  start: async (msg, sender) => {
    const tabId = msg.tabId ?? sender.tab?.id;
    const meetUrl = msg.meetUrl ?? sender.tab?.url ?? "";
    return startRecording(tabId, meetUrl, msg.captureMic !== false, msg.micDeviceId ?? null);
  },
  stop: () => stopRecording("manual"),
  status: () => statusPayload(),
  heartbeat: (msg, sender) => onHeartbeat(msg, sender),
  meetingEnded: async (msg, sender) => {
    if (state.recording && state.tabId === sender.tab?.id) {
      await autoStop("Reunião terminou");
    }
    return { ok: true };
  },
  speakers: async (msg) => {
    if (!state.sessionId) return { ok: true };
    for (const ev of msg.events) {
      if (ev.type === "start") {
        state.activeSpeakers.add(ev.speaker);
        state.knownSpeakers.set(ev.speaker, ev.ts_ms);
      } else if (ev.type === "stop") {
        state.activeSpeakers.delete(ev.speaker);
      }
    }
    await ensureOffscreen();
    await chrome.runtime.sendMessage({
      target: "offscreen",
      type: "appendSpeakers",
      sessionId: state.sessionId,
      events: msg.events,
    });
    return { ok: true };
  },
  chunkAck: () => {
    state.lastAck = Date.now();
    persistState();
    return { ok: true };
  },
  modelProgress: (msg) => {
    state.modelProgress = msg.progress;
    return { ok: true };
  },
  transcriptionDone: () => {
    notify("Transcrição pronta", "Abra o popup para ver o resultado.");
    return { ok: true };
  },
  transcriptionFailed: (msg) => {
    notify("Transcrição falhou", msg.error || "Erro desconhecido.");
    return { ok: true };
  },
  findMeetTab: () => findMeetTab(),
  listSessions: () => listSessions(),
  getSession: (msg) => getSession(msg.id),
  deleteSession: async (msg) => {
    await deleteSession(msg.id);
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== "background") return;
  (async () => {
    try {
      await restored();
      const handler = handlers[msg.type];
      if (!handler) return sendResponse({ ok: false, error: "unknown" });
      sendResponse(await handler(msg, sender));
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
  })();
  return true;
});

// Atalho de teclado: conta como "invocação" da extensão, então o tabCapture
// funciona sem precisar abrir o popup. Só vale pra aba ativa.
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-recording") return;
  await restored();
  if (state.recording) {
    await stopRecording("manual");
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || !MEETING_URL_RE.test(tab.url || "")) {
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
  state.nudgedTabs.delete(tabId);
  if (state.recording && state.tabId === tabId) {
    await autoStop("Aba do Meet fechada");
  }
});

// Navegou pra fora da reunião (o Meet troca de URL ao sair da call em alguns
// fluxos) → para na hora, sem esperar o watchdog.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url) return;
  await restored();
  state.nudgedTabs.delete(tabId);
  if (state.recording && state.tabId === tabId && !MEETING_URL_RE.test(changeInfo.url)) {
    await autoStop("Saiu da reunião");
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.action.setBadgeText({ text: "" });
});

restored();
