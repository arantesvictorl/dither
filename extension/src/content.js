(() => {
  if (window.__meetWhisperInjected) return;
  window.__meetWhisperInjected = true;

  const MEETING_URL_REGEX = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(\?|$|\/)/i;
  const SPEAKER_FLUSH_MS = 3000;
  const DEBUG = true;

  let recording = false;
  let recordingStartedAt = null;
  let speakerBuffer = [];
  let speakerFlushTimer = null;

  function isInMeeting() {
    return MEETING_URL_REGEX.test(location.href);
  }

  function safeSend(msg) {
    try {
      if (!chrome.runtime?.id) return Promise.resolve(null);
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  }

  function tick() {
    safeSend({ target: "background", type: "status" }).then((s) => {
      if (!s) return;
      const wasRecording = recording;
      recording = s.recording;
      recordingStartedAt = s.startedAt;
      if (recording && !wasRecording) startSpeakerObserver();
      if (!recording && wasRecording) stopSpeakerObserver();
    });
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.target !== "content") return;
    if (msg.type === "status") {
      const wasRecording = recording;
      recording = msg.recording;
      recordingStartedAt = msg.startedAt;
      if (recording && !wasRecording) startSpeakerObserver();
      if (!recording && wasRecording) stopSpeakerObserver();
    } else if (msg.type === "recordingStarted") {
      recording = true;
      recordingStartedAt = msg.startedAt || Date.now();
      startSpeakerObserver();
    }
  });

  // Seletores baseados em classes CSS observadas no DOM atual do Meet.
  // O Meet usa classes ofuscadas mas estáveis: .DYfzY.cYKTje é o mic indicator,
  // e a classe gjg47c indica silêncio (sem ela = falando).
  const TILE_SELECTOR = "[data-participant-id]";
  const MIC_INDICATOR_SELECTOR = ".DYfzY.cYKTje";
  const SILENCE_CLASS = "gjg47c";

  const participantState = new Map(); // participantId -> { name, micEl, micObs, speaking }
  let containerObserver = null;
  let reconcileTimer = null;

  function startSpeakerObserver() {
    console.log("[meet-whisper] starting speaker observer");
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
    for (const [id, p] of participantState) {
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
    if (DEBUG && tiles.length === 0) console.warn("[meet-whisper] nenhum [data-participant-id] no DOM");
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

    if (DEBUG && tiles.length > 0 && tilesWithMic === 0) {
      console.warn(`[meet-whisper] ${tiles.length} tiles encontrados mas nenhum com mic indicator (${MIC_INDICATOR_SELECTOR}). Seletor pode ter mudado.`);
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
    try {
      await chrome.runtime.sendMessage({ target: "background", type: "speakers", events });
    } catch {
      speakerBuffer.unshift(...events);
    }
  }


  function loop() {
    if (isInMeeting()) tick();
  }

  setInterval(loop, 1000);
  loop();
})();
