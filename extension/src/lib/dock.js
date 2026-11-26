// O Painel ao lado da reunião: a coluna fixa na direita, com a interface do
// site ocupando só a largura que sobra. Empurrar uma SPA de terceiros é frágil,
// e nenhuma das técnicas daqui foi conferida numa call de verdade. Por isso a
// regra é: aplica uma técnica, MEDE se o site saiu de baixo da coluna e, se não
// saiu, desfaz e tenta a próxima. Sem nenhuma que passe na medida, a primeira
// fica aplicada assim mesmo: o painel é sempre a coluna lateral, nunca um
// cartão por cima da call, e uma medida que reprova pode ser só a medida
// errando.
//
// O que cada site precisa (os alvos e o CSS) mora no adapter dele
// (lib/meet.js, lib/teams.js). Aqui ficam a decisão, a lista genérica de
// reserva, a medição e a contabilidade do que foi posto na página.

export const DOCK_WIDTH = 320;
// O encaixe: o painel no lugar do painel lateral do próprio site (o do chat no
// Meet). Só o palco dos vídeos encolhe; as barras de cima e de baixo ficam
// inteiras. A largura é a do painel nativo do Meet, e o vão é a margem dele.
export const SLOT_WIDTH = 360;
export const SLOT_GAP = 16;
export const STAGE_ATTR = "data-meet-whisper-stage";
// A largura reservada ao painel, no <html>, para o script do mundo da página
// (src/page-width.js) descontar da janela que o site enxerga.
export const RESERVE_ATTR = "data-meet-whisper-reserve";
// O site precisa ficar com pelo menos isto de largura depois de empurrado.
export const MIN_SITE_WIDTH = 480;
// Arredondamento de subpixel e bordas: quanto um elemento pode passar do limite.
const SLACK = 1;

export const PANEL_MODES = ["side", "off"];

/**
 * Como o painel se apresenta agora: "dock" (a coluna, com o site empurrado) ou
 * "hidden" (tela cheia: nada de coluna, e o site volta à largura toda). Não há
 * terceira forma: o painel é sempre a coluna lateral.
 */
export function presentation({ fullscreen = false } = {}) {
  return fullscreen ? "hidden" : "dock";
}

// A caixa: o body vira o bloco de referência de tudo que o site posiciona
// (inclusive o que é position: fixed), já na largura reduzida. Foi a única
// combinação que empurrou barras fixas, menus e dicas nos ensaios. O dock fica
// na direita, então a origem do body não muda e os menus que o site posiciona
// por coordenada continuam no lugar.
export const BODY_BOX = ["body", { width: "calc(100vw - {w})", "max-width": "calc(100vw - {w})", "min-width": "0", height: "100vh", contain: "layout" }];

/** A raiz que o site dimensiona por JS, em pixels, passa a seguir o body. */
export const fill = (selector) => [selector, { width: "100%", "max-width": "100%" }];

// A reserva para quando as técnicas do adapter não servem (a raiz mudou de
// nome): a caixa sozinha, e o html estreito, que basta num site em fluxo normal.
export const GENERIC_TECHNIQUES = [
  { id: "caixa", rules: [BODY_BOX] },
  { id: "html", rules: [["html", { width: "calc(100% - {w})", position: "relative" }]] },
];

/** As técnicas do site seguidas das genéricas, sem repetir id. */
export function techniquesFor(siteTechniques = []) {
  const seen = new Set();
  return [...(siteTechniques || []), ...GENERIC_TECHNIQUES].filter((t) => {
    const usable = Array.isArray(t?.rules) || (t?.stage && typeof t.find === "function");
    if (!t?.id || !usable || seen.has(t.id)) return false;
    seen.add(t.id);
    return true;
  });
}

/**
 * O CSS de uma técnica para a largura dada. Tudo com !important: os dois sites
 * escrevem a largura da raiz no atributo style, e só assim uma folha ganha dele.
 */
export function techniqueCss(technique, width = DOCK_WIDTH) {
  const px = `${Math.round(width)}px`;
  return technique.rules
    .map(([selector, style]) => {
      const body = Object.entries(style)
        .map(([prop, value]) => `${prop}: ${String(value).replaceAll("{w}", px)} !important;`)
        .join(" ");
      return `${selector} { ${body} }`;
    })
    .join("\n");
}

/**
 * O site saiu de baixo da coluna? `m` é a medida de agora (ver `measurePage`),
 * `base` a de antes de empurrar. Devolve { ok, why }.
 *
 * `hits`: elementos do site achados em pontos da faixa da coluna. `overflowX`:
 * quanto o documento passou a rolar de lado. `stage`: a caixa do palco da call,
 * quando o adapter a encontra. `rights`: a borda direita de vídeos e quadros.
 * `spill`: quantos quadros passam do próprio pai, que é o sinal de um site que
 * calcula os quadros pela largura da janela e não pela do palco.
 */
export function judge(m, base = null) {
  if (!m) return { ok: false, why: "sem medida" };
  if (!(m.limit >= MIN_SITE_WIDTH)) return { ok: false, why: "janela estreita" };
  if (m.overflowX > SLACK) return { ok: false, why: "o documento rola de lado" };
  if (m.hits > 0) return { ok: false, why: `site sob a coluna (${m.hit || "?"})` };
  if (m.stage && m.stage.right > m.limit + SLACK) return { ok: false, why: "o palco passa da coluna" };
  if ((m.rights || []).some((right) => right > m.limit + SLACK)) return { ok: false, why: "vídeo ou quadro sob a coluna" };
  if (base && (m.spill || 0) > (base.spill || 0)) return { ok: false, why: "quadros maiores que o palco" };
  return { ok: true, why: "" };
}

/**
 * Quem empurra e confere. `env` é a página: `apply(css)` põe a folha e devolve
 * se pegou, `clear()` tira tudo, `measure()` mede, `settle()` espera o layout
 * assentar, `wait(ms)` espera. `onChange` avisa a cada troca de estado.
 *
 * Estados: "off" (nada na página), "trying" (uma técnica aplicada, ainda não
 * conferida), "on" (conferida) e "failed" (nenhuma passou na medida; a primeira
 * fica aplicada assim mesmo, porque a coluna aparece de qualquer jeito e meio
 * empurrão é melhor que nenhum). Só em "off" não há CSS nosso no site.
 */
export function createDock({ techniques, env, width = DOCK_WIDTH, onChange = () => {}, confirmMs = 1000, retryMs = 700 }) {
  const list = techniques || [];
  // Uma técnica de encaixe (`stage`) não é CSS fixo: o env acha o palco, marca
  // e devolve a regra na medida de agora. Sem palco, devolve null e ela não vale.
  const cssOf = (t) => (t.stage ? env.stageCss?.(t) ?? null : techniqueCss(t, width));
  const verdictOf = (t, base) => (t.stage ? env.judgeStage?.() ?? { ok: false, why: "sem palco" } : judge(env.measure(), base));
  let state = "off";
  let wanted = false;
  let index = 0; // a técnica em uso, ou a próxima a tentar
  let proven = false; // alguma técnica já foi conferida nesta página
  let run = 0; // cada tentativa tem o seu número: uma antiga que acorda, desiste
  let base = null;

  function set(next) {
    if (state === next) return;
    state = next;
    try {
      onChange(state);
    } catch {}
  }

  function release() {
    run++;
    try {
      env.clear();
    } catch {}
  }

  async function attempt(from) {
    const mine = ++run;
    set("trying");
    // Achado o palco, o painel se encaixa ao lado dele e ponto: as técnicas
    // que empurram a página inteira (a coluna de fora a fora) só valem para
    // quando não há palco para encolher.
    let stageSeen = -1;
    for (let i = from; i < list.length; i++) {
      if (stageSeen >= 0 && !list[i].stage) continue;
      index = i;
      let applied = false;
      try {
        // A medida de antes é tirada sem nada nosso na página.
        env.clear();
        base = list[i].stage ? null : env.measure();
        const css = cssOf(list[i]);
        applied = css ? env.apply(css) : false;
        if (applied && list[i].stage) stageSeen = i;
      } catch {}
      if (applied) {
        await env.settle();
        if (mine !== run) return;
        let verdict = { ok: false, why: "medida estourou" };
        try {
          verdict = verdictOf(list[i], base);
        } catch {}
        // O site pode refazer a grade com atraso depois do resize (o Meet
        // refaz): o encaixe ganha mais uma medida antes de ser reprovado.
        if (!verdict.ok && list[i].stage) {
          await env.wait(retryMs);
          if (mine !== run) return;
          try {
            verdict = verdictOf(list[i], base);
          } catch {}
        }
        if (verdict.ok) {
          proven = true;
          set("on");
          // O JS do site pode refazer o layout um pouco depois: confere de novo.
          await env.wait(confirmMs);
          if (mine === run) recheck();
          return;
        }
        env.log?.(`${list[i].id}: ${verdict.why}`);
      }
      try {
        env.clear();
      } catch {}
    }
    if (mine !== run) return;
    index = 0;
    // Nenhuma passou na medida. Com palco, fica o último encaixe tentado (o de
    // largura fixa, que encolhe o palco à força); sem palco, a primeira técnica
    // que dá para aplicar.
    const order = stageSeen >= 0 ? [stageSeen] : list.map((_, i) => i);
    for (const i of order) {
      try {
        env.clear();
        const css = cssOf(list[i]);
        if (css && env.apply(css)) {
          index = i;
          break;
        }
      } catch {}
    }
    set("failed");
  }

  // Confere uma técnica que já estava valendo (a janela mudou, o site abriu um
  // painel dele). Uma medida ruim no meio de uma animação não condena: mede de
  // novo antes de trocar de técnica. Aqui a comparação de quadros com a medida
  // de antes não entra, porque as pessoas da call já podem ser outras.
  async function recheck() {
    if (state !== "on" && state !== "failed") return;
    // O encaixe é medido em pixels: quando a janela muda, refaz a conta. Fora
    // isso não há o que conferir (o palco mudar de largura é o efeito dele).
    if (list[index]?.stage) {
      try {
        if (env.stageStale?.()) {
          env.clear();
          const css = cssOf(list[index]);
          if (css) env.apply(css);
          onChange(state);
        }
      } catch {}
      return;
    }
    if (state !== "on") return;
    const mine = run;
    for (let pass = 0; pass < 2; pass++) {
      await (pass === 0 ? env.settle() : env.wait(retryMs));
      if (mine !== run || state !== "on") return;
      let verdict = { ok: false, why: "medida estourou" };
      try {
        verdict = judge(env.measure());
      } catch {}
      if (verdict.ok) return;
      if (pass === 1) env.log?.(`${list[index]?.id}: ${verdict.why}`);
    }
    release();
    attempt(index + 1);
  }

  return {
    get state() {
      return state;
    },
    /** Já houve uma técnica conferida: a coluna pode aparecer sem esperar. */
    get proven() {
      return proven;
    },
    /** A técnica em uso, para o registro. */
    get technique() {
      return state !== "off" ? list[index]?.id ?? null : null;
    },
    /** A técnica em uso é de encaixe: o painel fica no espaço que ela abriu. */
    get slotted() {
      return state !== "off" && Boolean(list[index]?.stage) && Boolean(env.slot);
    },
    want(next) {
      wanted = Boolean(next);
      if (!wanted) {
        if (state !== "off") {
          release();
          set("off");
        }
        return;
      }
      if (state !== "off") return;
      if (list.length === 0) return set("failed");
      // A técnica que já serviu é a primeira a tentar na volta.
      attempt(proven ? index : 0);
    },
    recheck,
    /** Outra call: o que falhou na anterior pode servir nesta. */
    reset() {
      if (state !== "failed") return;
      release();
      state = "off";
      if (wanted) this.want(true);
    },
    destroy() {
      wanted = false;
      release();
      state = "off";
    },
  };
}

// === A página ===

export const PAGE_STYLE_ATTR = "data-meet-whisper-dock";

/** Tira da página qualquer folha do dock, inclusive a de um content script que
 *  morreu (extensão recarregada) e não pôde limpar. */
export function removeDockStyles(doc = document) {
  let removed = 0;
  for (const node of doc.querySelectorAll(`style[${PAGE_STYLE_ATTR}]`)) {
    node.remove();
    removed++;
  }
  return removed;
}

function visibleRect(el) {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? r : null;
}

/**
 * A medida que `judge` lê. `site`: { stage, tiles } com os seletores do
 * adapter. `ignore(el)`: o elemento é nosso (o host do painel).
 */
export function measurePage({ doc = document, win = window, width = DOCK_WIDTH, site = {}, ignore = () => false } = {}) {
  const root = doc.documentElement;
  const viewport = root.clientWidth;
  const height = win.innerHeight;
  const limit = viewport - width;

  let stage = null;
  for (const selector of site.stage || []) {
    const el = doc.querySelector(selector);
    const r = el && visibleRect(el);
    if (r) {
      stage = { left: r.left, right: r.right };
      break;
    }
  }

  const rights = [];
  for (const el of doc.querySelectorAll("video")) {
    const r = visibleRect(el);
    if (r) rights.push(r.right);
  }
  let spill = 0;
  for (const selector of site.tiles || []) {
    for (const el of doc.querySelectorAll(selector)) {
      const r = visibleRect(el);
      if (!r) continue;
      rights.push(r.right);
      const parent = el.offsetParent;
      if (parent && r.right > parent.getBoundingClientRect().right + SLACK) spill++;
    }
  }

  // Pontos espalhados pela faixa da coluna, do topo até a altura da barra de
  // controles. O que não for nosso, nem o html ou o body (que seguem do tamanho
  // da janela em algumas técnicas), é o site por baixo.
  let hits = 0;
  let hit = "";
  const xs = [limit + 12, limit + width / 2, viewport - 12];
  const ys = [height * 0.12, height * 0.5, height * 0.85, height - 40];
  for (const x of xs) {
    for (const y of ys) {
      for (const el of doc.elementsFromPoint(x, y)) {
        if (el === root || el === doc.body || ignore(el)) continue;
        hits++;
        if (!hit) hit = el.id ? `#${el.id}` : el.localName;
        break;
      }
    }
  }

  return { viewport, limit, overflowX: root.scrollWidth - viewport, stage, rights, spill, hits, hit };
}

/**
 * O `env` de `createDock` para a página de verdade. Tudo que entra no site é
 * UMA folha de estilo marcada, pendurada no <html> (o head pode ser trocado
 * pelo site). Tirar a folha desfaz tudo. Onde a CSP da página recusa um
 * <style>, vale uma folha construída, tirada do mesmo jeito.
 */
export function createPageEnv({ doc = document, win = window, width = DOCK_WIDTH, site = {}, ignore = () => false, settleMs = 250, log = () => {} } = {}) {
  let node = null;
  let sheet = null;
  let ours = false; // o resize que nós mesmos disparamos não pede nova conferência

  // O site refaz as contas dele num resize: é assim que os quadros de vídeo
  // acompanham a largura nova, na ida e na volta.
  function nudge() {
    ours = true;
    try {
      win.dispatchEvent(new win.Event("resize"));
    } catch {}
    ours = false;
  }

  // O palco marcado pela técnica de encaixe e o espaço que ela abriu.
  let slot = null;
  let slotView = "";
  const viewKey = () => `${doc.documentElement.clientWidth}x${win.innerHeight}`;

  function unmark() {
    try {
      for (const el of doc.querySelectorAll(`[${STAGE_ATTR}]`)) el.removeAttribute(STAGE_ATTR);
      doc.documentElement.removeAttribute(RESERVE_ATTR);
    } catch {}
    slot = null;
  }

  /**
   * Acha o palco (o adapter sabe como), mede no tamanho natural e devolve a
   * regra que abre espaço ao lado dele. Três jeitos, um por técnica:
   *
   *   reserva  o site que diagrama pela largura da janela (o Meet) passa a
   *            enxergar uma janela mais estreita (src/page-width.js), e as
   *            regras da técnica estreitam o contêiner dele na mesma medida.
   *            O site refaz a grade sozinho, chat incluído; o painel fica
   *            preso à borda direita da janela.
   *
   *   margem   margin-right. O palco continua seguindo o site: quando ele abre
   *            o painel de chat e encolhe o palco por conta própria, o nosso
   *            espaço vai junto, e os dois painéis ficam lado a lado.
   *   largura  max-width em pixels, para o site que escreve a largura do palco
   *            à mão (aí a margem não encolhe nada). Não acompanha o chat.
   *
   * null quando não há palco ou não há espaço.
   */
  function stageCss(technique) {
    unmark();
    const el = technique.find(doc);
    const r = el && visibleRect(el);
    if (!r) return null;
    const room = SLOT_WIDTH + SLOT_GAP;
    const target = Math.floor(r.width - room);
    if (!(target >= MIN_SITE_WIDTH)) return null;
    el.setAttribute(STAGE_ATTR, "");
    if (technique.mode === "reserve") {
      doc.documentElement.setAttribute(RESERVE_ATTR, String(room));
      slot = { limit: doc.documentElement.clientWidth - room, mode: "reserve" };
      slotView = viewKey();
      return techniqueCss(technique, room);
    }
    slot = { limit: r.left + target, mode: technique.mode === "width" ? "width" : "margin" };
    slotView = viewKey();
    return slot.mode === "width"
      ? `[${STAGE_ATTR}] { max-width: ${target}px !important; }`
      : `[${STAGE_ATTR}] { margin-right: ${room}px !important; }`;
  }

  function judgeStage() {
    const el = doc.querySelector(`[${STAGE_ATTR}]`);
    const r = el && visibleRect(el);
    if (!r || !slot) return { ok: false, why: "sem palco" };
    if (r.right > slot.limit + SLACK) return { ok: false, why: "o palco não encolheu" };
    // O palco encolher não basta: os quadros têm de vir junto. Um site que
    // calcula os quadros por outra caixa os deixaria por baixo do painel. Só os
    // quadros contam, não o <video>: ele costuma ser maior que o quadro e
    // cortado nas bordas, e reprovaria um encaixe que está certo.
    const inside = (site.tiles || []).join(", ");
    for (const item of inside ? el.querySelectorAll(inside) : []) {
      const v = visibleRect(item);
      if (v && v.right > r.right + 8) return { ok: false, why: "quadro não acompanhou o palco" };
    }
    return { ok: true, why: "" };
  }

  /**
   * Onde o painel se encaixa AGORA: colado à direita do palco, da altura dele.
   * Lido do palco a cada vez, e não guardado, porque o site o move (chat,
   * lista de pessoas, janela).
   */
  function slotRect() {
    const el = slot && doc.querySelector(`[${STAGE_ATTR}]`);
    const r = el && visibleRect(el);
    if (!r) return null;
    const viewport = doc.documentElement.clientWidth;
    const height = win.innerHeight;
    // Na reserva o site põe o chat dele entre o palco e o painel: o painel
    // fica na borda da janela, não colado ao palco.
    const right = slot.mode === "reserve" ? SLOT_GAP : viewport - (r.right + SLOT_GAP + SLOT_WIDTH);
    return {
      top: Math.max(8, Math.round(r.top)),
      bottom: Math.max(8, Math.round(height - r.bottom)),
      right: Math.max(SLOT_GAP, Math.round(right)),
    };
  }

  function clear() {
    let had = removeDockStyles(doc) > 0;
    unmark();
    node = null;
    if (sheet) {
      try {
        doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((s) => s !== sheet);
      } catch {}
      sheet = null;
      had = true;
    }
    if (had) nudge();
  }

  function apply(css) {
    // O clear tira a marca do palco; a regra de encaixe depende dela.
    const marked = doc.querySelector(`[${STAGE_ATTR}]`);
    const keep = slot;
    clear();
    if (marked && keep) {
      marked.setAttribute(STAGE_ATTR, "");
      slot = keep;
      if (keep.mode === "reserve") doc.documentElement.setAttribute(RESERVE_ATTR, String(SLOT_WIDTH + SLOT_GAP));
    }
    try {
      node = doc.createElement("style");
      node.setAttribute(PAGE_STYLE_ATTR, "");
      node.textContent = css;
      doc.documentElement.append(node);
      // Recusada pela CSP, a folha fica sem regras.
      if (!node.sheet || node.sheet.cssRules.length === 0) {
        node.remove();
        node = null;
      }
    } catch {
      node?.remove();
      node = null;
    }
    if (!node) {
      try {
        const built = new win.CSSStyleSheet();
        built.replaceSync(css);
        doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, built];
        if (doc.adoptedStyleSheets.includes(built)) sheet = built;
      } catch {}
    }
    if (!node && !sheet) return false;
    nudge();
    return true;
  }

  const wait = (ms) => new Promise((resolve) => win.setTimeout(resolve, ms));
  // Dois quadros para o layout e mais um instante para o JS do site. O rAF não
  // roda com a aba em segundo plano, e a espera não pode ficar presa nele.
  const settle = () =>
    new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        win.setTimeout(resolve, settleMs);
      };
      win.requestAnimationFrame(() => win.requestAnimationFrame(finish));
      win.setTimeout(finish, 200);
    });

  return {
    apply,
    clear,
    wait,
    settle,
    log,
    stageCss,
    judgeStage,
    /** O espaço aberto pelo encaixe ({ top, bottom, right }), ou null. */
    get slot() {
      return slotRect();
    },
    /** A janela mudou desde que o encaixe foi medido. Com margem não há conta
     *  em pixels para refazer: o CSS já acompanha. */
    stageStale: () => Boolean(slot) && slot.mode === "width" && slotView !== viewKey(),
    measure: () => measurePage({ doc, win, width, site, ignore }),
    /** O resize em curso foi disparado por nós. */
    get nudging() {
      return ours;
    },
    /** A folha continua na página? O site pode trocar o documento por baixo. */
    get attached() {
      return Boolean(node?.isConnected) || Boolean(sheet && doc.adoptedStyleSheets.includes(sheet));
    },
  };
}
