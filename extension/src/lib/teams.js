// O adapter do Teams: tudo que sabe como a Microsoft desenha uma reunião no
// cliente web (teams.microsoft.com, teams.cloud.microsoft, teams.live.com). O
// aplicativo de desktop fica de fora: uma extensão de navegador não o alcança.
//
// NADA AQUI FOI CONFERIDO NUMA REUNIÃO DE VERDADE. Os seletores vieram do
// código de outros projetos que leem o Teams (Live Captions Saver, Vexa,
// vibeconf, Attendee, whosaid), todos de 2026. Por isso cada leitura tem mais
// de um seletor, nenhuma estoura quando não acha nada, e o pior caso de
// qualquer uma é a gravação sair sem os nomes ("Pessoa N"), nunca sem o áudio.
// Quando o Teams mudar o DOM, é só este arquivo que muda.
//
// Três clientes convivem e trocam os ids entre si: o leve (convidado e conta
// pessoal, em /light-meetings/), o completo (/v2/, com login) e o painel de
// legendas redesenhado em out/2026. Daí as listas de candidatos: vale o
// primeiro que existir. A ordem de confiança é id, depois data-tid, e só no fim
// texto ou aria-label, porque a interface segue o idioma da conta e todo texto
// conhecido está em inglês.
//
// Toda função recebe o documento (`doc`), como no adapter do Meet: em produção
// é o DOM da aba; num teste, um fixture.

import { createCaptionTracker } from "./captions.js";
import { BODY_BOX, fill } from "./dock.js";

// === Painel ao lado ===
// Como abrir espaço para a coluna do painel (lib/dock.js confere cada técnica
// medindo e desfaz a que não serviu). Vem de folhas de estilo de usuário para o
// Teams e de uma extensão de barra lateral, não de uma call de verdade.
//
// O cliente completo põe tudo em #app, em fluxo normal, e as áreas do layout
// (data-tid="app-layout-area--…") acompanham a largura do pai. O teams.live.com
// já teve a call numa camada .overlay-hybrid com um iframe de 100vw, que não
// segue ninguém e por isso tem regra própria. Não se sabe como é o palco da
// call nos clientes de hoje: se a medição reprovar, a coluna fica por cima da borda direita.
const DOCK_ROOT = "#app";
const DOCK_OVERLAY = [fill(".overlay-hybrid"), fill(".overlay-hybrid > iframe")];
export const DOCK = {
  stage: ['[data-tid="app-layout-area--main"]', '[data-tid="experience-layout"]', DOCK_ROOT],
  tiles: ['[data-tid^="video-item-container-"]'],
  techniques: [
    { id: "teams-caixa", rules: [BODY_BOX, fill(DOCK_ROOT), ...DOCK_OVERLAY] },
    {
      id: "teams-html",
      rules: [["html", { width: "calc(100% - {w})", position: "relative" }], [".overlay-hybrid", { width: "calc(100vw - {w})" }], fill(".overlay-hybrid > iframe")],
    },
  ],
};

// === URL ===

export const TEAMS_HOSTS = ["teams.microsoft.com", "teams.cloud.microsoft", "teams.live.com"];
export const TEAMS_URL_PATTERNS = TEAMS_HOSTS.map((h) => `https://${h}/*`);

function parseUrl(url) {
  try {
    return new URL(url || "");
  } catch {
    return null;
  }
}

/** A URL é do cliente web do Teams (qualquer página dele). */
export function isTeamsUrl(url) {
  const u = parseUrl(url);
  return Boolean(u && u.protocol === "https:" && TEAMS_HOSTS.includes(u.hostname));
}

// As formas de link de reunião: /meet/<dígitos> (o convite novo), o clássico
// /l/meetup-join/19:meeting_...@thread.v2 e /light-meetings/, onde o cliente
// leve roda a call. O launcher guarda o caminho depois de um "#", então o hash
// entra na conta.
const MEET_CODE_RE = /\/meet\/(\d{6,20})(?=[/?#&]|$)/;
const MEETUP_JOIN_RE = /\/l\/meetup-join\/19(?:%3a|:)meeting_([^%@/]+)(?:%40|@)thread\.v2/i;
const LIGHT_MEETING_RE = /^\/light-meetings\//;

/** O número do convite (/meet/<dígitos>) ou null. Só serve de rótulo. */
export function teamsMeetingNumber(url) {
  const u = parseUrl(url);
  if (!u || !isTeamsUrl(url)) return null;
  return MEET_CODE_RE.exec(`${u.pathname}${u.hash}`)?.[1] ?? null;
}

/**
 * A URL, sozinha, já diz que é uma reunião. No Teams isso quase nunca basta:
 * quem entra pelo calendário do cliente completo fica numa URL que não tem cara
 * de reunião. Por isso existe também o `isTeamsUrl`, e quem decide se há call é
 * o botão de desligar.
 */
export function isMeetingUrl(url) {
  const u = parseUrl(url);
  if (!u || !isTeamsUrl(url)) return false;
  const where = `${u.pathname}${u.hash}`;
  return MEET_CODE_RE.test(where) || MEETUP_JOIN_RE.test(where) || LIGHT_MEETING_RE.test(u.pathname);
}

// A identidade da reunião numa aba do Teams é a própria aba. O Teams é uma SPA
// que reescreve a URL ao passar por chat, calendário e call, e ninguém
// documentou a URL de quem está logado durante a chamada. Uma chave tirada da
// URL mudaria no meio da reunião, e para o background isso é "saiu da reunião":
// a gravação pararia sozinha. Com uma chave fixa, a aba é uma reunião só até a
// call acabar, e quem avisa o fim é o content script (o botão de desligar some).
export const TEAMS_MEETING_KEY = "teams";

export function meetingKey(url) {
  return isTeamsUrl(url) ? TEAMS_MEETING_KEY : null;
}

/** O que cabe no popup: o endereço sem a query, que no Teams passa de 300 letras. */
export function displayUrl(url) {
  const u = parseUrl(url);
  if (!u) return "";
  const number = teamsMeetingNumber(url);
  return number ? `${u.hostname}/meet/${number}` : u.hostname;
}

// === Leitura defensiva do DOM ===
// Um seletor que o navegador recuse, ou um nó que não tenha o método, vale como
// "não achei". Nada daqui pode derrubar o heartbeat do content script.

function one(root, selector) {
  try {
    return root?.querySelector?.(selector) ?? null;
  } catch {
    return null;
  }
}

function all(root, selector) {
  try {
    return Array.from(root?.querySelectorAll?.(selector) ?? []);
  } catch {
    return [];
  }
}

// Um candidato de cada vez, na ordem. Juntar a lista com vírgula devolveria o
// primeiro do DOM, não o primeiro da lista, e no painel novo de legendas o
// primeiro do DOM é o botão da barra, não o painel.
function firstOf(root, selectors) {
  for (const sel of selectors) {
    const el = one(root, sel);
    if (el) return el;
  }
  return null;
}

function attr(el, name) {
  try {
    return el?.getAttribute?.(name) ?? null;
  } catch {
    return null;
  }
}

function textOf(el) {
  try {
    return String(el?.textContent ?? "").trim();
  } catch {
    return "";
  }
}

function click(el) {
  try {
    el.click();
    return true;
  } catch {
    return false;
  }
}

// O que a aba aprende ANTES da call e some depois: o título e o nome digitado
// na tela de entrada. Por documento, para que um teste não vaze no outro.
const memory = new WeakMap();

function memoryOf(doc) {
  if (!doc || typeof doc !== "object") return {};
  let m = memory.get(doc);
  if (!m) {
    m = {};
    memory.set(doc, m);
  }
  return m;
}

// === A call está de pé? ===

// O botão de desligar é a prova de que há uma call. Só ids e data-tid, de
// propósito. Um aria-label "Leave" casaria com "Leave team" no resto do Teams,
// e numa aba que fica aberta o dia inteiro um falso positivo aqui começa uma
// gravação sozinho.
const HANGUP_SELECTORS = [
  "#hangup-button",
  '[data-tid="hangup-main-btn"]',
  '[data-tid="hangup-leave-button"]',
  '[data-tid="hangup-end-meeting-button"]',
  '[data-tid="hangup-button"]',
  '[data-tid="anon-hangup-button"]',
  '[data-tid="call-hangup"]',
];

const PREJOIN_TITLE_SELECTOR = '[data-tid="meeting-header-title"]';
const PREJOIN_NAME_SELECTOR = 'input[data-tid="prejoin-display-name-input"]';

// A tela de entrada mostra o título da reunião e, para convidado, o campo com
// o nome dele. Dentro da call nenhum dos dois tem lugar conhecido no DOM, então
// o que foi visto na entrada fica guardado.
function notePrejoin(doc) {
  const titleEl = one(doc, PREJOIN_TITLE_SELECTOR);
  if (titleEl) {
    const title = cleanTitle(attr(titleEl, "title") || textOf(titleEl));
    if (title) memoryOf(doc).title = title;
  }
  const nameEl = one(doc, PREJOIN_NAME_SELECTOR);
  if (nameEl) {
    const name = String(nameEl.value ?? attr(nameEl, "value") ?? "").trim();
    if (name) memoryOf(doc).self = name;
  }
}

// As fontes não concordam se o botão de desligar já existe na sala de espera
// (o Vexa confere, além dele, que a tela de espera sumiu). Gravar a espera e
// desistir das legendas antes de ser admitido seria o resultado. Então, com o
// botão no DOM, a call só vale depois de uma olhada sem sinal de espera: o
// botão de entrar ou o texto da sala, que só é conhecido em inglês.
const WAITING_SELECTORS = ['[data-tid="prejoin-join-button"]'];
const WAITING_RE = /let you in shortly|let you in soon/i;

function stillWaiting(doc) {
  if (firstOf(doc, WAITING_SELECTORS)) return true;
  try {
    return WAITING_RE.test(doc?.body?.innerText || "");
  } catch {
    return false;
  }
}

export function isInActiveCall(doc = document) {
  const m = memoryOf(doc);
  if (!firstOf(doc, HANGUP_SELECTORS)) {
    m.admitted = false;
    notePrejoin(doc);
    return false;
  }
  // Uma vez dentro, não se olha mais: ler o texto da página inteira a cada
  // segundo custa caro, e o anfitrião vê avisos de sala de espera dos outros.
  if (m.admitted) return true;
  if (stillWaiting(doc)) {
    notePrejoin(doc);
    return false;
  }
  m.admitted = true;
  return true;
}

// O que o Teams mostra, na mesma página, depois que a call acaba. Só em inglês
// é conhecido. Sem casar, vale a espera de 45 s do content script.
const END_SCREEN_RE = /did you leave by mistake|rejoin the call/i;
const END_SCREEN_SELECTORS = ['[data-tid="calling-retry-screen"]'];

export function isOnEndScreen(doc = document) {
  if (firstOf(doc, END_SCREEN_SELECTORS)) return true;
  try {
    return END_SCREEN_RE.test(doc?.body?.innerText || "");
  } catch {
    return false;
  }
}

/** A call acabou: o que foi aprendido na entrada era dela, não da próxima. */
export function callEnded(doc = document) {
  if (doc && typeof doc === "object") memory.delete(doc);
}

// === Nome da reunião ===

// Títulos que não batizam nada: o genérico da reunião sem assunto e as seções
// do aplicativo, que é o que o document.title mostra quando a call corre por
// cima do chat ou do calendário.
const GENERIC_TITLES = new Set([
  "microsoft teams", "microsoft teams meeting", "reunião do microsoft teams", "teams",
  "meeting", "reunião", "call", "chamada", "meet", "reunir",
  "chat", "calendar", "calendário", "activity", "atividade", "calls", "chamadas",
  "communities", "comunidades", "onedrive", "apps", "aplicativos",
  "teams and channels", "equipes", "equipes e canais", "files", "arquivos",
  "people", "pessoas", "contacts", "contatos", "copilot", "viva engage",
  "search", "pesquisar", "pesquisa", "settings", "configurações",
  "notifications", "notificações", "home", "início", "outlook",
]);

function cleanTitle(raw) {
  const t = String(raw || "").replace(/^\(\d+\)\s*/, "").trim();
  return t && !GENERIC_TITLES.has(t.toLowerCase()) ? t : null;
}

// O document.title vem como "Assunto | Microsoft Teams", às vezes com a seção
// na frente ("Chat | Assunto | Microsoft Teams") e um contador de não lidas
// ("(3) ..."). Fica a primeira parte que não é genérica.
function nameFromDocumentTitle(title) {
  const parts = String(title || "")
    .replace(/^\(\d+\)\s*/, "")
    .split("|")
    .map((p) => cleanTitle(p))
    .filter(Boolean);
  return parts[0] || null;
}

const CALL_TITLE_SELECTORS = ['[data-tid="call-title"]', '[data-tid="meeting-title"]'];

export function meetingName(doc = document) {
  const el = firstOf(doc, CALL_TITLE_SELECTORS);
  const inCall = el ? cleanTitle(attr(el, "title") || textOf(el)) : null;
  if (inCall) return inCall;
  notePrejoin(doc);
  const m = memoryOf(doc);
  if (m.title) return m.title;
  const fromTab = nameFromDocumentTitle(doc?.title);
  // O título da aba segue a tela em que a pessoa está. Dentro da call, o
  // primeiro nome que serve fica até ela acabar: sem isso, passar pelo chat no
  // meio da reunião rebatizava a gravação com o nome da conversa.
  if (fromTab && m.admitted) m.title = fromTab;
  return fromTab;
}

// O nome de quem grava. Dentro da call ele não tem lugar conhecido; só o
// convidado, que digita o nome na entrada, deixa pista. Sem nome a Gravação
// muda não separa a sua fala da dos outros e checa as duas juntas.
export function selfName(doc = document) {
  notePrejoin(doc);
  return memoryOf(doc).self || null;
}

// === Mudo ===

const MIC_BUTTON_SELECTORS = [
  "#microphone-button",
  "#mic-button",
  '[data-tid="microphone-button"]',
  '[data-tid="toggle-mute"]',
];

/**
 * O mudo como o botão do microfone mostra: true, false ou null (não sei). O
 * rótulo do botão é a AÇÃO, não o estado: "Unmute mic" quer dizer mudo. Só o
 * inglês é conhecido, e com outro idioma a resposta é null, que deixa valer o
 * que o probe leu do track de envio.
 */
export function micMuted(doc = document) {
  const btn = firstOf(doc, MIC_BUTTON_SELECTORS);
  if (!btn) return null;
  const state = (attr(btn, "data-state") || "").toLowerCase();
  if (state === "mic-off") return true;
  if (state === "mic" || state === "mic-on") return false;
  const label = (attr(btn, "aria-label") || "").toLowerCase();
  if (label.includes("unmute")) return true;
  if (label.includes("mute")) return false;
  return null;
}

// === Legendas ===
//
// A fonte dos NOMES, como no Meet: o Teams escreve o nome de quem fala ao lado
// de cada linha. O texto não interessa (a transcrição é do Whisper), só quem
// falou e quando.

// O painel, do mais novo para o mais antigo. O último é um coringa que também
// casa com o botão da barra, e por isso só vale se tiver linha de legenda dentro.
const CAPTION_CONTAINER_SELECTORS = [
  '[data-tid="closed-caption-renderer-wrapper"]',
  '[data-tid="closed-caption-v2-window-wrapper"]',
  '[data-tid="closed-caption-v2-virtual-list-content"]',
  '[data-tid="closed-captions-renderer"]',
  '[data-tid="closed-captions-v2-items-renderer"]',
];
const CAPTION_WILDCARD_SELECTOR = '[data-tid*="closed-caption"]';

// Os dois átomos de cada linha são o que há de estável entre os clientes; o
// invólucro da linha muda (o convidado nem tem um).
const CAPTION_TEXT_SELECTORS = ['[data-tid="closed-caption-text"]', '[data-tid*="caption-text"]'];
const CAPTION_AUTHOR_SELECTORS = ['[data-tid="author"]', '[data-tid="caption-author"]', '[data-tid*="author"]'];

function allOf(root, selectors) {
  for (const sel of selectors) {
    const found = all(root, sel);
    if (found.length) return found;
  }
  return [];
}

export function findCaptionContainer(doc = document) {
  const known = firstOf(doc, CAPTION_CONTAINER_SELECTORS);
  if (known) return known;
  for (const el of all(doc, CAPTION_WILDCARD_SELECTOR)) {
    if (allOf(el, CAPTION_TEXT_SELECTORS).length) return el;
  }
  return null;
}

// O autor de uma linha: sobe do texto até achar um ancestral que tenha um
// autor dentro. Esse ancestral é a linha, tenha ela o invólucro que tiver. Se
// o ancestral já contém mais de um texto, passou da linha e chegou na lista:
// para, e quem resolve é o pareamento por ordem.
function authorOf(textEl, container) {
  let node = textEl?.parentElement ?? null;
  for (let depth = 0; depth < 6 && node && node !== container; depth++) {
    if (allOf(node, CAPTION_TEXT_SELECTORS).length > 1) return null;
    const author = firstOf(node, CAPTION_AUTHOR_SELECTORS);
    if (author) return author;
    node = node.parentElement ?? null;
  }
  return null;
}

/**
 * As linhas de legenda que estão no DOM agora, na ordem em que aparecem:
 * [{ speaker, text }]. Lista vazia = legendas desligadas, ninguém falou ainda
 * (o painel só nasce com a primeira fala) ou os seletores mudaram.
 */
export function parseCaptions(doc = document) {
  return captionLines(doc).map(({ speaker, text }) => ({ speaker, text }));
}

// As mesmas linhas, com o elemento do texto de cada uma (`el`): é pela
// identidade dele que o leitor separa linha nova de linha relida.
function captionLines(doc) {
  const container = findCaptionContainer(doc);
  if (!container) return [];
  const texts = allOf(container, CAPTION_TEXT_SELECTORS);
  if (!texts.length) return [];
  const authors = texts.map((t) => authorOf(t, container));
  // Linhas sem invólucro nenhum (autor e texto soltos na lista): os dois vêm na
  // mesma quantidade e na mesma ordem.
  if (authors.every((a) => !a)) {
    const loose = allOf(container, CAPTION_AUTHOR_SELECTORS);
    if (loose.length === texts.length) loose.forEach((a, i) => (authors[i] = a));
  }
  const out = [];
  texts.forEach((t, i) => {
    const text = textOf(t);
    if (text) out.push({ speaker: textOf(authors[i]), text, el: t });
  });
  return out;
}

const SEEN_TEXTS_PER_SPEAKER = 40;

/**
 * Reduz as linhas visíveis ao que o `lib/captions.js` espera: UMA por falante,
 * a que ele está dizendo agora.
 *
 * O Meet mostra um bloco por pessoa. O Teams mostra uma lista: várias linhas
 * já terminadas da mesma pessoa ficam na tela, e a regra "o texto do falante
 * mudou, então ele está falando" enxergaria fala em toda releitura. Vale a
 * ÚLTIMA linha de cada um.
 *
 * E a lista é virtualizada: rolar o painel tira do DOM as linhas novas e deixa
 * uma antiga por último, que passaria por fala nova. A diferença está no que
 * ficou acima dela. Numa fala nova de verdade, a linha que valia até agora
 * continua na tela, logo antes. Numa releitura ela sumiu, e a "nova" é um texto
 * que esse falante já teve. Releitura não muda nada.
 *
 * Só o texto não basta: quem responde "Sim." duas vezes, com a primeira já
 * fora da tela, pareceria relido. Quando as linhas trazem o elemento (`el`),
 * vale a identidade dele: um elemento nunca visto, no fim da lista, com a
 * linha que era a última ainda na tela, é a lista crescendo, e isso é fala.
 */
export function createCaptionReader() {
  const current = new Map(); // falante → o texto que vale agora
  const seen = new Map(); // falante → textos que ele já teve (os mais recentes)
  const known = new WeakSet(); // elementos de texto já lidos
  const echo = new Map(); // falante → quantas vezes repetiu a frase que valia
  let tail = null; // o elemento que fechava a lista na leitura anterior

  function remember(speaker, text) {
    let old = seen.get(speaker);
    if (!old) seen.set(speaker, (old = []));
    if (old.includes(text)) return;
    old.push(text);
    if (old.length > SEEN_TEXTS_PER_SPEAKER) old.shift();
  }

  return function read(blocks) {
    const lines = new Map(); // falante → os textos dele, na ordem do DOM
    const els = [];
    let lastLine = null; // a linha que fecha a lista agora
    for (const b of blocks || []) {
      const speaker = String(b?.speaker || "").trim();
      const text = String(b?.text || "").trim();
      if (!text) continue;
      const el = b?.el && typeof b.el === "object" ? b.el : null;
      if (el) els.push(el);
      lastLine = { speaker, el };
      if (!speaker) continue;
      if (!lines.has(speaker)) lines.set(speaker, []);
      lines.get(speaker).push(text);
    }
    // Quem falou a linha que acabou de entrar no fim da lista, se entrou uma.
    const end = lastLine?.el ?? null;
    const appendedBy = end && !known.has(end) && tail && tail !== end && els.includes(tail) ? lastLine.speaker : null;
    for (const el of els) known.add(el);
    if (end) tail = end;

    // O `lib/captions.js` só vê fala quando o texto muda. A mesma frase numa
    // linha nova leva uma marca invisível, alternada, para contar como mudança.
    const mark = (speaker) => "\u200b".repeat((echo.get(speaker) || 0) % 2);
    const out = [];
    for (const [speaker, texts] of lines) {
      const last = texts[texts.length - 1];
      const earlier = texts.slice(0, -1);
      const cur = current.get(speaker);
      const fresh = speaker === appendedBy;
      const reread = !fresh && cur !== undefined && last !== cur && Boolean(seen.get(speaker)?.includes(last)) && !earlier.includes(cur);
      if (reread) {
        out.push({ speaker, text: cur + mark(speaker) });
        continue;
      }
      if (fresh && last === cur) echo.set(speaker, (echo.get(speaker) || 0) + 1);
      if (cur !== undefined && last !== cur) remember(speaker, cur);
      for (const t of earlier) remember(speaker, t);
      current.set(speaker, last);
      out.push({ speaker, text: last + mark(speaker) });
    }
    return out;
  };
}

/**
 * Observa as legendas e emite eventos de fala `{ ts_ms, speaker, type }`, o
 * mesmo formato do adapter do Meet. Devolve `stop()`, que fecha as falas
 * abertas. Só lê: quem liga as legendas é o `turnOnCaptions`.
 */
export function observeCaptions({ onEvent, doc = document, now = () => Date.now(), silenceMs = 2500, tickMs = 500 } = {}) {
  const tracker = createCaptionTracker({ silenceMs });
  const read = createCaptionReader();
  let observer = null;
  let attached = null;
  let logged = false;

  function pump() {
    let blocks = [];
    try {
      blocks = read(captionLines(doc));
    } catch {}
    if (!logged && blocks.length) {
      logged = true;
      console.log(`[meet-whisper] legendas do Teams sendo lidas (${blocks.length} falante(s)).`);
    }
    tracker.update(blocks, now(), onEvent);
  }

  function attach() {
    const container = findCaptionContainer(doc);
    if (!container || container === attached) return;
    try {
      observer?.disconnect();
      observer = new MutationObserver(pump);
      observer.observe(container, { childList: true, subtree: true, characterData: true });
      attached = container;
    } catch {
      observer = null; // sem observer a leitura segue pelo timer
    }
  }

  // O painel que nós ligamos nasce depois do clique, e é aqui que ele é visto
  // pela primeira vez.
  function hideOurs() {
    if (drivers.get(doc)?.turnedOn) hidePanels(doc);
  }

  attach();
  pump();
  // O timer não é só rede de segurança. O painel nasce depois (com a primeira
  // fala), a lista virtualizada perde mutações, e é ele que fecha a fala de
  // quem parou de falar.
  const timer = setInterval(() => {
    attach();
    hideOurs();
    pump();
  }, tickMs);

  return function stop() {
    try {
      observer?.disconnect();
    } catch {}
    clearInterval(timer);
    tracker.flush(now(), onEvent);
  };
}

// === Ligar e desligar as legendas ===
//
// No Meet é um clique num botão que está sempre na barra. No Teams o controle
// tem três formas, duas delas dentro do menu "Mais", e a barra nem existe no
// instante em que a call começa. Então ligar é um processo: poucas tentativas,
// espaçadas, que desistem em silêncio. Se não der, a gravação segue sem os
// nomes e passa a tê-los se o usuário ligar as legendas na mão.

// Esconder o painel que NÓS abrimos, como no Meet. Só por opacidade: a lista
// é virtualizada e mede a própria área, e tirá-la do layout poderia fazê-la
// parar de renderizar as linhas. Pode sobrar uma faixa vazia na tela. Para
// desistir de esconder, basta trocar para false.
const HIDE_CAPTIONS = true;
const HIDE_STYLE_ID = "mw-teams-captions-hide";
const HIDE_SELECTORS = [
  '[data-tid="closed-caption-renderer-wrapper"]',
  '[data-tid="closed-caption-v2-window-wrapper"]',
  '[data-tid="closed-captions-renderer"]',
];

const HIDE_PROPS = [["opacity", "0"], ["pointer-events", "none"]];
const hiddenPanels = new WeakMap(); // doc → os painéis escondidos direto no elemento

// A folha de estilo esconde o painel antes de ele nascer, mas no Firefox a
// política de segurança da página pode barrar um <style> criado pela extensão.
// O estilo posto direto no elemento não passa por ela. Valem os dois.
function hidePanels(doc) {
  if (!HIDE_CAPTIONS) return;
  let set = hiddenPanels.get(doc);
  for (const sel of HIDE_SELECTORS) {
    for (const el of all(doc, sel)) {
      try {
        for (const [prop, value] of HIDE_PROPS) el.style.setProperty(prop, value, "important");
        if (!set) hiddenPanels.set(doc, (set = new Set()));
        set.add(el);
      } catch {}
    }
  }
}

function injectHide(doc) {
  if (!HIDE_CAPTIONS) return;
  try {
    if (doc.getElementById(HIDE_STYLE_ID)) return;
    const style = doc.createElement("style");
    style.id = HIDE_STYLE_ID;
    style.textContent = `${HIDE_SELECTORS.join(", ")} { opacity: 0 !important; pointer-events: none !important; }`;
    (doc.head || doc.documentElement).appendChild(style);
  } catch {}
}

function removeHide(doc) {
  try {
    doc.getElementById(HIDE_STYLE_ID)?.remove();
  } catch {}
  for (const el of hiddenPanels.get(doc) || []) {
    try {
      for (const [prop] of HIDE_PROPS) el.style.removeProperty(prop);
    } catch {}
  }
  try {
    hiddenPanels.delete(doc);
  } catch {}
}

const CAPTIONS_TOGGLE_SELECTORS = ["[id='closed-captions-button']", '[data-tid^="closed-captions-button-"]'];
const CALL_MORE_BUTTON_SELECTOR = "#callingButtons-showMoreBtn";
const ANY_MORE_BUTTON_SELECTOR = 'button[data-tid="more-button"]';
const LANGUAGE_MENU_SELECTORS = ["[id='LanguageSpeechMenuControl-id']"];

// O "Mais" da barra da call. O id é só dela e vale em qualquer lugar. O
// data-tid "more-button" existe também nas outras telas do Teams (chat, lista
// de equipes), então só vale o que mora perto do botão de desligar: sobe dele
// alguns níveis, sem chegar ao corpo da página.
function findMoreButton(doc) {
  const own = one(doc, CALL_MORE_BUTTON_SELECTOR);
  if (own) return own;
  let node = firstOf(doc, HANGUP_SELECTORS)?.parentElement ?? null;
  for (let depth = 0; depth < 6 && node && node !== doc.body && node !== doc.documentElement; depth++) {
    const more = one(node, ANY_MORE_BUTTON_SELECTOR);
    if (more) return more;
    node = node.parentElement ?? null;
  }
  return null;
}

/**
 * O estado do controle de legendas: "on", "off" ou null (não diz). Ler antes de
 * clicar é obrigatório: o controle é um liga/desliga, e um clique às cegas em
 * quem já estava com legenda a desligaria.
 */
export function captionsToggleState(el) {
  const tid = (attr(el, "data-tid") || "").toLowerCase();
  if (tid.endsWith("-on")) return "on";
  if (tid.endsWith("-off")) return "off";
  for (const name of ["aria-checked", "aria-pressed"]) {
    const v = attr(el, name);
    if (v === "true") return "on";
    if (v === "false") return "off";
  }
  // O item clássico do menu não tem estado, só o texto da ação.
  const label = `${attr(el, "aria-label") || ""} ${textOf(el)}`.toLowerCase();
  if (/turn off|hide|desativar|ocultar/.test(label)) return "on";
  if (/turn on|show|ativar|mostrar/.test(label)) return "off";
  return null;
}

function moreMenuOpen(more) {
  return attr(more, "aria-expanded") === "true";
}

const drivers = new WeakMap(); // doc → o processo de ligar as legendas desta aba

const CAPTIONS_RETRY_MS = 4000;
// Abrir o menu "Mais" pisca na tela. Duas tentativas seguidas, e depois uma por
// minuto: o item de legendas pode não existir ainda (a barra sendo montada, a
// reunião que não começou) e aparecer logo depois. Desistir de vez nas duas
// primeiras deixava a reunião inteira sem nomes.
const CAPTIONS_QUICK_TRIES = 2;
const CAPTIONS_SLOW_TRIES = 5;
const CAPTIONS_SLOW_RETRY_MS = 60_000;
// O menu demora a desenhar, mais ainda em máquina lenta. Em vez de uma espera
// fixa, olha de pouco em pouco até o item aparecer.
const MENU_POLL_MS = 100;
const MENU_WAIT_MS = 2000;
// O item sem estado legível (a forma do cliente leve) só é clicado depois
// deste tempo sem painel de legendas na tela. O painel nasce com a primeira
// fala: se as legendas já estavam ligadas, ele aparece nesse intervalo e o
// clique, que as desligaria, não acontece.
const CAPTIONS_BLIND_WAIT_MS = 30_000;

function createCaptionsDriver(doc, { setTimer = setTimeout, now = () => Date.now() } = {}) {
  let menuOpens = 0;
  let blindAt = null; // a partir de quando o clique sem estado é aceito
  // Cada pedido (ligar, desligar) tem a sua ficha. Cancelar é marcar a ficha:
  // as esperas em curso terminam sozinhas e, ao acordar, veem que perderam a vez.
  let ticket = { cancelled: false };
  const driver = { turnedOn: false, done: false };

  const wait = (ms) => new Promise((r) => setTimer(r, ms));

  async function waitFor(find, mine) {
    for (let waited = 0; ; waited += MENU_POLL_MS) {
      const found = find();
      if (found || mine.cancelled || waited >= MENU_WAIT_MS) return found;
      await wait(MENU_POLL_MS);
    }
  }

  // Devolve "done" (nada mais a fazer) ou "later" (ainda não é hora de clicar).
  function settle(toggle, want) {
    const state = captionsToggleState(toggle);
    if (want === "off") {
      if (state !== "off") click(toggle);
      return "done";
    }
    if (state === "on") return "done"; // já estavam ligadas: não são nossas
    if (state === null) {
      // Sem estado legível, o clique é uma aposta. O painel no DOM desempata:
      // ele só existe com as legendas ligadas.
      if (findCaptionContainer(doc)) return "done";
      if (blindAt === null) blindAt = now() + CAPTIONS_BLIND_WAIT_MS;
      if (now() < blindAt) return "later";
    }
    injectHide(doc); // antes do clique, para o painel já nascer invisível
    if (click(toggle)) driver.turnedOn = true;
    else removeHide(doc);
    return "done";
  }

  // Uma passada pelas três formas do controle: solto na barra, dentro do
  // "Mais", ou dentro de "Mais" e depois "Idioma e fala". Devolve "done",
  // "later", "retry" (a barra ainda não existe) ou "missing" (abriu o menu e o
  // item não estava lá).
  async function attempt(want, mine) {
    const pinned = firstOf(doc, CAPTIONS_TOGGLE_SELECTORS);
    if (pinned) return settle(pinned, want);
    const more = findMoreButton(doc);
    if (!more) return "retry";
    const userHadItOpen = moreMenuOpen(more);
    if (!userHadItOpen) {
      menuOpens++;
      click(more);
    }
    const findToggle = () => firstOf(doc, CAPTIONS_TOGGLE_SELECTORS);
    let toggle = null;
    await waitFor(() => findToggle() || firstOf(doc, LANGUAGE_MENU_SELECTORS), mine);
    toggle = findToggle();
    if (!toggle && !mine.cancelled) {
      const language = firstOf(doc, LANGUAGE_MENU_SELECTORS);
      if (language) {
        click(language);
        toggle = await waitFor(findToggle, mine);
      }
    }
    const result = toggle && !mine.cancelled ? settle(toggle, want) : "missing";
    // Devolve o menu como estava: o que nós abrimos, nós fechamos, mesmo que
    // o pedido tenha sido cancelado no meio.
    if (!userHadItOpen) {
      const again = findMoreButton(doc);
      if (again && moreMenuOpen(again)) click(again);
    }
    return result;
  }

  async function run(mine) {
    while (!mine.cancelled) {
      let result = "retry";
      try {
        // Fora da call não há barra para mexer: espera a call, sem clicar em
        // nada e sem gastar tentativa (a sala de espera pode durar minutos).
        if (isInActiveCall(doc)) {
          // Com o painel já no DOM as legendas estão ligadas, por quem for.
          if (findCaptionContainer(doc)) result = "done";
          // Esperando a hora do clique sem estado: não abre o menu de novo.
          else if (blindAt !== null && now() < blindAt) result = "later";
          else result = await attempt("on", mine);
        }
      } catch {
        result = "done"; // o DOM não é o esperado: não insiste
      }
      if (result === "done" || mine.cancelled) break;
      const slow = result === "missing" && menuOpens >= CAPTIONS_QUICK_TRIES;
      if (slow && menuOpens >= CAPTIONS_QUICK_TRIES + CAPTIONS_SLOW_TRIES) break;
      await wait(slow ? CAPTIONS_SLOW_RETRY_MS : CAPTIONS_RETRY_MS);
    }
    driver.done = true;
  }

  driver.start = () => run(ticket);
  driver.stop = () => {
    ticket.cancelled = true;
  };
  // Desligar é uma tentativa só, sem laço: se o controle não aparecer, as
  // legendas ficam ligadas e visíveis, que é um fim aceitável.
  driver.turnOff = async () => {
    ticket.cancelled = true;
    ticket = { cancelled: false };
    // A gravação quase sempre para porque a call acabou. Aí não há legenda
    // para devolver, e o "Mais" que sobrou na página é de outra tela.
    if (!firstOf(doc, HANGUP_SELECTORS)) return;
    try {
      await attempt("off", ticket);
    } catch {}
  };
  return driver;
}

/**
 * Começa a ligar as legendas. Devolve true quando o processo foi iniciado, e é
 * o `turnOffCaptions` que sabe, no fim, se fomos nós que ligamos.
 */
export function turnOnCaptions(doc = document, timers) {
  if (!doc || typeof doc !== "object") return false;
  drivers.get(doc)?.stop();
  const driver = createCaptionsDriver(doc, timers);
  drivers.set(doc, driver);
  driver.start();
  return true;
}

/** Devolve o Teams como estava: desliga as legendas só se fomos nós que ligamos. */
export function turnOffCaptions(doc = document) {
  const driver = drivers.get(doc);
  if (!driver) return false;
  drivers.delete(doc);
  driver.stop();
  removeHide(doc);
  if (!driver.turnedOn) return false;
  driver.turnOff();
  return true;
}

// === Indicador de quem fala (reserva das legendas) ===
//
// Cada participante remoto tem um contorno que acende enquanto ele fala. O
// elemento existe o tempo todo; o que muda é a opacidade do ::before/::after
// que desenha o anel. É mais fraco que a legenda (não cobre quem grava, atrasa
// de 1 a 3 s) e só contribui enquanto as legendas não produziram nada.

const RING_SELECTOR = '[data-tid="voice-level-stream-outline"]';
const TILE_NAME_PREFIX = "video-item-container-";

function tileName(ring) {
  let node = ring;
  for (let depth = 0; depth < 10 && node; depth++) {
    const tid = attr(node, "data-tid") || "";
    if (tid.startsWith(TILE_NAME_PREFIX)) return tid.slice(TILE_NAME_PREFIX.length).trim() || null;
    // O invólucro do vídeo leva o nome no data-tid. Um valor só de minúsculas e
    // hífens é um id de componente, não o nome de alguém.
    if (attr(node, "data-stream-type") && tid && !/^[a-z0-9_-]+$/.test(tid)) return tid.trim();
    node = node.parentElement ?? null;
  }
  return null;
}

function ringLit(ring, getStyle) {
  for (const pseudo of ["::before", "::after"]) {
    try {
      const style = getStyle(ring, pseudo);
      // Um pseudo-elemento que não existe responde com a opacidade padrão, 1.
      // Sem conferir o `content`, todo mundo pareceria falar o tempo inteiro.
      const content = String(style?.content ?? "none");
      if (content === "none" || content === "normal" || content === "") continue;
      if (parseFloat(style.opacity) >= 0.5) return true;
    } catch {}
  }
  return false;
}

// Um anel aceso sem pausa nenhuma por tanto tempo não é fala, é o sinal
// quebrado. Nome errado na transcrição é pior do que "Pessoa N": a reserva se
// desliga pelo resto da gravação.
const RING_STUCK_MS = 180_000;

export function observeSpeakers({
  onEvent,
  doc = document,
  now = () => Date.now(),
  pollMs = 500,
  getStyle = (el, pseudo) => getComputedStyle(el, pseudo),
  setTimer = (fn, ms) => setInterval(fn, ms),
  clearTimer = (t) => clearInterval(t),
} = {}) {
  const speaking = new Map(); // nome → desde quando
  let broken = false;

  function closeAll() {
    for (const name of [...speaking.keys()]) {
      speaking.delete(name);
      onEvent({ ts_ms: now(), speaker: name, type: "stop" });
    }
  }

  function poll() {
    if (broken) return;
    const lit = new Set();
    for (const ring of all(doc, RING_SELECTOR)) {
      const name = tileName(ring);
      if (name && ringLit(ring, getStyle)) lit.add(name);
    }
    const ts = now();
    for (const name of lit) {
      if (speaking.has(name)) continue;
      speaking.set(name, ts);
      onEvent({ ts_ms: ts, speaker: name, type: "start" });
    }
    for (const [name, since] of [...speaking]) {
      if (!lit.has(name)) {
        speaking.delete(name);
        onEvent({ ts_ms: ts, speaker: name, type: "stop" });
      } else if (ts - since >= RING_STUCK_MS) {
        broken = true;
        console.warn("[meet-whisper] indicador de fala do Teams aceso sem parar: ignorado nesta gravação.");
        closeAll();
        return;
      }
    }
  }

  poll();
  const timer = setTimer(poll, pollMs);

  return function stop() {
    clearTimer(timer);
    closeAll();
  };
}

// === Áudio remoto na captura pela página ===
//
// O Teams entrega a reunião inteira num mix só, feito no servidor, num track
// (ou stream) cujo id começa com "mainAudio", e junto manda outro track com
// áudio que já está dentro desse mix. Somar os dois dobra cada palavra na
// gravação. A regra: existindo o mix principal, só ele entra.

export function isMainAudio(trackId, streamIds = []) {
  return [trackId, ...streamIds].some((id) => String(id || "").toLowerCase().includes("mainaudio"));
}

// A regra acima pode estar errada (o "mainAudio" mudo e o som de verdade nos
// outros tracks). O probe mede os dois lados, e este é o veredito: o principal
// calado por 20 s enquanto os outros tiveram som em 3 medições. Aí entram
// todos, porque gravação dobrada é melhor do que gravação muda.
const MAIN_SILENT_MS = 20_000;
const SPARE_LOUD_SAMPLES = 3;
export const REMOTE_SILENT_DB = -60;
export const REMOTE_LOUD_DB = -45;

export function mainAudioLooksDead({ mainSilentMs, spareLoudSamples }) {
  return mainSilentMs >= MAIN_SILENT_MS && spareLoudSamples >= SPARE_LOUD_SAMPLES;
}
