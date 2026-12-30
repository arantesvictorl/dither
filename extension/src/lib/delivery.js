// A Entrega: quando a transcrição fica pronta, o texto vai por HTTP para o
// servidor que o usuário configurou, sem passar pela pasta de Downloads.
//
// Roda no service worker, que tem as configurações, o banco e a rede. O pedido
// fica gravado na Sessão (`delivery`) antes de sair: servidor fora do ar ou
// navegador fechado no meio não perdem a reunião, só atrasam.

import { getTranscript, listSessions, updateSession } from "./db.js";
import { authHeadersFor, getSettings } from "./settings.js";
import { filenameFor, formatTranscript } from "./transcript.js";

export const DELIVERY = { PENDING: "pending", SENT: "sent", FAILED: "failed" };
export const DELIVERY_ALARM = "delivery-retry";

const RETRY_MIN = 5;
// Abaixo dos 30 s que o Chrome dá a um service worker parado.
const TIMEOUT_MS = 20_000;

/**
 * O corpo do envio. `id` é o da Sessão e se repete quando a transcrição é
 * refeita ou o envio é tentado de novo: quem recebe atualiza em vez de duplicar.
 * `filename` e `text` são os do .txt que o Dither exporta.
 */
export function deliveryPayload(session, transcript) {
  return {
    format: "dither-transcript",
    version: 1,
    id: session.id,
    name: session.meetName || null,
    startedAt: new Date(session.startedAt).toISOString(),
    durationSec: Math.round(session.audioDurationSec || 0),
    filename: filenameFor(session, "txt"),
    text: formatTranscript({ ...session, transcript }),
  };
}

/** Um envio. Devolve como a entrega ficou: `{ status, error, unreachable? }`. */
export async function postTranscript({ url, token }, payload, fetchFn = fetch) {
  let res;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeadersFor({ apiKey: token }) },
      body: JSON.stringify(payload),
      credentials: "omit",
      // Seguir um redirecionamento 301/302 troca o POST por um GET sem corpo: uma
      // página de login responderia 200 e a reunião passaria por entregue.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    console.warn("[dither] entrega: o servidor não respondeu:", err);
    return { status: DELIVERY.PENDING, error: "O servidor não respondeu.", unreachable: true };
  }
  if (res.ok) return { status: DELIVERY.SENT, error: null };
  if (res.type === "opaqueredirect") {
    return { status: DELIVERY.FAILED, error: "O endereço redireciona para outro." };
  }
  // Passa sozinho (servidor reiniciando, limite de pedidos) ou só mexendo nas
  // configurações (chave errada, endereço errado)?
  const temporary = res.status >= 500 || res.status === 408 || res.status === 429;
  return { status: temporary ? DELIVERY.PENDING : DELIVERY.FAILED, error: `O servidor respondeu ${res.status}.` };
}

// `notify(title, message)` é a notificação do background. O resto é injetável
// para os testes, como no createRecordingState.
export function createDelivery({
  notify,
  loadSettings = getSettings,
  db = { getTranscript, listSessions, updateSession },
  post = postTranscript,
  alarms = chrome.alarms,
}) {
  // Uma coisa de cada vez: uma transcrição refeita no meio do envio da anterior
  // só marca o pedido dela depois, e não é dada por entregue com o texto velho.
  let queue = Promise.resolve();
  const inOrder = (job) =>
    (queue = queue.then(job).catch((err) => console.error("[dither] entrega falhou:", err)));

  async function sendPending() {
    const { delivery: target } = await loadSettings();
    const pending = target.enabled
      ? (await db.listSessions()).filter((s) => s.delivery?.status === DELIVERY.PENDING)
      : [];
    let waiting = pending.length;
    for (const session of pending) {
      const payload = deliveryPayload(session, await db.getTranscript(session.id));
      const { status, error, unreachable } = await post(target, payload);
      await db.updateSession(session.id, { delivery: { status, error } });
      if (status !== DELIVERY.PENDING) waiting--;
      if (status === DELIVERY.FAILED) {
        notify("O envio da transcrição falhou", `${error} Confira as configurações e envie de novo pelo ícone da extensão.`);
      } else if (status === DELIVERY.PENDING && !session.delivery.error) {
        notify("A transcrição ainda não foi enviada", `${error} Vamos tentar de novo a cada ${RETRY_MIN} minutos.`);
      }
      // Servidor fora do ar: as outras esperariam o mesmo tempo para nada.
      if (unreachable) break;
    }
    if (waiting) await alarms.create(DELIVERY_ALARM, { periodInMinutes: RETRY_MIN });
    else await alarms.clear(DELIVERY_ALARM);
  }

  return {
    /** Pede a entrega de uma Sessão transcrita. Desligada, não faz nada. */
    request: (id) =>
      inOrder(async () => {
        if (!(await loadSettings()).delivery.enabled) return;
        await db.updateSession(id, { delivery: { status: DELIVERY.PENDING, error: null } });
        await sendPending();
      }),

    /** O alarme: tenta de novo o que ficou pendente. */
    retry: () => inOrder(sendPending),

    // O alarme pode não sobreviver a reabrir o navegador ou recarregar a
    // extensão. Com ele de pé, quem tenta de novo é ele.
    resume: () =>
      inOrder(async () => {
        if (!(await alarms.get(DELIVERY_ALARM))) await sendPending();
      }),
  };
}
