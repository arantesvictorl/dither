import { listSessions, getSession, getTranscript, deleteSession, deleteAllSessions, getChunkBlobs, getStorageUsage } from "./lib/db.js";
import { formatTranscript, filenameFor } from "./lib/transcript.js";
import { downloadBlob } from "./lib/download.js";
import { STATUS } from "./lib/session.js";
import { initThemeToggle } from "./lib/theme.js";
import { listMics, permissionState, ensurePermission } from "./lib/mic.js";
import { call, BACKGROUND } from "./lib/bus.js";
import { API, getSettings, onSettingsChanged, resolveApi, isUsable, problemsWith, sendsAudioOut, downloadPath } from "./lib/settings.js";

const $ = (id) => document.getElementById(id);

const btn = $("action-btn");
const hint = $("hint");

btn.addEventListener("click", onAction);
$("clear-all").addEventListener("click", onClearAll);
$("settings-btn").addEventListener("click", () => chrome.runtime.openOptionsPage());
// Delegação: a lista é reconstruída a cada mudança; um listener no container
// vale pra todas as linhas, sem reanexar nada por render.
$("sessions").addEventListener("click", (e) => {
  const a = e.target.closest("a[data-action]");
  if (a) handleAction(a.dataset.action, a.dataset.sid);
});

// O motor de transcrição escolhido. Fica em memória porque o refresh roda a cada
// 1,5 s e não vale ir ao storage nesse ritmo — o listener avisa quando muda.
let settings = null;
onSettingsChanged((next) => {
  settings = next;
  renderEngine();
});

// === Microfone: preferências + seletor de dispositivo ===
// A regra de qual mic usar e o custo de cada um vivem em lib/mic.js — aqui só a UI.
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
  });
  micAllowBtn.addEventListener("click", async () => {
    const mic = await ensurePermission();
    if (mic.ok) await refreshMicDevices();
    else showMicPermissionHelp(mic.error);
  });

  // No Firefox o mic é capturado DENTRO da página do Meet (clone do track que o
  // Meet transmite), com a permissão que o Meet já tem — a extensão não pede
  // permissão nenhuma e não há device a escolher. O botão de permitir e o
  // seletor são maquinário do caminho Chrome (getUserMedia no offscreen).
  if (MW_BROWSER === "firefox") {
    micAllowBtn.hidden = true;
    micSelect.hidden = true;
    setMicHint("Grava o mesmo microfone que o Meet transmite (automático).");
    return;
  }
  await refreshMicDevices();
}

async function refreshMicDevices() {
  const state = await permissionState();
  if (state !== "granted") {
    micSelect.hidden = true;
    micAllowBtn.hidden = false;
    if (state === "denied") showMicPermissionHelp("blocked");
    else setMicHint("");
    return;
  }
  micAllowBtn.hidden = true;
  micSelect.hidden = false;

  const devices = await listMics();
  micSelect.innerHTML = "";
  // O default é espelhar o Meet: value vazio = nenhum device fixo, o offscreen
  // abre o mesmo mic que o Meet transmite (e cai no fallback seguro sem ele).
  const auto = document.createElement("option");
  auto.value = "";
  auto.textContent = "Mesmo microfone do Meet (automático)";
  micSelect.appendChild(auto);
  for (const d of devices) {
    const opt = document.createElement("option");
    opt.value = d.deviceId;
    opt.textContent = d.label || "Microfone sem nome";
    micSelect.appendChild(opt);
  }
  micSelect.value =
    prefs.micDeviceId && devices.some((d) => d.deviceId === prefs.micDeviceId) ? prefs.micDeviceId : "";
  setMicHint("");
}

function setMicHint(text, warn = false) {
  micHint.textContent = text;
  micHint.classList.toggle("warn", warn);
}

function showMicPermissionHelp(error) {
  if (error === "blocked") {
    micHint.classList.remove("warn");
    micHint.innerHTML = `Microfone bloqueado — <a href="#" id="open-mic-settings">abrir configurações</a>`;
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
  const recordingNow = sessions.some((s) => s.status === STATUS.RECORDING);
  if (recordingNow) {
    alert("Não dá pra apagar enquanto está gravando. Pare primeiro.");
    return;
  }
  const total = sessions.length;
  if (!confirm(`Apagar ${total} ${total === 1 ? "sessão" : "sessões"} (áudio + transcrição)? Não dá pra desfazer.`)) return;
  await deleteAllSessions();
  refresh();
}

function openMicSettings() {
  const id = chrome.runtime.id;
  chrome.tabs.create({ url: `chrome://settings/content/siteDetails?site=chrome-extension://${id}` });
}

async function onAction() {
  const status = await call(BACKGROUND, "status");
  if (status?.recording) {
    btn.disabled = true;
    btn.textContent = "Parando...";
    await call(BACKGROUND, "stop");
    setTimeout(refresh, 200);
    return;
  }
  const tab = await call(BACKGROUND, "findMeetTab");
  if (!tab) {
    hint.textContent = "Abra uma reunião do Meet antes.";
    return;
  }
  const captureMic = micToggle.checked;
  btn.disabled = true;
  let micDeviceId = null;
  // A permissão de mic da EXTENSÃO é coisa do caminho Chrome (getUserMedia no
  // offscreen). No Firefox o mic vem de dentro da página do Meet — pedir gUM
  // aqui só falharia (popup não ancora o prompt) e abortaria o start à toa.
  if (captureMic && MW_BROWSER !== "firefox") {
    btn.textContent = "Autorizando mic...";
    const mic = await ensurePermission();
    if (!mic.ok) {
      console.warn("[meet-whisper] popup: permissão de mic negada:", mic.error);
      showMicPermissionHelp(mic.error);
      btn.disabled = false;
      btn.textContent = "Iniciar gravação";
      return;
    }
    // Permissão pode ter acabado de ser concedida — garante o select populado
    // antes de ler o device escolhido.
    if (micSelect.hidden) await refreshMicDevices();
    micDeviceId = micSelect.value || null; // vazio = automático (mesmo mic do Meet)
  }
  btn.textContent = "Iniciando...";
  console.log(`[meet-whisper] popup: start → tab ${tab.id} (captureMic=${captureMic}, micDeviceId=${micDeviceId})`);
  const res = await call(BACKGROUND, "start", { tabId: tab.id, meetUrl: tab.url, captureMic, micDeviceId });
  console.log("[meet-whisper] popup: resposta do start:", JSON.stringify(res));
  if (!res?.ok) {
    hint.textContent = `Erro: ${res?.error || "desconhecido"}`;
    btn.disabled = false;
    btn.textContent = "Iniciar gravação";
    return;
  }
  window.close();
}

async function refresh() {
  const status = await call(BACKGROUND, "status");
  const tab = await call(BACKGROUND, "findMeetTab");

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
      desc.textContent = "";
      btn.disabled = false;
      btn.textContent = "Iniciar gravação";
      hint.textContent = shortcutHint ? `Atalho ${shortcutHint}` : "";
    } else {
      hero.classList.add("no-meet");
      statusText.textContent = "Sem reunião";
      meetCodeEl.textContent = "—";
      desc.textContent = "Abra uma reunião do Meet.";
      btn.disabled = true;
      btn.textContent = "Iniciar gravação";
      hint.textContent = "";
    }
    $("speakers-list").innerHTML = "";
  }

  $("ack-text").innerHTML = status?.lastAck
    ? `${Math.floor((Date.now() - status.lastAck) / 1000)}s <span style="font-size:11px;color:var(--text-3);font-family:var(--font-mono)">atrás</span>`
    : "—";

  renderEngine();
  renderModel(status?.modelProgress);

  // A gravação funciona sem a API configurada — quem quebra é a transcrição, lá
  // na frente, quando o áudio já foi capturado. Avisar antes é mais barato.
  if (settings && !isUsable(settings) && !status?.recording) {
    const [problem] = problemsWith(settings);
    hint.innerHTML = `${escapeHtml(problem)} — <a href="#" id="open-settings">abrir configurações</a>`;
    $("open-settings").addEventListener("click", (ev) => {
      ev.preventDefault();
      chrome.runtime.openOptionsPage();
    });
  }

  const sessions = await listSessions();
  const fp = sessionsFingerprint(sessions);
  if (fp !== lastSessionsFp) {
    lastSessionsFp = fp;
    renderSessions(sessions);
  }
  $("sessions-count").textContent = sessions.length
    ? `${sessions.length} ${sessions.length === 1 ? "GRAVADA" : "GRAVADAS"}`
    : "";

  const clearBtn = $("clear-all");
  clearBtn.disabled = sessions.length === 0 || sessions.some((s) => s.status === STATUS.RECORDING);

  renderStorage(await getStorageUsage());
}

function meetCode(url) {
  const m = /meet\.google\.com\/([a-z0-9-]+)/i.exec(url || "");
  return m ? m[1] : "—";
}

// O selo da marca e o card do motor. Enquanto a transcrição for local o popup
// estampa NO-CLOUD; se o usuário apontou pra uma API, ele passa a dizer isso.
function renderEngine() {
  const badge = $("engine-badge");
  const label = $("model-label");
  const usingApi = settings?.engine === API;
  // O selo é sobre o ÁUDIO, não sobre o motor: diarizar numa API também o manda
  // pra fora, mesmo com a transcrição local.
  const leaves = settings ? sendsAudioOut(settings) : false;

  badge.classList.toggle("cloud", leaves);
  badge.textContent = leaves ? "● VIA API" : "● NO-CLOUD";
  badge.title = leaves
    ? usingApi
      ? "O áudio é enviado para a API configurada."
      : "O áudio é enviado para a API de diarização configurada."
    : "O áudio não sai deste computador.";
  label.textContent = usingApi ? "MOTOR — API" : "MOTOR — LOCAL";
  $("brand-sub").textContent = usingApi ? "TRANSCRIÇÃO VIA API" : "TRANSCRIÇÃO LOCAL";
}

function renderModel(p) {
  const textEl = $("model-text");
  const bar = $("model-bar");

  // O modelo de diarização roda local nos dois motores — inclusive com API —,
  // então o progresso dele passa na frente de tudo.
  if (p?.what === "diarizer") {
    const pct = Math.round(p.progress || 0);
    textEl.textContent = p.status === "download" ? `baixando diarizador ${pct}%` : `separando vozes ${pct}%`;
    bar.style.width = `${pct}%`;
    bar.style.background = "var(--accent)";
    return;
  }

  // Numa API não há modelo pra baixar: ou está configurada, ou falta terminar.
  // O progresso, quando existe, é o envio dos pedaços de áudio.
  if (settings?.engine === API) {
    if (p?.status === "upload") {
      const pct = Math.round(p.progress || 0);
      textEl.textContent = `enviando ${p.part}/${p.total}`;
      bar.style.width = `${pct}%`;
      bar.style.background = "var(--accent)";
      return;
    }
    const api = resolveApi(settings);
    const ready = isUsable(settings);
    textEl.textContent = ready ? api.model : "falta configurar";
    bar.style.width = ready ? "100%" : "0%";
    bar.style.background = ready ? "var(--ok)" : "var(--warn)";
    return;
  }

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

// O refresh roda a cada 1,5s; reconstruir a lista inteira sem nada novo era o
// maior custo do popup. O fingerprint captura o que a lista mostra — mudou,
// re-renderiza; não mudou, não toca no DOM.
let lastSessionsFp = null;

function sessionsFingerprint(sessions) {
  return sessions
    .map((s) => `${s.id}:${s.status}:${s.segmentCount ?? ""}:${s.uniqueSpeakerCount ?? ""}:${s.lastAckAt ?? ""}`)
    .join("|");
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
    const segs = s.segmentCount ?? s.transcript?.segments?.length;
    const pax = s.uniqueSpeakerCount;
    const title = s.meetName || `${dateLabel}, ${timeLabel}`;

    const metrics = [dur];
    if (pax != null) metrics.push(`${pax} pax`);

    const subParts = [];
    if (s.meetName) subParts.push(`${dateLabel}, ${timeLabel}`);
    if (segs) subParts.push(`${segs} ${segs === 1 ? "trecho" : "trechos"}`);

    const actions = [];
    if (s.status === STATUS.DONE) {
      actions.push(`<a class="view" data-sid="${s.id}" data-action="view">Ver</a>`);
      actions.push(`<a data-sid="${s.id}" data-action="download-txt">.txt</a>`);
    }
    // Parada = auto-transcrição desligada (ou o navegador fechou no meio);
    // falhou = dá pra tentar de novo, útil depois de trocar modelo ou API.
    if (s.status === STATUS.STOPPED || s.status === STATUS.FAILED) {
      actions.push(`<a data-sid="${s.id}" data-action="transcribe">Transcrever</a>`);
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
}

function joinMeta(parts) {
  return parts
    .map((p, i) => (i ? `<span class="sep"></span>` : "") + `<span>${escapeHtml(p)}</span>`)
    .join("");
}

function statusBadge(s) {
  const map = {
    [STATUS.DONE]: ["badge-done", "● Pronta"],
    [STATUS.RECORDING]: ["badge-recording", "● Gravando"],
    [STATUS.TRANSCRIBING]: ["badge-transcribing", "Transcrevendo"],
    [STATUS.STOPPED]: ["badge-stopped", "Parada"],
    [STATUS.FAILED]: ["badge-failed", "Falhou"],
  };
  const [cls, label] = map[s.status] || ["badge-stopped", s.status || "—"];
  const suffix = s.status === STATUS.FAILED && s.error ? `: ${s.error.slice(0, 22)}` : "";
  return `<span class="badge ${cls}">${escapeHtml((label + suffix).toUpperCase())}</span>`;
}

async function handleAction(action, sid) {
  if (action === "view") {
    chrome.tabs.create({ url: chrome.runtime.getURL(`viewer.html?sid=${encodeURIComponent(sid)}`) });
  } else if (action === "transcribe") {
    const blobs = await getChunkBlobs(sid);
    if (!blobs.length) {
      alert("Sem áudio gravado para transcrever.");
      return;
    }
    const res = await call(BACKGROUND, "transcribe", { id: sid });
    if (!res?.ok) {
      alert(`Não deu pra transcrever: ${res?.error || "erro desconhecido"}`);
      return;
    }
    refresh(); // a sessão vira "Transcrevendo" e o refresh periódico acompanha
  } else if (action === "download-txt") {
    const session = await getSession(sid);
    // O texto mora na store de transcripts desde a v2; o formatTranscript ainda
    // lê de session.transcript, então hidrata aqui.
    if (session && !session.transcript) session.transcript = await getTranscript(sid);
    if (!session?.transcript) {
      alert("Transcrição ainda não está pronta.");
      return;
    }
    const blob = new Blob([formatTranscript(session)], { type: "text/plain;charset=utf-8" });
    // A pasta das reuniões vale pros downloads manuais também — é ela que evita
    // os arquivos misturados no meio dos outros downloads (issue #1).
    const { autoSave } = await getSettings();
    downloadBlob(blob, downloadPath(autoSave.folder, filenameFor(session, "txt"))).catch(() => {}); // já logado
  } else if (action === "download-audio") {
    const blobs = await getChunkBlobs(sid);
    if (!blobs.length) {
      alert("Sem áudio gravado.");
      return;
    }
    const session = await getSession(sid);
    const full = new Blob(blobs, { type: blobs[0].type || "audio/webm" });
    const { autoSave } = await getSettings();
    downloadBlob(full, downloadPath(autoSave.folder, filenameFor(session, "webm"))).catch(() => {});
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

(async () => {
  settings = await getSettings();
  renderEngine();
  await refresh();
  setInterval(refresh, 1500);
})();
