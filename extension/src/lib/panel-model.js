// O Painel: a telinha que aparece sozinha na página da reunião. Aqui mora a
// parte que não toca em DOM: do que o background conta sobre a aba sai o que o
// painel mostra (qual rótulo, qual botão, o relógio, se aparece ou some). Quem
// desenha é src/panel.js.

export const PANEL_WIDTH = 280;
// O painel nunca cobre a barra de controles da call, que fica embaixo nos dois
// sites: esta faixa do pé da janela é dela.
export const BOTTOM_RESERVE = 104;
export const EDGE_MARGIN = 12;
export const DEFAULT_TOP = 76;

export const UI_KEY = "panelUi";

/** mm:ss, ou h:mm:ss a partir de uma hora. */
export function fmtTimer(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * O progresso da transcrição em 0..100, ou null quando não se sabe. O que chega
 * é o `modelProgress` do background, que tem vários formatos (baixar modelo,
 * enviar áudio, separar vozes); só vale o que traz um número e ainda não acabou.
 */
export function progressPct(p) {
  if (!p || p.status === "ready" || p.status === "done") return null;
  const n = Number(p.progress);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(100, Math.round(n));
}

/**
 * O erro de um início que não deu certo, curto o bastante para a linha de
 * estado. A recusa do Chrome por falta de gesto tem saída própria (o ícone), e
 * é ela que o texto aponta.
 */
export function shortError(error) {
  const text = String(error || "");
  if (/has not been invoked|invoked for the current page/i.test(text)) return "Use o ícone";
  if (/já gravando|já está sendo iniciada/i.test(text)) return "Já gravando";
  if (/permissão de microfone/i.test(text)) return "Permita o microfone";
  return "Não deu para gravar";
}

/**
 * Onde o painel pode ficar na vertical: nunca acima do topo, nunca sobre a
 * barra da call. Numa janela baixa demais, o topo ganha.
 */
export function clampTop(top, viewportHeight, panelHeight) {
  const max = Math.max(EDGE_MARGIN, viewportHeight - BOTTOM_RESERVE - panelHeight);
  const n = Number.isFinite(Number(top)) ? Number(top) : DEFAULT_TOP;
  return Math.round(Math.min(Math.max(n, EDGE_MARGIN), max));
}

/** O que foi salvo em chrome.storage.local, com o que falta preenchido. */
export function normalizeUi(raw) {
  const top = Number(raw?.top);
  return {
    collapsed: Boolean(raw?.collapsed),
    top: Number.isFinite(top) && top >= 0 ? Math.round(top) : DEFAULT_TOP,
    side: raw?.side === "left" ? "left" : "right",
  };
}

/**
 * A borda em que o painel fica ao ser arrastado: a da metade da janela onde o
 * ponteiro está. É a saída quando o site abre o chat ou a lista de pessoas na
 * direita, por baixo dele.
 */
export function sideFor(pointerX, viewportWidth) {
  return Number(pointerX) < Number(viewportWidth) / 2 ? "left" : "right";
}

/**
 * Como o painel cabe acima da barra da call numa janela baixa: inteiro
 * ("full"), sem a lista de quem falou ("compact") ou só a pílula ("pill").
 * `cardHeight` é a altura com tudo; `speakersHeight`, o quanto a lista ocupa.
 */
export function fitMode(cardHeight, speakersHeight, viewportHeight) {
  const room = viewportHeight - BOTTOM_RESERVE - EDGE_MARGIN;
  if (cardHeight <= room) return "full";
  if (speakersHeight > 0 && cardHeight - speakersHeight <= room) return "compact";
  return "pill";
}

/**
 * Quem já falou nesta gravação e quem fala agora. Alimentado pelos mesmos
 * eventos de fala que vão para o background. Na lista, quem fala agora vem
 * primeiro e depois quem falou por último: numa reunião grande a lista não
 * cabe inteira, e o destaque não pode ficar escondido lá embaixo.
 */
export function createSpeakerTracker() {
  const known = []; // o mais recente na frente
  const active = new Set();
  return {
    apply(ev) {
      const name = String(ev?.speaker || "").trim();
      if (!name) return false;
      if (ev.type === "start") {
        const wasActive = active.has(name);
        if (wasActive) return false;
        const at = known.indexOf(name);
        if (at >= 0) known.splice(at, 1);
        known.unshift(name);
        active.add(name);
        return true;
      }
      if (ev.type === "stop") return active.delete(name);
      return false;
    },
    reset() {
      known.length = 0;
      active.clear();
    },
    list: () => [...known.filter((n) => active.has(n)), ...known.filter((n) => !active.has(n))].map((name) => ({ name, active: active.has(name) })),
  };
}

const SESSION_VIEWS = {
  stopped: { label: "Gravada", tone: "idle", button: { label: "Transcrever", action: "transcribe", kind: "primary" } },
  transcribing: { label: "Transcrevendo", tone: "busy", button: null },
  done: { label: "Pronta", tone: "ok", button: { label: "Ver transcrição", action: "view", kind: "primary" } },
  failed: { label: "Falhou", tone: "rec", button: { label: "Tentar de novo", action: "transcribe", kind: "primary" } },
};

/**
 * O que o painel mostra, ou null quando ele não deve existir.
 *
 * `callLive`: a call desta aba está de pé. `recording` e `startedAt`: esta aba
 * está sendo gravada. `session`: a última Sessão gravada nesta aba
 * ({ id, status, error, progress }). `dismissedId`: a Sessão que o usuário
 * fechou, ou que ficou para trás quando outra call começou. `pending`: há um
 * pedido em andamento (o clique ainda não teve resposta, ou a gravação vai
 * começar sozinha). `otherRecording`: outra aba está gravando. `needsIcon`: o
 * navegador recusou gravar daqui sem o clique no ícone, e o botão do painel
 * não tem como dar certo nesta aba. `notice`: o erro curto que ocupa a linha de
 * estado por alguns segundos.
 */
export function panelView({
  enabled = true,
  callLive = false,
  recording = false,
  startedAt = null,
  session = null,
  dismissedId = null,
  pending = false,
  otherRecording = false,
  needsIcon = false,
  notice = "",
  now = Date.now(),
} = {}) {
  if (!enabled) return null;

  if (recording) {
    const timer = fmtTimer(startedAt != null ? now - startedAt : 0);
    return {
      state: "recording",
      label: notice || "Gravando",
      tone: "rec",
      timer,
      progress: null,
      button: { label: "Parar", action: "stop", kind: "stop", disabled: pending },
      showSpeakers: true,
      closable: false,
      pill: timer,
      detail: "",
    };
  }

  const shown = session && session.id && session.id !== dismissedId ? SESSION_VIEWS[session.status] : null;
  if (shown) {
    return {
      state: session.status,
      label: notice || shown.label,
      tone: notice ? "rec" : shown.tone,
      timer: "",
      progress: session.status === "transcribing" ? progressPct(session.progress) : null,
      button: shown.button ? { ...shown.button, disabled: pending } : null,
      showSpeakers: false,
      closable: true,
      // Recolhido, "Pronta" e "Falhou" precisam ser lidos na pílula: é para
      // mostrá-los que o painel fica depois da call.
      pill: session.status === "done" || session.status === "failed" ? shown.label : "",
      detail: session.status === "failed" ? String(session.error || "") : "",
    };
  }

  // Depois da call só fica o que tem algo a mostrar da Sessão recém-gravada.
  if (!callLive) return null;

  // O botão parado sempre tem o motivo escrito em cima: "Pronto" com um
  // "Gravar" que não responde seria a tela se contradizendo.
  let label = "Pronto";
  let tone = "ok";
  let button = { label: "Gravar", action: "start", kind: "primary", disabled: false };
  if (pending) {
    label = "Iniciando";
    tone = "busy";
    button.disabled = true;
  } else if (otherRecording) {
    label = "Outra aba gravando";
    tone = "idle";
    button.disabled = true;
  } else if (needsIcon) {
    // Sem botão: clicar de novo daria a mesma recusa.
    label = "Use o ícone";
    tone = "busy";
    button = null;
  } else if (notice) {
    label = notice;
    tone = "rec";
  }

  return {
    state: "ready",
    label,
    tone,
    timer: "",
    progress: null,
    button,
    showSpeakers: false,
    closable: false,
    pill: "",
    detail: "",
  };
}

/**
 * Uma assinatura do que foi desenhado, sem o relógio: o painel só mexe no DOM
 * quando ela muda. O relógio tem o seu próprio tique.
 */
export function viewKey(view) {
  if (!view) return "";
  const b = view.button;
  return [view.state, view.label, view.tone, view.progress ?? "", b ? `${b.label}:${b.disabled ? 0 : 1}` : "", view.closable ? 1 : 0, view.detail].join("|");
}
