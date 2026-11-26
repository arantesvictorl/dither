// O backend de captura do CHROME: tabCapture + documento offscreen.
//
// O background importa "mw-capture" e o build resolve pra este arquivo (ou pro
// firefox.js) — é o único ponto onde os dois navegadores divergem de verdade.
// Aqui não mora regra de gravação nenhuma: só o transporte até o offscreen, que
// é quem captura (offscreen.js) usando o motor compartilhado (lib/engine.js).
//
// O que o background recebe não é mais só esse transporte: é o roteador
// (capture/router.js) com dois modos. `tab` é o de sempre, definido aqui. `page`
// é a captura na página do Meet (capture/page.js), que entra quando o tabCapture
// é recusado por falta de gesto. As peças reais são montadas no fim do arquivo.

import { call, callTab, post, OFFSCREEN } from "../lib/bus.js";
import { updateSession } from "../lib/db.js";
import { getSettings } from "../lib/settings.js";
import { createPageCapture } from "./page.js";
import { createChromeCapture } from "./router.js";
import { CAPTURE_BRIDGE } from "./protocol.js";

const OFFSCREEN_URL = "offscreen.html";

async function offscreenExists() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await offscreenExists()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["USER_MEDIA"],
    justification: "Capturar o áudio da reunião e transcrever localmente via WebGPU.",
  });
}

const tab = {
  /** Eventos do capture chegam por mensagem do offscreen — o serve() do
   *  background já os trata; aqui não há nada pra ligar. */
  init() {},

  /** O que precisa acontecer ANTES de a Sessão existir. tabCapture exige que a
   *  aba alvo seja a ativa da janela focada quando pegamos o stream — senão
   *  "Extension has not been invoked for the current page".
   *
   *  `focus: false` é a sondagem do início automático (ver o prepare do
   *  roteador): pede o stream sem mexer em aba nem janela. Com gesto, o foco
   *  segue sendo trazido como sempre. */
  async prepare(tabId, { focus = true } = {}) {
    if (focus) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab && !tab.active) await chrome.tabs.update(tabId, { active: true });
        if (tab?.windowId) {
          const win = await chrome.windows.get(tab.windowId);
          if (!win.focused) await chrome.windows.update(tab.windowId, { focused: true });
        }
      } catch {}
    }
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

  // Pode ser chamada muito depois da gravação (transcrição manual, com o service
  // worker já reiniciado): o offscreen daquela sessão não existe mais, então
  // garante um antes de mandar — sem isso a mensagem cai no vazio.
  async transcribe(sessionId) {
    await ensureOffscreen();
    post(OFFSCREEN, "transcribe", { id: sessionId });
  },

  // Espera a resposta (ao contrário do transcribe): o offscreen do Chrome é
  // descartado quando fica ocioso, e a gravação parada é justamente o momento
  // em que ele fica — soltar sem esperar arriscaria matá-lo no meio do download.
  async saveAudio(sessionId) {
    await ensureOffscreen();
    return call(OFFSCREEN, "saveAudio", { id: sessionId });
  },

  // A recuperação roda no offscreen, onde o motor transcreve uma sessão por
  // vez. As configurações são lidas aqui: o offscreen não tem chrome.storage.
  async recover(activeId) {
    const { autoTranscribe } = await getSettings().catch(() => ({ autoTranscribe: true }));
    await ensureOffscreen();
    post(OFFSCREEN, "recover", { activeId, autoTranscribe });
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

  // Quem grava o mic é o offscreen, então é a permissão DELE que importa — e o
  // service worker não tem navigator.mediaDevices pra perguntar sozinho.
  async micPermission() {
    await ensureOffscreen();
    const res = await call(OFFSCREEN, "micPermission");
    return res?.state || "unknown";
  },
};

// O motor que a captura na página enxerga. O service worker não tem DOM, então
// nada roda aqui: cada operação é o mesmo pedido ao offscreen que o modo "tab"
// faz, e o offscreen lê os chunks do IndexedDB que o service worker gravou.
const page = createPageCapture({
  engine: {
    runTranscription: (sessionId) => tab.transcribe(sessionId),
    saveAudio: (sessionId) => tab.saveAudio(sessionId),
    warmModel: () => tab.warm(),
  },
});

// A ponte responde na hora ou não existe. O prazo curto é pra aba travada: o
// início automático não pode ficar pendurado esperando uma resposta que não vem.
const PING_TIMEOUT_MS = 1500;

function pingBridge(tabId) {
  return Promise.race([
    callTab(tabId, "ping", {}, CAPTURE_BRIDGE),
    new Promise((resolve) => setTimeout(() => resolve(null), PING_TIMEOUT_MS)),
  ]);
}

// storage.session: some quando o navegador fecha (a gravação também) e
// sobrevive ao service worker dormir, que é o que o roteador precisa.
const storage = {
  get: async (key) => (await chrome.storage.session.get(key))[key],
  set: (key, value) => chrome.storage.session.set({ [key]: value }),
  remove: (key) => chrome.storage.session.remove(key),
};

export default createChromeCapture({
  tab,
  page,
  storage,
  pingBridge,
  recordMode: async (sessionId, mode) => {
    await updateSession(sessionId, { captureMode: mode });
  },
  engineAlive: offscreenExists,
});
