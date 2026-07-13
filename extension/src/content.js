// O que roda dentro da aba do Meet: manda sinal de vida, avisa que dá pra gravar
// e repassa as falas. Quem sabe ler o DOM do Meet é lib/meet.js — aqui não há um
// seletor sequer.

import { isMeetingUrl, isInActiveCall, isOnEndScreen, meetingName, observeSpeakers } from "./lib/meet.js";
import { serve, call, post, BACKGROUND, CONTENT } from "./lib/bus.js";

if (!window.__meetWhisperInjected) {
  window.__meetWhisperInjected = true;
  start();
}

function start() {
  const HEARTBEAT_MS = 1000;
  const SPEAKER_FLUSH_MS = 3000;
  const MEETING_END_DEBOUNCE_MS = 5000;
  const NUDGE_KEY = "mw-nudge-shown";

  let recording = false;
  let wasInMeeting = false;
  let leftCallAt = null;
  let shortcut = "";
  let speakerBuffer = [];
  let stopObserving = null;
  let flushTimer = null;

  function setRecording(next) {
    if (next === recording) return;
    recording = next;
    if (recording) {
      stopObserving = observeSpeakers({ onEvent: (ev) => speakerBuffer.push(ev) });
      flushTimer = setInterval(flushSpeakers, SPEAKER_FLUSH_MS);
    } else {
      stopObserving?.(); // fecha as falas abertas — os eventos caem no buffer
      stopObserving = null;
      clearInterval(flushTimer);
      flushTimer = null;
      flushSpeakers();
    }
  }

  async function flushSpeakers() {
    if (speakerBuffer.length === 0) return;
    const events = speakerBuffer.splice(0, speakerBuffer.length);
    const res = await call(BACKGROUND, "speakers", { events });
    if (!res) speakerBuffer.unshift(...events); // o seam falhou: tenta de novo no próximo flush
  }

  // === Sinal de vida ===
  // A cada 1s informa o background se a call está ativa. É o que alimenta o
  // watchdog de auto-stop: a decisão fica do lado do background, então sobrevive
  // a reload e navegação desta página.
  async function heartbeat() {
    if (!isMeetingUrl(location.href)) return;
    const inCall = isInActiveCall();

    if (inCall) {
      wasInMeeting = true;
      leftCallAt = null;
    } else if (wasInMeeting) {
      // Saída de call sem navegação (o Meet é SPA): a tela de fim confirma na
      // hora; sem ela, debounce pra não disparar em transições de layout.
      const confirmed = isOnEndScreen() || (leftCallAt !== null && Date.now() - leftCallAt >= MEETING_END_DEBOUNCE_MS);
      if (confirmed) {
        wasInMeeting = false;
        leftCallAt = null;
        post(BACKGROUND, "meetingEnded");
      } else if (leftCallAt === null) {
        leftCallAt = Date.now();
      }
    }

    const status = await call(BACKGROUND, "heartbeat", { inCall, meetingName: meetingName() });
    if (!status) return;
    shortcut = status.shortcut || "";
    setRecording(Boolean(status.recording));
    if (inCall && !status.anyRecording) maybeShowNudge();
  }

  serve(CONTENT, {
    recordingStarted: () => {
      setRecording(true);
      hideNudge();
    },
    recordingStopped: () => setRecording(false),
  });

  // === Aviso "pronto pra gravar" ===
  // tabCapture exige um gesto no ícone/atalho da extensão, então não dá pra
  // iniciar sozinho. O aviso aparece uma vez por reunião e some sozinho.
  function maybeShowNudge() {
    try {
      if (sessionStorage.getItem(NUDGE_KEY) === location.href) return;
      sessionStorage.setItem(NUDGE_KEY, location.href);
    } catch {}
    if (document.getElementById("mw-nudge")) return;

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
    text.textContent = shortcut
      ? `Meet Whisper: clique no ícone da extensão ou ${shortcut} pra gravar`
      : "Meet Whisper: clique no ícone da extensão pra gravar";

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

  setInterval(heartbeat, HEARTBEAT_MS);
  heartbeat();
}
