import { appendChunk, appendSpeakers, getChunkBlobs, getFirstChunkTs, getSession, updateSession, getSpeakers } from "./lib/db.js";
import { transcribe, blobToMonoFloat32, ensureModel, onProgress } from "./lib/whisper.js";
import { transcribeViaApi } from "./lib/stt-api.js";
import { attachSpeakers } from "./lib/align.js";
import { openMic } from "./lib/mic.js";
import { serve, post, BACKGROUND, OFFSCREEN } from "./lib/bus.js";
import { markAudioStarted, markTranscribing, markTranscribed, markFailed } from "./lib/session.js";
import { API, getSettings, resolveApi } from "./lib/settings.js";

const CHUNK_MS = 5000;
const MAX_CHUNK_RETRIES = 3;
const CHUNK_RETRY_DELAY_MS = 1000;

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
let droppedChunks = 0;
let captureLossReported = false;

onProgress((p) => post(BACKGROUND, "modelProgress", { progress: p }));

async function startCapture({
  streamId,
  sessionId: sid,
  captureMic = true,
  micDeviceId = null,
  meetMicLabel = null,
  meetMicMuted = false,
}) {
  sessionId = sid;
  chunkIndex = 0;
  droppedChunks = 0;
  captureLossReported = false;

  tabStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId },
    },
    video: false,
  });

  // Sem escolha explícita do usuário, o device é o MESMO que o Meet transmite
  // (label vindo do probe) — gravar dele é gravar o que os participantes ouvem.
  // E a captura já nasce respeitando o mudo da reunião.
  micStream = captureMic ? await openMic(micDeviceId, meetMicLabel) : null;
  if (meetMicMuted) setMicMuted(true);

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
  mediaRecorder.onerror = (e) => reportCaptureLost(String(e.error || "erro no MediaRecorder"));
  watchCaptureLoss();
  mediaRecorder.start(CHUNK_MS);
  // Só agora o áudio existe. Este é o t=0 contra o qual as Falas são alinhadas —
  // o `startedAt` da Sessão (o clique) já ficou para trás faz tempo.
  await markAudioStarted(sid, Date.now());
  // Qual mic de fato abriu, pra olhar seis meses depois numa transcrição ruim.
  const micLabel = micStream?.getAudioTracks()[0]?.label || null;
  await updateSession(sid, { micLabel, micRequestedLabel: meetMicLabel }).catch(() => {});
  return { micOk: micStream !== null };
}

// O mudo da REUNIÃO, espelhado na gravação: track desabilitada produz silêncio
// (não buraco — o MediaRecorder segue recebendo frames do mix), então o relógio
// do áudio não desloca e o que você mutou não vaza pra transcrição.
function setMicMuted(muted) {
  micStream?.getAudioTracks().forEach((t) => (t.enabled = !muted));
}

function pickMime() {
  for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"]) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return "";
}

// A aba capturada pode morrer sem o background ficar sabendo (crash do renderer
// não dispara tabs.onRemoved): a track termina e o MediaRecorder segue "gravando"
// silêncio. `track.stop()` nosso NÃO dispara "ended" — só morte real chega aqui.
// Mic que some no meio não derruba a gravação: a aba continua sendo capturada.
function watchCaptureLoss() {
  for (const track of tabStream.getTracks()) {
    track.addEventListener("ended", () => reportCaptureLost("o áudio da aba parou"));
  }
  for (const track of micStream?.getTracks() || []) {
    track.addEventListener("ended", () => {
      console.warn("[meet-whisper] mic desconectado durante a gravação");
      post(BACKGROUND, "micLost");
    });
  }
}

function reportCaptureLost(reason) {
  if (captureLossReported) return;
  captureLossReported = true;
  console.error(`[meet-whisper] captura perdida: ${reason}`);
  post(BACKGROUND, "captureLost", { reason });
}

async function persistChunk(idx, blob) {
  for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
    try {
      await appendChunk(sessionId, idx, blob);
      return true;
    } catch (err) {
      console.error(`[meet-whisper] chunk ${idx} não persistiu (tentativa ${attempt}/${MAX_CHUNK_RETRIES}):`, err);
      if (attempt < MAX_CHUNK_RETRIES) await new Promise((r) => setTimeout(r, CHUNK_RETRY_DELAY_MS));
    }
  }
  return false;
}

// Retentativa FINITA: quota estourada não pode virar loop eterno — o stopCapture
// espera este drain esvaziar, e um chunk que nunca grava travaria a parada da
// gravação inteira em "Parando...". Esgotou as tentativas: descarta os CHUNK_MS
// de áudio e registra a perda na sessão.
async function drain() {
  if (writing || pending.length === 0) return;
  writing = true;
  while (pending.length > 0) {
    const blob = pending.shift();
    const idx = chunkIndex++;
    if (await persistChunk(idx, blob)) {
      await updateSession(sessionId, { lastAckAt: Date.now() }).catch(() => {});
      post(BACKGROUND, "chunkAck", { index: idx });
    } else {
      droppedChunks++;
      await updateSession(sessionId, { droppedChunks }).catch(() => {});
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

// O motor de transcrição, escolhido nas Configurações. Os dois devolvem o MESMO
// shape (`{ text, chunks: [{ timestamp, text }] }`) — é o que permite o
// `attachSpeakers` lá embaixo não saber nem se importar com quem transcreveu.
//
// Fica registrado na Sessão qual motor rodou: seis meses depois, olhando uma
// transcrição ruim, a primeira pergunta é "isso saiu de qual modelo?".
async function runEngine(sid, audio, sampleRate) {
  const settings = await getSettings();

  if (settings.engine === API) {
    const api = resolveApi(settings);
    console.log(`[meet-whisper] transcribing via API: ${api.provider} / ${api.model}`);
    await updateSession(sid, { engine: API, engineModel: api.model, engineProvider: api.provider });
    return transcribeViaApi(audio, sampleRate, settings, {
      onProgress: (p) => post(BACKGROUND, "modelProgress", { progress: p }),
    });
  }

  console.log(`[meet-whisper] transcribing locally: ${settings.local.model} (${settings.local.precision})`);
  await updateSession(sid, { engine: "local", engineModel: settings.local.model, engineProvider: null });
  await ensureModel(settings.local);
  return transcribe(audio, { language: settings.language, local: settings.local });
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

    const raw = await runEngine(sid, audio, sampleRate);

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
  setMicMuted: (msg) => {
    setMicMuted(Boolean(msg.muted));
  },
  transcribe: (msg) => {
    runTranscription(msg.id); // roda solto: a resposta não espera a transcrição
  },
  appendSpeakers: (msg) => appendSpeakers(msg.sessionId, msg.events),
  // Pré-aquecer só faz sentido no motor local — é o download do modelo que demora.
  // Numa API não há nada pra aquecer, e baixar 800 MB que ninguém vai usar seria
  // um jeito caro de não fazer nada.
  warmModel: async () => {
    const settings = await getSettings();
    if (settings.engine === API) return;
    ensureModel(settings.local).catch((e) => console.error("[meet-whisper] model warm error:", e));
  },
});
