// O motor de transcrição remoto: um cliente do formato que a OpenAI definiu e
// que virou padrão de fato — `POST {base}/audio/transcriptions`, multipart, com
// o arquivo de áudio e o nome do modelo.
//
// Groq, Fireworks, LM Studio, whisper.cpp (`--convert`), Speaches e vLLM expõem
// essa mesma rota. É por isso que a tela de configurações pede só URL + key +
// modelo: não existe "integração com o provedor X", existe um formato.
//
// A saída daqui é DELIBERADAMENTE a mesma do `lib/whisper.js` local:
// `{ text, chunks: [{ timestamp: [start, end], text }] }`. Assim `align.js` cruza
// os trechos com as Falas sem saber quem transcreveu — a troca de motor não
// vaza pro resto do sistema.

import { resolveApi, resolveDiarizeApi, endpointOf, authHeadersFor, isoLanguage } from "./settings.js";

// Mesmo valor do `stride_length_s` do Whisper local, e não é coincidência: as
// janelas se sobrepõem, o mesmo trecho é transcrito duas vezes nas bordas, e quem
// limpa isso é o `dedupNearby` do align.js — que procura duplicata exatamente
// dentro de uma janela de 5 s. Mudar um sem o outro deixa frase repetida na
// transcrição.
export const OVERLAP_SEC = 5;

const WAV_HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2; // PCM 16-bit
const MAX_RETRIES = 3;

// === WAV ===
//
// Por que reencodar em vez de mandar o .webm gravado: o áudio já está decodificado
// em Float32 na memória (o motor local precisa disso), e um WAV é o único formato
// que dá pra FATIAR sem reencodar — cortar bytes de um webm/opus no meio produz um
// arquivo que o servidor rejeita, porque os clusters perdem o header.
// E fatiar é obrigatório: os provedores limitam o upload (25 MB na OpenAI), e uma
// reunião de uma hora não cabe.
export function encodeWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + samples.length * BYTES_PER_SAMPLE);
  const view = new DataView(buffer);
  const byteRate = sampleRate * BYTES_PER_SAMPLE;

  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples.length * BYTES_PER_SAMPLE, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // tamanho do bloco fmt
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, BYTES_PER_SAMPLE, true); // block align
  view.setUint16(34, 8 * BYTES_PER_SAMPLE, true); // bits por amostra
  ascii(36, "data");
  view.setUint32(40, samples.length * BYTES_PER_SAMPLE, true);

  let offset = WAV_HEADER_BYTES;
  for (let i = 0; i < samples.length; i++) {
    // Clampar antes de escalar: o mix da aba com o mic pode passar de 1.0, e sem o
    // clamp o int16 daria overflow e viraria estouro audível (e texto lixo).
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += BYTES_PER_SAMPLE;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

// === Janelas ===

/**
 * Como picar `durationSec` de áudio em envios que cabem no limite do provedor.
 * Devolve [{ start, end }] em segundos, com `overlapSec` de sobreposição entre
 * pedaços vizinhos — a sobreposição existe pra não cortar uma palavra no meio da
 * emenda, e é o dedup do align.js que apaga a repetição depois.
 */
export function planWindows(durationSec, { maxBytes, sampleRate, overlapSec = OVERLAP_SEC } = {}) {
  const usable = Math.max(0, maxBytes - WAV_HEADER_BYTES);
  const maxWindowSec = Math.floor(usable / (sampleRate * BYTES_PER_SAMPLE));
  if (durationSec <= 0) return [];
  if (maxWindowSec <= 0) throw new Error("O limite de envio é pequeno demais pra caber qualquer áudio.");

  // Uma janela que não avança mais que a sobreposição faria o loop andar pra trás.
  const overlap = Math.min(overlapSec, Math.max(0, maxWindowSec - 1));
  if (durationSec <= maxWindowSec) return [{ start: 0, end: durationSec }];

  const windows = [];
  let start = 0;
  while (start < durationSec) {
    const end = Math.min(durationSec, start + maxWindowSec);
    windows.push({ start, end });
    if (end >= durationSec) break;
    start = end - overlap;
  }
  return windows;
}

// === Resposta ===

/**
 * A resposta do serviço, no vocabulário da casa. `verbose_json` traz
 * `segments[]` com `start`/`end` em segundos — relativos à JANELA enviada, então
 * somamos o offset dela pra voltar ao relógio do áudio completo.
 *
 * Quando o modelo não devolve timestamps (`gpt-4o-transcribe` só sabe `json`),
 * sobra o texto inteiro num trecho só. Não é um bug a corrigir aqui: é o que o
 * modelo entregou, e a atribuição de fala fica grosseira porque a informação não
 * existe. A tela de configurações avisa isso na hora de escolher.
 */
// Silêncio que virou frase. O Whisper alucina em trechos sem fala — e a API, ao
// contrário do motor local, DIZ quando isso aconteceu: `no_speech_prob` alto com
// `avg_logprob` baixo é o critério do próprio Whisper original pra descartar um
// segmento. Aproveitamos porque a informação está ali de graça.
//
// Conservador de propósito: só corta quando os DOIS sinais apontam pro mesmo
// lado, e só quando o servidor de fato mandou os campos (whisper.cpp e vLLM
// omitem um ou outro). Na dúvida, o trecho fica — texto sobrando é constrangedor,
// texto faltando é perda.
const NO_SPEECH_MAX = 0.6;
const LOGPROB_MIN = -1;

function hallucinated(seg) {
  const noSpeech = Number(seg?.no_speech_prob);
  const logprob = Number(seg?.avg_logprob);
  if (!Number.isFinite(noSpeech) || !Number.isFinite(logprob)) return false;
  return noSpeech > NO_SPEECH_MAX && logprob < LOGPROB_MIN;
}

export function toChunks(json, windowStart = 0, windowEnd = null) {
  const segments = Array.isArray(json?.segments) ? json.segments : [];
  if (segments.length > 0) {
    return segments
      .filter((s) => typeof s?.text === "string" && s.text.trim())
      .filter((s) => !hallucinated(s))
      .map((s) => {
        const start = Number(s.start);
        const end = Number(s.end);
        return {
          timestamp: [
            (Number.isFinite(start) ? start : 0) + windowStart,
            Number.isFinite(end) ? end + windowStart : null,
          ],
          text: s.text.trim(),
        };
      });
  }
  const text = typeof json?.text === "string" ? json.text.trim() : "";
  if (!text) return [];
  return [{ timestamp: [windowStart, windowEnd], text }];
}

// === Quem falou, na resposta ===

/**
 * As falas que o serviço identificou, em `[{ start, end, label }]` no relógio do
 * áudio completo. Dois dialetos, lidos sem precisar saber qual foi pedido:
 *
 *   OpenAI `diarized_json`  — `segments[].speaker` ("A", "B", …)
 *   Together `diarize=true` — `speaker_segments[].speaker_id` ("SPEAKER_00", …)
 *
 * Os rótulos só valem DENTRO de uma resposta: o "A" de uma janela não é o "A" da
 * próxima. Quem costura as janelas é `linkWindowVoices`.
 */
export function speakerTurns(json, windowStart = 0) {
  const raw = Array.isArray(json?.speaker_segments)
    ? json.speaker_segments.map((s) => ({ ...s, label: s?.speaker_id }))
    : Array.isArray(json?.segments)
      ? json.segments.map((s) => ({ ...s, label: s?.speaker }))
      : [];
  return raw
    .filter((s) => typeof s.label === "string" && s.label && Number.isFinite(Number(s.start)) && Number.isFinite(Number(s.end)))
    .map((s) => ({ start: Number(s.start) + windowStart, end: Number(s.end) + windowStart, label: s.label }))
    .filter((s) => s.end > s.start);
}

// Abaixo disto de coincidência na sobreposição, duas vozes de janelas vizinhas
// não são consideradas a mesma pessoa.
const LINK_MIN_SEC = 0.5;

function overlapOf(a, b, from, to) {
  let t = 0;
  for (const x of a) {
    for (const y of b) {
      t += Math.max(0, Math.min(x.end, y.end, to) - Math.max(x.start, y.start, from));
    }
  }
  return t;
}

/**
 * Junta as falas de várias janelas num relógio só, com vozes estáveis.
 *
 * `perWindow`: `[{ start, end, turns }]` — cada janela com as falas que a resposta
 * dela trouxe (rótulos locais). As janelas se sobrepõem `OVERLAP_SEC`, e é ali que
 * se descobre quem é quem: o rótulo da janela nova que mais coincide, nesse trecho
 * em comum, com uma voz da janela anterior É essa voz. Rótulo sem par vira voz nova.
 *
 * Cada janela é dona da metade dela na sobreposição — sem isso, o trecho em comum
 * apareceria duas vezes.
 *
 * Devolve `[{ start, end, voice }]`, com `voice` = 0, 1, 2… por ordem de chegada —
 * o mesmo formato do modelo local.
 */
export function linkWindowVoices(perWindow) {
  const out = [];
  let nextVoice = 0;
  let prev = null; // { win, voiceOf: Map(label → voz) }

  perWindow.forEach((win, i) => {
    const labels = [...new Set(win.turns.map((t) => t.label))];
    const voiceOf = new Map();

    if (prev) {
      const from = win.start;
      const to = prev.win.end;
      const pairs = [];
      for (const label of labels) {
        const mine = win.turns.filter((t) => t.label === label);
        for (const [prevLabel, voice] of prev.voiceOf) {
          const theirs = prev.win.turns.filter((t) => t.label === prevLabel);
          const sec = overlapOf(mine, theirs, from, to);
          if (sec >= LINK_MIN_SEC) pairs.push({ label, voice, sec });
        }
      }
      pairs.sort((a, b) => b.sec - a.sec);
      const used = new Set();
      for (const p of pairs) {
        if (voiceOf.has(p.label) || used.has(p.voice)) continue;
        voiceOf.set(p.label, p.voice);
        used.add(p.voice);
      }
    }
    // Ordem de chegada: a primeira fala de cada rótulo novo decide o número.
    const firstAt = (label) => Math.min(...win.turns.filter((t) => t.label === label).map((t) => t.start));
    for (const label of labels.sort((a, b) => firstAt(a) - firstAt(b))) {
      if (!voiceOf.has(label)) voiceOf.set(label, nextVoice++);
    }

    const ownStart = i === 0 ? -Infinity : (win.start + perWindow[i - 1].end) / 2;
    const ownEnd = i === perWindow.length - 1 ? Infinity : (perWindow[i + 1].start + win.end) / 2;
    for (const t of win.turns) {
      const start = Math.max(t.start, ownStart);
      const end = Math.min(t.end, ownEnd);
      if (end > start) out.push({ start, end, voice: voiceOf.get(t.label) });
    }
    prev = { win, voiceOf };
  });

  return out.sort((a, b) => a.start - b.start || a.voice - b.voice);
}

// === Chamada ===

async function describeFailure(res) {
  let detail = "";
  try {
    const body = await res.text();
    try {
      const json = JSON.parse(body);
      detail = json?.error?.message || json?.message || json?.detail || "";
    } catch {
      detail = body.slice(0, 200);
    }
  } catch {}

  // Os quatro erros que a gente sabe explicar melhor que o servidor.
  if (res.status === 401 || res.status === 403) {
    return "A chave da API foi recusada. Confira se ela está certa e ativa.";
  }
  if (res.status === 404) {
    return "Endereço não encontrado. Confira a URL da API.";
  }
  if (res.status === 413) {
    return "O serviço recusou o tamanho do envio. Diminua o “Tamanho por envio”.";
  }
  if (res.status === 429) {
    return "O serviço recebeu pedidos demais. Tente de novo daqui a pouco.";
  }
  return `O serviço respondeu com o erro ${res.status}.${detail ? ` ${detail}` : ""}`;
}

function retriable(status) {
  return status === 429 || status >= 500;
}

async function postAudio(url, form, headers, { fetchImpl, sleep }) {
  let lastError = null;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    if (attempt > 0) await sleep(500 * 2 ** (attempt - 1));
    let res;
    try {
      // Sem `Content-Type` na mão: o fetch precisa gerar o boundary do multipart.
      // Definir "multipart/form-data" aqui é o erro clássico — o boundary não vai
      // junto e o servidor não consegue ler nem o arquivo nem o nome do modelo.
      res = await fetchImpl(url, { method: "POST", headers, body: form });
    } catch (err) {
      // O fetch só estoura assim por rede: DNS, servidor fora do ar — ou CORS.
      // O navegador não conta qual dos três foi (por design), então a mensagem
      // cita a suspeita que o usuário consegue resolver.
      lastError = new Error("Não deu para falar com o serviço. Confira a URL e a sua internet.");
      continue;
    }
    if (res.ok) return res.json();
    const message = await describeFailure(res);
    lastError = new Error(message);
    if (!retriable(res.status)) throw lastError;
  }
  throw lastError;
}

// `diarize`: o dialeto em que pedir quem falou (`openai` | `together`), ou nada.
function formFor(api, blob, filename, diarize = null) {
  const form = new FormData();
  form.append("file", blob, filename);
  form.append("model", api.model);
  // O gpt-4o-transcribe-diarize recusa `verbose_json`: mesmo sem pedir quem
  // falou, só `diarized_json` traz os timestamps de que o alinhamento precisa.
  if (diarize === "openai" || (!diarize && /diarize/i.test(api.model))) {
    form.append("response_format", "diarized_json");
    // Obrigatório no gpt-4o-transcribe-diarize acima de 30 s de áudio.
    form.append("chunking_strategy", "auto");
  } else {
    form.append("response_format", "verbose_json");
    if (diarize === "together") form.append("diarize", "true");
  }
  // A API quer o código ISO ("pt"), não o nome que o transformers.js usa
  // ("portuguese"). Mandar o nome faz a OpenAI responder 400.
  const iso = isoLanguage(api.language);
  if (iso) form.append("language", iso);
  return form;
}

// Manda o áudio em janelas e junta o que voltar: os trechos de texto e, se pedido,
// as falas por voz.
async function runWindows(api, audio, sampleRate, { diarize = null, onProgress, fetchImpl, sleep }) {
  const url = endpointOf(api.baseUrl);
  if (!url) throw new Error("A URL da API não está configurada.");
  if (!api.model) throw new Error("O modelo da API não está configurado.");

  const durationSec = audio.length / sampleRate;
  const windows = planWindows(durationSec, {
    maxBytes: api.uploadLimitMb * 1024 * 1024,
    sampleRate,
  });
  if (windows.length === 0) throw new Error("Nenhum áudio pra transcrever.");

  const headers = authHeadersFor(api);
  const chunks = [];
  const perWindow = [];

  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    onProgress({ status: "upload", part: i + 1, total: windows.length, progress: (i / windows.length) * 100 });

    const from = Math.floor(w.start * sampleRate);
    const to = Math.min(audio.length, Math.ceil(w.end * sampleRate));
    const blob = encodeWav(audio.subarray(from, to), sampleRate);
    const json = await postAudio(url, formFor(api, blob, `meet-${i + 1}.wav`, diarize), headers, { fetchImpl, sleep });

    chunks.push(...toChunks(json, w.start, w.end));
    if (diarize) perWindow.push({ ...w, turns: speakerTurns(json, w.start) });
  }

  onProgress({ status: "upload", part: windows.length, total: windows.length, progress: 100 });
  return { chunks, voices: diarize ? linkWindowVoices(perWindow) : null };
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Transcreve na API configurada. Recebe o áudio já decodificado (mono, Float32) —
 * o mesmo que o motor local recebe.
 *
 * Com `diarize` (o dialeto da diarização), a MESMA chamada também traz quem falou:
 * é o caso de transcrição e diarização no mesmo serviço e modelo. Aí a resposta
 * ganha `voices: [{ start, end, voice }]`.
 *
 * @param onProgress ({ status: "upload", part, total, progress }) — o popup mostra.
 */
export async function transcribeViaApi(
  audio,
  sampleRate,
  settings,
  { diarize = null, onProgress = () => {}, fetchImpl = fetch, sleep = defaultSleep } = {}
) {
  const { chunks, voices } = await runWindows(resolveApi(settings), audio, sampleRate, {
    diarize,
    onProgress,
    fetchImpl,
    sleep,
  });
  const out = { text: chunks.map((c) => c.text).join(" ").trim(), chunks };
  if (voices) out.voices = voices;
  return out;
}

/**
 * Só quem falou quando, na API de diarização das Configurações. O texto que o
 * serviço devolver junto é descartado: a transcrição veio de outro lugar.
 *
 * Devolve `{ segments: [{ start, end, voice }], voices, model, provider }` — o
 * mesmo formato do modelo local, pra que o resto não saiba de onde veio.
 */
export async function diarizeViaApi(
  audio,
  sampleRate,
  settings,
  { onProgress = () => {}, fetchImpl = fetch, sleep = defaultSleep } = {}
) {
  const api = resolveDiarizeApi(settings);
  const { voices } = await runWindows(api, audio, sampleRate, { diarize: api.format, onProgress, fetchImpl, sleep });
  return {
    segments: voices,
    voices: new Set(voices.map((v) => v.voice)).size,
    model: api.model,
    provider: api.provider,
  };
}

// === Teste de conexão ===

// Meio segundo de tom baixo, não silêncio: um serviço pode rejeitar áudio vazio,
// e aí o teste falharia por um motivo que não tem nada a ver com a configuração.
function probeAudio(sampleRate = 16000, seconds = 0.5) {
  const samples = new Float32Array(Math.round(sampleRate * seconds));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = 0.05 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }
  return samples;
}

/**
 * Bate na API com meio segundo de áudio. Prova de uma vez que a URL existe, que a
 * key vale, que o modelo é aceito e que o Chrome deixou a requisição sair — quatro
 * coisas que, quando falham, falham juntas e sem explicação no meio de uma reunião.
 */
//
// `target: "diarization"` testa a API de diarização, com os parâmetros de
// diarização — um serviço que transcreve mas não aceita `diarize` falha aqui, e
// é exatamente isso que se quer descobrir antes da reunião.
export async function probe(settings, { fetchImpl = fetch, target = "transcription" } = {}) {
  const diarizing = target === "diarization";
  const api = diarizing ? resolveDiarizeApi(settings) : resolveApi(settings);
  const url = endpointOf(api.baseUrl);
  if (!url) return { ok: false, error: "A URL da API não está configurada." };

  const blob = encodeWav(probeAudio(), 16000);
  const started = Date.now();
  try {
    await postAudio(url, formFor(api, blob, "probe.wav", diarizing ? api.format : null), authHeadersFor(api), {
      fetchImpl,
      // Um teste que o usuário está olhando não fica 3,5 s tentando de novo: falhou,
      // mostra o erro.
      sleep: () => Promise.resolve(),
    });
    return { ok: true, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}
