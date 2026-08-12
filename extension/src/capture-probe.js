// A captura do FIREFOX: roda no MAIN world da página do Meet, em document_start.
//
// O Firefox não tem chrome.tabCapture nem documento offscreen — o áudio da
// reunião só é alcançável de dentro da página. A fonte é a mesma verdade que o
// mic-probe já usa: o RTCPeerConnection do Meet. Os RECEIVERS carregam o áudio
// dos outros participantes (é o que a aba toca); o SENDER carrega a SUA voz como
// os participantes ouvem (device escolhido pelo Meet, mudo do Meet aplicado).
//
// Daqui saem chunks de áudio (MediaRecorder de 5s, como o offscreen do Chrome),
// serializados em base64 por window.postMessage — strings atravessam mundos sem
// esbarrar em Xray. A ponte (capture-bridge.js) repassa pro background, que
// persiste no IndexedDB da extensão.
//
// O mudo é espelhado AQUI, direto do track de envio (poll de 250ms sobre
// `enabled`) — sem viagem de mensagem até o background e de volta, como o
// Chrome precisa fazer.
//
// Mesmo padrão de hook do mic-probe.js: envolve o construtor preservando
// protótipo e instanceof, porque o Meet checa os dois. Os dois hooks convivem —
// cada um embrulha o que encontrar instalado.

import { CONTROL_TAG, EVENT_TAG } from "./capture/protocol.js";

(() => {
  if (window.__meetWhisperCaptureProbe) return;
  window.__meetWhisperCaptureProbe = true;
  console.log("[meet-whisper] probe de captura injetado (MAIN world)");

  const pcs = new Set();
  const OrigPC = window.RTCPeerConnection;
  if (typeof OrigPC === "function") {
    function PatchedPC(...args) {
      const pc = Reflect.construct(OrigPC, args, new.target || PatchedPC);
      pcs.add(pc);
      return pc;
    }
    PatchedPC.prototype = OrigPC.prototype;
    Object.setPrototypeOf(PatchedPC, OrigPC);
    try {
      window.RTCPeerConnection = PatchedPC;
    } catch {}
  }

  const CHUNK_MS = 5000;
  const MIX_POLL_MS = 1000;
  const MIC_MIRROR_MS = 250;

  let ctx = null;
  let dest = null;
  let recorder = null;
  let mixTimer = null;
  let micMirrorTimer = null;
  let micTrack = null; // o track que ENTRA no mix (clone do sender ou gUM próprio)
  let connected = new Map(); // track.id → MediaStreamAudioSourceNode
  let chunkIndex = 0;
  let sending = 0;
  let mimeUsed = "";
  let lossReported = false;

  function send(payload) {
    window.postMessage({ __meetWhisper: EVENT_TAG, ...payload }, "*");
  }

  function livePCs() {
    for (const pc of [...pcs]) {
      if (pc.connectionState === "closed") pcs.delete(pc);
    }
    return [...pcs];
  }

  function senderAudioTrack() {
    for (const pc of livePCs()) {
      let senders;
      try {
        senders = pc.getSenders();
      } catch {
        continue;
      }
      for (const s of senders) {
        const t = s.track;
        if (t && t.kind === "audio" && t.readyState === "live") return t;
      }
    }
    return null;
  }

  // Participantes entram e saem no meio da gravação: o poll pluga cada track de
  // recepção novo no mix assim que aparece. Track que termina só fica mudo —
  // desconectar é higiene, não correção.
  function updateMix() {
    for (const pc of livePCs()) {
      let receivers;
      try {
        receivers = pc.getReceivers();
      } catch {
        continue;
      }
      for (const r of receivers) {
        const t = r.track;
        if (!t || t.kind !== "audio" || t.readyState !== "live" || connected.has(t.id)) continue;
        try {
          const src = ctx.createMediaStreamSource(new MediaStream([t]));
          src.connect(dest);
          connected.set(t.id, src);
          t.addEventListener("ended", () => {
            try {
              connected.get(t.id)?.disconnect();
            } catch {}
            connected.delete(t.id);
          });
        } catch (e) {
          console.warn("[meet-whisper] não conectou track remoto ao mix:", e);
        }
      }
    }
  }

  // O ramo do mic. Preferência: CLONE do track que o Meet transmite — é
  // literalmente o áudio que os participantes ouvem (mesmo device, mesmo
  // processamento), sem reabrir device nenhum (nada de Bluetooth caindo pra
  // HFP). O clone não herda o `enabled` do original, então o mudo do Meet é
  // espelhado por poll. Sem track de envio (reunião sem mic), cai pro
  // getUserMedia da própria página — a permissão do Meet já cobre.
  async function setupMic({ captureMic, meetMicLabel, meetMicMuted }) {
    if (!captureMic) return { micOk: false, micLabel: null };

    const sender = senderAudioTrack();
    if (sender) {
      micTrack = sender.clone();
      micTrack.enabled = sender.enabled && !sender.muted && !meetMicMuted;
      micMirrorTimer = setInterval(() => {
        const cur = senderAudioTrack();
        if (micTrack) micTrack.enabled = cur ? cur.enabled && !cur.muted : false;
      }, MIC_MIRROR_MS);
      connectMic(micTrack);
      return { micOk: true, micLabel: sender.label || null };
    }

    try {
      const constraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
      if (meetMicLabel) {
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const match = devices.find((d) => d.kind === "audioinput" && d.label === meetMicLabel);
          if (match?.deviceId) constraints.deviceId = { exact: match.deviceId };
        } catch {}
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
      micTrack = stream.getAudioTracks()[0] || null;
      if (!micTrack) return { micOk: false, micLabel: null };
      micTrack.enabled = !meetMicMuted;
      connectMic(micTrack);
      return { micOk: true, micLabel: micTrack.label || null };
    } catch (e) {
      console.warn("[meet-whisper] mic da página não abriu:", e);
      return { micOk: false, micLabel: null };
    }
  }

  function connectMic(track) {
    const src = ctx.createMediaStreamSource(new MediaStream([track]));
    // High-pass ~85 Hz só no ramo do mic: corta rumble/HVAC/DC/plosiva — faixa
    // sem fonema que só alimenta alucinação do Whisper em trechos sem fala.
    const highpass = ctx.createBiquadFilter();
    highpass.type = "highpass";
    highpass.frequency.value = 85;
    src.connect(highpass);
    highpass.connect(dest);
    track.addEventListener("ended", () => {
      console.warn("[meet-whisper] mic desconectado durante a gravação");
      send({ type: "micLost" });
    });
  }

  function pickMime() {
    for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"]) {
      if (MediaRecorder.isTypeSupported(m)) return m;
    }
    return "";
  }

  function toB64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    const STEP = 0x8000; // String.fromCharCode com o buffer inteiro estoura a pilha
    for (let i = 0; i < bytes.length; i += STEP) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
    }
    return btoa(bin);
  }

  function reportLost(reason) {
    if (lossReported) return;
    lossReported = true;
    console.error(`[meet-whisper] captura perdida: ${reason}`);
    send({ type: "lost", reason });
  }

  async function start(msg) {
    if (recorder) return { ok: false, error: "já gravando" };
    chunkIndex = 0;
    sending = 0;
    lossReported = false;

    // sampleRate fixo, como no offscreen do Chrome: um device que caia pra taxa
    // baixa depois não pode contaminar o contexto da gravação inteira.
    ctx = new AudioContext({ sampleRate: 48000 });
    try {
      await ctx.resume(); // a página já teve gesto (entrar na call): resume passa
    } catch {}
    dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;

    updateMix();
    mixTimer = setInterval(updateMix, MIX_POLL_MS);

    const mic = await setupMic(msg);

    mimeUsed = pickMime();
    const opts = { audioBitsPerSecond: 96_000 };
    if (mimeUsed) opts.mimeType = mimeUsed;
    recorder = new MediaRecorder(dest.stream, opts);
    recorder.ondataavailable = async (e) => {
      if (!e.data || e.data.size === 0) return;
      const idx = chunkIndex++;
      sending++;
      try {
        const buf = await e.data.arrayBuffer();
        if (idx === 0) console.log(`[meet-whisper] probe: primeiro chunk (${buf.byteLength} bytes)`);
        send({ type: "chunk", index: idx, b64: toB64(buf), mime: mimeUsed || e.data.type || "" });
      } catch (err) {
        console.error(`[meet-whisper] chunk ${idx} não serializou:`, err);
      } finally {
        sending--;
      }
    };
    recorder.onerror = (e) => reportLost(String(e.error || "erro no MediaRecorder"));
    recorder.start(CHUNK_MS);
    console.log(
      `[meet-whisper] probe: gravando (pcs=${pcs.size}, tracks remotos=${connected.size}, ` +
        `mic=${mic.micOk ? mic.micLabel || "ok" : "NÃO"}, mime=${mimeUsed || "(default)"})`
    );
    // O t=0 do áudio — mesmo relógio de parede da extensão (mesma máquina).
    return { ok: true, micOk: mic.micOk, micLabel: mic.micLabel, audioStartedAt: Date.now() };
  }

  async function stop() {
    if (recorder && recorder.state !== "inactive") {
      await new Promise((resolve) => {
        recorder.onstop = resolve;
        try {
          recorder.stop();
        } catch {
          resolve();
        }
      });
    }
    // O dataavailable final dispara antes do onstop, mas o handler é assíncrono
    // (arrayBuffer + base64): espera os envios em voo saírem antes de responder.
    while (sending > 0) await new Promise((r) => setTimeout(r, 50));

    clearInterval(mixTimer);
    mixTimer = null;
    clearInterval(micMirrorTimer);
    micMirrorTimer = null;
    for (const src of connected.values()) {
      try {
        src.disconnect();
      } catch {}
    }
    connected = new Map();
    try {
      micTrack?.stop(); // clone ou gUM nosso: parar não afeta o track do Meet
    } catch {}
    micTrack = null;
    try {
      await ctx?.close();
    } catch {}
    ctx = null;
    dest = null;
    recorder = null;
    console.log(`[meet-whisper] probe: captura parada (${chunkIndex} chunks no total)`);
  }

  window.addEventListener("message", async (e) => {
    if (e.source !== window || e.data?.__meetWhisper !== CONTROL_TAG) return;
    const { action, reqId } = e.data;
    if (action === "start") {
      let res;
      try {
        res = await start(e.data);
      } catch (err) {
        try {
          await stop();
        } catch {}
        res = { ok: false, error: String(err) };
      }
      send({ type: "started", reqId, ...res });
    } else if (action === "stop") {
      try {
        await stop();
      } catch (err) {
        console.warn("[meet-whisper] stop da captura falhou:", err);
      }
      send({ type: "stopped", reqId, ok: true });
    }
  });
})();
