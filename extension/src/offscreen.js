import { appendChunk, appendSpeakers, getChunkBlobs, getFirstChunkTs, getSession, updateSession, getSpeakers } from "./lib/db.js";
import { transcribe, blobToMonoFloat32, ensureModel, onProgress } from "./lib/whisper.js";
import { attachSpeakers } from "./lib/align.js";
import { openMic } from "./lib/mic.js";
import { serve, post, BACKGROUND, OFFSCREEN } from "./lib/bus.js";
import { markAudioStarted, markTranscribing, markTranscribed, markFailed } from "./lib/session.js";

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

onProgress((p) => post(BACKGROUND, "modelProgress", { progress: p }));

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
  // Só agora o áudio existe. Este é o t=0 contra o qual as Falas são alinhadas —
  // o `startedAt` da Sessão (o clique) já ficou para trás faz tempo.
  await markAudioStarted(sid, Date.now());
  return { micOk: micStream !== null };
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
      post(BACKGROUND, "chunkAck", { index: idx });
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

// O t=0 do áudio — contra o qual as Falas são alinhadas. Nunca o `startedAt` (o
// clique): entre um e outro se passam de ~100 ms a vários segundos, e usar o clique
// atrasa TODOS os intervalos de fala por esse delta, colando na sua linha quem
// falou antes de você.
//
// Sessões gravadas antes de `audioStartedAt` existir são estimadas pelo primeiro
// chunk, que o MediaRecorder entrega CHUNK_MS depois de o áudio começar a fluir.
async function audioClockOf(sid, session) {
  if (session?.audioStartedAt) return session.audioStartedAt;
  const firstChunkTs = await getFirstChunkTs(sid);
  if (firstChunkTs) return firstChunkTs - CHUNK_MS;
  return session?.startedAt || Date.now();
}

async function runTranscription(sid) {
  await markTranscribing(sid);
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

    const session = await getSession(sid);
    const startMs = await audioClockOf(sid, session);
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
    const aligned = attachSpeakers(raw, speakerEvents, startMs, { durationSec });

    await markTranscribed(sid, aligned);
    post(BACKGROUND, "transcriptionDone", { id: sid });
  } catch (err) {
    console.error("[meet-whisper] transcription failed:", err);
    await markFailed(sid, err);
    post(BACKGROUND, "transcriptionFailed", { id: sid, error: String(err) });
  }
}

serve(OFFSCREEN, {
  start: async (msg) => {
    const { micOk } = await startCapture(msg);
    return { ok: true, micOk };
  },
  stop: () => stopCapture(),
  transcribe: (msg) => {
    runTranscription(msg.id); // roda solto: a resposta não espera a transcrição
  },
  appendSpeakers: (msg) => appendSpeakers(msg.sessionId, msg.events),
  warmModel: () => {
    ensureModel().catch((e) => console.error("[meet-whisper] model warm error:", e));
  },
});
