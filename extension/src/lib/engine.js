// O motor de transcrição. Vive no documento offscreen, que tem DOM
// (AudioContext, workers), coisa que o service worker não tem.
//
// Quem instancia injeta `emit(type, payload)`: no offscreen isso vira post()
// pro background via bus.

import { getChunkBlobs, getFirstChunkTs, getSession, updateSession, getSpeakers, getTranscript } from "./db.js";
import { transcribe, blobToMonoFloat32, ensureModel, onProgress } from "./whisper.js";
import { transcribeViaApi, diarizeViaApi } from "./stt-api.js";
import { alignRecord, buildAlignmentRecord } from "./alignment-record.js";
import { diarizeInWorker } from "./diarize-client.js";
import { markTranscribing, markTranscribed, markFailed, markRetranscribeFailed } from "./session.js";
import {
  API, LOCAL, MEET_DIARIZATION, getSettings, resolveApi, resolveDiarizeApi, diarizesInTranscription, builtInSpeakers,
} from "./settings.js";
import { encodeOggOpus, oggOpusAvailable } from "./opus-ogg.js";
import { autoSaveAlignment, autoSaveAudio, autoSaveTranscript } from "./autosave.js";
import { webhookAudio, webhookTranscript } from "./webhook.js";

export const CHUNK_MS = 5000;

// O valor de `diarization` na Sessão quando as vozes vieram na resposta da
// transcrição (ao lado de "local", "api" e "meet").
export const FROM_TRANSCRIPTION = "transcription";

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

// `saveFile(blob, path)` é injetado porque o service worker não monta Blob
// URL: quem tem DOM (o offscreen) monta e o download acontece do outro lado
// do bus. O motor só sabe que existe um jeito.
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
      console.log(`[dither] transcribing via API: ${api.provider} / ${api.model}`);
      await updateSession(sid, { engine: API, engineModel: api.model, engineProvider: api.provider });
      // O modelo de transcrição já diz quem falou (Scribe v2, MAI Transcribe…):
      // a reunião vai comprimida, inteira ou em poucos pedaços grandes. Sem o
      // compressor (navegador sem WebCodecs), vai nas janelas de WAV de sempre.
      if (builtInSpeakers(settings)) {
        const compress = await oggOpusAvailable(sampleRate);
        if (!compress) console.warn("[dither] sem compressor Opus neste navegador: mandando em janelas de WAV");
        else console.log("[dither] o modelo já diz quem falou: reunião comprimida (Opus), inteira ou em pedaços grandes");
        return transcribeViaApi(audio, sampleRate, settings, {
          diarize: "builtin",
          encode: compress ? encodeOggOpus : null,
          onProgress: (p) => emit("modelProgress", { progress: p }),
        });
      }
      return transcribeViaApi(audio, sampleRate, settings, {
        // Mesmo serviço e modelo da diarização: pede quem falou na mesma chamada.
        diarize: diarizesInTranscription(settings) ? resolveDiarizeApi(settings).format : null,
        onProgress: (p) => emit("modelProgress", { progress: p }),
      });
    }

    console.log(`[dither] transcribing locally: ${settings.local.model} (${settings.local.precision})`);
    await updateSession(sid, { engine: "local", engineModel: settings.local.model, engineProvider: null });
    await ensureModel(settings.local);
    return transcribe(audio, { language: settings.language, local: settings.local });
  }

  // As vozes anônimas (`{ start, end, voice }`), de onde as Configurações mandarem:
  // o modelo local, a API de diarização, ou a própria resposta da transcrição
  // quando as duas são o mesmo serviço. Devolve também o que registrar na Sessão.
  async function findVoices(audio, sampleRate, settings, raw) {
    const d = settings.diarization;
    // A transcrição já trouxe quem falou (modelo que separa as vozes, ou o mesmo
    // serviço fazendo as duas coisas): é o que vale, sem ouvir o áudio de novo.
    if (raw.voices?.length) {
      const api = resolveApi(settings);
      return { segments: raw.voices, source: FROM_TRANSCRIPTION, info: { diarizationModel: api.model, diarizationProvider: api.provider } };
    }
    if (d.method === LOCAL) {
      // Num worker: o modelo prende a thread em que roda do começo ao fim.
      // O áudio é transferido pro worker — daqui pra frente `audio` está vazio.
      const r = await diarizeInWorker(audio, d.local, { onProgress: (p) => emit("modelProgress", { progress: p }) });
      return { segments: r.segments, info: { diarizationModel: `${r.model}/${r.file}`, diarizationDevice: r.device } };
    }
    // O progresso do envio aparece no popup como "separando vozes", não como
    // envio da transcrição — e volta ao repouso no fim, dê certo ou não.
    const progress = (p) => emit("modelProgress", { progress: p });
    let r;
    try {
      r = await diarizeViaApi(audio, sampleRate, settings, {
        onProgress: (p) => progress({ status: "diarize", what: "diarizer", progress: p.progress }),
      });
    } finally {
      progress({ status: "ready" });
    }
    return { segments: r.segments, info: { diarizationModel: r.model, diarizationProvider: r.provider } };
  }

  // As vozes de quem falou. Com o modelo ou a API, elas vêm do áudio e as legendas
  // só emprestam os nomes (`alignRecord`); sem eles (ou se falharem), as legendas
  // fazem tudo, como sempre fizeram. Falha na diarização NUNCA derruba a
  // transcrição: o texto já está pronto a essa altura, e perder a reunião por
  // causa de rótulo seria absurdo.
  //
  // Devolve `{ voiceSegments, diarization, model }`, com `voiceSegments` null
  // quando valem só as legendas.
  async function speakerVoices(sid, audio, sampleRate, settings, raw) {
    const captionsOnly = { voiceSegments: null, diarization: MEET_DIARIZATION, model: null };
    const method = settings.diarization.method;
    const inTranscription = Boolean(raw.voices?.length);
    if (builtInSpeakers(settings) && !inTranscription) {
      console.warn("[dither] a transcrição veio sem quem falou; usando a diarização das Configurações");
    }
    if (method === MEET_DIARIZATION && !inTranscription) {
      await updateSession(sid, { diarization: MEET_DIARIZATION });
      return captionsOnly;
    }
    try {
      const { segments, info, source } = await findVoices(audio, sampleRate, settings, raw);
      // Resposta sem nenhuma voz (serviço que ignorou o pedido de diarização) não
      // é "ninguém falou": é falta de informação, e as legendas ainda sabem algo.
      if (!segments.length) throw new Error("a diarização não devolveu nenhuma voz");
      await updateSession(sid, { diarization: source || method, ...info });
      return { voiceSegments: segments, diarization: source || method, model: info?.diarizationModel ?? null };
    } catch (err) {
      console.error("[dither] diarização falhou, usando as legendas:", err);
      await updateSession(sid, { diarization: MEET_DIARIZATION, diarizationError: String(err) });
      return captionsOnly;
    }
  }

  // Os nomes que as legendas deram às vozes, para a Sessão.
  async function recordVoiceNames(sid, voiceSegments, timeline) {
    if (!timeline.names) return;
    const voiceCount = new Set(voiceSegments.map((v) => v.voice)).size;
    const voiceNames = Object.fromEntries(timeline.names);
    console.log(`[dither] ${voiceCount} vozes → nomes (legenda ${timeline.lagSec}s atrasada):`, voiceNames);
    await updateSession(sid, { voiceCount, voiceNames, captionLagSec: timeline.lagSec });
  }

  // O .alignment.json é cópia de diagnóstico: falha aqui só vai pro console.
  async function saveAlignment(sid, session, record) {
    try {
      const saved = await autoSaveAlignment(session, record, saveFile);
      if (typeof saved === "string") await updateSession(sid, { alignmentFile: saved });
    } catch (err) {
      console.error("[dither] auto-save: falhou ao salvar os dados de quem falou:", err);
    }
  }

  // Uma transcrição por sessão de cada vez. Dois pedidos juntos (o automático e
  // um clique, ou a recuperação e um clique) rodariam o modelo duas vezes,
  // pagariam a API duas vezes e salvariam o .txt duas vezes ("nome (1).txt").
  const running = new Set();

  async function runTranscription(sid) {
    if (running.has(sid)) {
      console.warn(`[dither] transcrição da sessão ${sid} já está rodando; pedido ignorado`);
      return;
    }
    running.add(sid);
    try {
      await transcribeSession(sid);
    } finally {
      running.delete(sid);
    }
  }

  async function transcribeSession(sid) {
    // Já existe uma transcrição pronta? Então esta é uma REFEITA: se falhar, a
    // anterior continua valendo (ver o catch).
    const before = await getSession(sid).catch(() => null);
    const hadTranscript = Boolean(before?.finishedAt && (await getTranscript(sid).catch(() => null)));
    await markTranscribing(sid);
    try {
      const blobs = await getChunkBlobs(sid);
      if (blobs.length === 0) throw new Error("nenhum áudio gravado");
      const fullBlob = new Blob(blobs, { type: blobs[0].type || "audio/webm" });
      const totalBytes = blobs.reduce((s, b) => s + b.size, 0);
      console.log(`[dither] decoding ${blobs.length} chunks, ${(totalBytes / 1024).toFixed(1)}KB`);

      const { audio, durationSec, sampleRate } = await blobToMonoFloat32(fullBlob, 16000);

      let sumSq = 0, peak = 0;
      for (let i = 0; i < audio.length; i++) {
        const v = Math.abs(audio[i]);
        sumSq += v * v;
        if (v > peak) peak = v;
      }
      const rms = Math.sqrt(sumSq / audio.length);
      console.log(`[dither] audio decoded: ${durationSec.toFixed(1)}s, sampleRate=${sampleRate}Hz, samples=${audio.length}, RMS=${rms.toFixed(4)}, peak=${peak.toFixed(3)}`);
      if (rms < 0.005) {
        console.warn(`[dither] AUDIO QUASE SILENCIOSO (RMS<0.005). Pode ser que o microfone não foi capturado.`);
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
      console.log(`[dither] speaker events captured: ${speakerEvents.length}, unique speakers: ${[...uniqueSpeakers].join(", ") || "(none)"}`);
      if (speakerEvents.length === 0) {
        console.warn("[dither] ZERO speaker events. Provável causa: legendas desligadas ou seletor do Meet mudou. Sem elas, o modelo de diarização ainda separa as vozes, mas sem nome.");
      }
      await updateSession(sid, { speakerEventCount: speakerEvents.length, uniqueSpeakerCount: uniqueSpeakers.size });
      const voices = await speakerVoices(sid, audio, sampleRate, settings, raw);
      const record = buildAlignmentRecord({ session, raw, speakerEvents, audioStartMs: startMs, durationSec, ...voices });
      const { transcript: aligned, timeline } = alignRecord(record);
      await recordVoiceNames(sid, voices.voiceSegments, timeline);

      await markTranscribed(sid, aligned);
      emit("transcriptionDone", { id: sid });
      // Depois de marcar pronto, nunca antes: o arquivo em Downloads é cópia do
      // que já está salvo, e falha nele não pode desfazer nem atrasar a sessão.
      // O áudio não sai aqui — ele já foi salvo quando a gravação parou.
      const saved = await autoSaveTranscript(session, aligned, saveFile);
      if (saved) {
        const patch = { transcriptSavedAt: Date.now() };
        if (typeof saved === "string") patch.transcriptFile = saved;
        await updateSession(sid, patch).catch(() => {});
      }
      await saveAlignment(sid, session, record);
      const sent = await webhookTranscript(session, aligned, record);
      if (sent.sent) {
        await updateSession(sid, { webhookSentAt: Date.now(), webhookError: null }).catch(() => {});
      } else if (sent.error) {
        await updateSession(sid, { webhookError: sent.error }).catch(() => {});
      }
    } catch (err) {
      console.error("[dither] transcription failed:", err);
      if (hadTranscript) await markRetranscribeFailed(sid, err);
      else await markFailed(sid, err);
      emit("transcriptionFailed", { id: sid, error: String(err) });
    }
  }

  // Pré-aquecer só faz sentido no motor local — é o download do modelo que demora.
  // Numa API não há nada pra aquecer, e baixar 800 MB que ninguém vai usar seria
  // um jeito caro de não fazer nada.
  async function warmModel() {
    const settings = await getSettings();
    if (settings.engine === API) return;
    ensureModel(settings.local).catch((e) => console.error("[dither] model warm error:", e));
  }

  // Chamado quando a gravação para, antes (e independente) de qualquer
  // transcrição: é o que garante o .webm em disco mesmo com a transcrição
  // automática desligada.
  async function saveAudio(sid) {
    const session = await getSession(sid);
    if (!session) return;
    await autoSaveAudio(session, saveFile);
    await webhookAudio(session);
  }

  return { runTranscription, warmModel, saveAudio };
}
