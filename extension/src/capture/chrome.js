// O backend de captura do CHROME: tabCapture + documento offscreen.
//
// O background importa "mw-capture" e o build resolve pra este arquivo (ou pro
// firefox.js) — é o único ponto onde os dois navegadores divergem de verdade.
// Aqui não mora regra de gravação nenhuma: só o transporte até o offscreen, que
// é quem captura (offscreen.js) usando o motor compartilhado (lib/engine.js).

import { call, post, OFFSCREEN } from "../lib/bus.js";

const OFFSCREEN_URL = "offscreen.html";

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (contexts.length > 0) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["USER_MEDIA"],
    justification: "Capturar áudio do Meet e transcrever localmente via WebGPU.",
  });
}

export default {
  /** Eventos do capture chegam por mensagem do offscreen — o serve() do
   *  background já os trata; aqui não há nada pra ligar. */
  init() {},

  /** O que precisa acontecer ANTES de a Sessão existir. tabCapture exige que a
   *  aba alvo seja a ativa da janela focada quando pegamos o stream — senão
   *  "Extension has not been invoked for the current page". */
  async prepare(tabId) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && !tab.active) await chrome.tabs.update(tabId, { active: true });
      if (tab?.windowId) {
        const win = await chrome.windows.get(tab.windowId);
        if (!win.focused) await chrome.windows.update(tab.windowId, { focused: true });
      }
    } catch {}
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    return { streamId };
  },

  async start({ prep, sessionId, captureMic, micDeviceId, meetMic }) {
    await ensureOffscreen();
    return call(OFFSCREEN, "start", {
      streamId: prep.streamId,
      sessionId,
      captureMic,
      micDeviceId,
      meetMicLabel: meetMic?.label ?? null,
      meetMicMuted: meetMic?.muted ?? false,
    });
  },

  stop() {
    return call(OFFSCREEN, "stop");
  },

  transcribe(sessionId) {
    post(OFFSCREEN, "transcribe", { id: sessionId });
  },

  setMicMuted(muted) {
    return call(OFFSCREEN, "setMicMuted", { muted });
  },

  async appendSpeakers(sessionId, events) {
    await ensureOffscreen();
    return call(OFFSCREEN, "appendSpeakers", { sessionId, events });
  },

  warm() {
    return ensureOffscreen().then(() => post(OFFSCREEN, "warmModel"));
  },
};
