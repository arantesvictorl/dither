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

import { resolveApi, endpointOf, authHeadersFor, isoLanguage } from "./settings.js";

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
    return "A API key foi recusada. Confira se ela está correta e ativa.";
  }
  if (res.status === 404) {
    return "Endereço não encontrado. Confira a URL do serviço.";
  }
  if (res.status === 413) {
    return "O envio foi grande demais. Reduza o limite por envio.";
  }
  if (res.status === 429) {
    return "O serviço está limitando as requisições. Tente novamente em instantes.";
  }
  return `O serviço respondeu com erro ${res.status}.${detail ? ` ${detail}` : ""}`;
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
      lastError = new Error("Não foi possível conectar ao serviço. Verifique a URL e sua conexão.");
      continue;
    }
    if (res.ok) return res.json();
    const message = await describeFailure(res);
    lastError = new Error(message);
    if (!retriable(res.status)) throw lastError;
  }
  throw lastError;
}

function formFor(api, blob, filename) {
  const form = new FormData();
  form.append("file", blob, filename);
  form.append("model", api.model);
  form.append("response_format", "verbose_json");
  // A API quer o código ISO ("pt"), não o nome que o transformers.js usa
  // ("portuguese"). Mandar o nome faz a OpenAI responder 400.
  const iso = isoLanguage(api.language);
  if (iso) form.append("language", iso);
  return form;
}

/**
 * Transcreve na API configurada. Recebe o áudio já decodificado (mono, Float32) —
 * o mesmo que o motor local recebe.
 *
 * @param onProgress ({ status: "upload", part, total, progress }) — o popup mostra.
 */
export async function transcribeViaApi(
  audio,
  sampleRate,
  settings,
  { onProgress = () => {}, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}
) {
  const api = resolveApi(settings);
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

  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    onProgress({ status: "upload", part: i + 1, total: windows.length, progress: (i / windows.length) * 100 });

    const from = Math.floor(w.start * sampleRate);
    const to = Math.min(audio.length, Math.ceil(w.end * sampleRate));
    const blob = encodeWav(audio.subarray(from, to), sampleRate);
    const json = await postAudio(url, formFor(api, blob, `meet-${i + 1}.wav`), headers, { fetchImpl, sleep });

    chunks.push(...toChunks(json, w.start, w.end));
  }

  onProgress({ status: "upload", part: windows.length, total: windows.length, progress: 100 });

  return {
    text: chunks.map((c) => c.text).join(" ").trim(),
    chunks,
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
export async function probe(settings, { fetchImpl = fetch } = {}) {
  const api = resolveApi(settings);
  const url = endpointOf(api.baseUrl);
  if (!url) return { ok: false, error: "A URL da API não está configurada." };

  const blob = encodeWav(probeAudio(), 16000);
  const started = Date.now();
  try {
    await postAudio(url, formFor(api, blob, "probe.wav"), authHeadersFor(api), {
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
