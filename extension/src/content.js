// O que roda dentro da aba da reunião (Meet ou Teams): manda sinal de vida,
// mostra o painel na página e repassa as falas. Quem sabe ler o DOM de cada site
// é o adapter dele (lib/meet.js, lib/teams.js), escolhido pela URL em
// lib/platform.js. Aqui não há um seletor nem um hostname sequer.

import { platformFor } from "./lib/platform.js";
import { serve, call, post, alive, openPort, BACKGROUND, CONTENT, HEARTBEAT_PORT } from "./lib/bus.js";
import { panelView, shortError, createSpeakerTracker } from "./lib/panel-model.js";
import { createPanel } from "./panel.js";

// O site não muda enquanto a página vive: o adapter é escolhido uma vez.
const site = platformFor(location.href);

if (site && !window.__meetWhisperInjected) {
  window.__meetWhisperInjected = true;
  start(site);
}

function start(site) {
  const HEARTBEAT_MS = 1000;
  const SPEAKER_FLUSH_MS = 3000;
  // Sem a tela de fim, o botão de sair sumir não prova que a call acabou: o Meet
  // tira a barra do lugar ao reconectar ("Reconectando…"), ao trocar de layout e
  // em travadas da aba. Parar ali partia uma reunião em vários arquivos e perdia
  // o que se falou até a gravação recomeçar (13/11/2026: 40 s e 89 s perdidos).
  // Com a tela de fim ("Você saiu da reunião"), o fim é confirmado na hora.
  const MEETING_END_GRACE_MS = 45_000;

  let recording = false;
  let wasInMeeting = false;
  let inCallNow = false;
  let leftCallAt = null;
  let speakerBuffer = [];
  let stopCaptions = null;
  let stopMic = null;
  let flushTimer = null;
  let heartbeatTimer = null;
  let hbPort = null;
  let idleReported = false;

  // O mic que o MEET transmite — device e mudo — vem do probe no MAIN world
  // (mic-probe.js), lendo a track de envio do RTCPeerConnection. É a verdade do
  // "o que os participantes ouvem": gravar desse device e silenciar junto com o
  // mudo da reunião. Mudança de mudo durante a gravação vai na hora pro
  // background; o resto pega carona no heartbeat.
  let meetMic = null; // { label, muted } | null = o probe nunca viu track de envio
  let probeMic = null; // o que o probe leu do track, antes do botão do site opinar
  let domMuted = null; // o mudo que o botão do site mostra: true, false ou null (não sei)

  // Onde o adapter sabe ler o botão do microfone (Teams), um "mudo" certo ali
  // vale mesmo com o track de envio ainda vivo: não se sabe se esse site muta
  // desabilitando o track, e gravar a voz de quem se mutou é o erro a evitar.
  // No Meet o adapter não opina e vale só o probe, como sempre.
  function applyMic() {
    const muted = Boolean(probeMic?.muted) || domMuted === true;
    const next = probeMic || domMuted === true ? { label: probeMic?.label || "", muted } : null;
    const mutedChanged = Boolean(next) && meetMic?.muted !== next.muted;
    meetMic = next;
    if (recording && mutedChanged) post(BACKGROUND, "meetMicMuted", { muted: next.muted });
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data?.__meetWhisper !== "micState") return;
    probeMic = { label: String(e.data.label || ""), muted: Boolean(e.data.muted) };
    applyMic();
  });

  // Onde o site pede (Teams), o probe da página avisa a cada 2 s enquanto há
  // uma conexão recebendo áudio. Isso segura uma call que o botão de sair já
  // provou: a pessoa pode ir para o chat no meio da reunião, a barra some, e
  // parar ali partiria a gravação em dois arquivos. Nunca começa uma call.
  const PAGE_CALL_FRESH_MS = 6000;
  let pageCallAt = 0;
  if (site.pageProvesCall) {
    window.addEventListener("message", (e) => {
      if (e.source !== window || e.data?.__meetWhisper !== "callState") return;
      pageCallAt = e.data.live ? Date.now() : 0;
    });
  }

  // "Quem falou" vem das LEGENDAS do Meet: elas trazem o nome certo (o Google sabe
  // qual voz é de quem) e o DOM delas atualiza mesmo com a aba em segundo plano.
  // O indicador de microfone (observeSpeakers) fica como reserva — contribui só
  // enquanto as legendas não produziram nada e é DESLIGADO quando elas engatam,
  // porque a partir daí os eventos dele seriam descartados de qualquer jeito.
  let captionsActive = false;
  let turnedCaptionsOn = false;
  const pushSpeech = (ev) => {
    speakerBuffer.push(ev);
    if (talkers.apply(ev)) updatePanel();
  };

  function dropMicObserver() {
    stopMic?.();
    stopMic = null;
  }

  // Se fomos NÓS que ligamos as legendas, devolvemos o Meet como estava. Legenda
  // que o usuário já tinha antes da gravação não é nossa pra desligar.
  function restoreCaptions() {
    if (!turnedCaptionsOn) return;
    turnedCaptionsOn = false;
    site.turnOffCaptions();
  }

  function setRecording(next) {
    if (next === recording) return;
    recording = next;
    if (recording) {
      talkers.reset();
      captionsActive = false;
      // O observer entra ANTES do clique: ele injeta o estilo que esconde o
      // painel, então as legendas já nascem invisíveis — sem flash na tela.
      stopCaptions = site.observeCaptions({
        onEvent: (ev) => {
          if (!captionsActive) {
            captionsActive = true;
            dropMicObserver();
          }
          pushSpeech(ev);
        },
      });
      turnedCaptionsOn = site.turnOnCaptions(); // liga as legendas: a fonte precisa existir no DOM
      stopMic = site.observeSpeakers({
        onEvent: (ev) => {
          // Starts só até as legendas engatarem; stops passam SEMPRE. O próprio
          // dropMicObserver() emite os stops das falas abertas — engoli-los
          // deixaria um intervalo aberto até o fim da gravação, e essa voz
          // "fantasma" seria atribuída a todos os trechos da reunião.
          if (!captionsActive || ev.type === "stop") pushSpeech(ev);
        },
      });
      // As legendas podem ter emitido já no attach síncrono acima, antes de o
      // observer de mic existir — nesse caso ele já nasce dispensado.
      if (captionsActive) dropMicObserver();
      flushTimer = setInterval(flushSpeakers, SPEAKER_FLUSH_MS);
    } else {
      stopCaptions?.();
      stopCaptions = null;
      restoreCaptions();
      dropMicObserver();
      clearInterval(flushTimer);
      flushTimer = null;
      flushSpeakers();
    }
  }

  async function flushSpeakers() {
    if (speakerBuffer.length === 0) return;
    const events = speakerBuffer.splice(0, speakerBuffer.length);
    // `self`: o seu nome como o site mostra. É como o background separa a SUA
    // fala da dos outros ao checar se cada ramo da gravação está chegando.
    const res = await call(BACKGROUND, "speakers", { events, self: site.selfName() });
    if (!res) speakerBuffer.unshift(...events); // o seam falhou: tenta de novo no próximo flush
  }

  // === Órfão ===
  // A extensão foi recarregada: este content script perdeu o chrome.runtime, mas
  // os timers e observers continuariam rodando até a navegação — e uma aba de
  // Meet vive horas. Desliga tudo, direto (sem flush: o seam já morreu).
  function die() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    stopCaptions?.();
    stopCaptions = null;
    restoreCaptions(); // clique no DOM, funciona mesmo com o chrome.runtime morto
    dropMicObserver();
    clearInterval(flushTimer);
    flushTimer = null;
    speakerBuffer = [];
    recording = false;
    clearTimeout(noticeTimer);
    panel?.destroy();
    panel = null;
  }

  // === Painel ===
  // A telinha da extensão na página da reunião: aparece sozinha quando a call
  // está de pé e fica depois dela só enquanto houver o que mostrar da Sessão
  // recém-gravada. O que mostrar é decidido em lib/panel-model.js, com o que o
  // background conta desta aba (na resposta do sinal de vida e em avisos de
  // mudança); o desenho é de src/panel.js. Substitui os avisos cinzas que
  // pediam o clique no ícone.
  const NOTICE_MS = 4000;
  const talkers = createSpeakerTracker();
  let panel = null; // criado na primeira vez que há o que mostrar
  let panelEnabled = false; // até o background dizer que a opção está ligada
  let panelMode = "side"; // ao lado da call ou flutuante (Configurações)
  // Conta as calls desta aba: o painel volta a tentar ficar ao lado numa call
  // nova, mesmo que na anterior nenhuma técnica tenha empurrado o site.
  let callSeq = 0;
  let tabState = { startedAt: null, session: null, anyRecording: false, autoStartPending: false, needsIcon: false };
  let dismissedId = null; // a Sessão que o usuário fechou, ou a da call anterior
  // A Sessão que ESTA página viu ser gravada. O background guarda a última de
  // cada aba e nem sempre fica sabendo que a página morreu (ele estava
  // dormindo): sem isto, recarregar a aba dias depois traria "Pronta" de uma
  // reunião antiga numa página fora de call.
  let ownSessionId = null;
  // O site trocou a URL, sem recarregar, para uma página que não é de reunião
  // (o Meet volta para a tela inicial assim em alguns fluxos). O sinal de vida
  // para ali e as marcas de call ficam como estavam: o painel não se fia nelas.
  let leftCallPage = false;
  let actionPending = false;
  let notice = "";
  let noticeTimer = null;

  function applyTabState(status) {
    if (!status) return;
    panelEnabled = status.panel !== false;
    if (status.panelMode) panelMode = status.panelMode;
    tabState = {
      startedAt: status.startedAt ?? null,
      session: status.session || null,
      anyRecording: Boolean(status.anyRecording),
      autoStartPending: Boolean(status.autoStartPending),
      needsIcon: Boolean(status.needsIcon),
    };
    if (status.recording && status.session?.id) ownSessionId = status.session.id;
    setRecording(Boolean(status.recording));
    updatePanel();
  }

  function updatePanel() {
    const view = panelView({
      enabled: panelEnabled,
      // Dentro da tolerância de fim de call o painel fica: a barra do site some
      // por instantes ao reconectar, e ele não pisca junto.
      callLive: !leftCallPage && (inCallNow || wasInMeeting),
      recording,
      startedAt: tabState.startedAt,
      session: tabState.session?.id === ownSessionId ? tabState.session : null,
      dismissedId,
      pending: actionPending || (tabState.autoStartPending && !recording),
      otherRecording: tabState.anyRecording && !recording,
      needsIcon: tabState.needsIcon,
      notice,
    });
    if (!view && !panel) return;
    if (!panel) panel = createPanel({ onAction: onPanelAction, dock: site.dock });
    panel.render(view, { startedAt: tabState.startedAt, speakers: talkers.list(), mode: panelMode, callSeq });
  }

  function showNotice(text) {
    notice = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      notice = "";
      updatePanel();
    }, NOTICE_MS);
  }

  async function onPanelAction(action) {
    const sid = tabState.session?.id;
    if (action === "close") {
      dismissedId = sid ?? null;
      return updatePanel();
    }
    if (action === "view") {
      if (sid) post(BACKGROUND, "openViewer", { id: sid });
      return;
    }
    if (actionPending) return;
    actionPending = true;
    updatePanel();
    let res = null;
    try {
      // `gesture: false`: clique na página não vale como invocação para o
      // tabCapture do Chrome, e o background grava de dentro da página.
      if (action === "start") res = await call(BACKGROUND, "start", { gesture: false });
      else if (action === "stop") res = await call(BACKGROUND, "stop");
      else if (action === "transcribe" && sid) res = await call(BACKGROUND, "transcribe", { id: sid });
    } finally {
      actionPending = false;
    }
    if (!alive()) return;
    // Sem diálogo: o erro curto ocupa a linha de estado por alguns segundos.
    if (action === "start" && !res?.ok) showNotice(shortError(res?.error));
    if (action === "transcribe" && !res?.ok) showNotice("Não deu para transcrever");
    updatePanel();
  }

  // === Sinal de vida ===
  // A cada 1s informa o background se a call está ativa. É o que alimenta o
  // watchdog de auto-stop: a decisão fica do lado do background, então sobrevive
  // a reload e navegação desta página.
  //
  // Vai por PORT, não sendMessage: 1 msg/s criaria um canal novo por tick, e o
  // port ainda dá ao background o onDisconnect — detecção imediata de que esta
  // aba morreu (fechou, travou, navegou), sem esperar o watchdog.
  function heartbeatPort() {
    if (hbPort) return hbPort;
    hbPort = openPort(HEARTBEAT_PORT, {
      onMessage: applyTabState,
      // O service worker dormiu (ou a extensão recarregou): solta o port e deixa
      // o próximo tick reconectar — se o contexto morreu de vez, o tick se mata.
      onDisconnect: () => {
        hbPort = null;
      },
    });
    return hbPort;
  }

  function heartbeat() {
    if (!alive()) return die();
    try {
      beat();
    } finally {
      updatePanel();
    }
  }

  function beat() {
    if (!site.canHostCall(location.href)) {
      leftCallPage = true;
      return;
    }
    let inCall = site.isInActiveCall();
    // A tela de fim manda mais do que a conexão, que pode demorar a fechar.
    if (!inCall && wasInMeeting && Date.now() - pageCallAt < PAGE_CALL_FRESH_MS && !site.isOnEndScreen()) inCall = true;
    inCallNow = inCall;
    if (site.micMuted) {
      const muted = inCall ? site.micMuted() : null;
      if (muted !== domMuted) {
        domMuted = muted;
        applyMic();
      }
    }

    if (inCall) {
      // Outra call começou nesta aba: o que sobrou da anterior no painel sai.
      if ((!wasInMeeting || leftCallPage) && !recording && tabState.session) dismissedId = tabState.session.id;
      if (!wasInMeeting) callSeq++;
      wasInMeeting = true;
      leftCallAt = null;
      leftCallPage = false;
    } else if (wasInMeeting) {
      // Saída de call sem navegação (o Meet é SPA): a tela de fim confirma na
      // hora; sem ela, debounce pra não disparar em transições de layout.
      const endScreen = site.isOnEndScreen();
      const confirmed = endScreen || (leftCallAt !== null && Date.now() - leftCallAt >= MEETING_END_GRACE_MS);
      if (confirmed) {
        wasInMeeting = false;
        leftCallAt = null;
        site.callEnded?.();
        post(BACKGROUND, "meetingEnded", { why: endScreen ? "tela de fim da reunião" : `sem a barra da call por ${MEETING_END_GRACE_MS / 1000} s` });
      } else if (leftCallAt === null) {
        leftCallAt = Date.now();
      }
    }

    // Uma página que só PODERIA ter uma call (o Teams aberto no chat, o dia
    // inteiro) não tem o que dizer a cada segundo: o sinal acordaria o
    // background à toa, e o nome dela passaria por cima do nome da reunião de
    // outra aba. Ela avisa uma vez que está parada e se cala até a call
    // começar. Numa URL de reunião (toda página do Meet que chega aqui) nada
    // disso se aplica e o sinal sai sempre.
    const knownMeeting = site.isMeetingUrl(location.href);
    const idle = !inCall && !wasInMeeting && !recording && !knownMeeting;
    if (idle && idleReported) return;

    const port = heartbeatPort();
    if (!port) return;
    try {
      // Sem `meetingName` (undefined some no caminho), o background mantém o
      // nome que já tinha.
      port.postMessage({ inCall, meetingName: inCall || knownMeeting ? site.meetingName() : undefined, meetMic });
      idleReported = idle;
    } catch {
      hbPort = null; // o port morreu entre o tick e o envio: reconecta no próximo
    }
  }

  serve(CONTENT, {
    recordingStarted: (msg) => {
      applyTabState(msg);
      setRecording(true);
      // O start pode ter corrido antes de o background conhecer o estado do mic
      // (SW recém-acordado): reafirma o mudo atual pra captura já nascer certa.
      if (meetMic) post(BACKGROUND, "meetMicMuted", { muted: meetMic.muted });
    },
    recordingStopped: (msg) => {
      applyTabState(msg);
      setRecording(false);
    },
    // A Sessão desta aba mudou (transcrevendo, pronta, falhou) ou o progresso
    // andou. Chega mesmo com o sinal de vida calado, depois da call.
    panelState: (msg) => applyTabState(msg),
  });

  heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
  heartbeat();
}
