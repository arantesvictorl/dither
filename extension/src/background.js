// Adapter dos eventos do browser (mensagens, atalho, abas) para a Sessão.
//
// Aqui não mora regra: o ciclo de vida da gravação está em lib/session.js, o
// vocabulário das mensagens em lib/bus.js, o que é uma reunião em lib/meet.js.
// O que sobra é efeito — captura, notificação, ícone.
//
// "mw-capture" é resolvido pelo build: capture/chrome.js (tabCapture +
// offscreen, com a captura na página de reserva pra quando falta o gesto) ou
// capture/firefox.js (captura na página + motor local). É o único seam onde os
// navegadores divergem, e todo o resto deste arquivo é comum.

import capture from "mw-capture";
import { beginRecord, markStopped, markFailed, createRecordingState } from "./lib/session.js";
import { serve, callTab, BACKGROUND, HEARTBEAT_PORT } from "./lib/bus.js";
import { isMeetingUrl, meetingCode } from "./lib/meet.js";
import { getSettings, onSettingsChanged } from "./lib/settings.js";
import { appendCaptureEvent, listSessions, getTranscript, getChunkBlobs, deleteSession } from "./lib/db.js";
import {
  createClient, createSync, createLink, liveStatus, getCompanion, isLinked, onCompanionChanged,
} from "./lib/companion.js";
import { createSilenceWatch } from "./lib/silence.js";
import { savedPathOf } from "./lib/download.js";

// Backup do watchdog da Sessão: o setInterval dela morre com o service worker e
// os heartbeats morrem com o content script. O alarm sobrevive aos dois.
const WATCHDOG_ALARM = "meeting-watchdog";

const rec = createRecordingState({
  onMeetingEnded: () => autoStop("A reunião terminou", "watchdog: a aba ficou sem sinal de call ativa"),
});

// Estado que não é da Sessão: progresso do modelo, atalho atual, timers do ícone.
let modelProgress = null;
let shortcut = "";
let warmRequested = false;

// === O App para Mac (opcional) ===
// Quando o usuário pareou o App, o background o mantém a par: status ao vivo,
// Sessões, transcrições e áudio (ver lib/companion.js). Sem pareamento, `link`
// não faz nada — e mesmo pareado, nenhuma chamada daqui é esperada pelo caminho
// da gravação: o App fechado não pode atrasar nem quebrar coisa alguma.
const COMPANION_ALARM = "companion-sync";
const companionClient = createClient();
const link = createLink({
  client: companionClient,
  sync: createSync({ client: companionClient, listSessions, getTranscript, getChunkBlobs }),
  buildStatus: async () => {
    const tab = rec.isRecording()
      ? await chrome.tabs.get(rec.tabId()).catch(() => null)
      : await findMeetTab().catch(() => null);
    return liveStatus({
      snapshot: rec.snapshot(),
      meetUrl: tab?.url || null,
      meetingName: rec.meetingName(),
      modelProgress,
      browser: MW_BROWSER,
      version: chrome.runtime.getManifest().version,
    });
  },
});

// O alarm de 1 min só existe com o App pareado: é ele que leva pro App o que
// aconteceu com o service worker dormindo.
//
// Só cria se ainda não existe: criar um alarm com o mesmo nome recomeça a
// contagem, e a configuração muda a cada status enviado (`lastSeenAt`). Recriado
// a cada 30 s, o alarm de 60 s nunca dispararia com uma aba do Meet aberta.
async function syncCompanionAlarm(cfg) {
  try {
    if (!isLinked(cfg)) return void (await chrome.alarms.clear(COMPANION_ALARM));
    if (!(await chrome.alarms.get(COMPANION_ALARM))) chrome.alarms.create(COMPANION_ALARM, { periodInMinutes: 1 });
  } catch {}
}

onCompanionChanged(syncCompanionAlarm);

// === Um clique no ícone inicia a gravação ===
// O clique no ícone é o único gesto de mouse que o Chrome aceita como invocação
// pro tabCapture — gastá-lo abrindo o popup custava um segundo clique. Na aba
// da reunião ociosa, o popup sai do caminho (setPopup vazio POR ABA) e o clique
// vira o início da gravação; gravando, fora de call ou em qualquer outra aba, o
// popup continua sendo a UI de sempre. O heartbeat (1/s) é quem reconcilia.
let oneClickStart = true; // cache da preferência; o heartbeat lê a cada tick
const popupBlankByTab = new Map(); // tabId → popup desativado? (só pra não repetir setPopup)

// O clique direto só pode substituir o popup quando gravar dali sai COMPLETO.
// Sem permissão de mic, o popup é justamente quem leva o usuário pra aba de
// permissão (o prompt não ancora em popup): tirá-lo do caminho numa instalação
// nova daria uma gravação sem a voz de quem gravou, e a aba de permissão nunca
// apareceria. Cache curto porque a resposta muda quando o usuário autoriza —
// e volta a mudar se ele revogar, então não vira latch.
const MIC_PERM_TTL_MS = 5000;
let micPerm = null; // { state, at }

async function micPermissionFresh() {
  if (micPerm && Date.now() - micPerm.at < MIC_PERM_TTL_MS) return micPerm.state;
  const state = await Promise.resolve(capture.micPermission()).catch(() => "unknown");
  micPerm = { state, at: Date.now() };
  return state;
}

// Gravar de um clique só é honesto quando o mic está desligado (nada a
// autorizar) ou a permissão já foi concedida.
async function oneClickReady() {
  const { captureMic = true } = await chrome.storage.local.get("captureMic");
  if (!captureMic) return true;
  return (await micPermissionFresh()) === "granted";
}

function openMicPermissionTab() {
  if (MW_BROWSER === "firefox") return; // lá o mic vem da página do Meet
  chrome.tabs.create({ url: chrome.runtime.getURL("mic-permission.html") });
}

function syncActionPopup(tabId, wantBlank) {
  if (tabId == null || popupBlankByTab.get(tabId) === wantBlank) return;
  popupBlankByTab.set(tabId, wantBlank);
  chrome.action.setPopup({ tabId, popup: wantBlank ? "" : "popup.html" }).catch(() => {});
}

onSettingsChanged((s) => {
  oneClickStart = s.oneClickStart;
  // Desligou: devolve o popup em toda aba que estava com ele desativado, na
  // hora — sem esperar o próximo heartbeat de cada uma.
  if (!oneClickStart) {
    for (const tabId of [...popupBlankByTab.keys()]) syncActionPopup(tabId, false);
  }
});

// O mic que o Meet transmite em cada aba ({ label, muted }), reportado pelo
// probe via content script. Volátil de propósito: o heartbeat repõe em 1s
// após restart do SW, e no pior caso a captura cai no fallback de sempre.
const meetMicByTab = new Map();

// Abas onde o início automático já teve sua vez nesta reunião — por tentativa
// feita OU porque o usuário parou a gravação na mão. Sem isto, parar a gravação
// no meio de uma reunião faria a extensão começar tudo de novo no tick seguinte,
// e não haveria como parar de gravar sem sair da call. Some com a aba, quando
// ela navega pra outra reunião, ou quando o usuário sai da call.
//
// Espelhado em storage.session: só na memória, o SW ser suspenso no meio da
// reunião apagaria o guard, o heartbeat seguinte viraria "primeira entrada na
// call" e a gravação que o usuário parou de propósito recomeçaria sozinha. Os
// eventos que LIMPAM (aba fechou, navegou) acordam o SW por listener, então o
// espelho não fica órfão.
const autoStartDone = new Set();
const AUTO_START_DONE_KEY = "autoStartDone";

function persistAutoStartDone() {
  chrome.storage.session.set({ [AUTO_START_DONE_KEY]: [...autoStartDone] }).catch(() => {});
}

function markAutoStartDone(tabId) {
  if (tabId == null) return;
  autoStartDone.add(tabId);
  persistAutoStartDone();
}

function clearAutoStartDone(tabId) {
  if (autoStartDone.delete(tabId)) persistAutoStartDone();
}

// A reunião que cada aba mostra, pelo código. O Meet troca a URL da MESMA
// reunião (/abc-defg-hij ↔ /meet/abc-defg-hij, query de entrada), e isso não é
// navegação: só outro código, ou sair da reunião, conta como mudança. Espelhado
// em storage.session pelo mesmo motivo do guard acima.
const meetingByTab = new Map();
const MEETING_BY_TAB_KEY = "meetingByTab";

/** Registra a reunião da aba. Devolve false se é a mesma de antes. */
function switchTabMeeting(tabId, code) {
  if (meetingByTab.has(tabId) && meetingByTab.get(tabId) === code) return false;
  meetingByTab.set(tabId, code);
  chrome.storage.session.set({ [MEETING_BY_TAB_KEY]: [...meetingByTab] }).catch(() => {});
  return true;
}

function forgetTabMeeting(tabId) {
  if (meetingByTab.delete(tabId)) {
    chrome.storage.session.set({ [MEETING_BY_TAB_KEY]: [...meetingByTab] }).catch(() => {});
  }
}

// Entrar na call e a captura estar pronta não são o mesmo instante: o Meet ainda
// está negociando o WebRTC quando o "estou na reunião" chega. Gravar cedo demais
// pega o começo sem as vozes remotas (elas entram no mix quando aparecem, mas os
// primeiros segundos sairiam mudos).
const AUTO_START_DELAY_MS = 2500;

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
        // O background renasceu no meio da gravação. No Firefox a página segue
        // gravando: a captura readota a sessão em vez de descartar os chunks.
        capture.resume?.({ tabId: rec.tabId(), sessionId: rec.sessionId() });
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
        const { [AUTO_START_DONE_KEY]: savedDone } = await chrome.storage.session.get(AUTO_START_DONE_KEY);
        for (const tabId of savedDone || []) autoStartDone.add(tabId);
      } catch {}
      try {
        const { [MEETING_BY_TAB_KEY]: savedMeetings } = await chrome.storage.session.get(MEETING_BY_TAB_KEY);
        for (const [tabId, code] of savedMeetings || []) meetingByTab.set(tabId, code);
      } catch {}
      try {
        const commands = await chrome.commands.getAll();
        shortcut = commands.find((c) => c.name === "toggle-recording")?.shortcut || "";
      } catch {}
      try {
        ({ oneClickStart } = await getSettings());
      } catch {}
      syncCompanionAlarm(await getCompanion());
      // O que o background anterior deixou pela metade (transcrição interrompida,
      // gravação sem stop). Solto e um pouco depois: não atrasa nenhuma entrada.
      if (capture.recover) setTimeout(runRecovery, RECOVER_DELAY_MS);
    })();
  }
  return restorePromise;
}

const RECOVER_DELAY_MS = 5000;

// A gravação ativa é lida na hora de recuperar, não antes: uma gravação que
// começou durante a espera não é órfã. Um início em andamento adia a vez.
function runRecovery() {
  if (startInFlight) {
    setTimeout(runRecovery, RECOVER_DELAY_MS);
    return;
  }
  const activeId = rec.isRecording() ? rec.sessionId() : null;
  capture.recover(activeId).catch((e) => console.error("[meet-whisper] recuperação falhou:", e));
}

// === Gravação muda ===
// As legendas dizem quem falou; o probe diz o nível do mic e do resto da
// reunião. Os dois juntos acusam a gravação que perdeu uma fonte com a reunião
// de pé (ver lib/silence.js). Mic sumido: religa o mic na hora, e avisa se não
// voltar. Som da reunião sumido: avisa.
const silence = createSilenceWatch();
const SILENCE_RENOTIFY_MS = 10 * 60 * 1000;
let silenceStreak = { mic: 0, remote: 0, all: 0 };
let silenceNotifiedAt = { mic: 0, remote: 0, all: 0 };
// Quantas checagens seguidas (uma a cada ~5 s) até avisar: absorve os segundos
// de entrada na call e dá tempo ao religamento do mic.
const SILENCE_NOTIFY_STREAK = 3;

function resetSilenceWatch() {
  silence.reset();
  silenceStreak = { mic: 0, remote: 0, all: 0 };
  silenceNotifiedAt = { mic: 0, remote: 0, all: 0 };
}

const SILENCE_TEXT = {
  mic: ["Sua voz não está sendo gravada", "Confira o microfone escolhido no Meet."],
  remote: ["O som da reunião não está sendo gravado", "A voz dos outros não está chegando na gravação."],
  all: ["A gravação está sem som", "Há gente falando, mas nada chega na gravação."],
};

async function onLevels(samples) {
  await restored();
  if (!rec.isRecording()) return;
  silence.addLevels(samples);
  const missing = silence.check();
  const sid = rec.sessionId();
  for (const kind of ["mic", "remote", "all"]) {
    if (!missing[kind]) {
      silenceStreak[kind] = 0;
      continue;
    }
    silenceStreak[kind]++;
    if (silenceStreak[kind] === 1) {
      console.warn(`[meet-whisper] gravação muda (${kind}): legendas com fala e nível em silêncio`);
      appendCaptureEvent(sid, { type: "silence", kind }).catch(() => {});
      if (kind !== "remote") capture.rearmMic?.(rec.tabId());
    }
    if (silenceStreak[kind] >= SILENCE_NOTIFY_STREAK && Date.now() - silenceNotifiedAt[kind] > SILENCE_RENOTIFY_MS) {
      silenceNotifiedAt[kind] = Date.now();
      appendCaptureEvent(sid, { type: "silenceWarned", kind }).catch(() => {});
      notify(...SILENCE_TEXT[kind]);
    }
  }
}

// Pré-aquece a captura + modelo Whisper assim que o user entra numa reunião,
// pra que "Iniciar gravação" não pague a latência de carregar o modelo.
function warmUp() {
  if (warmRequested) return;
  warmRequested = true;
  Promise.resolve(capture.warm()).catch(() => {});
}

// Um início de cada vez, do prepare ao capture.start. O corpo tem vários
// `await` entre o `isRecording()` e o `rec.begin()`: duas entradas quase juntas
// (duas abas com início automático, ou automático + clique) passariam AMBAS
// pela checagem antes de a primeira registrar a sessão — duas capturas vivas e
// um estado de gravação só, sobrescrito. O lock vale pra toda entrada: popup,
// atalho e início automático.
let startInFlight = null;

// A aba cujo início pela página ainda não foi confirmado. Enquanto ele não se
// confirma, o heartbeat dela segue respondendo "não está gravando": se a
// tentativa falhar, o content script não chegou a ligar e desligar as legendas
// do Meet por uma gravação que nunca existiu.
let unconfirmedStartTab = null;

// `gesture: false` é o início automático: ninguém clicou em nada, e a captura
// usa isso pra não trazer a aba do Meet pra frente à toa.
async function startRecording(tabId, meetUrl, captureMic = true, micDeviceId = null, { gesture = true } = {}) {
  if (startInFlight) return { ok: false, error: "outra gravação já está sendo iniciada" };
  startInFlight = doStartRecording(tabId, meetUrl, captureMic, micDeviceId, gesture);
  try {
    return await startInFlight;
  } finally {
    startInFlight = null;
    unconfirmedStartTab = null;
  }
}

async function doStartRecording(tabId, meetUrl, captureMic, micDeviceId, gesture) {
  console.log(`[meet-whisper] startRecording: tab=${tabId} captureMic=${captureMic} mic=${micDeviceId ?? "(auto)"}`);
  if (rec.isRecording()) return { ok: false, error: "já gravando" };
  if (tabId == null) return { ok: false, error: "aba do Meet não encontrada" };
  stopReadyBadge();

  // O que precisa vir antes da Sessão existir (no Chrome: foco + streamId do
  // tabCapture, que falha sem gesto — e aí nenhum registro é criado à toa).
  const prep = await capture.prepare(tabId, { gesture });
  console.log("[meet-whisper] startRecording: prepare ok");

  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const startedAt = Date.now();
  const meetName = rec.meetingName();
  await beginRecord({ id, meetUrl, meetName, startedAt });
  if (prep?.mode === "page") unconfirmedStartTab = tabId;
  rec.begin({ sessionId: id, tabId, startedAt });
  resetSilenceWatch();

  const meetMic = meetMicByTab.get(tabId) || null;
  console.log(`[meet-whisper] startRecording: sessão ${id}, chamando capture.start (meetMic=${JSON.stringify(meetMic)})`);
  const res = await capture.start({ prep, tabId, sessionId: id, captureMic, micDeviceId, meetMic });
  console.log("[meet-whisper] startRecording: capture.start →", JSON.stringify(res));
  if (!res?.ok) {
    // No descarte a Sessão some, então o id dela também: as falas que o content
    // script ainda mandar não podem virar linhas de um registro apagado.
    rec.abandon({ forget: Boolean(res?.discard) });
    const error = res?.error || "falha ao iniciar captura";
    console.error(`[meet-whisper] startRecording FALHOU: ${error}`);
    // `discard` vem do roteador do Chrome quando a captura pela página não
    // iniciou: era uma tentativa sem gesto, que antes nem chegava a criar
    // registro. Apagar mantém isso, em vez de empilhar uma Sessão "falhou" a
    // cada reunião em que o início automático não deu certo.
    if (res?.discard) await deleteSession(id).catch(() => markFailed(id, error));
    else await markFailed(id, error);
    return { ok: false, error };
  }
  unconfirmedStartTab = null;
  Promise.resolve(capture.warm()).catch(() => {});
  callTab(tabId, "recordingStarted", { startedAt });
  // Gravando, o clique no ícone volta a abrir o popup (é onde se para) — na
  // hora, sem esperar o próximo heartbeat reconciliar.
  syncActionPopup(tabId, false);

  // No Firefox o mic vem de dentro da página do Meet — permissão da extensão
  // não existe nem resolve; sem mic ali significa que o Meet não abriu device.
  // O mesmo vale no Chrome quando a gravação saiu pela página.
  const micFromPage = MW_BROWSER === "firefox" || prep?.mode === "page";
  const micNote = captureMic && !res.micOk
    ? (micFromPage
        ? "Sem a sua voz: o Meet não está usando o microfone."
        : "Sem a sua voz. Permita o microfone pelo ícone da extensão.")
    : "Para parar, clique no ícone da extensão.";
  notify("Gravação iniciada", micNote);
  startBadgeLoop();
  chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
  link.changed();
  return { ok: true, sessionId: id };
}

async function stopRecording(reason = null, detail = null) {
  if (!rec.isRecording()) return { ok: false };
  const tabId = rec.tabId();
  const sid = rec.end();
  // Parou nesta reunião: o início automático não tenta de novo enquanto a aba
  // não for pra outra call. Vale pro stop manual e pro automático.
  markAutoStartDone(tabId);
  console.log(`[meet-whisper] stopRecording: sessão ${sid} (motivo=${reason ?? "manual"})`);

  stopBadgeLoop();
  chrome.alarms.clear(WATCHDOG_ALARM);
  await capture.stop(tabId);
  await markStopped(sid, reason, detail);
  callTab(tabId, "recordingStopped");

  // O .webm sai aqui, não no fim da transcrição: é neste ponto que o áudio está
  // completo, e amarrá-lo à transcrição deixava o arquivo sem sair quando ela
  // está desligada. Só age se o salvamento automático estiver ligado.
  await capture.saveAudio(sid).catch((e) => console.error("[meet-whisper] auto-save do áudio falhou:", e));
  link.changed();

  // Transcrever na hora é o padrão; desligado, a gravação fica esperando o
  // usuário mandar transcrever pelo popup — o áudio já está salvo.
  const { autoTranscribe } = await getSettings();
  console.log(`[meet-whisper] stopRecording: captura parada (autoTranscribe=${autoTranscribe})`);
  if (autoTranscribe) {
    capture.transcribe(sid);
    notify("Gravação encerrada", "Transcrevendo. Avisamos quando terminar.");
  } else {
    notify("Gravação encerrada", "Áudio salvo. Transcreva pelo ícone da extensão.");
  }
  return { ok: true, sessionId: sid };
}

// `detail` vai pra sessão (stopDetail): dois gatilhos podem mostrar o mesmo
// título ao usuário, e depois é preciso saber qual deles parou a gravação.
async function autoStop(title, detail = title) {
  notify(title, "A gravação foi encerrada.");
  return stopRecording("auto", detail).catch((e) => console.error("[meet-whisper] auto-stop failed:", e));
}

// === Início automático ===
// Entrou numa reunião e a opção está ligada: grava sem pedir clique.
//
// No Chrome isso esbarra numa regra do navegador: `tabCapture` exige que a
// extensão tenha sido "invocada" naquela aba (clique no ícone ou atalho), então
// um começo espontâneo é recusado. O roteador da captura (capture/router.js)
// resolve isso gravando de dentro da página do Meet, que não precisa de gesto.
// Quando nem isso é possível (aba aberta antes de a extensão ser instalada ou
// recarregada, áudio da página ainda suspenso), o que falha vira o aviso de
// sempre em vez de uma sessão quebrada: ou `capture.prepare` estoura ANTES de
// qualquer registro ser criado, ou o registro é apagado (`discard`).
// Abas com um início automático a caminho (da entrada na call até a tentativa
// terminar). O heartbeat avisa o content script, que segura o aviso "clique no
// ícone pra gravar": pedir um clique segundos antes de a gravação começar
// sozinha só confunde. Se a tentativa falhar, o aviso sai no tick seguinte.
const autoStartPending = new Set();

async function maybeAutoStart(tabId) {
  if (tabId == null || autoStartDone.has(tabId) || rec.isRecording()) return;
  autoStartPending.add(tabId);
  try {
    await tryAutoStart(tabId);
  } finally {
    autoStartPending.delete(tabId);
  }
}

async function tryAutoStart(tabId) {
  let autoStart = false;
  try {
    ({ autoStart } = await getSettings());
  } catch {}
  if (!autoStart) return;
  markAutoStartDone(tabId);

  await new Promise((r) => setTimeout(r, AUTO_START_DELAY_MS));
  // A espera é longa o bastante pra reunião ter acabado, a aba ter sumido ou o
  // usuário ter começado a gravar na mão. `startInFlight` cobre a fresta que o
  // isRecording() não vê: outro início (manual ou de outra aba) no meio do
  // caminho — aí este desiste em silêncio, sem toast de erro pra ninguém.
  if (rec.isRecording() || startInFlight) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !isMeetingUrl(tab.url)) return;

  console.log(`[meet-whisper] início automático: gravando a aba ${tabId}`);
  const { captureMic = true, micDeviceId = null } = await chrome.storage.local.get(["captureMic", "micDeviceId"]);
  const res = await startRecording(tabId, tab.url, captureMic, micDeviceId, { gesture: false }).catch((e) => ({
    ok: false,
    error: String(e?.message || e),
  }));
  if (res.ok) return;

  console.warn(`[meet-whisper] início automático falhou: ${res.error}`);
  // A recusa do tabCapture tem um texto próprio e uma saída própria (um gesto),
  // então merece um aviso que diz isso em vez do erro cru — com o atalho no
  // centro da mensagem: é o gesto único que falta, e o modelo já está quente
  // (o warmUp roda na entrada da call), então o clique inicia sem latência.
  const needsGesture = /has not been invoked|invoked for the current page/i.test(res.error || "");
  const gesture = shortcut ? `use ${shortcut} ou clique no ícone da extensão` : "clique no ícone da extensão";
  notify(
    "Pronto para gravar",
    needsGesture
      ? `Para começar, ${gesture}.`
      : `Não deu para começar sozinho. Clique no ícone da extensão.`
  );
  // O aviso DENTRO da página, na hora — mais visível que a notificação do
  // sistema, e diz o gesto que falta. Botão clicável não existe de propósito:
  // clique na página não conta como invocação pro tabCapture.
  if (needsGesture) callTab(tabId, "readyNudge");
  startReadyBadge();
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
        ? `Meet Whisper: gravando ${elapsed}, mas o áudio não está sendo salvo. Confira a aba.`
        : `Meet Whisper: gravando ${elapsed}`,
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
  chrome.action.setBadgeBackgroundColor({ color: "#2447e0" });
  chrome.action.setTitle({ title: "Meet Whisper: clique para gravar" });
  let on = true;
  chrome.action.setBadgeText({ text: "!" });
  readyBadgeTimer = setInterval(() => {
    on = !on;
    chrome.action.setBadgeText({ text: on ? "!" : "" });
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

// === Eventos da captura ===
// No Chrome eles chegam por mensagem do offscreen (o serve() abaixo repassa);
// no Firefox o backend de captura vive neste mesmo contexto e chama direto.
// As duas rotas convergem nestas funções.

async function onCaptureLost() {
  await restored();
  if (rec.isRecording()) await autoStop("O som da aba parou de chegar");
}

// Sair da call também encerra o track do mic, um instante ANTES de a saída ser
// detectada: avisar na hora mostrava "Microfone desconectado" no fim de toda
// reunião. Espera um pouco e só avisa se a mesma gravação continua de pé.
const MIC_LOST_GRACE_MS = 4000;

async function onMicLost() {
  await restored();
  if (!rec.isRecording()) return;
  const sid = rec.sessionId();
  await new Promise((r) => setTimeout(r, MIC_LOST_GRACE_MS));
  if (!rec.isRecording() || rec.sessionId() !== sid) return;
  appendCaptureEvent(rec.sessionId(), { type: "micLost" }).catch(() => {});
  notify("Microfone desconectado", "A gravação continua só com o som da reunião.");
}

// O probe passou a seguir outro track do Meet (device trocado, reconexão). Não é
// erro, é o conserto acontecendo: só fica registrado na sessão.
async function onMicSwitched(info = {}) {
  await restored();
  if (!rec.isRecording()) return;
  console.log(`[meet-whisper] mic da gravação trocado: ${info.from ?? "?"} → ${info.label ?? "?"}`);
  appendCaptureEvent(rec.sessionId(), { type: "micSwitched", label: info.label ?? null, from: info.from ?? null }).catch(() => {});
}

async function onChunkAck() {
  await restored();
  rec.ackChunk();
}

// Espelhado em storage.session: a variável morre com o SW, e sem ela o popup
// voltaria a dizer "não carregado" com o modelo já pronto na GPU.
function onModelProgress(progress) {
  modelProgress = progress;
  chrome.storage.session.set({ modelProgress: progress }).catch(() => {});
  link.pulse({ recording: true }); // o ritmo de "gravando": o App acompanha a barra
}

// O envio pra API termina em "upload 100%" e ninguém avisa que acabou (o
// "ready" só vem do modelo local e da diarização). Sem limpar, o App mostraria
// "enviando o áudio" pra sempre.
function clearUploadProgress() {
  if (modelProgress?.status !== "upload") return;
  modelProgress = null;
  chrome.storage.session.remove("modelProgress").catch(() => {});
}

function onTranscriptionDone() {
  notify("Transcrição pronta", "Clique no ícone da extensão para ler.");
  clearUploadProgress();
  link.changed();
}

function onTranscriptionFailed(error) {
  clearUploadProgress();
  link.changed();
  notify("A transcrição falhou", error ? `${/[.!?]$/.test(error) ? error : `${error}.`} Tente de novo pelo ícone da extensão.` : "Tente de novo pelo ícone da extensão.");
}

capture.init({ onCaptureLost, onMicLost, onChunkAck, onLevels, onModelProgress, onTranscriptionDone, onTranscriptionFailed });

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

  // Transcrição pedida à mão pelo popup: sessão que ficou parada (auto-transcrição
  // desligada) ou que falhou e vai tentar de novo. Não espera terminar — quem
  // acompanha é o status da sessão, como no fluxo automático.
  transcribe: async (msg) => {
    await restored();
    if (!msg.id) return { ok: false, error: "sessão não informada" };
    if (rec.isRecording() && rec.sessionId() === msg.id) {
      return { ok: false, error: "essa gravação ainda está em andamento" };
    }
    console.log(`[meet-whisper] transcrição manual pedida: sessão ${msg.id}`);
    await capture.transcribe(msg.id);
    return { ok: true };
  },

  status: async () => {
    await restored();
    return { ...rec.snapshot(), modelProgress };
  },

  meetingEnded: async (msg, sender) => {
    await restored();
    const tabId = sender.tab?.id;
    console.log(`[meet-whisper] saída da call na aba ${tabId}`);
    if (rec.isRecordingTab(tabId)) await autoStop("A reunião terminou", `a aba saiu da call (${msg?.why || "botão de sair sumiu"})`);
    // Saiu da call: entrar de novo (pela tela de fim ou reabrindo o link na
    // mesma aba, que tem o mesmo código) é outra participação, e o início
    // automático volta a valer.
    rec.forgetTab(tabId);
    clearAutoStartDone(tabId);
    forgetTabMeeting(tabId);
  },

  // A captura viu tudo morrer por baixo (aba travou, MediaRecorder errou):
  // não adianta continuar "gravando" silêncio.
  captureLost: () => onCaptureLost(),

  micLost: () => onMicLost(),
  micSwitched: (msg) => onMicSwitched(msg),

  // O usuário (des)mutou na reunião: a gravação acompanha, silenciando ou
  // reativando o ramo do mic — o que os participantes ouvem é a referência.
  meetMicMuted: async (msg, sender) => {
    await restored();
    const tabId = sender.tab?.id;
    if (tabId != null) {
      meetMicByTab.set(tabId, { ...(meetMicByTab.get(tabId) || { label: "" }), muted: msg.muted });
    }
    if (rec.isRecordingTab(tabId)) return capture.setMicMuted(msg.muted, tabId);
  },

  speakers: async (msg) => {
    await restored();
    const sessionId = rec.sessionId();
    if (!sessionId) return { ok: true };
    rec.applySpeakerEvents(msg.events);
    silence.setSelf(msg.self);
    silence.addSpeech(msg.events);
    return capture.appendSpeakers(sessionId, msg.events);
  },

  chunkAck: () => onChunkAck(),

  modelProgress: (msg) => onModelProgress(msg.progress),

  transcriptionDone: () => onTranscriptionDone(),
  transcriptionFailed: (msg) => onTranscriptionFailed(msg.error),

  // Salvamento automático vindo do offscreen (Chrome): o Blob URL é montado lá
  // (service worker não tem createObjectURL) e o download acontece aqui. A
  // resposta só sai quando o arquivo terminou — é ela que libera o revoke do URL —
  // e diz em que caminho ele ficou.
  saveFile: async (msg) => {
    try {
      const downloadId = await chrome.downloads.download({
        url: msg.url,
        filename: msg.filename,
        saveAs: false,
        conflictAction: msg.replace ? "overwrite" : "uniquify",
      });
      await new Promise((resolve, reject) => {
        const listener = (delta) => {
          if (delta.id !== downloadId || !delta.state) return;
          const state = delta.state.current;
          if (state !== "complete" && state !== "interrupted") return;
          chrome.downloads.onChanged.removeListener(listener);
          if (state === "complete") resolve();
          else reject(new Error(delta.error?.current || "download interrompido"));
        };
        chrome.downloads.onChanged.addListener(listener);
      });
      return { ok: true, path: await savedPathOf(downloadId, msg.filename) };
    } catch (err) {
      console.error(`[meet-whisper] auto-save: download de ${msg.filename} falhou:`, err);
      return { ok: false, error: String(err) };
    }
  },

  findMeetTab: () => findMeetTab(),

  // Pedido das Configurações (acabou de parear) e do popup: fala com o App agora.
  companionSync: async () => {
    await restored();
    return (await link.changed()) || { ran: false };
  },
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
      maybeAutoStart(tabId); // solto: o heartbeat não espera a gravação começar
    }
    try {
      port.postMessage({
        recording: hb.recording && tabId !== unconfirmedStartTab,
        anyRecording: hb.anyRecording,
        autoStartPending: autoStartPending.has(tabId),
        shortcut,
      });
    } catch {} // a aba fechou entre a mensagem e a resposta

    // Em call, nada gravando (em nenhuma aba — segunda gravação não existe) e
    // mic resolvido: o clique no ícone desta aba grava direto. Qualquer outra
    // situação devolve o popup. Depois do postMessage: o sinal de vida não
    // espera a consulta de permissão.
    link.pulse({ recording: hb.anyRecording });

    const idleInCall = oneClickStart && msg.inCall && !hb.anyRecording;
    syncActionPopup(tabId, idleInCall && (await oneClickReady()));
  });

  // Só o content script morrendo derruba o port deste lado (o SW que morre leva
  // este listener junto e nunca chega aqui). Cobre o que tabs.onRemoved não
  // cobre: renderer crash e descarte da aba.
  port.onDisconnect.addListener(async () => {
    void chrome.runtime.lastError;
    await restored();
    if (rec.isRecordingTab(tabId)) await autoStop("A aba do Meet parou de responder", "o content script da aba morreu (recarregou, navegou ou travou)");
    // A página morreu (recarregar com F5 no meio da reunião, por exemplo): o que
    // vier depois nesta aba é uma participação nova. Sem isto o início
    // automático ficava "já usado" e a volta pra mesma call não gravava.
    if (tabId != null) {
      rec.forgetTab(tabId);
      clearAutoStartDone(tabId);
    }
  });
});

// === Eventos do Chrome ===

// Clique no ícone com o popup desativado — ou seja, aba de reunião ociosa com o
// 1-clique ligado. O clique É a invocação que o tabCapture exige, então a
// gravação começa aqui mesmo, sem popup no meio.
chrome.action.onClicked.addListener(async (tab) => {
  await restored();
  if (rec.isRecording()) return; // corrida rara: o heartbeat ainda não devolveu o popup
  if (!tab || !isMeetingUrl(tab.url)) return;
  const { captureMic = true, micDeviceId = null } = await chrome.storage.local.get(["captureMic", "micDeviceId"]);
  // A permissão pode ter sumido entre o último heartbeat e este clique (revogada
  // nas configurações do navegador): gravar mudo seria pior do que não gravar,
  // então manda pra aba de permissão — que é o caminho que o popup daria.
  if (captureMic && (await micPermissionFresh()) !== "granted") {
    notify("Permissão de microfone", "Autorize o microfone na aba que abrimos.");
    openMicPermissionTab();
    return;
  }
  const res = await startRecording(tab.id, tab.url, captureMic, micDeviceId).catch((e) => ({ ok: false, error: String(e) }));
  if (!res.ok) notify("Não deu pra iniciar", res.error || "Erro desconhecido.");
});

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
    notify("Meet Whisper", "Abra a aba do Meet e use o atalho de novo.");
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
  clearAutoStartDone(tabId);
  popupBlankByTab.delete(tabId);
  forgetTabMeeting(tabId);
  if (wasRecording) await autoStop("A aba do Meet foi fechada");
});

// Navegou pra fora da reunião (o Meet troca de URL ao sair da call em alguns
// fluxos) → para na hora, sem esperar o watchdog. A mesma reunião com outra URL
// não conta: o Meet faz isso sozinho ao entrar na call.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url) return;
  await restored();
  const code = meetingCode(changeInfo.url);
  if (!switchTabMeeting(tabId, code)) return;
  const leftMeeting = rec.isRecordingTab(tabId) && !code;
  rec.forgetTab(tabId);
  // Outra URL é outra reunião (ou o fim desta): o início automático volta a
  // valer nesta aba — é assim que a segunda call do dia grava sozinha também.
  clearAutoStartDone(tabId);
  // O Chrome zera o setPopup por aba na navegação; o espelho segue junto (senão
  // o syncActionPopup acharia que o popup ainda está desativado e não repunha).
  popupBlankByTab.delete(tabId);
  if (leftMeeting) await autoStop("Você saiu da reunião");
});

// O tick do watchdog que sobrevive ao SW dormir: acorda, reidrata e checa se os
// heartbeats "em call" sumiram há tempo demais.
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === COMPANION_ALARM) {
    await restored();
    link.changed();
    return;
  }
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
