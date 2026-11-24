import { listSessions, getSession, getTranscript, deleteSession, deleteAllSessions, getChunkBlobs, getStorageUsage } from "./lib/db.js";
import { formatTranscript, filenameFor } from "./lib/transcript.js";
import { downloadBlob } from "./lib/download.js";
import { STATUS } from "./lib/session.js";
import { initThemeToggle } from "./lib/theme.js";
import { listMics, permissionState, ensurePermission } from "./lib/mic.js";
import { call, BACKGROUND } from "./lib/bus.js";
import { meetingCode } from "./lib/meet.js";
import { API, getSettings, onSettingsChanged, resolveApi, isUsable, problemsWith, sendsAudioOut, downloadPath } from "./lib/settings.js";
import { getCompanion, isLinked, upcomingEvents } from "./lib/companion.js";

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
    else openMicPermissionTab(); // o prompt não ancora em popup — a aba resolve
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
  auto.textContent = "O mesmo do Meet";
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
    micHint.innerHTML = `O microfone está bloqueado para a extensão. <a href="#" id="open-mic-settings">Liberar</a>`;
    document.getElementById("open-mic-settings")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      openMicSettings();
    });
  } else {
    setMicHint(`Não deu para abrir o microfone (${error}).`);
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
  if (!confirm(`Apagar ${total === 1 ? "a gravação" : `as ${total} gravações`}, com áudio e transcrição? Não tem como desfazer.`)) return;
  await deleteAllSessions();
  refresh();
}

function openMicSettings() {
  const id = chrome.runtime.id;
  chrome.tabs.create({ url: `chrome://settings/content/siteDetails?site=chrome-extension://${id}` });
}

// A aba dedicada de permissão (mic-permission.html). Abrir a aba fecha o popup
// sozinho — é o comportamento certo: o próximo passo do usuário está lá.
function openMicPermissionTab() {
  chrome.tabs.create({ url: chrome.runtime.getURL("mic-permission.html") });
}

async function onAction() {
  const status = await call(BACKGROUND, "status");
  if (status?.recording) {
    btn.disabled = true;
    btn.textContent = "Parando…";
    await call(BACKGROUND, "stop");
    setTimeout(refresh, 200);
    return;
  }
  const tab = await call(BACKGROUND, "findMeetTab");
  if (!tab) {
    hint.textContent = "Entre numa reunião do Meet primeiro.";
    return;
  }
  const captureMic = micToggle.checked;
  btn.disabled = true;
  let micDeviceId = null;
  // A permissão de mic da EXTENSÃO é coisa do caminho Chrome (getUserMedia no
  // offscreen). No Firefox o mic vem de dentro da página do Meet — pedir gUM
  // aqui só falharia (popup não ancora o prompt) e abortaria o start à toa.
  if (captureMic && MW_BROWSER !== "firefox") {
    btn.textContent = "Pedindo o microfone…";
    const mic = await ensurePermission();
    if (!mic.ok) {
      // O Chrome não ancora o balão de permissão num popup de extensão: o gUM
      // daqui falha SEM mostrar nada — pro usuário, a extensão só "piscou".
      // A saída é pedir numa aba da extensão, onde o prompt aparece; concedida
      // lá, vale pra origem inteira (o offscreen grava).
      console.warn("[meet-whisper] popup: permissão de mic indisponível aqui:", mic.error);
      openMicPermissionTab();
      return;
    }
    // Permissão pode ter acabado de ser concedida — garante o select populado
    // antes de ler o device escolhido.
    if (micSelect.hidden) await refreshMicDevices();
    micDeviceId = micSelect.value || null; // vazio = automático (mesmo mic do Meet)
  }
  btn.textContent = "Começando…";
  console.log(`[meet-whisper] popup: start → tab ${tab.id} (captureMic=${captureMic}, micDeviceId=${micDeviceId})`);
  const res = await call(BACKGROUND, "start", { tabId: tab.id, meetUrl: tab.url, captureMic, micDeviceId });
  console.log("[meet-whisper] popup: resposta do start:", JSON.stringify(res));
  if (!res?.ok) {
    hint.textContent = res?.error ? `Não deu para começar: ${res.error}` : "Não deu para começar a gravação. Tente de novo.";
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
    desc.textContent = tab ? shortenUrl(tab.url) : "A aba do Meet foi fechada.";
    timerEl.textContent = fmtHMS(Math.floor((Date.now() - status.startedAt) / 1000));
    btn.disabled = false;
    btn.textContent = "Parar gravação";
    btn.classList.add("stop");
    hint.textContent = shortcutHint ? `Ou aperte ${shortcutHint}` : "";
    renderSpeakers(status);
  } else {
    btn.classList.remove("stop");
    timerEl.textContent = "";
    if (tab) {
      hero.classList.add("idle");
      statusText.textContent = "Na reunião";
      meetCodeEl.textContent = meetCode(tab.url);
      desc.textContent = "";
      btn.disabled = false;
      btn.textContent = "Iniciar gravação";
      hint.textContent = shortcutHint ? `Ou aperte ${shortcutHint}` : "";
    } else {
      hero.classList.add("no-meet");
      statusText.textContent = "Sem reunião";
      meetCodeEl.textContent = "—";
      desc.textContent = "Entre numa reunião do Meet para gravar.";
      btn.disabled = true;
      btn.textContent = "Iniciar gravação";
      hint.textContent = "";
    }
    $("speakers-list").innerHTML = "";
  }

  $("ack-text").innerHTML = status?.lastAck
    ? `<span style="font-size:11px;color:var(--text-3);font-family:var(--font-mono)">há</span> ${Math.floor((Date.now() - status.lastAck) / 1000)}s`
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
    ? ""
    : "";

  const clearBtn = $("clear-all");
  clearBtn.disabled = sessions.length === 0 || sessions.some((s) => s.status === STATUS.RECORDING);

  renderStorage(await getStorageUsage());
  renderCompanion(await getCompanion());
}

// O App para Mac, quando pareado: se está aberto, para onde vão os arquivos e
// as próximas reuniões da agenda. Sem pareamento o bloco nem existe na tela.
let lastCompanionFp = "";
function renderCompanion(cfg) {
  const box = $("companion");
  box.hidden = !isLinked(cfg);
  if (box.hidden) return;

  const online = Boolean(cfg.lastSeenAt && Date.now() - cfg.lastSeenAt < 3 * 60_000);
  const save = cfg.state?.save;
  const events = upcomingEvents(cfg.state?.calendar?.events, Date.now(), 2);
  const fp = JSON.stringify([online, save?.enabled, save?.folder, events.map((e) => [e.id, e.start, e.title])]);
  if (fp === lastCompanionFp) return;
  lastCompanionFp = fp;

  box.classList.toggle("on", online);
  $("companion-label").textContent = online ? "APP PARA MAC" : "APP PARA MAC (FECHADO)";
  $("companion-where").textContent = save?.enabled ? `salvando em ${save.folder}` : "";

  const agenda = $("agenda");
  agenda.hidden = events.length === 0;
  agenda.replaceChildren(
    ...events.map((ev) => {
      const a = document.createElement("a");
      a.href = ev.meetUrl;
      a.target = "_blank";
      a.rel = "noreferrer";
      const when = document.createElement("span");
      when.className = "when";
      when.textContent = fmtEventTime(ev.start);
      const title = document.createElement("span");
      title.className = "t";
      title.textContent = ev.title || "Reunião";
      a.append(when, title);
      return a;
    })
  );
}

function fmtEventTime(ms) {
  const d = new Date(ms);
  const time = d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  const today = new Date().toDateString() === d.toDateString();
  return today ? time : `${d.toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", "")} ${time}`;
}

function meetCode(url) {
  return meetingCode(url) || "—";
}

// O selo diz uma coisa só: o áudio sai ou não sai deste computador. É sobre o
// ÁUDIO, não sobre o motor — diarizar numa API também o manda pra fora, mesmo
// com a transcrição local.
function renderEngine() {
  const badge = $("engine-badge");
  const usingApi = settings?.engine === API;
  const leaves = settings ? sendsAudioOut(settings) : false;

  badge.classList.toggle("cloud", leaves);
  badge.textContent = leaves ? "● API" : "● LOCAL";
  badge.title = leaves
    ? usingApi
      ? "O áudio vai para a API de transcrição que você configurou."
      : "O áudio vai para a API que separa as vozes."
    : "O áudio não sai deste computador.";
}

// "onnx-community/whisper-large-v3-turbo" → "whisper-large-v3-turbo": o card é
// estreito, e a organização não ajuda ninguém a reconhecer o modelo.
const shortModel = (id) => String(id || "").split("/").pop();

function setModel(text, pct, color) {
  $("model-text").textContent = text;
  $("model-bar").style.width = `${pct}%`;
  $("model-bar").style.background = color;
}

function renderModel(p) {
  // O modelo de vozes roda depois da transcrição, nos dois motores — então o
  // progresso dele passa na frente de tudo.
  if (p?.what === "diarizer") {
    const pct = Math.round(p.progress || 0);
    setModel(p.status === "download" ? `baixando vozes ${pct}%` : `separando vozes ${pct}%`, pct, "var(--accent)");
    return;
  }

  // Numa API não há modelo pra baixar: ou está configurada, ou falta terminar.
  // O progresso, quando existe, é o envio dos pedaços de áudio.
  if (settings?.engine === API) {
    if (p?.status === "upload") {
      setModel(`enviando ${p.part} de ${p.total}`, Math.round(p.progress || 0), "var(--accent)");
      return;
    }
    const ready = isUsable(settings);
    setModel(ready ? resolveApi(settings).model : "falta configurar", ready ? 100 : 0, ready ? "var(--ok)" : "var(--warn)");
    return;
  }

  // Sem progresso não quer dizer "não baixado": o modelo pode estar no cache e
  // só não ter sido aberto ainda. O nome dele é a informação honesta.
  const name = shortModel(settings?.local?.model) || "—";
  if (!p) {
    setModel(name, 0, "var(--text-3)");
  } else if (p.status === "ready" || p.status === "done") {
    setModel(name, 100, "var(--accent)");
  } else if (p.status === "progress" || p.status === "download") {
    const pct = Math.round(p.progress || 0);
    setModel(`${p.status === "download" ? "baixando" : "carregando"} ${pct}%`, pct, "var(--accent)");
  } else {
    setModel("preparando…", 8, "var(--warn)");
  }
}

const fmtNum = (n, digits) => n.toLocaleString("pt-BR", { maximumFractionDigits: digits, minimumFractionDigits: 0 });

function fmtBytes(bytes) {
  const mb = bytes / 1024 / 1024;
  return mb >= 1024 ? `${fmtNum(mb / 1024, 1)} GB` : `${fmtNum(mb, mb < 10 ? 1 : 0)} MB`;
}

function renderStorage(storage) {
  const block = $("storage-block");
  if (!storage || !storage.quota) {
    block.style.display = "none";
    return;
  }
  block.style.display = "";
  const pct = Math.min(100, (storage.usage / storage.quota) * 100);
  $("storage-bar-fill").style.width = `${Math.max(pct, storage.usage > 0 ? 2 : 0)}%`;
  $("storage-info").textContent = `${fmtBytes(storage.usage)} de ${fmtBytes(storage.quota)} usados no navegador`;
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
    list.innerHTML = `<span style="font-family:var(--font-mono);font-size:10px;color:var(--text-3)">ninguém falou ainda</span>`;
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
    container.innerHTML = `<div class="empty-state">Nenhuma gravação ainda.</div>`;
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
    if (pax) metrics.push(`${pax} ${pax === 1 ? "pessoa" : "pessoas"}`);

    const subParts = [];
    if (s.meetName) subParts.push(`${dateLabel}, ${timeLabel}`);

    const actions = [];
    if (s.status === STATUS.DONE) {
      actions.push(`<a class="view" data-sid="${s.id}" data-action="view">Ver</a>`);
      actions.push(`<a data-sid="${s.id}" data-action="download-txt" title="Baixar a transcrição">.txt</a>`);
    }
    // Parada = auto-transcrição desligada (ou o navegador fechou no meio);
    // falhou = dá pra tentar de novo, útil depois de trocar modelo ou API.
    if (s.status === STATUS.STOPPED || s.status === STATUS.FAILED) {
      actions.push(`<a data-sid="${s.id}" data-action="transcribe">Transcrever</a>`);
    }
    // Pronta = dá pra refazer (depois de trocar modelo, API ou a forma de dizer
    // quem falou). Pede confirmação: substitui a transcrição e, numa API, custa.
    if (s.status === STATUS.DONE) {
      actions.push(`<a data-sid="${s.id}" data-action="retranscribe" title="Refaz a transcrição e substitui a atual">Transcrever de novo</a>`);
    }
    actions.push(`<a data-sid="${s.id}" data-action="download-audio" title="Baixar o áudio">Áudio</a>`);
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
    [STATUS.STOPPED]: ["badge-stopped", "Sem transcrição"],
    [STATUS.FAILED]: ["badge-failed", "Falhou"],
  };
  const [cls, label] = map[s.status] || ["badge-stopped", s.status || "—"];
  // O erro inteiro vai no title: cortado dentro do selo, ele empurrava as ações
  // pra fora do cartão e não dizia nada útil.
  const tip = s.status === STATUS.FAILED && s.error ? ` title="${escapeHtml(s.error)}"` : "";
  return `<span class="badge ${cls}"${tip}>${escapeHtml(label.toUpperCase())}</span>`;
}

async function handleAction(action, sid) {
  if (action === "view") {
    chrome.tabs.create({ url: chrome.runtime.getURL(`viewer.html?sid=${encodeURIComponent(sid)}`) });
  } else if (action === "transcribe" || action === "retranscribe") {
    if (action === "retranscribe" && !confirm("Transcrever de novo substitui a transcrição atual desta reunião. Continuar?")) return;
    const blobs = await getChunkBlobs(sid);
    if (!blobs.length) {
      alert("Sem áudio gravado para transcrever.");
      return;
    }
    const res = await call(BACKGROUND, "transcribe", { id: sid });
    if (!res?.ok) {
      alert(res?.error ? `Não deu para transcrever: ${res.error}` : "Não deu para transcrever. Tente de novo.");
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
