import { createSession, getSession, listSessions, updateSession, deleteSession } from "./lib/db.js";

const OFFSCREEN_URL = "offscreen.html";

const state = {
  sessionId: null,
  tabId: null,
  startedAt: null,
  lastAck: null,
  recording: false,
  badgeTimer: null,
  modelProgress: null,
  activeSpeakers: new Set(),
  knownSpeakers: new Map(), // name -> last seen ts
};

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (contexts.length > 0) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["USER_MEDIA"],
    justification: "Capturar áudio do Meet e transcrever localmente via WebGPU.",
  });
}

async function startRecording(tabId, meetUrl) {
  if (state.recording) return { ok: false, error: "já gravando" };

  // tabCapture.getMediaStreamId TEM que ser chamado antes de qualquer await,
  // enquanto o user gesture (clique no popup) ainda está vivo.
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

  await ensureOffscreen();
  await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "start",
    streamId,
    sessionId: id,
  });
  chrome.runtime.sendMessage({ target: "offscreen", type: "warmModel" }).catch(() => {});
  chrome.tabs.sendMessage(tabId, { target: "content", type: "recordingStarted" }).catch(() => {});

  notify("Gravação iniciada", "A reunião está sendo gravada localmente.");
  startBadgeLoop();
  return { ok: true, sessionId: id };
}

async function findMeetTab() {
  const tabs = await chrome.tabs.query({ url: "https://meet.google.com/*" });
  const active = tabs.find((t) => t.active) || tabs[0];
  return active || null;
}

async function stopRecording() {
  if (!state.recording) return { ok: false };
  const sid = state.sessionId;
  state.activeSpeakers.clear();
  state.knownSpeakers.clear();
  await chrome.runtime.sendMessage({ target: "offscreen", type: "stop" }).catch(() => {});
  state.recording = false;
  stopBadgeLoop();
  chrome.action.setBadgeText({ text: "" });
  await updateSession(sid, { status: "stopped", stoppedAt: Date.now() });

  chrome.runtime.sendMessage({ target: "offscreen", type: "transcribe", id: sid }).catch(() => {});
  notify("Gravação parada", "Transcrição iniciada (rodando no browser).");
  return { ok: true, sessionId: sid };
}

function startBadgeLoop() {
  chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
  state.badgeTimer = setInterval(() => {
    const elapsed = Math.floor((Date.now() - state.startedAt) / 1000);
    const h = Math.floor(elapsed / 3600);
    const m = Math.floor((elapsed % 3600) / 60);
    const s = elapsed % 60;
    const pad = (n) => String(n).padStart(2, "0");
    // Badge tem espaço pra ~4 chars: 12:34 ou 1h2 quando passa de 1h
    const badgeText = h > 0 ? `${h}h${pad(m)}` : `${pad(m)}:${pad(s)}`;
    chrome.action.setBadgeText({ text: badgeText });
    const sinceAck = Date.now() - (state.lastAck || 0);
    const stalled = sinceAck > 15000;
    chrome.action.setBadgeBackgroundColor({ color: stalled ? "#fbbc04" : "#d93025" });
    const fullTime = h > 0
      ? `${h}:${pad(m)}:${pad(s)}`
      : `${pad(m)}:${pad(s)}`;
    chrome.action.setTitle({
      title: stalled
        ? `Meet Whisper — Gravando ${fullTime} (atenção: salvamento atrasado)`
        : `Meet Whisper — Gravando ${fullTime}`,
    });
    if (state.tabId) {
      chrome.tabs.sendMessage(state.tabId, {
        target: "content",
        type: "status",
        recording: true,
        sessionId: state.sessionId,
        startedAt: state.startedAt,
        lastAck: state.lastAck,
        stalled,
      }).catch(() => {});
    }
  }, 1000);
}

function stopBadgeLoop() {
  if (state.badgeTimer) clearInterval(state.badgeTimer);
  state.badgeTimer = null;
  chrome.action.setBadgeText({ text: "" });
  chrome.action.setTitle({ title: "Meet Whisper" });
}

function notify(title, message) {
  const iconUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  chrome.notifications.create({ type: "basic", iconUrl, title, message }, () => void chrome.runtime.lastError);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== "background") return;
  (async () => {
    try {
      if (msg.type === "start") {
        const tabId = msg.tabId ?? sender.tab?.id;
        const meetUrl = msg.meetUrl ?? sender.tab?.url ?? "";
        sendResponse(await startRecording(tabId, meetUrl));
      } else if (msg.type === "openPopup") {
        try {
          await chrome.action.openPopup();
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, error: String(e) });
        }
      } else if (msg.type === "findMeetTab") {
        sendResponse(await findMeetTab());
      } else if (msg.type === "stop") {
        sendResponse(await stopRecording());
      } else if (msg.type === "status") {
        sendResponse({
          recording: state.recording,
          sessionId: state.sessionId,
          startedAt: state.startedAt,
          lastAck: state.lastAck,
          modelProgress: state.modelProgress,
          activeSpeakers: [...state.activeSpeakers],
          knownSpeakers: [...state.knownSpeakers.entries()].map(([name, ts]) => ({ name, lastSeen: ts })),
        });
      } else if (msg.type === "listSessions") {
        sendResponse(await listSessions());
      } else if (msg.type === "getSession") {
        sendResponse(await getSession(msg.id));
      } else if (msg.type === "deleteSession") {
        await deleteSession(msg.id);
        sendResponse({ ok: true });
      } else if (msg.type === "speakers") {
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
        sendResponse({ ok: true });
      } else if (msg.type === "chunkAck") {
        state.lastAck = Date.now();
        sendResponse({ ok: true });
      } else if (msg.type === "modelProgress") {
        state.modelProgress = msg.progress;
        sendResponse({ ok: true });
      } else if (msg.type === "transcriptionDone") {
        notify("Transcrição pronta", "Abra o popup para ver o resultado.");
        sendResponse({ ok: true });
      } else if (msg.type === "transcriptionFailed") {
        notify("Transcrição falhou", msg.error || "Erro desconhecido.");
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: "unknown" });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
  })();
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.action.setBadgeText({ text: "" });
});
