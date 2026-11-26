// O Painel na página da reunião: o desenho. O que mostrar vem pronto de
// lib/panel-model.js; aqui só existe DOM.
//
// Mora num Shadow DOM fechado, num elemento pendurado no <html>: o CSS do site
// não entra e o nosso não sai. Nenhum innerHTML: o Meet e o Teams exigem Trusted
// Types, e uma atribuição crua estoura lá. Tudo é nó criado e textContent.
//
// Uma apresentação só: uma coluna na borda direita, da altura da janela, com o
// site empurrado para a largura que sobra (lib/dock.js empurra e mede).
// Recolhida, vira uma pílula pequena e devolve a largura ao site.
//
// Nada daqui pode estourar para dentro da página: toda entrada tem try/catch.

import { clampTop, fitMode, fmtTimer, normalizeUi, sideFor, viewKey, UI_KEY, PANEL_WIDTH, EDGE_MARGIN } from "./lib/panel-model.js";
import { createDock, createPageEnv, presentation, removeDockStyles, techniquesFor, DOCK_WIDTH, SLOT_WIDTH, SLOT_GAP } from "./lib/dock.js";

const HOST_ID = "meet-whisper-panel";
const SVG_NS = "http://www.w3.org/2000/svg";

// Nomes próprios de família: "Fredoka" e "Nunito" poderiam esbarrar numa fonte
// que a página já declarou com outro arquivo.
const FONTS = [
  ["MW Fredoka", "fredoka-600.woff2", "600"],
  ["MW Fredoka", "fredoka-700.woff2", "700"],
  ["MW Nunito", "nunito-700.woff2", "700"],
];

const CSS = `
:host { all: initial; }
[hidden] { display: none !important; }
* { box-sizing: border-box; }
.root {
  --ink: #05071a; --surface: #1c2148; --bg: #282e60; --line-soft: #30376e;
  --text: #f4f5ff; --text-2: #a9aedd; --text-3: #7479ac; --accent: #9db1ff;
  --sun: #ffd43b; --sun-ink: #141b4d; --rec: #ff5a5f; --ok: #2fcb71; --warn: #ffa726;
  --rec-text: #ff7a7e;
  --display: 'MW Fredoka', ui-rounded, 'SF Pro Rounded', 'Segoe UI', system-ui, sans-serif;
  --body: 'MW Nunito', ui-rounded, 'SF Pro Rounded', 'Segoe UI', system-ui, sans-serif;
  display: block; color: var(--text);
  font: 700 13px/1.25 var(--body); font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased; text-align: left;
  user-select: none; -webkit-user-select: none;
}
@media (prefers-color-scheme: light) {
  .root {
    --ink: #141b4d; --surface: #fffdf5; --bg: #f0edff; --line-soft: #e4e0f5;
    --text: #141b4d; --text-2: #5a6199; --text-3: #8a90bf; --accent: #2447e0;
    --rec-text: #e8323c;
  }
}

.mark {
  display: inline-flex; align-items: center; justify-content: center; gap: 2px;
  width: 28px; height: 28px; flex: none; border-radius: 28%;
  background: var(--sun); border: 2px solid var(--sun-ink);
}
.mark i { display: block; width: 2.5px; border-radius: 2px; background: var(--sun-ink); }

.card {
  width: ${PANEL_WIDTH}px; padding: 12px 14px 14px;
  background: var(--surface); border: 2px solid var(--ink); border-radius: 18px;
  box-shadow: 0 4px 0 var(--ink);
}
.head { display: flex; align-items: center; gap: 8px; cursor: grab; touch-action: none; }
.head:active { cursor: grabbing; }
.name {
  flex: 1; min-width: 0; font: 600 15px/1 var(--display); color: var(--text);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.icon {
  width: 28px; height: 28px; flex: none; padding: 0; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  color: var(--text-2); background: var(--bg);
  border: 2px solid var(--ink); border-radius: 999px; box-shadow: 0 2px 0 var(--ink);
  transition: transform 0.08s, box-shadow 0.08s;
}
.icon:hover { color: var(--text); }
.icon:active { transform: translateY(2px); box-shadow: 0 0 0 var(--ink); }
.icon svg { width: 14px; height: 14px; display: block; }

.state { display: flex; align-items: center; gap: 8px; margin-top: 14px; min-height: 18px; }
.dot {
  width: 11px; height: 11px; flex: none; border-radius: 50%;
  background: var(--text-3); border: 1.5px solid var(--ink);
}
.label { font: 700 13px/1 var(--display); letter-spacing: 0.03em; color: var(--text); }
[data-tone="ok"] .dot { background: var(--ok); }
[data-tone="busy"] .dot { background: var(--warn); }
[data-tone="rec"] .dot { background: var(--rec); }
[data-tone="rec"] .label { color: var(--rec-text); }
[data-state="recording"] .dot, [data-tone="busy"] .dot { animation: mw-pulse 1.4s ease-in-out infinite; }
@keyframes mw-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.6; } }

.timer { margin-top: 8px; font: 700 40px/1 var(--display); color: var(--text); }

.bar {
  margin-top: 10px; height: 8px; overflow: hidden; border-radius: 999px;
  background: var(--bg); border: 1.5px solid var(--ink);
}
.bar span { display: block; height: 100%; width: 0; background: var(--sun); transition: width 0.3s; }

.main {
  display: block; width: 100%; height: 44px; margin-top: 14px; padding: 0 16px; cursor: pointer;
  font: 600 15px/1 var(--display); color: var(--sun-ink); background: var(--sun);
  border: 2px solid var(--ink); border-radius: 999px; box-shadow: 0 3px 0 var(--ink);
  transition: transform 0.08s, box-shadow 0.08s;
}
.main.stop { background: var(--rec); }
.main:active:not(:disabled) { transform: translateY(3px); box-shadow: 0 0 0 var(--ink); }
.main:disabled { background: var(--bg); color: var(--text-3); opacity: 0.75; cursor: not-allowed; }

.speakers { margin-top: 14px; padding-top: 12px; border-top: 2px solid var(--line-soft); }
.speakers-label { font: 600 11px/1 var(--display); letter-spacing: 0.06em; color: var(--accent); margin-bottom: 8px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; max-height: 104px; overflow-y: auto; scrollbar-width: thin; }
.chip {
  display: inline-flex; align-items: center; gap: 6px; max-width: 100%;
  padding: 3px 9px; border-radius: 999px; border: 2px solid var(--ink);
  background: var(--bg); color: var(--text); font: 700 12px/1.25 var(--body);
}
.chip b { width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--text-3); border: 1.5px solid var(--ink); }
.chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip.on { background: var(--sun); color: var(--sun-ink); }
.chip.on b { background: var(--rec); }

.pill {
  position: relative; display: flex; align-items: center; gap: 8px; margin-left: auto;
  padding: 4px; cursor: pointer; touch-action: none;
  color: var(--text); font: 700 15px/1 var(--display);
  background: var(--surface); border: 2px solid var(--ink); border-radius: 999px;
  box-shadow: 0 3px 0 var(--ink);
}
.pill .mark { border-radius: 50%; }
.pill-time { padding-right: 10px; }
.pill .dot { position: absolute; top: -3px; left: -3px; }
.pill.text .dot { position: static; margin-left: 2px; }

/* Ao lado: o mesmo cartão, esticado numa coluna. Só a borda esquerda tem o
   traço, porque as outras três são as da janela. */
.docked { height: 100%; }
.docked .card {
  display: flex; flex-direction: column; width: 100%; height: 100%; padding: 16px 18px 18px;
  border: 0; border-left: 2px solid var(--ink); border-radius: 0; box-shadow: none;
}
.docked .head { cursor: default; }
.docked .state { margin-top: 22px; }
.docked .timer { font-size: 48px; }
.docked .main { height: 48px; flex: none; margin-top: 18px; }
.docked .speakers { flex: 1; min-height: 0; display: flex; flex-direction: column; margin-top: 22px; padding-top: 16px; }
.docked .speakers-label { margin-bottom: 12px; }
.docked .chips { flex: 1; min-height: 0; flex-direction: column; flex-wrap: nowrap; gap: 8px; max-height: none; }
.docked .chip { flex: none; gap: 10px; padding: 9px 12px; border-radius: 14px; font-size: 13px; }

/* Encaixado: no lugar do painel lateral do próprio site, do topo do palco até
   a barra de controles. Com o raio do painel lateral do Meet e o fundo do
   popup (o padrão escuro, girado como lá), recortado nos cantos. */
.root.docked.slot {
  /* Os tons do tema escuro do popup, valendo com o sistema claro ou escuro:
     o fundo daqui é sempre o escuro. */
  --ink: #0b0c0e; --surface: #2d2e31; --bg: #3c4043; --line-soft: #3c4043;
  --text: #e8eaed; --text-2: #bdc1c6; --text-3: #9aa0a6; --accent: #8ab4f8;
  --rec-text: #ff7a7e;
}
.docked.slot .card {
  position: relative; overflow: hidden; isolation: isolate;
  background: #313730; border: 0; border-radius: 20px;
}
/* Como no popup: estado, tempo, botão e quem falou num bloco só, com o
   contorno e a sombra dos cartões de lá. Com muita gente, a lista rola dentro
   do bloco. */
.hero { display: contents; }
.docked.slot .hero {
  display: flex; flex-direction: column; flex: 0 1 auto; min-height: 0;
  margin-top: 14px; padding: 16px;
  background: var(--surface); border: 2px solid var(--ink); border-radius: 18px;
  box-shadow: 0 4px 0 var(--ink);
}
.docked.slot .hero .state { margin-top: 0; }
.docked.slot .speakers { flex: 1 1 auto; margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--line-soft); }
/* O rótulo e as pílulas de quem falou, nas medidas do popup: pequenas e lado
   a lado, em vez de uma faixa por pessoa. */
.docked.slot .speakers-label { color: var(--text-3); letter-spacing: 0; font-size: 12px; margin-bottom: 8px; }
.docked.slot .chips { flex-direction: row; flex-wrap: wrap; align-content: flex-start; gap: 8px; }
.docked.slot .chip { gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 12px; }
.docked.slot .chip b { width: 6px; height: 6px; border: 0; }
.docked.slot .card::before {
  content: ""; position: absolute; inset: -50%; z-index: -1; pointer-events: none;
  background: var(--mw-pattern, none) 0 0 / 3680px 3680px;
  transform: rotate(-6deg);
}

.icon:focus-visible, .main:focus-visible, .pill:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) {
  .dot { animation: none !important; }
  .icon, .main, .bar span { transition: none; }
}
`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function icon(d) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "3");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

// A marca: quadrado amarelo de cantos redondos com cinco barras de voz.
function mark() {
  const m = el("span", "mark");
  m.setAttribute("aria-hidden", "true");
  for (const h of [7, 12, 17, 10, 5]) {
    const bar = el("i");
    bar.style.height = `${h}px`;
    m.append(bar);
  }
  return m;
}

function iconButton(label, d) {
  const b = el("button", "icon");
  b.type = "button";
  b.setAttribute("aria-label", label);
  b.title = label;
  b.append(icon(d));
  return b;
}

let fontsRequested = false;

// As fontes vêm da própria extensão (web_accessible_resources). Regra
// @font-face dentro de shadow root não vale em nenhum navegador, então elas
// entram pela FontFace API. Se o site bloquear, ficam as do sistema.
function loadFonts() {
  if (fontsRequested) return;
  fontsRequested = true;
  try {
    if (typeof FontFace !== "function" || !document.fonts) return;
    for (const [family, file, weight] of FONTS) {
      const face = new FontFace(family, `url("${chrome.runtime.getURL(`fonts/${file}`)}") format("woff2")`, { weight, style: "normal", display: "swap" });
      document.fonts.add(face);
      face.load().catch(() => {});
    }
  } catch {}
}

/**
 * `onAction(action)`: "start", "stop", "view", "transcribe" ou "close".
 * Devolve `render(view, { startedAt, speakers })` e `destroy()`.
 */
export function createPanel({ onAction, dock: siteDock = null }) {
  let host = null;
  let parts = null;
  let ui = normalizeUi(null);
  let uiLoaded = false;
  let destroyed = false;
  let wanted = { view: null, startedAt: null, speakers: [] };
  let paintedKey = null;
  let paintedSpeakers = null;
  let tick = null;
  let suppressClick = false;
  let resizeQueued = false;
  let shadowRoot = null;
  let wantSpeakers = false;
  // Numa janela baixa o painel encolhe para não cobrir a barra da call: perde
  // a lista de quem falou e, se nem assim couber, vira a pílula. Não mexe no
  // recolhido que o usuário salvou.
  let squeeze = "full";
  // `docked`: o painel está aberto, como coluna.
  let callSeq = 0;
  let docked = false;
  // Onde o painel ficou encaixado durante a call: vale para a tela de fim.
  let lastSlot = null;
  let arranged = "";
  let recheckTimer = null;
  let stageWatch = null;

  const safely = (fn) => (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      console.warn("[meet-whisper] painel:", err);
    }
  };

  // Uma folha que um content script anterior deixou (extensão recarregada com
  // a coluna aberta) sai antes de qualquer medida.
  safely(removeDockStyles)();
  const env = createPageEnv({
    width: DOCK_WIDTH,
    site: siteDock || {},
    ignore: (node) => node === host,
    log: (text) => {
      console.debug("[meet-whisper] painel ao lado:", text);
    },
  });
  const pusher = createDock({
    techniques: techniquesFor(siteDock?.techniques),
    env,
    width: DOCK_WIDTH,
    // Fora da pilha de quem chamou: a troca de estado pode acontecer no meio
    // de um desenho.
    onChange: () => Promise.resolve().then(safely(paint)),
  });

  // A posição e o recolhido são lidos uma vez, antes do primeiro desenho: sem
  // isso o painel nasceria aberto e fecharia logo em seguida.
  Promise.resolve()
    .then(() => chrome.storage.local.get(UI_KEY))
    .then((saved) => {
      ui = normalizeUi(saved?.[UI_KEY]);
    })
    .catch(() => {})
    .then(() => {
      uiLoaded = true;
      safely(paint)();
    });

  function saveUi() {
    try {
      Promise.resolve(chrome.storage.local.set({ [UI_KEY]: { collapsed: ui.collapsed, top: ui.top, side: ui.side } })).catch(() => {});
    } catch {}
  }

  function setHostStyle(name, value) {
    host.style.setProperty(name, value, "important");
  }

  function applySide() {
    setHostStyle("right", ui.side === "left" ? "auto" : `${EDGE_MARGIN}px`);
    setHostStyle("left", ui.side === "left" ? `${EDGE_MARGIN}px` : "auto");
  }

  function build() {
    host = document.createElement("div");
    host.id = HOST_ID;
    // No próprio elemento e com !important: é a única parte que o CSS do site
    // alcança.
    setHostStyle("all", "initial");
    setHostStyle("position", "fixed");
    applySide();
    setHostStyle("top", `${ui.top}px`);
    setHostStyle("z-index", "2147483646");
    setHostStyle("display", "block");

    const shadow = host.attachShadow({ mode: "closed" });
    shadowRoot = shadow;
    // Folha construída primeiro: não passa pela CSP de estilo da página. Onde
    // ela não é aceita num content script, um <style> comum faz o mesmo.
    let styled = false;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      shadow.adoptedStyleSheets = [sheet];
      styled = shadow.adoptedStyleSheets.length === 1;
    } catch {}
    if (!styled) shadow.append(el("style", null, CSS));

    const root = el("div", "root");
    try {
      root.style.setProperty("--mw-pattern", `url("${chrome.runtime.getURL("patterns/background-dark.svg")}")`);
    } catch {}

    const pill = el("button", "pill");
    pill.type = "button";
    pill.setAttribute("aria-label", "Abrir Meet Whisper");
    pill.setAttribute("aria-expanded", "false");
    const pillDot = el("span", "dot");
    const pillTime = el("span", "pill-time");
    pill.append(mark(), pillDot, pillTime);

    const card = el("section", "card");
    card.setAttribute("aria-label", "Meet Whisper");
    const head = el("div", "head");
    const close = iconButton("Fechar", "M6 6l12 12M18 6L6 18");
    const collapse = iconButton("Recolher", "M9 5l7 7-7 7");
    head.append(mark(), el("span", "name", "Meet Whisper"), close, collapse);

    const state = el("div", "state");
    const label = el("span", "label");
    label.setAttribute("role", "status");
    state.append(el("span", "dot"), label);

    const timer = el("div", "timer");
    const bar = el("div", "bar");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    const barFill = el("span");
    bar.append(barFill);

    const main = el("button", "main");
    main.type = "button";

    const speakers = el("div", "speakers");
    const chips = el("div", "chips");
    speakers.append(el("div", "speakers-label", "Quem já falou"), chips);

    const hero = el("div", "hero");
    hero.append(state, timer, bar, main, speakers);
    card.append(head, hero);
    root.append(pill, card);
    shadow.append(root);

    // Clicar no painel não tira o foco da call: o mousedown é quem move o foco,
    // e sem ele o clique continua valendo. Pelo teclado os botões seguem
    // alcançáveis, e as teclas apertadas aqui não viram atalho do site.
    root.addEventListener("mousedown", (e) => e.preventDefault());
    for (const type of ["keydown", "keyup", "keypress"]) root.addEventListener(type, (e) => e.stopPropagation());

    main.addEventListener("click", safely(() => {
      const action = wanted.view?.button?.action;
      if (action) onAction(action);
    }));
    close.addEventListener("click", safely(() => onAction("close")));
    collapse.addEventListener("click", safely(() => setCollapsed(true)));
    pill.addEventListener("click", safely(() => {
      if (suppressClick) return;
      setCollapsed(false);
    }));
    bindDrag(head, false);
    bindDrag(pill, true);
    window.addEventListener("resize", onResize);
    document.addEventListener("fullscreenchange", onFullscreen);

    parts = { root, pill, pillTime, card, close, collapse, label, timer, bar, barFill, main, speakers, chips };
  }

  // Arrasta na vertical, colado a uma borda: a da metade da janela onde o
  // ponteiro está. O limite é o mesmo do desenho: nunca sobre a barra da call.
  function bindDrag(handle, handleIsButton) {
    let drag = null;
    handle.addEventListener("pointerdown", safely((e) => {
      // A coluna não sai do lugar: só a pílula é arrastada.
      if (e.button !== 0 || docked) return;
      if (!handleIsButton && e.target.closest?.("button")) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, top: ui.top, height: parts.root.offsetHeight, moved: false };
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {}
    }));
    handle.addEventListener("pointermove", safely((e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.abs(dy) < 4 && Math.abs(e.clientX - drag.x) < 4) return;
      drag.moved = true;
      ui.top = clampTop(drag.top + dy, window.innerHeight, drag.height);
      setHostStyle("top", `${ui.top}px`);
      const side = sideFor(e.clientX, window.innerWidth);
      if (side !== ui.side) {
        ui.side = side;
        applySide();
      }
    }));
    const end = safely((e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const moved = drag.moved;
      drag = null;
      try {
        handle.releasePointerCapture(e.pointerId);
      } catch {}
      if (!moved) return;
      // O clique que vem logo depois de soltar não é um clique: foi o arrasto.
      suppressClick = true;
      setTimeout(() => (suppressClick = false), 0);
      saveUi();
    });
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }

  function onResize() {
    // O resize que o próprio empurrão dispara é para o site, não para nós.
    if (env.nudging) return;
    if (resizeQueued) return;
    resizeQueued = true;
    requestAnimationFrame(safely(() => {
      resizeQueued = false;
      if (!host) return;
      // A janela pode ter cruzado a largura mínima da coluna.
      if (!arrange()) fit();
      queueRecheck();
    }));
  }

  const onFullscreen = safely(() => {
    if (host) arrange();
  });

  // O site refaz o layout quando a janela muda e quando abre um painel dele
  // (chat, pessoas): confere de novo se continua fora de baixo da coluna, uma
  // vez só, depois que as mudanças param.
  function queueRecheck() {
    if (pusher.state !== "on" && pusher.state !== "failed") return;
    clearTimeout(recheckTimer);
    recheckTimer = setTimeout(safely(() => pusher.recheck()), 250);
  }

  function watchStage(on) {
    if (!on) {
      stageWatch?.disconnect();
      stageWatch = null;
      return;
    }
    if (stageWatch || typeof ResizeObserver !== "function") return;
    // O palco marcado pelo encaixe, quando há: é ele que o site move ao abrir
    // o chat, e o painel vai atrás.
    let target = document.querySelector("[data-meet-whisper-stage]");
    for (const selector of target ? [] : siteDock?.stage || []) {
      target = document.querySelector(selector);
      if (target) break;
    }
    if (!target) return;
    let first = true;
    stageWatch = new ResizeObserver(safely(() => {
      // O observer avisa uma vez ao começar: essa não é mudança do site.
      if (first) return void (first = false);
      queueRecheck();
      arrange();
    }));
    stageWatch.observe(target);
  }

  // Decide a apresentação e a aplica no host. Devolve true quando ela mudou
  // (e aí o conteúdo já foi reajustado).
  function arrange() {
    // O site trocou o documento por baixo e levou a folha junto: recomeça.
    if (pusher.state === "on" && !env.attached) pusher.want(false);
    const pres = presentation({ fullscreen: Boolean(document.fullscreenElement) });
    // Sem palco para encolher (a tela de fim, ou a call ainda montando): o
    // painel fica no lugar dele, como cartão, sem empurrar a página inteira.
    const stageFinder = siteDock?.techniques?.find((t) => t.stage)?.find;
    const afterCall = Boolean(stageFinder && !stageFinder(document));
    pusher.want(pres === "dock" && !ui.collapsed && !afterCall);
    // Aberto, o painel é sempre a coluna, tenha a medida do empurrão passado ou não.
    docked = pres === "dock" && !ui.collapsed;
    watchStage(pusher.state === "on" || pusher.state === "failed");
    // Na primeira tentativa a coluna espera a medida escondida: se o site não
    // se deixar empurrar, ela não chega a cobrir a call.
    const waiting = pusher.state === "trying" && !pusher.proven;
    let slot = docked && pusher.slotted ? env.slot : null;
    if (slot) lastSlot = { top: slot.top, bottom: slot.bottom, right: slot.right };
    else if (docked && afterCall) slot = lastSlot || { top: SLOT_GAP, bottom: SLOT_GAP, right: SLOT_GAP };
    const key = `${pres}|${docked ? 1 : 0}|${waiting ? 1 : 0}|${slot ? `${slot.top}:${slot.bottom}:${slot.right}` : ""}`;
    if (key === arranged) return false;
    arranged = key;
    setHostStyle("display", pres === "hidden" ? "none" : "block");
    setHostStyle("visibility", waiting ? "hidden" : "visible");
    if (slot) {
      setHostStyle("top", `${slot.top}px`);
      setHostStyle("right", `${slot.right}px`);
      setHostStyle("left", "auto");
      setHostStyle("bottom", `${slot.bottom}px`);
      setHostStyle("width", `${SLOT_WIDTH}px`);
    } else if (docked) {
      setHostStyle("top", "0");
      setHostStyle("right", "0");
      setHostStyle("left", "auto");
      setHostStyle("bottom", "0");
      setHostStyle("width", `${DOCK_WIDTH}px`);
    } else {
      host.style.removeProperty("bottom");
      host.style.removeProperty("width");
      applySide();
    }
    parts.root.classList.toggle("docked", docked);
    parts.root.classList.toggle("slot", Boolean(slot));
    fit();
    return true;
  }

  const pillShown = () => ui.collapsed || squeeze === "pill";

  // As leituras de layout acontecem aqui, por mudança de estado ou de janela,
  // nunca por tique do relógio. Mede o painel inteiro e só então decide o
  // quanto dele cabe.
  function fit() {
    const p = parts;
    squeeze = "full";
    p.card.hidden = ui.collapsed;
    p.pill.hidden = !ui.collapsed;
    p.speakers.hidden = !wantSpeakers;
    // A coluna tem a altura da janela: a lista rola dentro dela e nada encolhe.
    if (docked) return paintTimer();
    if (!ui.collapsed) {
      const speakersHeight = wantSpeakers ? p.speakers.offsetHeight + 14 : 0;
      squeeze = fitMode(p.root.offsetHeight, speakersHeight, window.innerHeight);
      if (squeeze !== "full") p.speakers.hidden = true;
      if (squeeze === "pill") {
        p.card.hidden = true;
        p.pill.hidden = false;
      }
    }
    const top = clampTop(ui.top, window.innerHeight, p.root.offsetHeight);
    setHostStyle("top", `${top}px`);
    paintTimer();
  }

  function setCollapsed(next) {
    // Só quem já estava com o foco aqui dentro (teclado) o leva junto para o
    // botão que sobra na tela. Com o mouse o painel nunca pega o foco.
    const focused = shadowRoot?.activeElement;
    const keepFocus = Boolean(parts) && (focused === parts.collapse || focused === parts.pill);
    ui.collapsed = next;
    saveUi();
    paintedKey = null;
    paint();
    if (keepFocus && parts) (parts.pill.hidden ? parts.collapse : parts.pill).focus({ preventScroll: true });
  }

  function stopTick() {
    if (tick) clearInterval(tick);
    tick = null;
  }

  // O relógio anda uma vez por segundo e mexe num texto só: o grande com o
  // painel aberto, o da pílula com ele recolhido.
  function paintTimer() {
    if (!parts || wanted.startedAt == null) return;
    const text = fmtTimer(Date.now() - wanted.startedAt);
    if (wanted.view?.state !== "recording") return;
    const target = pillShown() ? parts.pillTime : parts.timer;
    if (target.textContent !== text) target.textContent = text;
  }

  function unmount() {
    stopTick();
    // O site volta à largura toda antes de o painel sumir.
    clearTimeout(recheckTimer);
    watchStage(false);
    pusher.want(false);
    docked = false;
    arranged = "";
    if (!host) return;
    window.removeEventListener("resize", onResize);
    document.removeEventListener("fullscreenchange", onFullscreen);
    host.remove();
    host = null;
    parts = null;
    shadowRoot = null;
    squeeze = "full";
    paintedKey = null;
    paintedSpeakers = null;
  }

  function paintSpeakers(list) {
    const key = list.map((s) => `${s.active ? 1 : 0}${s.name}`).join("\n");
    if (key === paintedSpeakers) return false;
    paintedSpeakers = key;
    parts.chips.replaceChildren(
      ...list.map((s) => {
        const chip = el("span", s.active ? "chip on" : "chip");
        chip.append(el("b"), el("span", null, s.name));
        return chip;
      })
    );
    return true;
  }

  function paint() {
    if (destroyed || !uiLoaded) return;
    const { view } = wanted;
    if (!view) return unmount();

    if (!host) {
      loadFonts();
      build();
    }
    // O site pode ter trocado o documento inteiro por baixo (SPA): volta.
    if (!host.isConnected) document.documentElement.append(host);

    const p = parts;
    const key = `${ui.collapsed ? "c" : "o"}|${viewKey(view)}`;
    let changed = false;
    if (key !== paintedKey) {
      paintedKey = key;
      changed = true;
      p.root.dataset.state = view.state;
      p.root.dataset.tone = view.tone;
      // A pílula diz o estado sozinha: o ponto na cor dele e, quando há o que
      // ler, um texto (o relógio da gravação, "Pronta", "Falhou").
      p.pill.classList.toggle("text", Boolean(view.pill));
      p.pillTime.hidden = !view.pill;
      if (view.state !== "recording") p.pillTime.textContent = view.pill;
      p.pill.title = view.label;
      p.pill.setAttribute("aria-label", `Abrir Meet Whisper, ${view.label}`);
      p.label.textContent = view.label;
      p.label.title = view.detail || "";
      p.close.hidden = !view.closable;
      p.timer.hidden = view.state !== "recording";
      p.bar.hidden = view.progress == null;
      if (view.progress != null) {
        p.barFill.style.width = `${Math.max(view.progress, 4)}%`;
        p.bar.setAttribute("aria-valuenow", String(view.progress));
      }
      p.main.hidden = !view.button;
      if (view.button) {
        p.main.textContent = view.button.label;
        p.main.className = view.button.kind === "stop" ? "main stop" : "main";
        p.main.disabled = Boolean(view.button.disabled);
      }
    }

    const list = view.showSpeakers ? wanted.speakers : [];
    if (paintSpeakers(list)) changed = true;
    wantSpeakers = list.length > 0;

    if (view.state === "recording") {
      if (!changed) paintTimer();
      if (!tick) tick = setInterval(safely(paintTimer), 1000);
    } else {
      stopTick();
    }

    // `arrange` já reajusta o conteúdo quando a apresentação muda.
    if (!arrange() && changed) fit();
  }

  return {
    render: safely((view, { startedAt = null, speakers = [], callSeq: nextCall = 0 } = {}) => {
      wanted = { view, startedAt, speakers };
      if (nextCall !== callSeq) {
        callSeq = nextCall;
        pusher.reset();
      }
      paint();
    }),
    destroy: safely(() => {
      destroyed = true;
      unmount();
      pusher.destroy();
    }),
  };
}
