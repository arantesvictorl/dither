// O adapter do Meet: tudo que sabe como o Google desenha uma reunião.
//
// Esta é a parte do sistema que quebra sozinha — o Meet é uma SPA com classes
// ofuscadas que mudam sem aviso. Concentrar isso aqui dá um lugar único pra
// consertar, e deixa o resto do código falar de reunião, participante e fala em
// vez de jsname e className.
//
// Toda função recebe o documento (`doc`) em vez de assumir o global: em produção
// é o DOM da aba do Meet; num teste, um fixture de HTML.

export const MEETING_URL_RE = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(\?|$|\/)/i;

export function isMeetingUrl(url) {
  return MEETING_URL_RE.test(url || "");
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

  // 6. Fallback global: o avatar do canto superior direito carrega o nome do
  //    user logado no alt.
  const avatar = doc.querySelector("header img[alt], [data-self-name]");
  if (avatar) {
    const name = avatar.getAttribute("data-self-name") || avatar.getAttribute("alt");
    if (name && !isLikelyButtonLabel(name)) return name;
  }
  return null;
}

// === Falas ===

/**
 * Observa quem está falando. Emite { ts_ms, speaker, type: "start"|"stop" } a
 * cada mudança do indicador de mic. Devolve `stop()`, que desliga os observers e
 * fecha as falas que ficaram abertas.
 */
export function observeSpeakers({ onEvent, doc = document, now = () => Date.now(), reconcileMs = 3000 } = {}) {
  const participants = new Map(); // id → { name, micEl, micObs, speaking }
  let warnedNoMicIndicator = false;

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
    let tilesWithMic = 0;

    tiles.forEach((tile) => {
      const id = tile.getAttribute("data-participant-id");
      if (!id) return;
      const micEl = tile.querySelector(MIC_INDICATOR_SELECTOR);
      if (!micEl) return;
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

    if (tiles.length > 0 && tilesWithMic === 0 && !warnedNoMicIndicator) {
      warnedNoMicIndicator = true;
      console.warn(
        `[meet-whisper] ${tiles.length} tiles encontrados mas nenhum com mic indicator (${MIC_INDICATOR_SELECTOR}). Seletor pode ter mudado.`
      );
    }
  }

  reconcile();
  const domObserver = new MutationObserver(() => reconcile());
  domObserver.observe(doc.body, { childList: true, subtree: true });
  const timer = setInterval(reconcile, reconcileMs);

  return function stop() {
    domObserver.disconnect();
    clearInterval(timer);
    for (const [id, entry] of [...participants]) drop(id, entry);
  };
}
