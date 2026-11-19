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
// Um envio que não responde nisso é dado como perdido e tentado de novo. Sem
// teto, um upload pendurado deixava a sessão "transcrevendo" pra sempre.
export const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
// Recusado por tamanho (413), o envio é partido ao meio e tentado de novo — mas
// não abaixo disto: janela curta demais vira um mundo de requisições e o
// problema, a essa altura, não é o tamanho.
export const MIN_SPLIT_SEC = 60;

// === Uma chamada só (transcrição que já diz quem falou) ===
//
// Serviços como o Scribe v2 e o MAI Transcribe devolvem o falante de cada palavra.
// Pra eles a janela curta é ruim (os rótulos de voz recomeçam a cada janela), então
// o áudio vai comprimido e em pedaços grandes: a reunião inteira, quando cabe.
//
// O teto é o tempo de resposta, não o tamanho: medido no OpenRouter em nov/2026, o
// Scribe v2 devolveu 45 min de reunião em 44 s e estourou (524) com 66 min numa
// chamada. Passando do teto, a reunião é dividida em pedaços iguais.
export const ONE_SHOT_MAX_SEC = 40 * 60;
// Os pedaços se sobrepõem bem mais que no caminho das janelas de WAV: é nessa
// sobreposição que as vozes de um pedaço são casadas com as do outro. O texto
// repetido não depende de dedup: cada pedaço só fica com as linhas do seu lado.
export const ONE_SHOT_OVERLAP_SEC = 30;
// O que diz "isto não cabe/não dá tempo, mande menor": tamanho (413), o limite de
// upload dito em 400, e os timeouts de gateway de um serviço que demorou demais.
const SPLIT_STATUSES = new Set([413, 504, 524]);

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

// As palavras com horário (`timestamp_granularities[]=word`), quando o serviço
// manda. Um trecho do Whisper atravessa troca de quem fala; é palavra a palavra
// que a diarização consegue dizer onde a fala de um acaba e a do outro começa
// (ver attachSpeakers, em align.js). Cada palavra vai pro trecho que contém o
// meio dela.
function wordsOf(json) {
  if (!Array.isArray(json?.words)) return [];
  return json.words
    .map((w) => ({
      start: Number(w?.start),
      end: Number(w?.end),
      text: typeof w?.word === "string" ? w.word : w?.text,
      speaker: speakerOfWord(w),
    }))
    .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end) && typeof w.text === "string" && w.text.trim());
}

// O falante de uma palavra, como rótulo. Os serviços variam o nome do campo:
// `speaker` (número, no OpenRouter), `speaker_id` (Together, ElevenLabs),
// `speaker_label`. Sem nenhum, null.
function speakerOfWord(w) {
  const v = w?.speaker ?? w?.speaker_id ?? w?.speaker_label;
  return v === undefined || v === null || v === "" ? null : String(v);
}

// === Linhas a partir das palavras ===
//
// O Scribe devolve UM segmento com a reunião inteira; o que dá pra ler vem das
// palavras. Uma linha fecha quando muda quem fala, numa pausa, ou no fim de uma
// frase que já tem tamanho de linha — e nunca passa do teto.
const LINE_PAUSE_SEC = 1.2;
const LINE_MIN_SEC = 4;
const LINE_MAX_SEC = 30;
// Segmento maior que isto, havendo palavras, é "grosso demais": refaz pelas palavras.
const COARSE_SEGMENT_SEC = 45;

export function linesFromWords(words) {
  const lines = [];
  let cur = null;
  const close = () => {
    if (cur) lines.push(cur);
    cur = null;
  };
  for (const w of words) {
    if (cur) {
      const last = cur.words[cur.words.length - 1];
      const sentenceEnd = /[.!?…]["')\]]?$/.test(last.text.trim());
      const length = last.end - cur.start;
      if (
        w.speaker !== last.speaker ||
        w.start - last.end >= LINE_PAUSE_SEC ||
        (sentenceEnd && length >= LINE_MIN_SEC) ||
        length >= LINE_MAX_SEC
      ) {
        close();
      }
    }
    if (!cur) cur = { start: w.start, words: [] };
    cur.words.push(w);
  }
  close();
  return lines.map((l) => ({
    start: l.start,
    end: l.words[l.words.length - 1].end,
    // As palavras vêm com ou sem o espaço da frente, conforme o serviço.
    text: l.words.map((w) => w.text.trim()).join(" "),
    words: l.words,
  }));
}

export function toChunks(json, windowStart = 0, windowEnd = null) {
  const segments = Array.isArray(json?.segments) ? json.segments : [];
  const words = wordsOf(json);
  const coarse =
    words.length > 0 &&
    (segments.length === 0 || segments.some((s) => Number(s?.end) - Number(s?.start) > COARSE_SEGMENT_SEC));
  if (coarse) {
    return linesFromWords(words).map((l) => ({
      timestamp: [l.start + windowStart, l.end + windowStart],
      text: l.text,
      words: l.words.map((w) => ({ start: w.start + windowStart, end: w.end + windowStart, text: w.text })),
    }));
  }
  if (segments.length > 0) {
    return segments
      .filter((s) => typeof s?.text === "string" && s.text.trim())
      .filter((s) => !hallucinated(s))
      .map((s) => {
        const start = Number(s.start);
        const end = Number(s.end);
        const chunk = {
          timestamp: [
            (Number.isFinite(start) ? start : 0) + windowStart,
            Number.isFinite(end) ? end + windowStart : null,
          ],
          text: s.text.trim(),
        };
        if (words.length && Number.isFinite(start) && Number.isFinite(end)) {
          const mine = words.filter((w) => {
            const mid = (w.start + w.end) / 2;
            return mid >= start && mid <= end;
          });
          if (mine.length) {
            chunk.words = mine.map((w) => ({ start: w.start + windowStart, end: w.end + windowStart, text: w.text }));
          }
        }
        return chunk;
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
// Palavras seguidas do mesmo falante viram um turno; uma pausa maior que isto abre outro.
const WORD_TURN_GAP_SEC = 1;

function turnsFromWords(words) {
  const turns = [];
  for (const w of words) {
    if (w.speaker === null) continue;
    const last = turns[turns.length - 1];
    if (last && last.label === w.speaker && w.start - last.end < WORD_TURN_GAP_SEC) last.end = w.end;
    else turns.push({ start: w.start, end: w.end, label: w.speaker });
  }
  return turns;
}

export function speakerTurns(json, windowStart = 0) {
  // O falante por palavra é o mais fino que existe: quando vem, é ele que vale
  // (OpenRouter com Scribe v2 / MAI Transcribe: `words[].speaker`).
  const byWord = turnsFromWords(wordsOf(json));
  const raw = byWord.length
    ? byWord
    : Array.isArray(json?.speaker_segments)
      ? json.speaker_segments.map((s) => ({ ...s, label: s?.speaker_id }))
      : Array.isArray(json?.segments)
        ? json.segments.map((s) => ({ ...s, label: s?.speaker === undefined || s?.speaker === null ? s?.speaker : String(s.speaker) }))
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

// `attempts` e `failFast(status)`: o caminho de uma chamada só não insiste num
// timeout de gateway — cada tentativa são minutos (e pode ser cobrada); ele parte
// o pedaço e manda menor.
async function postAudio(url, form, headers, { fetchImpl, sleep, timeoutMs = UPLOAD_TIMEOUT_MS, attempts = MAX_RETRIES, failFast = null }) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(500 * 2 ** (attempt - 1));
    let res;
    const abort = typeof AbortController === "function" ? new AbortController() : null;
    const timer = abort ? setTimeout(() => abort.abort(), timeoutMs) : null;
    try {
      // Sem `Content-Type` na mão: o fetch precisa gerar o boundary do multipart.
      // Definir "multipart/form-data" aqui é o erro clássico — o boundary não vai
      // junto e o servidor não consegue ler nem o arquivo nem o nome do modelo.
      res = await fetchImpl(url, { method: "POST", headers, body: form, signal: abort?.signal });
      if (res.ok) return await res.json();
    } catch (err) {
      // O fetch só estoura assim por rede: DNS, servidor fora do ar — ou CORS.
      // O navegador não conta qual dos três foi (por design), então a mensagem
      // cita a suspeita que o usuário consegue resolver.
      lastError = abort?.signal.aborted
        ? new Error("O serviço demorou demais para responder.")
        : new Error("Não deu para falar com o serviço. Confira a URL e a sua internet.");
      lastError.timedOut = Boolean(abort?.signal.aborted);
      continue;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const message = await describeFailure(res);
    lastError = new Error(message);
    lastError.status = res.status;
    if (!retriable(res.status) || failFast?.(res.status)) throw lastError;
  }
  throw lastError;
}

// === O que o modelo aceita ===
//
// O pedido cheio é: `verbose_json`, horário por palavra e por trecho e, quando é o
// caso, `diarize=true`. Nem todo modelo aceita tudo, e quem não aceita responde 400
// dizendo o quê (visto no OpenRouter, nov/2026):
//
//   "does not support diarize"                    — quase todos, fora Scribe v2 e MAI Transcribe 2
//   "Word-level segments are not enabled"          — Voxtral Transcribe 3.0
//   "does not support response_format verbose_json" — gpt-transcribe, MAI Transcribe 1.5
//
// Em vez de falhar a reunião, o pedido é refeito sem o que foi recusado, e o resto
// da transcrição já vai sem (o `caps` vale pra todos os pedaços). O que se perde é
// o que o modelo não tem: sem horário por palavra, um nome por trecho; só com
// texto, um trecho por pedaço, e aí não dá pra dizer quem falou.
const newCaps = () => ({ noDiarize: false, noWords: false, plainJson: false });

/** Lê o 400 e desliga em `caps` o que o serviço recusou. Devolve se mudou algo. */
function learnFromRejection(err, caps) {
  if (err?.status !== 400) return false;
  const msg = err.message || "";
  if (!caps.noDiarize && /diariz/i.test(msg)) {
    caps.noDiarize = true;
    return true;
  }
  if (!caps.noWords && /word[- ]level|word timestamps|timestamp_granularit/i.test(msg)) {
    caps.noWords = true;
    return true;
  }
  if (!caps.plainJson && /verbose_json|response_format/i.test(msg)) {
    caps.plainJson = true;
    return true;
  }
  return false;
}

// Manda o pedaço, renegociando o pedido enquanto o serviço disser o que não aceita.
async function postNegotiated(url, api, blob, filename, diarize, caps, headers, opts) {
  for (;;) {
    try {
      return await postAudio(url, formFor(api, blob, filename, diarize, caps), headers, opts);
    } catch (err) {
      if (!learnFromRejection(err, caps)) throw err;
      console.warn(`[meet-whisper] ${api.model} recusou parte do pedido (${err.message}); refazendo sem ela`);
    }
  }
}

// `diarize`: o dialeto em que pedir quem falou (`openai` | `together` | `builtin`), ou nada.
function formFor(api, blob, filename, diarize = null, caps = newCaps()) {
  const form = new FormData();
  form.append("file", blob, filename);
  form.append("model", api.model);
  // O gpt-4o-transcribe-diarize recusa `verbose_json`: mesmo sem pedir quem
  // falou, só `diarized_json` traz os timestamps de que o alinhamento precisa.
  // Como modelo que já diz quem falou (`builtin`), é o mesmo pedido: o falante
  // vem em `segments[].speaker`.
  if (diarize === "openai" || ((!diarize || diarize === "builtin") && /diarize/i.test(api.model))) {
    form.append("response_format", "diarized_json");
    // Obrigatório no gpt-4o-transcribe-diarize acima de 30 s de áudio.
    form.append("chunking_strategy", "auto");
  } else if (caps.plainJson) {
    form.append("response_format", "json");
  } else {
    form.append("response_format", "verbose_json");
    // Horário por palavra além do por trecho: é o que deixa partir um trecho onde
    // quem fala muda. Serviço que não conhece o campo devolve só os trechos, e a
    // atribuição volta a ser um nome por trecho.
    if (!caps.noWords) form.append("timestamp_granularities[]", "word");
    form.append("timestamp_granularities[]", "segment");
    // `builtin`: o modelo de transcrição já separa as vozes (Scribe v2, MAI
    // Transcribe…). O pedido é o mesmo `diarize=true` da Together.
    if ((diarize === "together" || diarize === "builtin") && !caps.noDiarize) form.append("diarize", "true");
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
  let maxBytes = api.uploadLimitMb * 1024 * 1024;
  let queue = planWindows(durationSec, { maxBytes, sampleRate });
  if (queue.length === 0) throw new Error("Nenhum áudio pra transcrever.");

  const headers = authHeadersFor(api);
  const caps = newCaps();
  const chunks = [];
  const perWindow = [];
  let sent = 0;

  while (queue.length > 0) {
    const w = queue.shift();
    const total = sent + 1 + queue.length;
    onProgress({ status: "upload", part: sent + 1, total, progress: (sent / total) * 100 });

    const from = Math.floor(w.start * sampleRate);
    const to = Math.min(audio.length, Math.ceil(w.end * sampleRate));
    const blob = encodeWav(audio.subarray(from, to), sampleRate);
    let json;
    try {
      json = await postNegotiated(url, api, blob, `meet-${sent + 1}.wav`, diarize, caps, headers, { fetchImpl, sleep });
    } catch (err) {
      // 413: o serviço não aceita esse tamanho. Acontece mesmo abaixo do limite
      // configurado — um roteador como o OpenRouter manda cada pedido pra um
      // provedor, e cada provedor tem o seu teto. Em vez de jogar fora a
      // transcrição inteira, parte a janela ao meio e replaneja o resto com o
      // limite novo (o que não coube agora não vai caber depois).
      const winSec = w.end - w.start;
      if (err?.status !== 413 || winSec / 2 < MIN_SPLIT_SEC) throw err;
      maxBytes = WAV_HEADER_BYTES + Math.floor(winSec / 2) * sampleRate * BYTES_PER_SAMPLE;
      console.warn(`[meet-whisper] o serviço recusou ${Math.round(blob.size / 1024 / 1024)} MB; mandando em pedaços de ${Math.floor(winSec / 2)} s`);
      queue = planWindows(durationSec - w.start, { maxBytes, sampleRate }).map((x) => ({
        start: x.start + w.start,
        end: x.end + w.start,
      }));
      continue;
    }

    sent++;
    chunks.push(...toChunks(json, w.start, w.end));
    if (diarize) perWindow.push({ ...w, turns: speakerTurns(json, w.start) });
  }

  onProgress({ status: "upload", part: sent, total: sent, progress: 100 });
  return { chunks, voices: diarize && !caps.noDiarize ? linkWindowVoices(perWindow) : null };
}

// === Uma chamada só ===

/**
 * Como dividir `durationSec` em pedaços de até `maxSec`, todos do mesmo tamanho,
 * com `overlapSec` de sobreposição. Cabe num pedaço só → um pedaço.
 */
export function planPieces(durationSec, { maxSec = ONE_SHOT_MAX_SEC, overlapSec = ONE_SHOT_OVERLAP_SEC } = {}) {
  if (durationSec <= 0) return [];
  if (durationSec <= maxSec) return [{ start: 0, end: durationSec }];
  const overlap = Math.min(overlapSec, maxSec / 4);
  const n = Math.ceil((durationSec - overlap) / (maxSec - overlap));
  const span = (durationSec + (n - 1) * overlap) / n;
  const pieces = [];
  for (let i = 0; i < n; i++) {
    const start = i * (span - overlap);
    pieces.push({ start, end: i === n - 1 ? durationSec : start + span });
  }
  return pieces;
}

// O serviço disse (ou deu a entender) que o pedaço é grande demais?
function wantsSmaller(err) {
  if (!err) return false;
  if (err.timedOut || SPLIT_STATUSES.has(err.status)) return true;
  return err.status === 400 && /exceed|too large|too long|limit/i.test(err.message || "");
}

const ONE_SHOT_TIMEOUT_MS = 5 * 60 * 1000;
const ONE_SHOT_MIN_SEC = 5 * 60;

// Manda o áudio comprimido, em pedaços grandes, pra um serviço que devolve o
// falante de cada palavra. Devolve os trechos e as vozes no relógio do áudio inteiro.
async function runOneShot(api, audio, sampleRate, { encode, onProgress, fetchImpl, sleep }) {
  const url = endpointOf(api.baseUrl);
  if (!url) throw new Error("A URL da API não está configurada.");
  if (!api.model) throw new Error("O modelo da API não está configurado.");

  const durationSec = audio.length / sampleRate;
  const maxBytes = api.uploadLimitMb * 1024 * 1024;
  let maxSec = ONE_SHOT_MAX_SEC;
  let queue = planPieces(durationSec, { maxSec });
  if (queue.length === 0) throw new Error("Nenhum áudio pra transcrever.");

  const headers = authHeadersFor(api);
  const caps = newCaps();
  const done = []; // { start, end, chunks, turns }

  while (queue.length > 0) {
    const w = queue.shift();
    const total = done.length + 1 + queue.length;
    onProgress({ status: "upload", part: done.length + 1, total, progress: (done.length / total) * 100 });

    const from = Math.floor(w.start * sampleRate);
    const to = Math.min(audio.length, Math.ceil(w.end * sampleRate));
    let json = null;
    let failure = null;
    try {
      const blob = await encode(audio.subarray(from, to), sampleRate);
      if (blob.size > maxBytes) {
        failure = Object.assign(new Error("O pedaço passou do tamanho por envio."), { status: 413 });
      } else {
        const name = `meet-${done.length + 1}.${/ogg/.test(blob.type) ? "ogg" : "wav"}`;
        json = await postNegotiated(url, api, blob, name, "builtin", caps, headers, {
          fetchImpl,
          sleep,
          timeoutMs: ONE_SHOT_TIMEOUT_MS,
          attempts: 2,
          failFast: (status) => SPLIT_STATUSES.has(status),
        });
      }
    } catch (err) {
      failure = err;
    }

    if (failure) {
      const pieceSec = w.end - w.start;
      if (!wantsSmaller(failure) || pieceSec / 2 < ONE_SHOT_MIN_SEC) throw failure;
      // Não coube ou não deu tempo: o resto da reunião vai em pedaços com a metade
      // do tamanho (o que não passou agora não vai passar depois).
      maxSec = Math.ceil(pieceSec / 2) + ONE_SHOT_OVERLAP_SEC;
      console.warn(`[meet-whisper] o serviço não aguentou ${Math.round(pieceSec / 60)} min numa chamada; mandando em pedaços de até ${Math.round(maxSec / 60)} min`);
      queue = planPieces(durationSec - w.start, { maxSec }).map((x) => ({ start: x.start + w.start, end: x.end + w.start }));
      continue;
    }

    done.push({ ...w, chunks: toChunks(json, w.start, w.end), turns: speakerTurns(json, w.start) });
  }

  // Cada pedaço fica com o que COMEÇA no lado dele do meio da sobreposição:
  // nada repetido, nada perdido, sem depender de dedup. O corte é por palavra
  // quando há horário por palavra: as duas respostas podem agrupar a mesma fala
  // em linhas diferentes, e cortar por linha inteira perderia a palavra que, num
  // pedaço, está numa linha que começa antes do meio e, no outro, numa que começa
  // depois.
  const chunks = [];
  done.forEach((w, i) => {
    const ownStart = i === 0 ? -Infinity : (done[i - 1].end + w.start) / 2;
    const ownEnd = i === done.length - 1 ? Infinity : (w.end + done[i + 1].start) / 2;
    for (const c of w.chunks) {
      const kept = clipChunk(c, ownStart, ownEnd);
      if (kept) chunks.push(kept);
    }
  });

  onProgress({ status: "upload", part: done.length, total: done.length, progress: 100 });
  // O modelo disse que não separa as vozes: o texto vale, e quem falou vem do
  // que estiver configurado em "Quem falou".
  if (caps.noDiarize) return { chunks, voices: null };
  const voices = linkWindowVoices(done.map((w) => ({ start: w.start, end: w.end, turns: w.turns })));
  return { chunks, voices: voices.length ? voices : null };
}

// A parte de um trecho que começa em [from, to). Com palavras, fica com as que
// começam ali (o trecho inteiro, se forem todas); sem elas, vale o início do trecho.
function clipChunk(c, from, to) {
  const inside = (t) => t >= from && t < to;
  if (!Array.isArray(c.words) || c.words.length === 0) return inside(c.timestamp[0]) ? c : null;
  const words = c.words.filter((w) => inside(w.start));
  if (words.length === c.words.length) return c;
  if (words.length === 0) return null;
  return {
    ...c,
    timestamp: [words[0].start, words[words.length - 1].end],
    text: words.map((w) => w.text.trim()).join(" "),
    words,
  };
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
 * `diarize: "builtin"` é o modelo de transcrição que já separa as vozes (Scribe v2,
 * MAI Transcribe): com `encode` (o compressor Ogg Opus), o áudio vai inteiro ou em
 * poucos pedaços grandes; sem ele, vai nas janelas de WAV de sempre, pedindo as
 * vozes em cada uma.
 *
 * @param onProgress ({ status: "upload", part, total, progress }) — o popup mostra.
 * @param encode (samples, sampleRate) → Promise<Blob>: como comprimir um pedaço.
 */
export async function transcribeViaApi(
  audio,
  sampleRate,
  settings,
  { diarize = null, encode = null, onProgress = () => {}, fetchImpl = fetch, sleep = defaultSleep } = {}
) {
  const api = resolveApi(settings);
  const { chunks, voices } =
    diarize === "builtin" && encode
      ? await runOneShot(api, audio, sampleRate, { encode, onProgress, fetchImpl, sleep })
      : await runWindows(api, audio, sampleRate, { diarize, onProgress, fetchImpl, sleep });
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
    // Renegociando como na transcrição de verdade: um modelo que só devolve texto
    // simples, ou não dá horário por palavra, funciona — e o teste tem que dizer isso.
    await postNegotiated(url, api, blob, "probe.wav", diarizing ? api.format : null, newCaps(), authHeadersFor(api), {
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
