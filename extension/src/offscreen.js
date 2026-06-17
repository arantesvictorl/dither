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

async function startCapture({ streamId, sessionId: sid }) {
  sessionId = sid;
  chunkIndex = 0;

  tabStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId },
    },
    video: false,
  });

  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  } catch (e) {
    console.warn("[meet-whisper] mic capture failed:", e);
    micStream = null;
  }

  audioContext = new AudioContext();
  const tabSrc = audioContext.createMediaStreamSource(tabStream);
  tabSrc.connect(audioContext.destination);

  const dest = audioContext.createMediaStreamDestination();
  tabSrc.connect(dest);
  if (micStream) {
    const micSrc = audioContext.createMediaStreamSource(micStream);
    micSrc.connect(dest);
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
        await startCapture(msg);
        sendResponse({ ok: true });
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
