// O seam entre os contextos da extensão: background ⇄ offscreen ⇄ content ⇄ popup.
//
// Uma mensagem é { target, type, ...payload }. `serve` absorve o boilerplate de
// MV3 que é fácil de errar em silêncio: filtrar o target, responder de forma
// assíncrona e devolver `true` pro canal ficar aberto até a resposta sair.
//
// Falha de entrega é normal aqui (o service worker dorme, o offscreen ainda não
// existe, a aba fechou). Por isso `call` devolve null em vez de estourar — mas
// avisa no console. Nada de `.catch(() => {})` espalhado.

export const BACKGROUND = "background";
export const OFFSCREEN = "offscreen";
export const CONTENT = "content";

// Num content script, o contexto morre quando a extensão é recarregada: o
// objeto `chrome` continua lá, mas `runtime.id` some. Exportado pra quem precisa
// se desligar quando vira órfão (o content script usa isso pra parar os timers).
export function alive() {
  return typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
}

function seamFailed(target, type, err) {
  console.warn(`[meet-whisper] mensagem ${type} → ${target} não chegou:`, err?.message || err);
}

/**
 * Registra os handlers de um contexto. `handlers` é um mapa type → função
 * (msg, sender) => resposta (pode ser async). O que ela devolver vira a resposta;
 * `undefined` vira { ok: true }.
 */
export function serve(target, handlers) {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.target !== target) return;
    const handler = handlers[msg.type];
    if (!handler) {
      sendResponse({ ok: false, error: `mensagem desconhecida: ${msg.type}` });
      return true;
    }
    Promise.resolve()
      .then(() => handler(msg, sender))
      .then((res) => sendResponse(res === undefined ? { ok: true } : res))
      .catch((err) => {
        console.error(`[meet-whisper] handler ${target}/${msg.type} falhou:`, err);
        sendResponse({ ok: false, error: String(err) });
      });
    return true; // mantém o canal aberto pra resposta assíncrona
  });
}

/** Envia e espera a resposta. Devolve null se o seam falhar. */
export async function call(target, type, payload = {}) {
  if (!alive()) return null;
  try {
    return await chrome.runtime.sendMessage({ target, type, ...payload });
  } catch (err) {
    seamFailed(target, type, err);
    return null;
  }
}

/** Envia sem esperar resposta. Usado quando o remetente não depende do resultado. */
export function post(target, type, payload = {}) {
  void call(target, type, payload);
}

export const HEARTBEAT_PORT = "heartbeat";

/**
 * Abre um Port com o background (chrome.runtime.connect). Pra tráfego frequente
 * — o heartbeat de 1/s — um port reaproveita o canal em vez de criar um por
 * mensagem, e o onDisconnect avisa na hora quando o outro lado morreu.
 * Devolve o port, ou null se o seam já morreu.
 */
export function openPort(name, { onMessage, onDisconnect } = {}) {
  if (!alive()) return null;
  try {
    const port = chrome.runtime.connect({ name });
    if (onMessage) port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      onDisconnect?.();
    });
    return port;
  } catch (err) {
    seamFailed(name, "connect", err);
    return null;
  }
}

/** Envia pro content script de uma aba específica. Devolve null se a aba sumiu.
 *  `target` opcional: a ponte de captura do Firefox atende num alvo próprio. */
export async function callTab(tabId, type, payload = {}, target = CONTENT) {
  if (!alive() || tabId == null) return null;
  try {
    return await chrome.tabs.sendMessage(tabId, { target, type, ...payload });
  } catch (err) {
    seamFailed(`tab:${tabId}`, type, err);
    return null;
  }
}
