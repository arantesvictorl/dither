import { listSessions, getSession, deleteSession, deleteAllSessions, getChunkBlobs, getStorageUsage } from "./lib/db.js";
import { formatTranscript, filenameFor } from "./lib/transcript.js";
import { initThemeToggle } from "./lib/theme.js";

const $ = (id) => document.getElementById(id);

const btn = $("action-btn");
const hint = $("hint");

btn.addEventListener("click", onAction);
$("clear-all").addEventListener("click", onClearAll);

// === Microfone: preferências + seletor de dispositivo ===
// Gravar com o mic de um fone Bluetooth força o fone pro perfil HFP (mono,
// qualidade de chamada): a sua ESCUTA da reunião cai — a transcrição em si não,
// o Whisper usa 16 kHz de qualquer jeito. Por isso o default prefere o mic
// embutido, que mantém o fone em A2DP (escuta HD). Em ambiente barulhento, um
// mic com fio perto da boca isola melhor que o embutido E preserva a escuta HD.
const BUILTIN_MIC_RE = /built-?in|internal|interno|embutido|macbook|imac|mac (mini|studio|pro)/i;
const BLUETOOTH_MIC_RE = /airpods|bluetooth|hands-?free|buds|headset|\bWH-|\bWF-/i;

const micOption = $("mic-option");
const micToggle = $("mic-toggle");
const micSelect = $("mic-select");
const micAllowBtn = $("mic-allow");
const micHint = $("mic-hint");

const prefs = { captureMic: true, micDeviceId: null };

async function initMicUI() {
  const stored = await chrome.storage.local.get(["captureMic", "micDeviceId"]);
  prefs.captureMic = stored.captureMic ?? true;
  prefs.micDeviceId = stored.micDeviceId ?? null;

  micToggle.checked = prefs.captureMic;
  micOption.classList.toggle("mic-off", !prefs.captureMic);
  micToggle.addEventListener("change", () => {
    prefs.captureMic = micToggle.checked;
    chrome.storage.local.set({ captureMic: prefs.captureMic });
    micOption.classList.toggle("mic-off", !prefs.captureMic);
  });
  micSelect.addEventListener("change", () => {
    prefs.micDeviceId = micSelect.value || null;
    chrome.storage.local.set({ micDeviceId: prefs.micDeviceId });
    updateMicHint();
  });
  micAllowBtn.addEventListener("click", async () => {
    const mic = await ensureMicPermission();
    if (mic.ok) await refreshMicDevices();
    else showMicPermissionHelp(mic.error);
  });
  await refreshMicDevices();
}

async function micPermissionState() {
  try {
    return (await navigator.permissions.query({ name: "microphone" })).state;
  } catch {
    return "prompt";
  }
}

async function refreshMicDevices() {
  const state = await micPermissionState();
  if (state !== "granted") {
    micSelect.hidden = true;
    micAllowBtn.hidden = false;
    if (state === "denied") showMicPermissionHelp("blocked");
    else setMicHint("permita o acesso pra escolher qual microfone gravar");
    return;
  }
  micAllowBtn.hidden = true;
  micSelect.hidden = false;

  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications"
  );
  micSelect.innerHTML = "";
  for (const d of devices) {
    const opt = document.createElement("option");
    opt.value = d.deviceId;
    opt.textContent = d.label || "Microfone sem nome";
    micSelect.appendChild(opt);
  }
  if (devices.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "Padrão do sistema";
    micSelect.appendChild(opt);
  }
  micSelect.value = pickMicDevice(devices) ?? "";
  updateMicHint();
}

function pickMicDevice(devices) {
  if (prefs.micDeviceId && devices.some((d) => d.deviceId === prefs.micDeviceId)) {
    return prefs.micDeviceId;
  }
  const builtIn = devices.find((d) => BUILTIN_MIC_RE.test(d.label));
  const nonBluetooth = devices.find((d) => !BLUETOOTH_MIC_RE.test(d.label));
  return (builtIn || nonBluetooth || devices[0])?.deviceId ?? null;
}

function updateMicHint() {
  const label = micSelect.selectedOptions[0]?.textContent || "";
  if (BLUETOOTH_MIC_RE.test(label)) {
    setMicHint(
      "Mic do fone Bluetooth: enquanto grava, o fone cai pra modo chamada (mono) e o áudio que VOCÊ ouve piora — a reunião inteira. A transcrição não piora (o Whisper usa 16 kHz). Em lugar barulhento, um mic com fio isola melhor e mantém sua escuta em HD.",
      true
    );
  } else if (BUILTIN_MIC_RE.test(label)) {
    setMicHint(
      "Mic embutido: seu fone Bluetooth continua em alta qualidade (A2DP) pra você ouvir. Em ambiente barulhento, um mic com fio perto da boca transcreve melhor."
    );
  } else {
    setMicHint("");
  }
}

function setMicHint(text, warn = false) {
  micHint.textContent = text;
  micHint.classList.toggle("warn", warn);
}

function showMicPermissionHelp(error) {
  if (error === "blocked") {
    micHint.classList.remove("warn");
    micHint.innerHTML = `Microfone bloqueado. <a href="#" id="open-mic-settings">Abrir configurações</a> e mude "Microfone" para "Permitir".`;
    document.getElementById("open-mic-settings")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      openMicSettings();
    });
  } else {
    setMicHint(`Microfone: ${error}`);
  }
}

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
  // Não reabre o mic se a permissão já existe — abrir o mic default à toa
  // faz fone Bluetooth cair pra HFP por alguns segundos.
  if ((await micPermissionState()) === "granted") return { ok: true };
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
  const captureMic = micToggle.checked;
  btn.disabled = true;
  let micDeviceId = null;
  if (captureMic) {
    btn.textContent = "Autorizando mic...";
    const mic = await ensureMicPermission();
    if (!mic.ok) {
      showMicPermissionHelp(mic.error);
      btn.disabled = false;
      btn.textContent = "Iniciar gravação";
      return;
    }
    // Permissão pode ter acabado de ser concedida — garante o select populado
    // antes de ler o device escolhido.
    if (micSelect.hidden) await refreshMicDevices();
    micDeviceId = micSelect.value || prefs.micDeviceId || null;
  }
  btn.textContent = "Iniciando...";
  const res = await chrome.runtime.sendMessage({
    target: "background",
    type: "start",
    tabId: tab.id,
    meetUrl: tab.url,
    captureMic,
    micDeviceId,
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
  const meetCodeEl = $("meet-code");
  const desc = $("meeting-url");
  const timerEl = $("timer");

  hero.classList.remove("recording", "idle", "no-meet");

  if (status?.recording) {
    hero.classList.add("recording");
    statusText.textContent = "Gravando";
    meetCodeEl.textContent = tab ? meetCode(tab.url) : "—";
    desc.textContent = tab ? shortenUrl(tab.url) : "Aba do Meet não está mais ativa.";
    timerEl.textContent = fmtHMS(Math.floor((Date.now() - status.startedAt) / 1000));
    btn.disabled = false;
    btn.textContent = "Parar gravação";
    btn.classList.add("stop");
    hint.textContent = shortcutHint ? `Atalho ${shortcutHint} para parar` : "";
    renderSpeakers(status);
  } else {
    btn.classList.remove("stop");
    timerEl.textContent = "";
    if (tab) {
      hero.classList.add("idle");
      statusText.textContent = "Pronto";
      meetCodeEl.textContent = meetCode(tab.url);
      desc.textContent = "Pronto pra capturar o áudio da aba somado ao seu microfone.";
      btn.disabled = false;
      btn.textContent = "Iniciar gravação";
      hint.textContent = shortcutHint
        ? `Áudio da aba + microfone · atalho ${shortcutHint}`
        : "Captura o áudio da aba + microfone";
    } else {
      hero.classList.add("no-meet");
      statusText.textContent = "Sem reunião";
      meetCodeEl.textContent = "—";
      desc.textContent = "Entre numa reunião do Meet pra começar a gravar.";
      btn.disabled = true;
      btn.textContent = "Iniciar gravação";
      hint.textContent = "";
    }
    $("speakers-list").innerHTML = "";
  }

  $("ack-text").innerHTML = status?.lastAck
    ? `${Math.floor((Date.now() - status.lastAck) / 1000)}s <span style="font-size:11px;color:var(--text-3);font-family:var(--font-mono)">atrás</span>`
    : "—";

  renderModel(status?.modelProgress);

  const sessions = await listSessions();
  renderSessions(sessions);
  $("sessions-count").textContent = sessions.length
    ? `${sessions.length} ${sessions.length === 1 ? "GRAVADA" : "GRAVADAS"}`
    : "";

  const clearBtn = $("clear-all");
  clearBtn.disabled = sessions.length === 0 || sessions.some((s) => s.status === "recording");

  renderStorage(await getStorageUsage());
}

function meetCode(url) {
  const m = /meet\.google\.com\/([a-z0-9-]+)/i.exec(url || "");
  return m ? m[1] : "—";
}

function renderModel(p) {
  const textEl = $("model-text");
  const bar = $("model-bar");
  if (!p) {
    textEl.textContent = "não carregado";
    bar.style.width = "0%";
    bar.style.background = "var(--text-3)";
    return;
  }
  if (p.status === "ready" || p.status === "done") {
    textEl.textContent = "pronto";
    bar.style.width = "100%";
    bar.style.background = "var(--accent)";
  } else if (p.status === "progress" || p.status === "download") {
    const pct = Math.round(p.progress || 0);
    textEl.textContent = `${p.status === "download" ? "baixando" : "carregando"} ${pct}%`;
    bar.style.width = `${pct}%`;
    bar.style.background = "var(--accent)";
  } else {
    textEl.textContent = p.status || "preparando";
    bar.style.width = "8%";
    bar.style.background = "var(--warn)";
  }
}

function renderStorage(storage) {
  const block = $("storage-block");
  if (!storage || !storage.quota) {
    block.style.display = "none";
    return;
  }
  block.style.display = "";
  const usedMb = storage.usage / 1024 / 1024;
  const quotaGb = storage.quota / 1024 / 1024 / 1024;
  const pct = Math.min(100, (storage.usage / storage.quota) * 100);
  $("storage-bar-fill").style.width = `${Math.max(pct, storage.usage > 0 ? 2 : 0)}%`;
  const usedTxt = usedMb >= 1024 ? `${(usedMb / 1024).toFixed(2)} GB` : `${usedMb.toFixed(1)} MB`;
  $("storage-info").textContent = `${usedTxt} de ${quotaGb.toFixed(1)} GB usados`;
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
    list.innerHTML = `<span style="font-family:var(--font-mono);font-size:10px;color:var(--text-3)">aguardando…</span>`;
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
    container.innerHTML = `<div class="empty-state">nenhuma sessão ainda</div>`;
    return;
  }
  for (const s of sessions.slice(0, 10)) {
    const d = new Date(s.startedAt);
    const dateLabel = d.toLocaleDateString("pt-BR", { day: "2-digit", month: "short" }).replace(" de ", " ").replace(".", "");
    const timeLabel = d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    const durSec = s.audioDurationSec
      ? s.audioDurationSec
      : ((s.stoppedAt || Date.now()) - s.startedAt) / 1000;
    const dur = fmtHMS(Math.round(durSec));
    const segs = s.transcript?.segments?.length;
    const pax = s.uniqueSpeakerCount;
    const title = s.meetName || `${dateLabel}, ${timeLabel}`;

    const metrics = [dur];
    if (pax != null) metrics.push(`${pax} pax`);

    const subParts = [];
    if (s.meetName) subParts.push(`${dateLabel}, ${timeLabel}`);
    if (segs) subParts.push(`${segs} ${segs === 1 ? "trecho" : "trechos"}`);

    const actions = [];
    if (s.status === "done") {
      actions.push(`<a class="view" data-sid="${s.id}" data-action="view">Ver</a>`);
      actions.push(`<a data-sid="${s.id}" data-action="download-txt">.txt</a>`);
    }
    actions.push(`<a data-sid="${s.id}" data-action="download-audio">Áudio</a>`);
    actions.push(`<a class="danger" data-sid="${s.id}" data-action="delete">Apagar</a>`);

    const div = document.createElement("div");
    div.className = "session";
    div.innerHTML = `
      <div class="session-top">
        <span class="session-name">${escapeHtml(title)}</span>
        <span class="session-metrics">${joinMeta(metrics)}</span>
      </div>
      ${subParts.length ? `<div class="session-sub">${joinMeta(subParts)}</div>` : ""}
      <div class="session-foot">
        ${statusBadge(s)}
        <div class="session-actions">${actions.join("")}</div>
      </div>
    `;
    container.appendChild(div);
  }
  container.querySelectorAll("a[data-action]").forEach((a) => {
    a.addEventListener("click", () => handleAction(a.dataset.action, a.dataset.sid));
  });
}

function joinMeta(parts) {
  return parts
    .map((p, i) => (i ? `<span class="sep"></span>` : "") + `<span>${escapeHtml(p)}</span>`)
    .join("");
}

function statusBadge(s) {
  const map = {
    done: ["badge-done", "● Pronta"],
    recording: ["badge-recording", "● Gravando"],
    transcribing: ["badge-transcribing", "Transcrevendo"],
    stopped: ["badge-stopped", "Parada"],
    failed: ["badge-failed", "Falhou"],
  };
  const [cls, label] = map[s.status] || ["badge-stopped", s.status || "—"];
  const suffix = s.status === "failed" && s.error ? `: ${s.error.slice(0, 22)}` : "";
  return `<span class="badge ${cls}">${escapeHtml((label + suffix).toUpperCase())}</span>`;
}

async function handleAction(action, sid) {
  if (action === "view") {
    chrome.tabs.create({ url: chrome.runtime.getURL(`viewer.html?sid=${encodeURIComponent(sid)}`) });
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

let shortcutHint = "";
chrome.commands?.getAll?.().then((commands) => {
  shortcutHint = commands.find((c) => c.name === "toggle-recording")?.shortcut || "";
}).catch(() => {});

initThemeToggle($("theme-btn"));
initMicUI();
refresh();
setInterval(refresh, 1500);
