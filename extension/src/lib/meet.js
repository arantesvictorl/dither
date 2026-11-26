// O adapter do Meet: tudo que sabe como o Google desenha uma reunião.
//
// Esta é a parte do sistema que quebra sozinha — o Meet é uma SPA com classes
// ofuscadas que mudam sem aviso. Concentrar isso aqui dá um lugar único pra
// consertar, e deixa o resto do código falar de reunião, participante e fala em
// vez de jsname e className.
//
// Toda função recebe o documento (`doc`) em vez de assumir o global: em produção
// é o DOM da aba do Meet; num teste, um fixture de HTML.

import { createCaptionTracker } from "./captions.js";
import { BODY_BOX, fill } from "./dock.js";

// Desde out/2026 o Meet serve a reunião em /meet/<código> e, durante a entrada,
// alterna com o /<código> antigo. O código é a identidade da reunião nos dois.
export const MEETING_URL_RE = /^https:\/\/meet\.google\.com\/(?:meet\/)?([a-z]{3}-[a-z]{4}-[a-z]{3})(?=[?#/]|$)/i;

/** O código da reunião ("abc-defg-hij") ou null se a URL não é de uma reunião. */
export function meetingCode(url) {
  const m = MEETING_URL_RE.exec(url || "");
  return m ? m[1].toLowerCase() : null;
}

export function isMeetingUrl(url) {
  return meetingCode(url) !== null;
}

// O botão "Sair da chamada" só existe enquanto se está admitido na call.
// [jsname="CQylAd"] é estável e independe do idioma; aria-labels e tiles de
// participante ficam como fallback caso o Google troque o jsname.
const IN_CALL_SELECTOR = [
  '[jsname="CQylAd"]',
  '[aria-label*="Leave call" i]',
  '[aria-label*="Sair da chamada" i]',
  "[data-participant-id]",
].join(", ");

// Telas que o Meet renderiza (sem trocar de URL — é SPA) quando a call acaba.
const END_SCREEN_RE =
  /you left the meeting|the meeting has ended|removed from the meeting|você saiu da reunião|a reunião (foi encerrada|terminou)|removido da reunião/i;

const TILE_SELECTOR = "[data-participant-id]";
// O Meet usa classes ofuscadas mas estáveis: .DYfzY.cYKTje é o indicador de mic,
// e a classe gjg47c indica silêncio (sem ela = falando).
const MIC_INDICATOR_SELECTOR = ".DYfzY.cYKTje";
const SILENCE_CLASS = "gjg47c";

// === Painel ao lado ===
// Como abrir espaço para a coluna do painel (lib/dock.js confere cada técnica
// medindo e desfaz a que não serviu). NADA daqui foi visto numa call de
// verdade: vem de um retrato do DOM do Meet e do código de outras extensões.
//
// A raiz #yDmH0d recebe do JS do Meet a largura da janela em pixels, no
// atributo style. Estreitar só o body não a encolhe: ela precisa da regra
// própria. Os quadros de vídeo são posicionados por JS, e não se sabe se a
// conta usa a largura do palco ou a da janela. No segundo caso a medição
// reprova e a coluna fica por cima da borda direita da call.
const DOCK_ROOT = "#yDmH0d";

/**
 * O palco: a área dos vídeos, sem as barras de cima e de baixo. É o que o
 * próprio Meet encolhe quando abre o chat, e é ali ao lado que o painel se
 * encaixa. As classes do Meet são ofuscadas, então o palco é achado pela forma:
 * o ancestral comum dos quadros, subindo enquanto o pai não contiver o botão de
 * sair (que mora na barra de baixo) e tiver tamanho. No Meet de nov/2026 o
 * palco é um <main> absoluto, e o pai dele é um <div> de altura zero.
 */
export function findStage(doc = document) {
  try {
    const leave = doc.querySelector('[jsname="CQylAd"], [aria-label*="Leave call" i], [aria-label*="Sair da chamada" i]');
    if (!leave) return null;
    const tiles = [...doc.querySelectorAll(`${TILE_SELECTOR}, video`)].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (tiles.length === 0) return null;
    let node = tiles[0];
    while (node && !tiles.every((t) => node.contains(t))) node = node.parentElement;
    const sized = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    while (node?.parentElement && node.parentElement !== doc.body && !node.parentElement.contains(leave) && sized(node.parentElement)) {
      node = node.parentElement;
    }
    if (!node || node === doc.body || node === doc.documentElement || node.contains(leave)) return null;
    return node;
  } catch {
    return null;
  }
}

export const DOCK = {
  // O palco da call, do mais específico ao mais geral.
  stage: ['[jsname="RFn3Rd"]', ".crqnQb", DOCK_ROOT],
  tiles: [TILE_SELECTOR],
  techniques: [
    // O encaixe, como o Tactiq: o Meet passa a enxergar uma janela mais
    // estreita (src/page-width.js) e refaz a grade e o chat nela; aqui só se
    // estreita o contêiner fixo da call na mesma medida. Margem ou largura no
    // palco não servem: o Meet escreve a grade em pixels e os quadros saem
    // cortados (visto numa call de verdade em nov/2026).
    {
      id: "meet-reserva",
      stage: true,
      mode: "reserve",
      find: findStage,
      rules: [
        [".cNfpK, .crqnQb", { "max-width": "calc(100% - {w})" }],
        // O painel lateral do Meet, fechado, fica estacionado logo além da
        // borda da janela que ele enxerga: agora visível, um retângulo vazio.
        [".R3Gmyc.qdulke", { visibility: "hidden" }],
      ],
    },
    { id: "meet-caixa", rules: [BODY_BOX, fill(DOCK_ROOT)] },
    // Sem mexer no body: só a raiz, na largura que sobra.
    { id: "meet-raiz", rules: [[DOCK_ROOT, { width: "calc(100vw - {w})", "max-width": "calc(100vw - {w})" }]] },
  ],
};

export function isInActiveCall(doc = document) {
  return doc.querySelector(IN_CALL_SELECTOR) !== null;
}

export function isOnEndScreen(doc = document) {
  return END_SCREEN_RE.test(doc.body?.innerText || "");
}

// document.title vem como "Meet - Alinhamento ENAP" ou "Meet — Nome". Pra
// reuniões sem título, o Meet usa o código (ex: "Meet - acf-fqam-dps") — que não
// é nome de nada, então devolve null.
export function meetingName(doc = document) {
  const t = (doc.title || "").trim();
  if (!t || t === "Meet") return null;
  const cleaned = t.replace(/^Meet\s*[-–—:]\s*/i, "").trim();
  if (/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(cleaned)) return null;
  return cleaned || null;
}

// === Nome do participante ===

// aria-labels comuns que NÃO são nomes de pessoas (botões/controles do tile).
const BUTTON_LABEL_PATTERNS = [
  /^Reenquadrar/i, /^Reframe/i,
  /^Planos? de fundo/i, /^Backgrounds?/i, /^Effects?/i,
  /^Mais op[çc]/i, /^More options/i,
  /^Desativar/i, /^Ativar/i, /^Mute/i, /^Unmute/i,
  /^Fixar/i, /^Pin/i,
  /^Remover/i, /^Remove/i,
  /^Vídeo/i, /^Video/i,
  /participant/i,
];

function isLikelyButtonLabel(label) {
  if (!label || label.length > 80) return true;
  return BUTTON_LABEL_PATTERNS.some((re) => re.test(label));
}

// Seis tentativas, da mais confiável pra mais desesperada. O Meet não expõe o
// nome num lugar só, e qual delas funciona depende do layout em uso.
export function extractName(tile, doc = document) {
  // 1. aria-label do próprio tile (tiles da sidebar têm o nome aqui)
  const direct = tile.getAttribute("aria-label");
  if (direct && !isLikelyButtonLabel(direct)) return direct;

  // 2. Mesmo data-participant-id em outros tiles (sidebar)
  const id = tile.getAttribute("data-participant-id");
  if (id) {
    for (const s of doc.querySelectorAll(`[data-participant-id="${id}"][aria-label]`)) {
      const lbl = s.getAttribute("aria-label");
      if (lbl && !isLikelyButtonLabel(lbl)) return lbl;
    }
  }

  const txt = (tile.textContent || "").trim();

  // 3. Padrão "Mais opções para NOME" / "More options for NAME"
  const optMatch = txt.match(
    /(?:Mais op[çc][õo]es para|More options for|Op[çc][õo]es para|Options for)\s+([\p{L}][\p{L}\s'.-]{1,40}?)(?=[A-ZÀ-Ÿ][a-záà-ÿ]{3,}|$|\.|devices|more_|As pessoas|Other people)/u
  );
  if (optMatch) {
    const candidate = optMatch[1].trim();
    if (candidate && !isLikelyButtonLabel(candidate)) return candidate;
  }

  // 4. Texto duplicado em qualquer posição (NOMENOMEdevices, comum no overlay)
  const dupMatch = txt.match(/([\p{L}][\p{L}\s'.-]{1,40}?)\1/u);
  if (dupMatch) {
    const candidate = dupMatch[1].trim();
    if (candidate && !isLikelyButtonLabel(candidate)) return candidate;
  }

  // 5. data-self-name em qualquer descendente
  const selfEl = tile.querySelector("[data-self-name]");
  if (selfEl) {
    const selfName = selfEl.getAttribute("data-self-name");
    if (selfName && !isLikelyButtonLabel(selfName)) return selfName;
  }

  // 6. Fallback global: o nome do próprio usuário.
  const self = selfName(doc);
  if (self) return self;
  return null;
}

// O nome do PRÓPRIO usuário: data-self-name (o display name que o Meet usa nos
// tiles) ou o alt do avatar do header. É o que resolve o rótulo "Você" das
// legendas para um nome de verdade.
export function selfName(doc = document) {
  const el = doc.querySelector("header img[alt], [data-self-name]");
  if (!el) return null;
  const name = el.getAttribute("data-self-name") || el.getAttribute("alt");
  return name && !isLikelyButtonLabel(name) ? name : null;
}

// Como as legendas do Meet chamam o falante local, por idioma da UI. A legenda
// nunca escreve seu nome — escreve "Você"/"You" — e sem esta tradução a mesma
// pessoa vira DUAS vozes na transcrição: "Victor" (indicador de mic) + "Você"
// (legendas).
const SELF_CAPTION_LABELS = new Set(["você", "you", "tú", "usted", "vous", "tu", "du", "sie", "voi"]);

export function resolveCaptionSpeaker(speaker, self) {
  const s = (speaker || "").trim();
  if (SELF_CAPTION_LABELS.has(s.toLowerCase())) return self || s;
  return s;
}

// === Falas ===

/**
 * Observa quem está falando. Emite { ts_ms, speaker, type: "start"|"stop" } a
 * cada mudança do indicador de mic. Devolve `stop()`, que desliga os observers e
 * fecha as falas que ficaram abertas.
 */
export function observeSpeakers({ onEvent, doc = document, now = () => Date.now(), reconcileMs = 3000, debounceMs = 300 } = {}) {
  const participants = new Map(); // id → { name, micEl, micObs, speaking }
  let warnedNoMicIndicator = false;
  const noMicWarned = new Set(); // ids já avisados por não terem indicador de mic

  function emit(speaker, type) {
    if (speaker) onEvent({ ts_ms: now(), speaker, type });
  }

  function watchMic(id, entry) {
    const evaluate = () => {
      const speaking = !entry.micEl.className.includes(SILENCE_CLASS);
      if (speaking === entry.speaking) return;
      entry.speaking = speaking;
      entry.name = entry.name || nameById(id) || id.slice(-6);
      emit(entry.name, speaking ? "start" : "stop");
    };
    entry.micObs = new MutationObserver(evaluate);
    entry.micObs.observe(entry.micEl, { attributes: true, attributeFilter: ["class"] });
    evaluate();
  }

  function nameById(id) {
    const tile = doc.querySelector(`[data-participant-id="${id}"]`);
    return tile ? extractName(tile, doc) : null;
  }

  function drop(id, entry) {
    entry.micObs?.disconnect();
    if (entry.speaking) emit(entry.name, "stop");
    participants.delete(id);
  }

  function reconcile() {
    const tiles = doc.querySelectorAll(TILE_SELECTOR);
    const seen = new Set();
    const missingMic = []; // tiles sem indicador — candidatos a fala órfã
    let tilesWithMic = 0;

    tiles.forEach((tile) => {
      const id = tile.getAttribute("data-participant-id");
      if (!id) return;
      const micEl = tile.querySelector(MIC_INDICATOR_SELECTOR);
      if (!micEl) {
        missingMic.push(tile);
        return;
      }
      tilesWithMic++;
      seen.add(id);

      const entry = participants.get(id);
      if (!entry) {
        const fresh = { name: extractName(tile, doc), micEl, micObs: null, speaking: false };
        participants.set(id, fresh);
        watchMic(id, fresh);
      } else if (entry.micEl !== micEl) {
        // O Meet recria o elemento ao mudar de layout: reobserva o novo.
        entry.micObs?.disconnect();
        entry.micEl = micEl;
        watchMic(id, entry);
      } else if (!entry.name) {
        entry.name = extractName(tile, doc);
      }
    });

    for (const [id, entry] of [...participants]) {
      if (!seen.has(id)) drop(id, entry);
    }

    // Um participante cujo indicador de mic não está no DOM nunca gera evento de
    // fala — a fala dele fica órfã ("voz não identificada" na transcrição). Avisa
    // uma vez por participante para revelar quem escapa da captura: em layout de
    // apresentação os tiles viram thumbnails sem indicador, tiles fora da tela são
    // virtualizados, e a classe ofuscada pode mudar só em parte deles.
    for (const tile of missingMic) {
      const id = tile.getAttribute("data-participant-id");
      if (seen.has(id) || noMicWarned.has(id)) continue; // tem indicador em outro tile, ou já avisado
      noMicWarned.add(id);
      const nm = extractName(tile, doc);
      console.warn(
        `[meet-whisper] "${nm || id.slice(-6)}" sem indicador de mic observável — a fala dele não será atribuída.`
      );
    }

    if (tiles.length > 0 && tilesWithMic === 0 && !warnedNoMicIndicator) {
      warnedNoMicIndicator = true;
      console.warn(
        `[meet-whisper] ${tiles.length} tiles encontrados mas nenhum com mic indicator (${MIC_INDICATOR_SELECTOR}). Seletor pode ter mudado.`
      );
    }
  }

  reconcile();
  // O body do Meet muta o tempo todo (medidor de volume, relógio, animações) e
  // cada reconcile custa vários querySelectorAll. O debounce agrupa as rajadas;
  // o setInterval de reconcileMs segue como rede de segurança pro que escapar.
  let debounce = null;
  const domObserver = new MutationObserver(() => {
    if (debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      reconcile();
    }, debounceMs);
  });
  domObserver.observe(doc.body, { childList: true, subtree: true });
  const timer = setInterval(reconcile, reconcileMs);

  return function stop() {
    domObserver.disconnect();
    clearTimeout(debounce);
    clearInterval(timer);
    for (const [id, entry] of [...participants]) drop(id, entry);
  };
}

// === Legendas ===
//
// A fonte primária de "quem falou". As legendas do Meet vêm dos servidores do
// Google (que sabem qual voz é de quem), então trazem o nome CERTO — e chegam pela
// rede, atualizando o DOM mesmo com a aba em segundo plano, ao contrário do
// indicador de mic. Ligamos as legendas ao gravar e lemos o texto que aparece;
// usamos só o nome + o tempo (o texto da transcrição é do Whisper).
//
// Seletores retirados do TranscripTonic (extensão de transcrição de Meet que usa
// essa mesma fonte): a região persiste no DOM independente de ligado/desligado, e o
// botão é um material symbol.

// A região de legendas. Existe mesmo com as legendas desligadas.
const CAPTIONS_REGION_SELECTOR = 'div[role="region"][tabindex="0"]';
// O ícone do botão de legendas quando estão DESLIGADAS (material symbol). Ligado,
// o ícone vira "closed_caption", então este seletor deixa de casar — e não
// clicamos de novo.
const CAPTIONS_OFF_ICON = "closed_caption_off";
const CAPTIONS_ON_ICON = "closed_caption";

function clickCaptionsButton(doc, icon) {
  for (const el of doc.querySelectorAll(".google-symbols")) {
    if ((el.textContent || "").trim() === icon) {
      (el.closest("button") || el).click();
      return true;
    }
  }
  return false;
}

// Duas versões conhecidas da estrutura de legendas do Meet, cada uma de um
// transcritor em produção. As classes ofuscadas mudam sem aviso — e estes dois
// projetos já usam seletores DIFERENTES, prova de que muda —, então tentamos as
// duas em ordem: se o Google estiver numa, a outra não acha nada e é ignorada.
// Sem `block`, o texto é procurado direto e o nome é o irmão anterior (o jeito do
// TranscripTonic, que não tem um wrapper de bloco estável).
const CAPTION_LAYOUTS = [
  { block: ".nMcdL", name: ".NWpY1d", text: ".ygicle" }, // Recall.ai
  { block: null, name: ".KcIKyf.jxFHg", text: ".bh44bd.VbkSUe" }, // TranscripTonic
];

/** Liga as legendas clicando no botão, se estiverem desligadas. Devolve se clicou. */
export function turnOnCaptions(doc = document) {
  return clickCaptionsButton(doc, CAPTIONS_OFF_ICON);
  // false = botão não está no estado "desligado" (já ligado, ou seletor mudou)
}

/** Desliga as legendas. Chamado ao parar a gravação QUANDO fomos nós que ligamos —
 *  legenda que o usuário já tinha antes não é nossa pra desligar. */
export function turnOffCaptions(doc = document) {
  return clickCaptionsButton(doc, CAPTIONS_ON_ICON);
}

function readLayout(region, { block, name, text }) {
  const out = [];
  if (block) {
    for (const b of region.querySelectorAll(block)) {
      const t = (b.querySelector(text)?.textContent || "").trim();
      if (!t) continue;
      out.push({ speaker: (b.querySelector(name)?.textContent || "").trim(), text: t });
    }
  } else {
    for (const textEl of region.querySelectorAll(text)) {
      const t = (textEl.textContent || "").trim();
      if (!t) continue;
      const parent = textEl.parentElement;
      const nameEl =
        parent?.querySelector(name) ||
        parent?.parentElement?.querySelector(name) ||
        textEl.previousElementSibling;
      out.push({ speaker: (nameEl?.textContent || "").trim(), text: t });
    }
  }
  return out;
}

/** Os blocos de legenda visíveis agora: [{ speaker, text }]. Tenta cada layout até
 *  um deles achar blocos — nenhum achou = legendas desligadas ou seletores mudaram. */
export function parseCaptions(doc = document) {
  const region = doc.querySelector(CAPTIONS_REGION_SELECTOR);
  if (!region) return [];
  for (const layout of CAPTION_LAYOUTS) {
    const blocks = readLayout(region, layout);
    if (blocks.length) return blocks;
  }
  return [];
}

/**
 * Observa as legendas e emite eventos de fala `{ ts_ms, speaker, type }` — o mesmo
 * formato do `observeSpeakers`. Devolve `stop()`, que fecha as falas abertas.
 */
export function observeCaptions({ onEvent, doc = document, now = () => Date.now(), silenceMs = 2500, tickMs = 1000, hide = true } = {}) {
  const tracker = createCaptionTracker({ silenceMs });
  let observer = null;
  let timer = null;
  let attachedRegion = null;
  let loggedFound = false;
  // O nome que substitui o rótulo "Você" das legendas. Procurado a cada pump até
  // achar (o DOM pode demorar a ter o avatar); não muda no meio da call.
  let cachedSelf = null;

  // Esconde a FAIXA de legendas sem tirá-la do DOM nem do render. Três alvos, do
  // que devolve espaço pro que só apaga pixel:
  //
  //  1. O PAINEL de sobreposição que hospeda as legendas — o ancestral com
  //     `data-priority`/`data-side`, que é como o Meet registra um painel no
  //     sistema que insere recuo na área de vídeo. É a altura DELE (216px numa
  //     call comum) que encolhe o vídeo, então é ele que precisa ir a zero;
  //     esconder o pai direto da região não adianta, porque esse pai já nasce
  //     com altura 0 e o espaço é reservado alguns níveis acima.
  //     Alvo por atributo, não por classe: as classes do Meet são ofuscadas e
  //     mudam sem aviso, `data-priority` sobreviveu a essas trocas.
  //  2. O pai direto da região (via :has) — rede de segurança caso o painel
  //     perca os atributos.
  //  3. A região sozinha, por opacity — última linha, se a estrutura mudar de vez.
  //
  // `visibility` + altura zerada e NÃO `display:none`: com display none o subtree
  // deixa de ser renderizado, e o que queremos é só sumir da tela E devolver o
  // espaço — `opacity` sozinho escondia os pixels mas o Meet continuava
  // reservando a faixa e encolhendo o vídeo.
  //
  // É uma <style> global, não estilo inline no elemento: vale ANTES de a região
  // existir (zero flash ao ligar) e sobrevive ao Meet recriar a região.
  const HIDE_STYLE_ID = "mw-captions-hide";
  const ZERO_HEIGHT = `
    visibility: hidden !important;
    height: 0 !important;
    min-height: 0 !important;
    max-height: 0 !important;
    flex: 0 0 0px !important;
    margin: 0 !important;
    padding: 0 !important;
    overflow: hidden !important;
    pointer-events: none !important;
  `;
  function injectHide() {
    if (!hide || doc.getElementById(HIDE_STYLE_ID)) return;
    const style = doc.createElement("style");
    style.id = HIDE_STYLE_ID;
    style.textContent = `
      div[data-priority]:has(${CAPTIONS_REGION_SELECTOR}) { ${ZERO_HEIGHT} }
      div:has(> ${CAPTIONS_REGION_SELECTOR}) { ${ZERO_HEIGHT} }
      ${CAPTIONS_REGION_SELECTOR} { opacity: 0 !important; pointer-events: none !important; }
    `;
    (doc.head || doc.documentElement).appendChild(style);
  }
  function removeHide() {
    doc.getElementById(HIDE_STYLE_ID)?.remove();
  }

  function pump() {
    if (!cachedSelf) cachedSelf = selfName(doc);
    const blocks = parseCaptions(doc).map((b) => ({ ...b, speaker: resolveCaptionSpeaker(b.speaker, cachedSelf) }));
    if (!loggedFound && blocks.length > 0) {
      loggedFound = true;
      console.log(`[meet-whisper] legendas sendo lidas (${blocks.length} bloco(s)) — fonte de "quem falou".`);
    }
    tracker.update(blocks, now(), onEvent);
  }

  function attach() {
    const region = doc.querySelector(CAPTIONS_REGION_SELECTOR);
    if (!region || region === attachedRegion) return;
    observer?.disconnect();
    observer = new MutationObserver(pump);
    observer.observe(region, { childList: true, subtree: true, characterData: true });
    attachedRegion = region;
    pump();
  }

  injectHide();
  attach();
  // O Meet recria a região ao mudar de layout → re-attach. O tick também fecha as
  // falas cujo texto parou de crescer (o `update` só roda quando há mutação).
  timer = setInterval(() => {
    attach();
    tracker.tick(now(), onEvent);
  }, tickMs);

  return function stop() {
    observer?.disconnect();
    clearInterval(timer);
    removeHide(); // devolve as legendas ao estado normal
    tracker.flush(now(), onEvent);
  };
}
