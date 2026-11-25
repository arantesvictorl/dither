// O que roda dentro da aba da reunião (Meet ou Teams): manda sinal de vida,
// avisa que dá pra gravar e repassa as falas. Quem sabe ler o DOM de cada site
// é o adapter dele (lib/meet.js, lib/teams.js), escolhido pela URL em
// lib/platform.js. Aqui não há um seletor nem um hostname sequer.

import { platformFor } from "./lib/platform.js";
import { serve, call, post, alive, openPort, BACKGROUND, CONTENT, HEARTBEAT_PORT } from "./lib/bus.js";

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
    site.turnOffCaptions();
  }

  function setRecording(next) {
    if (next === recording) return;
    recording = next;
    if (recording) {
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
    if (!site.canHostCall(location.href)) return;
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
      wasInMeeting = true;
      leftCallAt = null;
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
