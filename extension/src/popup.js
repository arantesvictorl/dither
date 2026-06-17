import { listSessions, getSession, deleteSession, deleteAllSessions, getChunkBlobs, getStorageUsage } from "./lib/db.js";

const $ = (id) => document.getElementById(id);

const btn = $("action-btn");
const hint = $("hint");

btn.addEventListener("click", onAction);
$("clear-all").addEventListener("click", onClearAll);

async function onClearAll() {
  const sessions = await listSessions();
  if (sessions.length === 0) return;
  const recordingNow = sessions.some((s) => s.status === "recording");
  if (recordingNow) {
    alert("Não dá pra apagar enquanto está gravando. Pare primeiro.");
    return;
  }
  const total = sessions.length;
  if (!confirm(`Apagar ${total} ${total === 1 ? "sessão" : "sessões"} (áudio + transcrição)? Não dá pra desfazer.`)) return;
  await deleteAllSessions();
  refresh();
}

async function ensureMicPermission() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    return { ok: true };
  } catch (e) {
    if (e.name === "NotAllowedError") return { ok: false, error: "blocked" };
    return { ok: false, error: String(e) };
  }
}

function openMicSettings() {
  const id = chrome.runtime.id;
  chrome.tabs.create({ url: `chrome://settings/content/siteDetails?site=chrome-extension://${id}` });
}

async function onAction() {
  const status = await chrome.runtime.sendMessage({ target: "background", type: "status" }).catch(() => null);
  if (status?.recording) {
    btn.disabled = true;
    btn.textContent = "Parando...";
    await chrome.runtime.sendMessage({ target: "background", type: "stop" });
    setTimeout(refresh, 200);
    return;
  }
  const tab = await chrome.runtime.sendMessage({ target: "background", type: "findMeetTab" });
  if (!tab) {
    hint.textContent = "Abra uma reunião do Meet antes.";
    return;
  }
  btn.disabled = true;
  btn.textContent = "Autorizando mic...";
  const mic = await ensureMicPermission();
  if (!mic.ok) {
    if (mic.error === "blocked") {
      hint.innerHTML = `Microfone bloqueado. <a href="#" id="open-mic-settings" style="color:#8ab4f8;">Abrir configurações</a> e mude "Microfone" para "Permitir".`;
      document.getElementById("open-mic-settings")?.addEventListener("click", (ev) => {
        ev.preventDefault();
        openMicSettings();
      });
    } else {
      hint.textContent = `Microfone: ${mic.error}`;
    }
    btn.disabled = false;
    btn.textContent = "Iniciar gravação";
    return;
  }
  btn.textContent = "Iniciando...";
  const res = await chrome.runtime.sendMessage({
    target: "background",
    type: "start",
    tabId: tab.id,
    meetUrl: tab.url,
  });
  if (!res?.ok) {
    hint.textContent = `Erro: ${res?.error || "desconhecido"}`;
    btn.disabled = false;
    btn.textContent = "Iniciar gravação";
    return;
  }
  window.close();
}

async function refresh() {
  const status = await chrome.runtime.sendMessage({ target: "background", type: "status" }).catch(() => null);
  const tab = await chrome.runtime.sendMessage({ target: "background", type: "findMeetTab" }).catch(() => null);

  const hero = $("hero");
  const statusText = $("status-text");
  const meetingUrl = $("meeting-url");
  const timerEl = $("timer");

  hero.classList.remove("recording", "idle", "no-meet");

  if (status?.recording) {
    hero.classList.add("recording");
    statusText.textContent = "GRAVANDO";
    meetingUrl.textContent = tab ? shortenUrl(tab.url) : "Aba do Meet não está mais ativa.";
    timerEl.textContent = fmtHMS(Math.floor((Date.now() - status.startedAt) / 1000));
    btn.disabled = false;
    btn.textContent = "Parar gravação";
    btn.classList.add("stop");
    hint.textContent = "";
    renderSpeakers(status);
  } else {
    btn.classList.remove("stop");
    timerEl.textContent = "";
    if (tab) {
      hero.classList.add("idle");
      statusText.textContent = "Pronto pra gravar";
      meetingUrl.textContent = shortenUrl(tab.url);
      btn.disabled = false;
      btn.textContent = "Iniciar gravação";
      hint.textContent = "Vai capturar áudio da aba do Meet + seu microfone.";
    } else {
      hero.classList.add("no-meet");
      statusText.textContent = "Sem reunião ativa";
      meetingUrl.textContent = "Entre numa reunião do Meet pra começar.";
      btn.disabled = true;
      btn.textContent = "Iniciar gravação";
      hint.textContent = "";
    }
    $("speakers-list").innerHTML = "";
  }

  if (status?.lastAck) {
    $("ack-text").textContent = `${Math.floor((Date.now() - status.lastAck) / 1000)}s atrás`;
  } else {
    $("ack-text").textContent = "—";
  }

  if (status?.modelProgress) {
    const p = status.modelProgress;
    if (p.status === "progress" && p.file) {
      $("model-text").textContent = `${p.file.slice(0, 18)} ${Math.round((p.progress || 0))}%`;
    } else if (p.status === "ready" || p.status === "done") {
      $("model-text").textContent = "carregado";
    } else if (p.status === "download") {
      $("model-text").textContent = `baixando ${p.file?.slice(0, 18) || ""}`;
    } else {
      $("model-text").textContent = p.status || "preparando";
    }
  } else {
    $("model-text").textContent = "não carregado";
  }

  const sessions = await listSessions();
  renderSessions(sessions);

  const clearBtn = $("clear-all");
  clearBtn.disabled = sessions.length === 0 || sessions.some((s) => s.status === "recording");

  const storage = await getStorageUsage();
  if (storage) {
    const mb = (storage.usage / 1024 / 1024).toFixed(1);
    const quotaMb = (storage.quota / 1024 / 1024 / 1024).toFixed(1);
    $("storage-info").textContent = `${mb} MB usados de ${quotaMb} GB disponíveis`;
  } else {
    $("storage-info").textContent = "";
  }
}

function shortenUrl(url) {
  if (!url) return "—";
  return url.replace(/^https:\/\//, "").slice(0, 40);
}

function fmtHMS(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
}

function renderSpeakers(status) {
  const block = $("speakers-block");
  const list = $("speakers-list");
  const known = status.knownSpeakers || [];
  const active = new Set(status.activeSpeakers || []);
  if (known.length === 0) {
    list.innerHTML = `<span style="font-size:11px;color:#9aa0a6;font-style:italic;">aguardando...</span>`;
    return;
  }
  // Ordena por: ativo primeiro, depois por última fala mais recente
  const sorted = [...known].sort((a, b) => {
    const aActive = active.has(a.name) ? 1 : 0;
    const bActive = active.has(b.name) ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return (b.lastSeen || 0) - (a.lastSeen || 0);
  });
  list.innerHTML = "";
  for (const s of sorted) {
    const pill = document.createElement("span");
    pill.className = "speaker-pill" + (active.has(s.name) ? " active" : "");
    pill.innerHTML = `<span class="dot"></span><span>${escapeHtml(s.name)}</span>`;
    list.appendChild(pill);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function renderSessions(sessions) {
  const container = $("sessions");
  container.innerHTML = "";
  if (sessions.length === 0) {
    container.innerHTML = `<div style="font-size:12px;color:#9aa0a6;padding:8px 4px;">Nenhuma sessão ainda.</div>`;
    return;
  }
  for (const s of sessions.slice(0, 10)) {
    const date = new Date(s.startedAt).toLocaleString("pt-BR", {
      day: "2-digit", month: "2-digit",
      hour: "2-digit", minute: "2-digit",
    });
    const mins = s.stoppedAt
      ? Math.round((s.stoppedAt - s.startedAt) / 60000)
      : Math.round((Date.now() - s.startedAt) / 60000);
    const dur = s.audioDurationSec ? `${Math.round(s.audioDurationSec / 60)}m` : `${mins}m`;
    const segs = s.transcript?.segments?.length;
    const div = document.createElement("div");
    div.className = "session";
    const speakerInfo = s.uniqueSpeakerCount != null
      ? `${s.uniqueSpeakerCount} ${s.uniqueSpeakerCount === 1 ? "speaker" : "speakers"}`
      : null;
    div.innerHTML = `
      <div class="session-head">
        <span class="session-date">${date}</span>
        <span class="session-meta">${dur}${segs ? ` · ${segs} trechos` : ""}${speakerInfo ? ` · ${speakerInfo}` : ""}</span>
      </div>
      <div class="session-status status-${s.status}">${labelStatus(s.status)}${s.error ? " — " + s.error : ""}</div>
      <div class="session-actions">
        ${s.status === "done" ? `<a data-sid="${s.id}" data-action="view">Ver</a>` : ""}
        ${s.status === "done" ? `<a data-sid="${s.id}" data-action="download-txt">Baixar .txt</a>` : ""}
        <a data-sid="${s.id}" data-action="download-audio">Baixar áudio</a>
        <a data-sid="${s.id}" data-action="delete" class="danger">Apagar</a>
      </div>
    `;
    container.appendChild(div);
  }
  container.querySelectorAll("a[data-action]").forEach((a) => {
    a.addEventListener("click", () => handleAction(a.dataset.action, a.dataset.sid));
  });
}

function labelStatus(s) {
  return {
    recording: "● Gravando",
    stopped: "Parado",
    transcribing: "Transcrevendo...",
    done: "Pronta",
    failed: "Falhou",
  }[s] || s;
}

async function handleAction(action, sid) {
  if (action === "view") {
    const session = await getSession(sid);
    if (!session?.transcript) {
      alert("Transcrição ainda não está pronta.");
      return;
    }
    const blob = new Blob([formatTranscript(session)], { type: "text/plain;charset=utf-8" });
    chrome.tabs.create({ url: URL.createObjectURL(blob) });
  } else if (action === "download-txt") {
    const session = await getSession(sid);
    if (!session?.transcript) {
      alert("Transcrição ainda não está pronta.");
      return;
    }
    const blob = new Blob([formatTranscript(session)], { type: "text/plain;charset=utf-8" });
    chrome.downloads.download({
      url: URL.createObjectURL(blob),
      filename: filenameFor(session, "txt"),
      saveAs: false,
    });
  } else if (action === "download-audio") {
    const blobs = await getChunkBlobs(sid);
    if (!blobs.length) {
      alert("Sem áudio gravado.");
      return;
    }
    const session = await getSession(sid);
    const full = new Blob(blobs, { type: blobs[0].type || "audio/webm" });
    chrome.downloads.download({
      url: URL.createObjectURL(full),
      filename: filenameFor(session, "webm"),
      saveAs: false,
    });
  } else if (action === "delete") {
    if (!confirm("Apagar essa sessão (áudio + transcrição)?")) return;
    await deleteSession(sid);
    refresh();
  }
}

function filenameFor(session, ext) {
  const d = new Date(session.startedAt);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}h${pad(d.getMinutes())}`;
  return `meet-whisper_${stamp}.${ext}`;
}

function formatTranscript(session) {
  const t = session.transcript;
  const header = `Reunião: ${session.meetUrl || "?"}\nInício: ${new Date(session.startedAt).toLocaleString("pt-BR")}\nDuração: ${Math.round((session.audioDurationSec || 0) / 60)}m\n\n`;
  const lines = (t.segments || []).map((s) => {
    const speaker = s.speaker || "?";
    return `[${fmt(s.start)}–${fmt(s.end)}] ${speaker}: ${s.text}`;
  });
  return header + lines.join("\n");
}

function fmt(s) {
  const m = Math.floor((s || 0) / 60);
  const ss = Math.floor((s || 0) % 60);
  return `${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

refresh();
setInterval(refresh, 1500);
