(() => {
  if (window.__meetWhisperInjected) return;
  window.__meetWhisperInjected = true;

  const MEETING_URL_REGEX = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(\?|$|\/)/i;
  const HEARTBEAT_MS = 1000;
  const SPEAKER_FLUSH_MS = 3000;
  const MEETING_END_DEBOUNCE_MS = 5000;
  const NUDGE_KEY = "mw-nudge-shown";
  const DEBUG = false;

  let recording = false;
  let wasInMeeting = false;
  let leftCallAt = null;
  let shortcut = "";
  let speakerBuffer = [];
  let speakerFlushTimer = null;

  function isOnMeetingUrl() {
    return MEETING_URL_REGEX.test(location.href);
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
  const END_SCREEN_REGEX =
    /you left the meeting|the meeting has ended|removed from the meeting|você saiu da reunião|a reunião (foi encerrada|terminou)|removido da reunião/i;

  function isInActiveCall() {
    return isOnMeetingUrl() && document.querySelector(IN_CALL_SELECTOR) !== null;
  }

  function isOnEndScreen() {
    return END_SCREEN_REGEX.test(document.body?.innerText || "");
  }

  function getMeetingName() {
    // document.title vem como "Meet - Alinhamento ENAP" ou "Meet — Nome".
    // Pra reuniões sem título, o Meet usa o código (ex: "Meet - acf-fqam-dps").
    const t = (document.title || "").trim();
    if (!t || t === "Meet") return null;
    const cleaned = t.replace(/^Meet\s*[-–—:]\s*/i, "").trim();
    if (/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(cleaned)) return null;
    return cleaned || null;
  }

  function safeSend(msg) {
    try {
      if (!chrome.runtime?.id) return Promise.resolve(null);
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  }

  function setRecording(next) {
    if (next === recording) return;
    recording = next;
    if (recording) startSpeakerObserver();
    else stopSpeakerObserver();
  }

  // === Heartbeat ===
  // A cada 1s informa o background se a call está ativa. É o sinal que
  // alimenta o watchdog de auto-stop (sobrevive a reload/navegação da página,
  // já que a decisão fica do lado do background).
  function heartbeat() {
    if (!isOnMeetingUrl()) return;
    const inCall = isInActiveCall();

    if (inCall) {
      wasInMeeting = true;
      leftCallAt = null;
    } else if (wasInMeeting) {
      // Saída de call sem navegação (o Meet é SPA): a tela de fim confirma na
      // hora; sem ela, debounce pra não disparar em transições de layout.
      if (isOnEndScreen()) {
        wasInMeeting = false;
        leftCallAt = null;
        safeSend({ target: "background", type: "meetingEnded" });
      } else if (leftCallAt === null) {
        leftCallAt = Date.now();
      } else if (Date.now() - leftCallAt >= MEETING_END_DEBOUNCE_MS) {
        wasInMeeting = false;
        leftCallAt = null;
        safeSend({ target: "background", type: "meetingEnded" });
      }
    }

    safeSend({ target: "background", type: "heartbeat", inCall, meetingName: getMeetingName() }).then((s) => {
      if (!s) return;
      shortcut = s.shortcut || "";
      setRecording(Boolean(s.recording));
      if (inCall && !s.anyRecording) maybeShowNudge();
    });
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.target !== "content") return;
    if (msg.type === "recordingStarted") {
      setRecording(true, msg.startedAt);
      hideNudge();
    } else if (msg.type === "recordingStopped") {
      setRecording(false);
    }
  });

  // === Aviso "pronto pra gravar" ===
  // tabCapture exige um gesto no ícone/atalho da extensão, então não dá pra
  // iniciar sozinho. O aviso aparece uma vez por reunião e some sozinho.
  function maybeShowNudge() {
    try {
      if (sessionStorage.getItem(NUDGE_KEY) === location.href) return;
      sessionStorage.setItem(NUDGE_KEY, location.href);
    } catch {}
    if (document.getElementById("mw-nudge")) return;

    const el = document.createElement("div");
    el.id = "mw-nudge";
    el.style.cssText = [
      "position:fixed", "bottom:96px", "left:16px", "z-index:2147483646",
      "display:flex", "align-items:center", "gap:10px",
      "background:rgba(32,33,36,0.95)", "color:#e8eaed",
      "padding:10px 14px", "border-radius:12px",
      "font:13px 'Google Sans',system-ui,sans-serif",
      "box-shadow:0 4px 12px rgba(0,0,0,0.35)",
      "transition:opacity 0.3s", "opacity:0",
    ].join(";");

    const text = document.createElement("span");
    text.textContent = shortcut
      ? `Meet Whisper: clique no ícone da extensão ou ${shortcut} pra gravar`
      : "Meet Whisper: clique no ícone da extensão pra gravar";

    const close = document.createElement("button");
    close.textContent = "✕";
    close.setAttribute("aria-label", "Fechar aviso");
    close.style.cssText =
      "background:none;border:none;color:#9aa0a6;cursor:pointer;font-size:13px;padding:2px;line-height:1;";
    close.addEventListener("click", hideNudge);

    el.append(text, close);
    document.body.appendChild(el);
    requestAnimationFrame(() => (el.style.opacity = "1"));
    setTimeout(hideNudge, 15_000);
  }

  function hideNudge() {
    const el = document.getElementById("mw-nudge");
    if (!el) return;
    el.style.opacity = "0";
    setTimeout(() => el.remove(), 350);
  }

  // === Speaker tracking ===
  // Seletores baseados em classes CSS observadas no DOM atual do Meet.
  // O Meet usa classes ofuscadas mas estáveis: .DYfzY.cYKTje é o mic indicator,
  // e a classe gjg47c indica silêncio (sem ela = falando).
  const TILE_SELECTOR = "[data-participant-id]";
  const MIC_INDICATOR_SELECTOR = ".DYfzY.cYKTje";
  const SILENCE_CLASS = "gjg47c";

  const participantState = new Map(); // participantId -> { name, micEl, micObs, speaking }
  let containerObserver = null;
  let reconcileTimer = null;
  let warnedNoMicIndicator = false;

  function startSpeakerObserver() {
    reconcileParticipants();
    if (!containerObserver) {
      containerObserver = new MutationObserver(() => reconcileParticipants());
      containerObserver.observe(document.body, { childList: true, subtree: true });
    }
    if (!reconcileTimer) reconcileTimer = setInterval(reconcileParticipants, 3000);
    if (!speakerFlushTimer) speakerFlushTimer = setInterval(flushSpeakers, SPEAKER_FLUSH_MS);
  }

  function stopSpeakerObserver() {
    if (containerObserver) {
      containerObserver.disconnect();
      containerObserver = null;
    }
    if (reconcileTimer) {
      clearInterval(reconcileTimer);
      reconcileTimer = null;
    }
    if (speakerFlushTimer) {
      clearInterval(speakerFlushTimer);
      speakerFlushTimer = null;
    }
    const now = Date.now();
    for (const [, p] of participantState) {
      if (p.micObs) p.micObs.disconnect();
      if (p.speaking && p.name) {
        speakerBuffer.push({ ts_ms: now, speaker: p.name, type: "stop" });
      }
    }
    participantState.clear();
    flushSpeakers();
  }

  function reconcileParticipants() {
    const tiles = document.querySelectorAll(TILE_SELECTOR);
    const seen = new Set();
    let tilesWithMic = 0;

    tiles.forEach((tile) => {
      const id = tile.getAttribute("data-participant-id");
      if (!id) return;
      const micEl = tile.querySelector(MIC_INDICATOR_SELECTOR);
      if (!micEl) return;
      tilesWithMic++;
      seen.add(id);

      let entry = participantState.get(id);
      if (!entry) {
        entry = { name: extractName(tile), micEl, micObs: null, speaking: false };
        participantState.set(id, entry);
        attachMicObserver(id, entry);
        if (DEBUG) console.log("[meet-whisper] tracking", { id: id.slice(-3), name: entry.name });
      } else if (entry.micEl !== micEl) {
        // Elemento foi recriado (Meet faz isso ao mudar layout)
        if (entry.micObs) entry.micObs.disconnect();
        entry.micEl = micEl;
        attachMicObserver(id, entry);
      }
      if (!entry.name) entry.name = extractName(tile);
    });

    for (const id of [...participantState.keys()]) {
      if (!seen.has(id)) {
        const entry = participantState.get(id);
        if (entry.micObs) entry.micObs.disconnect();
        if (entry.speaking && entry.name) {
          speakerBuffer.push({ ts_ms: Date.now(), speaker: entry.name, type: "stop" });
        }
        participantState.delete(id);
      }
    }

    if (tiles.length > 0 && tilesWithMic === 0 && !warnedNoMicIndicator) {
      warnedNoMicIndicator = true;
      console.warn(
        `[meet-whisper] ${tiles.length} tiles encontrados mas nenhum com mic indicator (${MIC_INDICATOR_SELECTOR}). Seletor pode ter mudado.`
      );
    }
  }

  function attachMicObserver(id, entry) {
    const evaluate = () => {
      const isSilent = entry.micEl.className.includes(SILENCE_CLASS);
      const nowSpeaking = !isSilent;
      if (nowSpeaking === entry.speaking) return;
      entry.speaking = nowSpeaking;
      const name = entry.name || extractNameById(id) || id.slice(-6);
      entry.name = name;
      speakerBuffer.push({
        ts_ms: Date.now(),
        speaker: name,
        type: nowSpeaking ? "start" : "stop",
      });
      if (DEBUG) console.log("[meet-whisper]", name, nowSpeaking ? "→ falando" : "→ silêncio");
    };

    entry.micObs = new MutationObserver(evaluate);
    entry.micObs.observe(entry.micEl, { attributes: true, attributeFilter: ["class"] });
    evaluate();
  }

  // aria-labels comuns que NÃO são nomes de pessoas (botões/controles dentro do tile)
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

  function extractName(tile) {
    // 1. aria-label do próprio tile (sidebar tiles têm o nome aqui)
    const direct = tile.getAttribute("aria-label");
    if (direct && !isLikelyButtonLabel(direct)) return direct;

    // 2. Mesmo data-participant-id em outros tiles (sidebar)
    const id = tile.getAttribute("data-participant-id");
    if (id) {
      const siblings = document.querySelectorAll(`[data-participant-id="${id}"][aria-label]`);
      for (const s of siblings) {
        const lbl = s.getAttribute("aria-label");
        if (lbl && !isLikelyButtonLabel(lbl)) return lbl;
      }
    }

    const txt = (tile.textContent || "").trim();

    // 3. Padrão "Mais opções para NOME" / "More options for NAME"
    const optMatch = txt.match(/(?:Mais op[çc][õo]es para|More options for|Op[çc][õo]es para|Options for)\s+([\p{L}][\p{L}\s'.-]{1,40}?)(?=[A-ZÀ-Ÿ][a-záà-ÿ]{3,}|$|\.|devices|more_|As pessoas|Other people)/u);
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

    // 6. Fallback global (avatar no header, etc.)
    return findSelfNameGlobal();
  }

  function findSelfNameGlobal() {
    // O Meet exibe o nome do user logado no avatar do canto superior direito.
    // Esse `<img>` tem alt com o nome.
    const avatarImg = document.querySelector('header img[alt], [data-self-name]');
    if (avatarImg) {
      const name = avatarImg.getAttribute("data-self-name") || avatarImg.getAttribute("alt");
      if (name && !isLikelyButtonLabel(name)) return name;
    }
    return null;
  }

  function extractNameById(id) {
    const tile = document.querySelector(`[data-participant-id="${id}"]`);
    return tile ? extractName(tile) : null;
  }

  async function flushSpeakers() {
    if (speakerBuffer.length === 0) return;
    const events = speakerBuffer.splice(0, speakerBuffer.length);
    const res = await safeSend({ target: "background", type: "speakers", events });
    if (!res) speakerBuffer.unshift(...events);
  }

  setInterval(heartbeat, HEARTBEAT_MS);
  heartbeat();
})();
