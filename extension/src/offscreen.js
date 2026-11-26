// O documento offscreen (só Chrome): o único contexto MV3 com DOM onde dá pra
// segurar o getUserMedia do tabCapture e rodar áudio. A persistência dos chunks
// (lib/chunk-sink.js) e a transcrição (lib/engine.js) são compartilhadas com o
// Firefox — aqui mora só a captura.

import { appendSpeakers, updateSession } from "./lib/db.js";
import { openMic, permissionState } from "./lib/mic.js";
import { serve, call, post, BACKGROUND, OFFSCREEN } from "./lib/bus.js";
import { markAudioStarted } from "./lib/session.js";
import { createChunkSink } from "./lib/chunk-sink.js";
import { createEngine, CHUNK_MS } from "./lib/engine.js";
import { recoverSessions } from "./lib/recover-sessions.js";

const emit = (type, payload = {}) => post(BACKGROUND, type, payload);
const sink = createChunkSink({ emit });

// O download do salvamento automático: o Blob URL nasce aqui (service worker não
// tem URL.createObjectURL) e quem chama `downloads.download` é o background. O
// revoke espera a resposta — soltar o URL antes derrubaria o download no meio.
async function saveFile(blob, path, { replace = false } = {}) {
  const url = URL.createObjectURL(blob);
  try {
    const res = await call(BACKGROUND, "saveFile", { url, filename: path, replace });
    if (!res?.ok) throw new Error(res?.error || "o background não conseguiu baixar");
    return res.path ?? null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const engine = createEngine({ emit, saveFile });

let mediaRecorder = null;
let tabStream = null;
let micStream = null;
let mixedStream = null;
let audioContext = null;
let mimeUsed = "";
let captureLossReported = false;

async function startCapture({
  streamId,
  sessionId: sid,
  captureMic = true,
  micDeviceId = null,
  meetMicLabel = null,
  meetMicMuted = false,
}) {
  sink.begin(sid);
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
    if (e.data && e.data.size > 0) sink.push(e.data);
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

async function stopCapture() {
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    await new Promise((resolve) => {
      mediaRecorder.onstop = resolve;
      mediaRecorder.stop();
    });
  }
  await sink.drainAll();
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
    engine.runTranscription(msg.id); // roda solto: a resposta não espera a transcrição
  },
  saveAudio: (msg) => engine.saveAudio(msg.id),
  recover: (msg) => {
    // Roda solto, como o transcribe: a resposta não espera as transcrições.
    recoverSessions({ engine, activeId: msg.activeId ?? null, autoTranscribe: msg.autoTranscribe !== false });
  },
  appendSpeakers: (msg) => appendSpeakers(msg.sessionId, msg.events),
  warmModel: () => engine.warmModel(),
  micPermission: async () => ({ ok: true, state: await permissionState() }),
});
