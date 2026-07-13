import { appendChunk, appendSpeakers, getChunkBlobs, updateSession, getSpeakers } from "./lib/db.js";
import { transcribe, blobToMonoFloat32, ensureModel, onProgress } from "./lib/whisper.js";
import { attachSpeakers } from "./lib/align.js";

const CHUNK_MS = 5000;

let mediaRecorder = null;
let tabStream = null;
let micStream = null;
let mixedStream = null;
let audioContext = null;
let sessionId = null;
let chunkIndex = 0;
let pending = [];
let writing = false;
let mimeUsed = "";

onProgress((p) => {
  chrome.runtime.sendMessage({ target: "background", type: "modelProgress", progress: p }).catch(() => {});
});

async function startCapture({ streamId, sessionId: sid, captureMic = true, micDeviceId = null }) {
  sessionId = sid;
  chunkIndex = 0;

  tabStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId },
    },
    video: false,
  });

  micStream = captureMic ? await openMic(micDeviceId) : null;

  // sampleRate fixo: se um fone Bluetooth cair pra HFP (8-16kHz), o contexto
  // criado depois disso herdaria a taxa baixa e a gravação inteira sairia ruim.
  audioContext = new AudioContext({ sampleRate: 48000 });
  const tabSrc = audioContext.createMediaStreamSource(tabStream);
  tabSrc.connect(audioContext.destination);

  const dest = audioContext.createMediaStreamDestination();
  dest.channelCount = 2;
  tabSrc.connect(dest);
  if (micStream) {
    const micSrc = audioContext.createMediaStreamSource(micStream);
    // High-pass ~85 Hz só no ramo do mic: corta rumble/HVAC/DC/plosiva — faixa
    // sem fonema que só faz o AGC bombear ruído nas pausas (e alimenta
    // alucinação do Whisper em trechos sem fala). Não toca no tabSrc, então a
    // escuta ao vivo continua intacta.
    const micHighpass = audioContext.createBiquadFilter();
    micHighpass.type = "highpass";
    micHighpass.frequency.value = 85;
    micSrc.connect(micHighpass);
    micHighpass.connect(dest);
  }
  mixedStream = dest.stream;

  mimeUsed = pickMime();
  mediaRecorder = new MediaRecorder(mixedStream, { mimeType: mimeUsed, audioBitsPerSecond: 96_000 });
  mediaRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) {
      pending.push(e.data);
      drain();
    }
  };
  mediaRecorder.start(CHUNK_MS);
  return { micOk: micStream !== null };
}

const MIC_CONSTRAINTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

const BUILTIN_MIC_RE = /built-?in|internal|interno|embutido|macbook|imac|mac (mini|studio|pro)/i;
const BLUETOOTH_MIC_RE = /airpods|bluetooth|hands-?free|buds|headset|\bWH-|\bWF-/i;

// Fallback seguro quando o mic escolhido falha: o mic embutido. Cair no
// "default" do sistema é perigoso — se o default for um fone Bluetooth, abrir
// ele força HFP e derruba a escuta da reunião inteira pra mono.
async function findBuiltinMicId() {
  try {
    const inputs = (await navigator.mediaDevices.enumerateDevices()).filter(
      (d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications"
    );
    const builtin = inputs.find((d) => BUILTIN_MIC_RE.test(d.label));
    const nonBluetooth = inputs.find((d) => !BLUETOOTH_MIC_RE.test(d.label));
    return (builtin || nonBluetooth)?.deviceId ?? null;
  } catch {
    return null;
  }
}

// Abre o mic escolhido pelo user. Se ele sumiu (fone desconectado, device
// ocupado), NÃO cai pro "default" do sistema — que pode ser um fone Bluetooth e
// forçaria HFP. Prefere o mic embutido como fallback. Falha de mic não aborta a
// gravação — a aba ainda é capturada.
async function openMic(deviceId) {
  const builtinId = await findBuiltinMicId();
  const ids = [];
  if (deviceId) ids.push(deviceId);
  if (builtinId && builtinId !== deviceId) ids.push(builtinId);

  for (const id of ids) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...MIC_CONSTRAINTS, deviceId: { exact: id } },
        video: false,
      });
    } catch (e) {
      const which = id === deviceId ? `deviceId=${id}` : `deviceId=${id} (fallback embutido)`;
      console.warn(`[meet-whisper] mic capture failed for ${which}:`, e);
    }
  }

  // Último recurso: sem deviceId. Só chega aqui se nem o escolhido nem o
  // embutido abriram (ex.: permissão concedida sem device específico).
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS, video: false });
  } catch (e) {
    console.warn("[meet-whisper] mic capture failed (default do sistema):", e);
    return null;
  }
}

function pickMime() {
  for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"]) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return "";
}

async function drain() {
  if (writing || pending.length === 0) return;
  writing = true;
  while (pending.length > 0) {
    const blob = pending.shift();
    const idx = chunkIndex++;
    try {
      await appendChunk(sessionId, idx, blob);
      await updateSession(sessionId, { lastAckAt: Date.now() });
      chrome.runtime.sendMessage({ target: "background", type: "chunkAck", index: idx }).catch(() => {});
    } catch (err) {
      console.error("[meet-whisper] failed to persist chunk:", err);
      pending.unshift(blob);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  writing = false;
}

async function stopCapture() {
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    await new Promise((resolve) => {
      mediaRecorder.onstop = resolve;
      mediaRecorder.stop();
    });
  }
  while (pending.length > 0 || writing) {
    await new Promise((r) => setTimeout(r, 100));
  }
  tabStream?.getTracks().forEach((t) => t.stop());
  micStream?.getTracks().forEach((t) => t.stop());
  mixedStream?.getTracks().forEach((t) => t.stop());
  try { await audioContext?.close(); } catch {}
  mediaRecorder = null;
  tabStream = null;
  micStream = null;
  mixedStream = null;
  audioContext = null;
}

async function runTranscription(sid) {
  await updateSession(sid, { status: "transcribing", error: null });
  try {
    const blobs = await getChunkBlobs(sid);
    if (blobs.length === 0) throw new Error("nenhum áudio gravado");
    const fullBlob = new Blob(blobs, { type: blobs[0].type || "audio/webm" });
    const totalBytes = blobs.reduce((s, b) => s + b.size, 0);
    console.log(`[meet-whisper] decoding ${blobs.length} chunks, ${(totalBytes / 1024).toFixed(1)}KB`);

    const { audio, durationSec, sampleRate } = await blobToMonoFloat32(fullBlob, 16000);

    let sumSq = 0, peak = 0;
    for (let i = 0; i < audio.length; i++) {
      const v = Math.abs(audio[i]);
      sumSq += v * v;
      if (v > peak) peak = v;
    }
    const rms = Math.sqrt(sumSq / audio.length);
    console.log(`[meet-whisper] audio decoded: ${durationSec.toFixed(1)}s, sampleRate=${sampleRate}Hz, samples=${audio.length}, RMS=${rms.toFixed(4)}, peak=${peak.toFixed(3)}`);
    if (rms < 0.005) {
      console.warn(`[meet-whisper] AUDIO QUASE SILENCIOSO (RMS<0.005). Pode ser que o microfone não foi capturado.`);
    }

    await updateSession(sid, { audioDurationSec: durationSec, audioRMS: rms, audioPeak: peak });

    await ensureModel();
    const raw = await transcribe(audio, { language: "portuguese" });

    const session = await chrome.runtime.sendMessage({ target: "background", type: "getSession", id: sid }).catch(() => null);
    const startMs = session?.startedAt || Date.now();
    const speakerEvents = (await getSpeakers(sid)).map((e) => ({
      ts_ms: e.ts_ms,
      speaker: e.speaker,
      type: e.type,
    }));
    const uniqueSpeakers = new Set(speakerEvents.map((e) => e.speaker));
    console.log(`[meet-whisper] speaker events captured: ${speakerEvents.length}, unique speakers: ${[...uniqueSpeakers].join(", ") || "(none)"}`);
    if (speakerEvents.length === 0) {
      console.warn("[meet-whisper] ZERO speaker events. Provável causa: mic do Meet mutado durante toda a gravação (Meet não emite indicador de fala quando mutado).");
    }
    await updateSession(sid, { speakerEventCount: speakerEvents.length, uniqueSpeakerCount: uniqueSpeakers.size });
    const aligned = attachSpeakers(raw, speakerEvents, startMs);

    await updateSession(sid, {
      status: "done",
      transcript: aligned,
      finishedAt: Date.now(),
    });
    chrome.runtime.sendMessage({ target: "background", type: "transcriptionDone", id: sid }).catch(() => {});
  } catch (err) {
    console.error("[meet-whisper] transcription failed:", err);
    await updateSession(sid, { status: "failed", error: String(err) });
    chrome.runtime.sendMessage({ target: "background", type: "transcriptionFailed", id: sid, error: String(err) }).catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== "offscreen") return;
  (async () => {
    try {
      if (msg.type === "start") {
        const { micOk } = await startCapture(msg);
        sendResponse({ ok: true, micOk });
      } else if (msg.type === "stop") {
        await stopCapture();
        sendResponse({ ok: true });
      } else if (msg.type === "transcribe") {
        runTranscription(msg.id);
        sendResponse({ ok: true });
      } else if (msg.type === "appendSpeakers") {
        await appendSpeakers(msg.sessionId, msg.events);
        sendResponse({ ok: true });
      } else if (msg.type === "warmModel") {
        // Durante gravação só o preview model é usado. Large carrega depois.
        ensureModel().catch((e) => console.error("[meet-whisper] model warm error:", e));
        sendResponse({ ok: true });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
  })();
  return true;
});
