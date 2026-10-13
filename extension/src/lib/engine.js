// O motor de transcrição, independente de ONDE roda: no Chrome ele vive no
// documento offscreen; no Firefox, direto na event page do background (que lá
// tem DOM — AudioContext, workers — coisa que service worker não tem).
//
// Quem instancia injeta `emit(type, payload)`: no offscreen isso vira post()
// pro background via bus; no Firefox o background chama os próprios handlers
// direto — mesmo vocabulário de eventos, sem atravessar seam nenhum.

import { getChunkBlobs, getFirstChunkTs, getSession, updateSession, getSpeakers } from "./db.js";
import { transcribe, blobToMonoFloat32, ensureModel, onProgress } from "./whisper.js";
import { transcribeViaApi } from "./stt-api.js";
import { attachSpeakers, buildIntervals, nameVoices, voiceIntervals } from "./align.js";
import { diarize } from "./diarizer.js";
import { markTranscribing, markTranscribed, markFailed } from "./session.js";
import { API, MEET_DIARIZATION, getSettings, resolveApi } from "./settings.js";
import { autoSaveAudio, autoSaveTranscript } from "./autosave.js";

export const CHUNK_MS = 5000;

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

// `saveFile(blob, path)` é injetado porque escrever em disco não é a mesma coisa
// nos dois navegadores: no Firefox o próprio background baixa; no Chrome o
// service worker não monta Blob URL, então quem tem DOM (o offscreen) monta e o
// download acontece do outro lado do bus. O motor só sabe que existe um jeito.
export function createEngine({ emit, saveFile = null }) {
  onProgress((p) => emit("modelProgress", { progress: p }));

  // O motor de transcrição, escolhido nas Configurações. Os dois devolvem o MESMO
  // shape (`{ text, chunks: [{ timestamp, text }] }`) — é o que permite o
  // `attachSpeakers` lá embaixo não saber nem se importar com quem transcreveu.
  //
  // Fica registrado na Sessão qual motor rodou: seis meses depois, olhando uma
  // transcrição ruim, a primeira pergunta é "isso saiu de qual modelo?".
  async function runEngine(sid, audio, sampleRate, settings) {
    if (settings.engine === API) {
      const api = resolveApi(settings);
      console.log(`[meet-whisper] transcribing via API: ${api.provider} / ${api.model}`);
      await updateSession(sid, { engine: API, engineModel: api.model, engineProvider: api.provider });
      return transcribeViaApi(audio, sampleRate, settings, {
        onProgress: (p) => emit("modelProgress", { progress: p }),
      });
    }

    console.log(`[meet-whisper] transcribing locally: ${settings.local.model} (${settings.local.precision})`);
    await updateSession(sid, { engine: "local", engineModel: settings.local.model, engineProvider: null });
    await ensureModel(settings.local);
    return transcribe(audio, { language: settings.language, local: settings.local });
  }

  // Quem falou quando. Com o modelo, as vozes vêm do áudio e as legendas só
  // emprestam os nomes; sem ele (ou se ele falhar), as legendas fazem tudo, como
  // sempre fizeram. Falha no modelo NUNCA derruba a transcrição: o texto já está
  // pronto a essa altura, e perder a reunião por causa de rótulo seria absurdo.
  async function speakerIntervals(sid, audio, settings, speakerEvents, startMs, durationSec) {
    const fromCaptions = buildIntervals(speakerEvents, startMs);
    if (settings.diarization.method === MEET_DIARIZATION) {
      await updateSession(sid, { diarization: MEET_DIARIZATION });
      return fromCaptions;
    }
    try {
      const diar = await diarize(audio, settings.diarization, {
        onProgress: (p) => emit("modelProgress", { progress: p }),
      });
      const { names, lagSec } = nameVoices(diar.segments, fromCaptions, { durationSec });
      console.log(`[meet-whisper] vozes → nomes (legenda ${lagSec}s atrasada):`, Object.fromEntries(names));
      await updateSession(sid, {
        diarization: settings.diarization.method,
        diarizationModel: `${diar.model}/${diar.file}`,
        diarizationDevice: diar.device,
        voiceCount: diar.voices,
        voiceNames: Object.fromEntries(names),
        captionLagSec: lagSec,
      });
      return voiceIntervals(diar.segments, names);
    } catch (err) {
      console.error("[meet-whisper] diarização pelo modelo falhou, usando as legendas:", err);
      await updateSession(sid, { diarization: MEET_DIARIZATION, diarizationError: String(err) });
      return fromCaptions;
    }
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

      const settings = await getSettings();
      const raw = await runEngine(sid, audio, sampleRate, settings);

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
        console.warn("[meet-whisper] ZERO speaker events. Provável causa: legendas desligadas ou seletor do Meet mudou. Sem elas, o modelo de diarização ainda separa as vozes, mas sem nome.");
      }
      await updateSession(sid, { speakerEventCount: speakerEvents.length, uniqueSpeakerCount: uniqueSpeakers.size });
      const intervals = await speakerIntervals(sid, audio, settings, speakerEvents, startMs, durationSec);
      const aligned = attachSpeakers(raw, speakerEvents, startMs, { durationSec, intervals });

      await markTranscribed(sid, aligned);
      emit("transcriptionDone", { id: sid });
      // Depois de marcar pronto, nunca antes: o arquivo em Downloads é cópia do
      // que já está salvo, e falha nele não pode desfazer nem atrasar a sessão.
      // O áudio não sai aqui — ele já foi salvo quando a gravação parou.
      await autoSaveTranscript(session, aligned, saveFile);
    } catch (err) {
      console.error("[meet-whisper] transcription failed:", err);
      await markFailed(sid, err);
      emit("transcriptionFailed", { id: sid, error: String(err) });
    }
  }

  // Pré-aquecer só faz sentido no motor local — é o download do modelo que demora.
  // Numa API não há nada pra aquecer, e baixar 800 MB que ninguém vai usar seria
  // um jeito caro de não fazer nada.
  async function warmModel() {
    const settings = await getSettings();
    if (settings.engine === API) return;
    ensureModel(settings.local).catch((e) => console.error("[meet-whisper] model warm error:", e));
  }

  // Chamado quando a gravação para, antes (e independente) de qualquer
  // transcrição: é o que garante o .webm em disco mesmo com a transcrição
  // automática desligada.
  async function saveAudio(sid) {
    const session = await getSession(sid);
    if (session) await autoSaveAudio(session, saveFile);
  }

  return { runTranscription, warmModel, saveAudio };
}
