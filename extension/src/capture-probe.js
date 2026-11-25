// A captura na página: roda no MAIN world da página da reunião (Meet ou Teams),
// em document_start. O texto abaixo fala do Meet, onde ela nasceu; o que muda
// no Teams está em `remotePolicy`.
//
// Vale pros dois navegadores. O Firefox não tem chrome.tabCapture nem documento
// offscreen, então o áudio da reunião só é alcançável de dentro da página. O
// Chrome tem os dois, mas o tabCapture exige um gesto na barra da extensão, e
// gravar sozinho ao entrar na reunião não tem gesto: aí ele grava por aqui
// também (ver capture/router.js). A fonte é a mesma verdade que o
// mic-probe já usa: o RTCPeerConnection do Meet. Os RECEIVERS carregam o áudio
// dos outros participantes (é o que a aba toca); o SENDER carrega a SUA voz como
// os participantes ouvem (device escolhido pelo Meet, mudo do Meet aplicado).
//
// Daqui saem chunks de áudio (MediaRecorder de 5s, como o offscreen do Chrome),
// serializados em base64 por window.postMessage — strings atravessam mundos sem
// esbarrar em Xray. A ponte (capture-bridge.js) repassa pro background, que
// persiste no IndexedDB da extensão.
//
// O ramo do mic é o PRÓPRIO track que o Meet transmite (não um clone dele), e
// segue o sender: quando o Meet troca o track (outro device, o device padrão do
// sistema mudou, reconexão), a gravação troca junto. O mudo vem de graça: track
// desabilitado pelo Meet = silêncio no mix, sem espelho nenhum.
//
// Mesmo padrão de hook do mic-probe.js: envolve o construtor preservando
// protótipo e instanceof, porque o Meet checa os dois. Os dois hooks convivem —
// cada um embrulha o que encontrar instalado.

import { CONTROL_TAG, EVENT_TAG } from "./capture/protocol.js";
import { platformFor } from "./lib/platform.js";

(() => {
  if (window.__meetWhisperCaptureProbe) return;
  window.__meetWhisperCaptureProbe = true;
  console.log("[meet-whisper] probe de captura injetado (MAIN world)");

  // O que o site tem de próprio no áudio que chega. No Meet é null, e todo
  // track remoto entra no mix, como sempre. No Teams existe um mix principal
  // que já contém os outros tracks, e somar tudo dobraria o som (lib/teams.js).
  const remotePolicy = platformFor(location.href)?.remoteAudio || null;
  // Os ids dos streams de cada track remoto: o Teams marca o mix principal no
  // id do track OU no do stream, e o receiver só mostra o track.
  const streamIdsByTrack = new WeakMap();

  const pcs = new Set();
  const OrigPC = window.RTCPeerConnection;
  if (typeof OrigPC === "function") {
    function PatchedPC(...args) {
      const pc = Reflect.construct(OrigPC, args, new.target || PatchedPC);
      pcs.add(pc);
      if (remotePolicy) {
        try {
          pc.addEventListener("track", (e) => {
            if (e.track) streamIdsByTrack.set(e.track, (e.streams || []).map((st) => st.id));
          });
        } catch {}
      }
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
  const MIC_FOLLOW_MS = 250;
  const LEVEL_SAMPLE_MS = 1000;
  const LEVEL_REPORT_EVERY = 5; // amostras por relatório (um a cada ~5 s, junto dos chunks)
  const RESUME_TIMEOUT_MS = 1500;

  let ctx = null;
  let dest = null;
  let recorder = null;
  let mixTimer = null;
  let micFollowTimer = null;
  let levelTimer = null;
  let connected = new Map(); // track.id → MediaStreamAudioSourceNode
  let chunkIndex = 0;
  let sending = 0;
  let mimeUsed = "";
  let lossReported = false;

  // O ramo do mic. `track` é o que entra no mix: o track de envio do Meet
  // (`own=false`) ou, sem envio nenhum, um getUserMedia nosso (`own=true`).
  let mic = null; // { track, own, nodes: [AudioNode] }
  let wantMic = false;
  let micMutedHint = false; // o mudo do Meet pro getUserMedia próprio (sem sender pra seguir)
  let micSwitches = 0;

  // Medidores (só leitura, não vão pro arquivo): o nível do mic e o do resto da
  // reunião, em dBFS, pro background cruzar com as legendas e avisar quando o
  // Meet mostra gente falando e nada chega na gravação.
  let micMeter = null;
  let remoteMeter = null;
  let levelBuf = [];

  // Só com `remotePolicy` (Teams). Enquanto o mix principal não aparece, tudo
  // entra na gravação. Quando aparece, os outros tracks saem dela e passam a
  // ser só medidos (`spareMeter`), para dar o alarme se a regra estiver errada.
  let spareMeter = null;
  let spare = new Set(); // ids dos tracks que estão fora do mix
  let mainTracks = new Set(); // ids dos tracks do mix principal
  let mixAll = false; // a regra falhou nesta gravação: entra tudo
  let mainSilentSince = null;
  let spareLoudSamples = 0;

  function send(payload) {
    window.postMessage({ __meetWhisper: EVENT_TAG, ...payload }, "*");
  }

  function livePCs() {
    for (const pc of [...pcs]) {
      if (pc.connectionState === "closed") pcs.delete(pc);
    }
    return [...pcs];
  }

  // Só onde o site pede (Teams): avisa o content script enquanto existe uma
  // conexão de pé recebendo áudio. É a prova de que a call continua quando a
  // barra dela sai da tela. Repete a cada 2 s porque o content script nasce
  // depois deste probe e perderia um aviso único.
  if (platformFor(location.href)?.pageProvesCall) {
    let wasLive = false;
    setInterval(() => {
      let live = false;
      try {
        live = livePCs().some(
          (pc) =>
            pc.connectionState === "connected" &&
            pc.getReceivers().some((r) => r.track?.kind === "audio" && r.track.readyState === "live")
        );
      } catch {}
      if (live || wasLive) window.postMessage({ __meetWhisper: "callState", live }, "*");
      wasLive = live;
    }, 2000);
  }

  // O track que o Meet está transmitindo. Pode haver mais de um sender de áudio
  // vivo (conexão velha que ainda não fechou, reconexão): o que vale é o de uma
  // conexão de pé, habilitado — é ele que os participantes estão ouvindo. Na
  // falta, qualquer um vivo (mutado, o que dá silêncio, que é o certo).
  function senderAudioTrack() {
    let fallback = null;
    let best = null;
    for (const pc of livePCs()) {
      let senders;
      try {
        senders = pc.getSenders();
      } catch {
        continue;
      }
      const up = pc.connectionState === "connected" || pc.connectionState === "connecting";
      for (const s of senders) {
        const t = s.track;
        if (!t || t.kind !== "audio" || t.readyState !== "live") continue;
        if (up && t.enabled && !t.muted) return t;
        if (up && !best) best = t;
        if (!fallback) fallback = t;
      }
    }
    return best || fallback;
  }

  function newMeter() {
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    return { an, buf: new Float32Array(an.fftSize) };
  }

  function meterDb(m) {
    if (!m) return null;
    m.an.getFloatTimeDomainData(m.buf);
    let sum = 0;
    for (const v of m.buf) sum += v * v;
    const rms = Math.sqrt(sum / m.buf.length);
    return rms > 0 ? Math.round(20 * Math.log10(rms)) : -120;
  }

  // No Chrome, um track remoto de WebRTC ligado só ao Web Audio pode sair mudo:
  // o áudio só corre quando algum elemento de mídia também puxa o track. O Meet
  // toca os dele em elementos <audio>, o que já resolveria, mas a gravação não
  // pode depender de como o Meet monta a página. Um <audio> mudo, fora do DOM,
  // garante o consumo sem tocar nada. O Firefox não tem esse comportamento e
  // segue exatamente como era.
  const NEEDS_MEDIA_SINK = typeof MW_BROWSER !== "undefined" && MW_BROWSER !== "firefox";
  const remoteSinks = new Map(); // track.id → HTMLAudioElement

  function holdRemoteTrack(track) {
    if (!NEEDS_MEDIA_SINK || remoteSinks.has(track.id)) return;
    try {
      const el = new Audio();
      el.muted = true;
      el.srcObject = new MediaStream([track]);
      remoteSinks.set(track.id, el);
    } catch {}
  }

  function releaseRemoteTrack(id) {
    const el = remoteSinks.get(id);
    if (!el) return;
    try {
      el.srcObject = null;
    } catch {}
    remoteSinks.delete(id);
  }

  function routeRemote(id, toMix) {
    const src = connected.get(id);
    if (!src) return;
    try {
      src.disconnect();
    } catch {}
    try {
      if (toMix) {
        src.connect(dest);
        src.connect(remoteMeter.an);
        spare.delete(id);
      } else {
        src.connect(spareMeter.an);
        spare.add(id);
      }
    } catch {}
  }

  // Põe cada track remoto do lado certo: havendo mix principal, só ele grava.
  function applyRemotePolicy() {
    const onlyMain = mainTracks.size > 0 && !mixAll;
    for (const id of connected.keys()) {
      const toMix = !onlyMain || mainTracks.has(id);
      if (toMix === spare.has(id)) routeRemote(id, toMix);
    }
  }

  // O mix principal calado enquanto os tracks de fora têm som: a regra não
  // vale nesta reunião. Volta a gravar tudo (dobrado é melhor do que mudo).
  function watchRemotePolicy() {
    if (!remotePolicy || mixAll || mainTracks.size === 0 || spare.size === 0) return;
    const mainDb = meterDb(remoteMeter);
    if (mainDb === null || mainDb > remotePolicy.silentDb) {
      mainSilentSince = null;
      spareLoudSamples = 0;
      return;
    }
    if (mainSilentSince === null) mainSilentSince = Date.now();
    if (meterDb(spareMeter) > remotePolicy.loudDb) spareLoudSamples++;
    if (remotePolicy.looksDead({ mainSilentMs: Date.now() - mainSilentSince, spareLoudSamples })) {
      mixAll = true;
      console.warn("[meet-whisper] probe: o mix principal está mudo e os outros tracks têm som; gravando todos");
      applyRemotePolicy();
    }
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
          src.connect(remoteMeter.an);
          connected.set(t.id, src);
          holdRemoteTrack(t);
          if (remotePolicy?.isMain(t.id, streamIdsByTrack.get(t) || [])) mainTracks.add(t.id);
          t.addEventListener("ended", () => {
            try {
              connected.get(t.id)?.disconnect();
            } catch {}
            connected.delete(t.id);
            spare.delete(t.id);
            mainTracks.delete(t.id);
            releaseRemoteTrack(t.id);
          });
        } catch (e) {
          console.warn("[meet-whisper] não conectou track remoto ao mix:", e);
        }
      }
    }
    if (remotePolicy) applyRemotePolicy();
  }

  function detachMic() {
    if (!mic) return;
    for (const n of mic.nodes) {
      try {
        n.disconnect();
      } catch {}
    }
    if (mic.own) {
      try {
        mic.track.stop(); // gUM nosso: parar não afeta o Meet
      } catch {}
    }
    mic = null;
  }

  // Pluga um track no ramo do mic, trocando o que estiver lá. O track do Meet
  // entra como está: desabilitado (mudo) ele já soa como silêncio, e nada aqui o
  // para — quem é dono dele é o Meet.
  function attachMic(track, own) {
    detachMic();
    const src = ctx.createMediaStreamSource(new MediaStream([track]));
    // High-pass ~85 Hz só no ramo do mic: corta rumble/HVAC/DC/plosiva — faixa
    // sem fonema que só alimenta alucinação do Whisper em trechos sem fala.
    const highpass = ctx.createBiquadFilter();
    highpass.type = "highpass";
    highpass.frequency.value = 85;
    src.connect(highpass);
    highpass.connect(dest);
    highpass.connect(micMeter.an);
    mic = { track, own, nodes: [src, highpass] };
    track.addEventListener("ended", () => {
      if (mic?.track !== track) return; // já trocado: o fim do antigo é esperado
      console.warn("[meet-whisper] o track do mic terminou; procurando o novo");
      followMic(true);
    });
  }

  // O que mantém o ramo do mic no track certo. O Meet troca o track do sender
  // quando o device muda (escolhido na reunião, ou o padrão do sistema mudou),
  // ao reconectar, ou ao soltar o mic — e uma gravação que ficasse presa no
  // track antigo gravaria silêncio pelo resto da reunião enquanto os outros
  // continuam ouvindo você.
  function followMic(endedNow = false) {
    if (!wantMic || !ctx) return;
    const cur = senderAudioTrack();
    if (cur) {
      if (mic && !mic.own && mic.track === cur) return;
      const from = mic ? (mic.own ? "mic próprio" : mic.track.label || "track anterior") : "nenhum";
      attachMic(cur, false);
      if (micSwitches++ > 0 || from !== "nenhum") {
        console.log(`[meet-whisper] probe: mic agora segue o track do Meet (${cur.label || "sem nome"}; antes: ${from})`);
        send({ type: "micSwitched", label: cur.label || null, from });
      }
      return;
    }
    // Sem track de envio vivo: o Meet soltou o mic (pros participantes é
    // silêncio). O getUserMedia próprio é a exceção — fica, com o mudo que a
    // extensão sabe.
    if (mic?.own) {
      mic.track.enabled = !micMutedHint;
      return;
    }
    if (!mic) return;
    if (endedNow || mic.track.readyState === "ended") {
      detachMic();
      send({ type: "micLost" });
      return;
    }
    // O track segue vivo, mas o Meet parou de transmiti-lo (`replaceTrack(null)`,
    // sender removido): a gravação não pode pegar o que a reunião não ouve. Sai
    // do ramo sem ser parado (é do Meet) e volta quando o sender o usar de novo.
    detachMic();
  }

  // Sem track de envio no começo (reunião sem mic, ou a gravação começou antes
  // de o Meet anexar o track), cai pro getUserMedia da própria página — a
  // permissão do Meet já cobre. O follow troca pro track do Meet assim que ele
  // aparecer.
  async function setupMic({ captureMic, meetMicLabel, meetMicMuted }) {
    wantMic = Boolean(captureMic);
    micMutedHint = Boolean(meetMicMuted);
    micSwitches = 0;
    if (!wantMic) return { micOk: false, micLabel: null };

    const sender = senderAudioTrack();
    if (sender) {
      attachMic(sender, false);
      micSwitches = 1;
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
      const track = stream.getAudioTracks()[0] || null;
      if (!track) return { micOk: false, micLabel: null };
      track.enabled = !micMutedHint;
      attachMic(track, true);
      return { micOk: true, micLabel: track.label || null };
    } catch (e) {
      console.warn("[meet-whisper] mic da página não abriu:", e);
      return { micOk: false, micLabel: null };
    }
  }

  // Uma amostra por segundo de cada medidor; a cada LEVEL_REPORT_EVERY sai um
  // relatório. `micLive` diz se há track de mic habilitado no ramo — mutado, o
  // silêncio do mic é o esperado e não é motivo de aviso.
  function sampleLevels() {
    watchRemotePolicy();
    levelBuf.push({
      ts: Date.now(),
      mic: meterDb(micMeter),
      remote: meterDb(remoteMeter),
      micLive: Boolean(mic && mic.track.readyState === "live" && mic.track.enabled && !mic.track.muted),
    });
    if (levelBuf.length >= LEVEL_REPORT_EVERY) {
      send({ type: "levels", samples: levelBuf });
      levelBuf = [];
    }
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
    // Sem nenhum clique na página (entrou na call sem clicar em nada), o
    // navegador deixa o contexto suspenso e o resume() só resolve no primeiro
    // gesto. Esperar por ele travava o start até a ponte desistir. Falha rápido,
    // com o motivo e a saída.
    await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, RESUME_TIMEOUT_MS))]);
    if (ctx.state !== "running") {
      try {
        await ctx.close();
      } catch {}
      ctx = null;
      return { ok: false, error: "o navegador só libera o áudio depois de um clique na página da reunião: clique na reunião e inicie de novo" };
    }
    dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;
    micMeter = newMeter();
    remoteMeter = newMeter();
    levelBuf = [];
    if (remotePolicy) {
      spareMeter = newMeter();
      spare = new Set();
      mainTracks = new Set();
      mixAll = false;
      mainSilentSince = null;
      spareLoudSamples = 0;
    }

    updateMix();
    mixTimer = setInterval(updateMix, MIX_POLL_MS);

    const micRes = await setupMic(msg);
    micFollowTimer = setInterval(followMic, MIC_FOLLOW_MS);
    levelTimer = setInterval(sampleLevels, LEVEL_SAMPLE_MS);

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
        `mic=${micRes.micOk ? micRes.micLabel || "ok" : "NÃO"}${mic?.own ? " (getUserMedia próprio)" : ""}, mime=${mimeUsed || "(default)"})`
    );
    // O t=0 do áudio — mesmo relógio de parede da extensão (mesma máquina).
    return { ok: true, micOk: micRes.micOk, micLabel: micRes.micLabel, audioStartedAt: Date.now() };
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
    clearInterval(micFollowTimer);
    micFollowTimer = null;
    clearInterval(levelTimer);
    levelTimer = null;
    levelBuf = [];
    for (const src of connected.values()) {
      try {
        src.disconnect();
      } catch {}
    }
    connected = new Map();
    for (const id of [...remoteSinks.keys()]) releaseRemoteTrack(id);
    wantMic = false;
    detachMic();
    micMeter = null;
    remoteMeter = null;
    spareMeter = null;
    spare = new Set();
    mainTracks = new Set();
    try {
      await ctx?.close();
    } catch {}
    ctx = null;
    dest = null;
    recorder = null;
    console.log(`[meet-whisper] probe: captura parada (${chunkIndex} chunks no total)`);
  }

  let pendingStart = null;

  window.addEventListener("message", async (e) => {
    if (e.source !== window || e.data?.__meetWhisper !== CONTROL_TAG) return;
    const { action, reqId } = e.data;
    if (action === "start") {
      let res;
      pendingStart = start(e.data);
      try {
        res = await pendingStart;
      } catch (err) {
        try {
          await stop();
        } catch {}
        res = { ok: false, error: String(err) };
      } finally {
        pendingStart = null;
      }
      send({ type: "started", reqId, ...res });
    } else if (action === "micMuted") {
      // O mudo do Meet, pro caso do getUserMedia próprio (sem track do Meet pra
      // seguir). Com o track do Meet no ramo, o mudo já vem nele.
      micMutedHint = Boolean(e.data.muted);
      if (mic?.own) mic.track.enabled = !micMutedHint;
    } else if (action === "rearmMic") {
      // O background viu sua fala nas legendas e nada no ramo do mic: pluga de
      // novo o que o Meet estiver transmitindo agora.
      if (ctx && wantMic) {
        const cur = senderAudioTrack();
        console.warn(`[meet-whisper] probe: religando o mic (${cur ? cur.label || "track do Meet" : "sem track do Meet"})`);
        if (cur) attachMic(cur, false);
        else followMic(true);
      }
    } else if (action === "stop") {
      // Um stop no meio do start (a ponte desistiu de esperar) espera ele
      // terminar: parar antes deixaria o recorder nascer depois, órfão, e todo
      // start seguinte nesta aba responderia "já gravando".
      await pendingStart?.catch(() => {});
      try {
        await stop();
      } catch (err) {
        console.warn("[meet-whisper] stop da captura falhou:", err);
      }
      send({ type: "stopped", reqId, ok: true });
    }
  });
})();
