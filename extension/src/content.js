// O que roda dentro da aba do Meet: manda sinal de vida, avisa que dá pra gravar
// e repassa as falas. Quem sabe ler o DOM do Meet é lib/meet.js — aqui não há um
// seletor sequer.

import { isMeetingUrl, isInActiveCall, isOnEndScreen, meetingName, selfName, observeSpeakers, observeCaptions, turnOnCaptions, turnOffCaptions } from "./lib/meet.js";
import { serve, call, post, alive, openPort, BACKGROUND, CONTENT, HEARTBEAT_PORT } from "./lib/bus.js";

if (!window.__meetWhisperInjected) {
  window.__meetWhisperInjected = true;
  start();
}

function start() {
  const HEARTBEAT_MS = 1000;
  const SPEAKER_FLUSH_MS = 3000;
  // Sem a tela de fim, o botão de sair sumir não prova que a call acabou: o Meet
  // tira a barra do lugar ao reconectar ("Reconectando…"), ao trocar de layout e
  // em travadas da aba. Parar ali partia uma reunião em vários arquivos e perdia
  // o que se falou até a gravação recomeçar (13/11/2026: 40 s e 89 s perdidos).
  // Com a tela de fim ("Você saiu da reunião"), o fim é confirmado na hora.
  const MEETING_END_GRACE_MS = 45_000;
  const NUDGE_KEY = "mw-nudge-shown";

  let recording = false;
  let wasInMeeting = false;
  let inCallNow = false;
  let leftCallAt = null;
  let shortcut = "";
  let speakerBuffer = [];
  let stopCaptions = null;
  let stopMic = null;
  let flushTimer = null;
  let heartbeatTimer = null;
  let hbPort = null;

  // O mic que o MEET transmite — device e mudo — vem do probe no MAIN world
  // (mic-probe.js), lendo a track de envio do RTCPeerConnection. É a verdade do
  // "o que os participantes ouvem": gravar desse device e silenciar junto com o
  // mudo da reunião. Mudança de mudo durante a gravação vai na hora pro
  // background; o resto pega carona no heartbeat.
  let meetMic = null; // { label, muted } | null = o probe nunca viu track de envio
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data?.__meetWhisper !== "micState") return;
    const next = { label: String(e.data.label || ""), muted: Boolean(e.data.muted) };
    const mutedChanged = meetMic?.muted !== next.muted;
    meetMic = next;
    if (recording && mutedChanged) post(BACKGROUND, "meetMicMuted", { muted: next.muted });
  });

  // "Quem falou" vem das LEGENDAS do Meet: elas trazem o nome certo (o Google sabe
  // qual voz é de quem) e o DOM delas atualiza mesmo com a aba em segundo plano.
  // O indicador de microfone (observeSpeakers) fica como reserva — contribui só
  // enquanto as legendas não produziram nada e é DESLIGADO quando elas engatam,
  // porque a partir daí os eventos dele seriam descartados de qualquer jeito.
  let captionsActive = false;
  let turnedCaptionsOn = false;
  const pushSpeech = (ev) => speakerBuffer.push(ev);

  function dropMicObserver() {
    stopMic?.();
    stopMic = null;
  }

  // Se fomos NÓS que ligamos as legendas, devolvemos o Meet como estava. Legenda
  // que o usuário já tinha antes da gravação não é nossa pra desligar.
  function restoreCaptions() {
    if (!turnedCaptionsOn) return;
    turnedCaptionsOn = false;
    turnOffCaptions();
  }

  function setRecording(next) {
    if (next === recording) return;
    recording = next;
    if (recording) {
      captionsActive = false;
      // O observer entra ANTES do clique: ele injeta o estilo que esconde o
      // painel, então as legendas já nascem invisíveis — sem flash na tela.
      stopCaptions = observeCaptions({
        onEvent: (ev) => {
          if (!captionsActive) {
            captionsActive = true;
            dropMicObserver();
          }
          pushSpeech(ev);
        },
      });
      turnedCaptionsOn = turnOnCaptions(); // liga as legendas — a fonte precisa existir no DOM
      stopMic = observeSpeakers({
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
    // `self`: o seu nome como o Meet mostra — é como o background separa a SUA
    // fala da dos outros ao checar se cada ramo da gravação está chegando.
    const res = await call(BACKGROUND, "speakers", { events, self: selfName() });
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
    hideNudge();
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
      onMessage: (status) => {
        shortcut = status.shortcut || "";
        setRecording(Boolean(status.recording));
        // Com um início automático a caminho, o aviso espera: mandar clicar no
        // ícone segundos antes de a gravação começar sozinha só confunde. Se a
        // tentativa falhar, o background para de avisar e o aviso sai aqui.
        if (inCallNow && !status.anyRecording && !status.autoStartPending) maybeShowNudge();
      },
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
    if (!isMeetingUrl(location.href)) return;
    const inCall = isInActiveCall();
    inCallNow = inCall;

    if (inCall) {
      wasInMeeting = true;
      leftCallAt = null;
    } else if (wasInMeeting) {
      // Saída de call sem navegação (o Meet é SPA): a tela de fim confirma na
      // hora; sem ela, debounce pra não disparar em transições de layout.
      const endScreen = isOnEndScreen();
      const confirmed = endScreen || (leftCallAt !== null && Date.now() - leftCallAt >= MEETING_END_GRACE_MS);
      if (confirmed) {
        wasInMeeting = false;
        leftCallAt = null;
        post(BACKGROUND, "meetingEnded", { why: endScreen ? "tela de fim da reunião" : `sem a barra da call por ${MEETING_END_GRACE_MS / 1000} s` });
      } else if (leftCallAt === null) {
        leftCallAt = Date.now();
      }
    }

    const port = heartbeatPort();
    if (!port) return;
    try {
      port.postMessage({ inCall, meetingName: meetingName(), meetMic });
    } catch {
      hbPort = null; // o port morreu entre o tick e o envio: reconecta no próximo
    }
  }

  serve(CONTENT, {
    recordingStarted: () => {
      setRecording(true);
      hideNudge();
      // O start pode ter corrido antes de o background conhecer o estado do mic
      // (SW recém-acordado): reafirma o mudo atual pra captura já nascer certa.
      if (meetMic) post(BACKGROUND, "meetMicMuted", { muted: meetMic.muted });
    },
    recordingStopped: () => setRecording(false),
    // O início automático foi recusado pelo Chrome (falta o gesto): mostra o
    // aviso NA PÁGINA, na hora, dizendo qual gesto falta. Um botão clicável não
    // resolveria — clique dentro da página não conta como invocação pro
    // tabCapture; o que este aviso faz é apontar o gesto que conta.
    readyNudge: () => {
      maybeShowNudge(true, shortcut
        ? `Meet Whisper: para gravar, use ${shortcut} ou clique no ícone da extensão.`
        : "Meet Whisper: para gravar, clique no ícone da extensão.");
    },
  });

  // === Aviso "pronto pra gravar" ===
  // tabCapture exige um gesto no ícone/atalho da extensão, então não dá pra
  // iniciar sozinho. O aviso aparece uma vez por reunião e some sozinho.
  function maybeShowNudge(force = false, customText = null) {
    if (!force) {
      try {
        if (sessionStorage.getItem(NUDGE_KEY) === location.href) return;
        sessionStorage.setItem(NUDGE_KEY, location.href);
      } catch {}
      if (document.getElementById("mw-nudge")) return;
    } else {
      // Forçado (auto-start recusado): substitui o aviso genérico se ele já
      // estiver na tela — a mensagem específica importa mais.
      document.getElementById("mw-nudge")?.remove();
    }

    const el = document.createElement("div");
    el.id = "mw-nudge";
    el.style.cssText = [
      "position:fixed", "bottom:96px", "left:16px", "z-index:2147483646",
      "display:flex", "align-items:center", "gap:10px",
      "background:rgba(32,33,36,0.95)", "color:#e8eaed",
      "padding:10px 14px", "border-radius:12px",
      "font:13px 'Google Sans',system-ui,sans-serif",
      "box-shadow:0 4px 12px rgba(0,0,0,0.35)",
      "transition:opacity 0.3s", "opacity:0",
    ].join(";");

    const text = document.createElement("span");
    text.textContent = customText || (shortcut
      ? `Meet Whisper: para gravar, use ${shortcut} ou clique no ícone da extensão.`
      : "Meet Whisper: para gravar, clique no ícone da extensão.");

    const close = document.createElement("button");
    close.textContent = "✕";
    close.setAttribute("aria-label", "Fechar aviso");
    close.style.cssText =
      "background:none;border:none;color:#9aa0a6;cursor:pointer;font-size:13px;padding:2px;line-height:1;";
    close.addEventListener("click", hideNudge);

    el.append(text, close);
    document.body.appendChild(el);
    requestAnimationFrame(() => (el.style.opacity = "1"));
    setTimeout(hideNudge, 15_000);
  }

  function hideNudge() {
    const el = document.getElementById("mw-nudge");
    if (!el) return;
    el.style.opacity = "0";
    setTimeout(() => el.remove(), 350);
  }

  heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
  heartbeat();
}
