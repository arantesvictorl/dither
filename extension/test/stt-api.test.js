import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeWav, planWindows, toChunks, transcribeViaApi, diarizeViaApi, probe, speakerTurns, linkWindowVoices, OVERLAP_SEC,
} from "../src/lib/stt-api.js";
import { API } from "../src/lib/settings.js";

const SAMPLE_RATE = 16000;
const MB = 1024 * 1024;

const settings = (over = {}) => ({
  engine: API,
  language: "portuguese",
  api: { provider: "custom", baseUrl: "http://localhost:9000/v1", model: "whisper-1", apiKey: "k", uploadLimitMb: 24, ...over },
});

// Um fetch de mentira que grava o que recebeu e responde o que mandarem.
function fakeFetch(responder) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return responder(calls.length, { url, init });
  };
  return { calls, fetchImpl };
}

const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const noSleep = () => Promise.resolve();

// === WAV ===

test("encodeWav escreve um cabeçalho RIFF/WAVE válido", async () => {
  const blob = encodeWav(new Float32Array(100), SAMPLE_RATE);
  const view = new DataView(await blob.arrayBuffer());
  const ascii = (o, n) => String.fromCharCode(...Array.from({ length: n }, (_, i) => view.getUint8(o + i)));

  assert.equal(ascii(0, 4), "RIFF");
  assert.equal(ascii(8, 4), "WAVE");
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint32(24, true), SAMPLE_RATE);
  assert.equal(view.getUint16(34, true), 16); // bits por amostra
  assert.equal(view.getUint32(40, true), 200); // 100 amostras × 2 bytes
  assert.equal(blob.size, 44 + 200);
});

// O mix da aba com o microfone passa de 1.0 com facilidade. Sem clamp, o int16
// estoura e o áudio enviado vira distorção.
test("encodeWav clampa amostra fora de [-1, 1] em vez de estourar o int16", async () => {
  const blob = encodeWav(new Float32Array([2.5, -2.5]), SAMPLE_RATE);
  const view = new DataView(await blob.arrayBuffer());
  assert.equal(view.getInt16(44, true), 32767);
  assert.equal(view.getInt16(46, true), -32768);
});

// === Janelas ===

test("planWindows manda tudo de uma vez quando o áudio cabe no limite", () => {
  assert.deepEqual(planWindows(600, { maxBytes: 24 * MB, sampleRate: SAMPLE_RATE }), [{ start: 0, end: 600 }]);
});

test("planWindows pica o áudio longo com sobreposição entre os pedaços", () => {
  // 24 MB / (16000 × 2 B) ≈ 786 s por janela.
  const windows = planWindows(2000, { maxBytes: 24 * MB, sampleRate: SAMPLE_RATE });
  assert.ok(windows.length > 1);
  assert.equal(windows[0].start, 0);
  assert.equal(windows.at(-1).end, 2000); // cobre até o fim, sem sobra
  // A emenda volta OVERLAP_SEC pra trás — é isso que impede uma palavra de ser
  // cortada no meio, e o dedup do align.js apaga a repetição depois.
  assert.equal(windows[1].start, windows[0].end - OVERLAP_SEC);
});

test("planWindows não anda pra trás quando a janela é minúscula", () => {
  const windows = planWindows(30, { maxBytes: 0.1 * MB, sampleRate: SAMPLE_RATE });
  for (let i = 1; i < windows.length; i++) {
    assert.ok(windows[i].start > windows[i - 1].start, "cada janela tem que avançar");
  }
  assert.equal(windows.at(-1).end, 30);
});

test("planWindows devolve nada pra áudio vazio", () => {
  assert.deepEqual(planWindows(0, { maxBytes: 24 * MB, sampleRate: SAMPLE_RATE }), []);
});

// === Resposta ===

test("toChunks traz os segmentos pro relógio do áudio inteiro", () => {
  const json = { segments: [{ start: 1, end: 3, text: " Bom dia. " }] };
  assert.deepEqual(toChunks(json, 100, 200), [{ timestamp: [101, 103], text: "Bom dia." }]);
});

// gpt-4o-transcribe só sabe responder `json`: vem o texto, sem timestamp nenhum.
// A atribuição de fala fica grosseira porque a informação não existe — não porque
// perdemos.
test("toChunks vira um trecho só quando o modelo não devolve timestamps", () => {
  assert.deepEqual(toChunks({ text: "reunião inteira" }, 0, 60), [{ timestamp: [0, 60], text: "reunião inteira" }]);
});

test("toChunks descarta o segmento que o servidor marcou como silêncio alucinado", () => {
  const json = {
    segments: [
      { start: 0, end: 2, text: "Obrigado por assistir!", no_speech_prob: 0.95, avg_logprob: -1.8 },
      { start: 2, end: 4, text: "Vamos começar.", no_speech_prob: 0.02, avg_logprob: -0.3 },
    ],
  };
  assert.deepEqual(toChunks(json), [{ timestamp: [2, 4], text: "Vamos começar." }]);
});

// Só corta quando os DOIS sinais concordam: um deles sozinho não é motivo pra
// apagar fala de verdade.
test("toChunks mantém o segmento quando só um dos sinais acusa", () => {
  const json = { segments: [{ start: 0, end: 2, text: "Alô?", no_speech_prob: 0.95, avg_logprob: -0.2 }] };
  assert.equal(toChunks(json).length, 1);
});

test("toChunks ignora segmentos sem texto", () => {
  assert.deepEqual(toChunks({ segments: [{ start: 0, end: 1, text: "   " }] }), []);
});

// === Chamada ===

test("transcribeViaApi monta o multipart do jeito que a API espera", async () => {
  const { calls, fetchImpl } = fakeFetch(() => jsonResponse({ segments: [{ start: 0, end: 1, text: "oi" }] }));

  await transcribeViaApi(new Float32Array(SAMPLE_RATE), SAMPLE_RATE, settings(), { fetchImpl, sleep: noSleep });

  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, "http://localhost:9000/v1/audio/transcriptions");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, "Bearer k");
  // Definir Content-Type na mão mata o boundary do multipart — o servidor não
  // consegue ler nem o arquivo nem o nome do modelo.
  assert.ok(!("Content-Type" in init.headers));

  const form = init.body;
  assert.equal(form.get("model"), "whisper-1");
  assert.equal(form.get("response_format"), "verbose_json");
  assert.equal(form.get("language"), "pt"); // ISO, não "portuguese"
  // Sem nome de arquivo com extensão, o servidor responde 400 e não diz por quê.
  assert.match(form.get("file").name, /\.wav$/);
});

test("transcribeViaApi soma o offset da janela nos timestamps de cada pedaço", async () => {
  // 1 MB por envio dá janelas de ~32 s; dois minutos de áudio não cabem numa só.
  const audio = new Float32Array(SAMPLE_RATE * 120);
  const { calls, fetchImpl } = fakeFetch(() => jsonResponse({ segments: [{ start: 0, end: 2, text: "trecho" }] }));

  const res = await transcribeViaApi(audio, SAMPLE_RATE, settings({ uploadLimitMb: 1 }), { fetchImpl, sleep: noSleep });

  assert.ok(calls.length > 1, "o áudio devia ter sido picado");
  // Todo pedaço respondeu "start: 0". Se o offset não fosse somado, tudo cairia em
  // t=0 e a transcrição inteira sairia colada no começo da reunião.
  const starts = res.chunks.map((c) => c.timestamp[0]);
  assert.deepEqual([...starts].sort((a, b) => a - b), starts);
  assert.ok(starts.at(-1) > 0);
  assert.equal(res.text, res.chunks.map((c) => c.text).join(" "));
});

test("transcribeViaApi avisa o progresso do envio", async () => {
  const seen = [];
  const { fetchImpl } = fakeFetch(() => jsonResponse({ text: "ok" }));
  await transcribeViaApi(new Float32Array(SAMPLE_RATE), SAMPLE_RATE, settings(), {
    fetchImpl,
    sleep: noSleep,
    onProgress: (p) => seen.push(p),
  });
  assert.ok(seen.length >= 2);
  assert.equal(seen.at(-1).progress, 100);
  assert.equal(seen.at(-1).status, "upload");
});

test("transcribeViaApi tenta de novo quando o serviço pede pra desacelerar", async () => {
  const { calls, fetchImpl } = fakeFetch((n) =>
    n === 1 ? jsonResponse({ error: { message: "slow down" } }, 429) : jsonResponse({ text: "veio" })
  );
  const res = await transcribeViaApi(new Float32Array(SAMPLE_RATE), SAMPLE_RATE, settings(), { fetchImpl, sleep: noSleep });
  assert.equal(calls.length, 2);
  assert.equal(res.text, "veio");
});

// Key errada não melhora se tentar de novo — só queima tempo e cota.
test("transcribeViaApi desiste na hora quando a key é recusada", async () => {
  const { calls, fetchImpl } = fakeFetch(() => jsonResponse({ error: { message: "bad key" } }, 401));
  await assert.rejects(
    () => transcribeViaApi(new Float32Array(SAMPLE_RATE), SAMPLE_RATE, settings(), { fetchImpl, sleep: noSleep }),
    /chave da API foi recusada/
  );
  assert.equal(calls.length, 1);
});

test("transcribeViaApi explica o 404 apontando pra URL", async () => {
  const { fetchImpl } = fakeFetch(() => jsonResponse({}, 404));
  await assert.rejects(
    () => transcribeViaApi(new Float32Array(SAMPLE_RATE), SAMPLE_RATE, settings(), { fetchImpl, sleep: noSleep }),
    /Confira a URL/
  );
});

test("probe devolve ok quando o serviço responde", async () => {
  const { calls, fetchImpl } = fakeFetch(() => jsonResponse({ text: "" }));
  const res = await probe(settings(), { fetchImpl });
  assert.equal(res.ok, true);
  assert.equal(typeof res.ms, "number");
  // Meio segundo de áudio: 16000 × 0,5 × 2 B + 44 = 16044 bytes.
  assert.equal(calls[0].init.body.get("file").size, 16044);
});

test("probe devolve o erro em português quando a key não presta", async () => {
  const { fetchImpl } = fakeFetch(() => jsonResponse({ error: { message: "invalid api key" } }, 401));
  const res = await probe(settings(), { fetchImpl });
  assert.equal(res.ok, false);
  assert.match(res.error, /chave da API foi recusada/);
});

// === Diarização ===

test("speakerTurns lê o diarized_json da OpenAI", () => {
  const json = {
    segments: [
      { id: "1", speaker: "A", start: 0, end: 2, text: "oi", type: "transcript.text.segment" },
      { id: "2", speaker: "B", start: 2, end: 4, text: "olá", type: "transcript.text.segment" },
    ],
  };
  assert.deepEqual(speakerTurns(json, 10), [
    { start: 10, end: 12, label: "A" },
    { start: 12, end: 14, label: "B" },
  ]);
});

test("speakerTurns lê os speaker_segments da Together", () => {
  const json = {
    segments: [{ start: 0, end: 4, text: "oi olá" }],
    speaker_segments: [
      { id: 0, speaker_id: "SPEAKER_00", start: 0, end: 2, text: "oi", words: [] },
      { id: 1, speaker_id: "SPEAKER_01", start: 2, end: 4, text: "olá", words: [] },
    ],
  };
  assert.deepEqual(speakerTurns(json).map((t) => t.label), ["SPEAKER_00", "SPEAKER_01"]);
});

// Um verbose_json comum (whisper-1) não tem quem falou: não inventa nada.
test("speakerTurns devolve vazio quando o serviço não diarizou", () => {
  assert.deepEqual(speakerTurns({ segments: [{ start: 0, end: 2, text: "oi" }] }), []);
});

// O "A" de uma janela não é o "A" da próxima: o serviço numera de novo a cada
// envio. Quem decide é a coincidência no trecho sobreposto.
test("linkWindowVoices reconhece a mesma pessoa em janelas vizinhas pelo trecho em comum", () => {
  const voices = linkWindowVoices([
    { start: 0, end: 100, turns: [{ start: 0, end: 50, label: "A" }, { start: 50, end: 100, label: "B" }] },
    // Na janela 2, quem continua falando (era "B") virou "A", e a nova pessoa virou "B".
    { start: 95, end: 200, turns: [{ start: 95, end: 150, label: "A" }, { start: 150, end: 200, label: "B" }] },
  ]);
  assert.deepEqual(voices, [
    { start: 0, end: 50, voice: 0 },
    { start: 50, end: 97.5, voice: 1 },
    { start: 97.5, end: 150, voice: 1 },
    { start: 150, end: 200, voice: 2 },
  ]);
});

test("linkWindowVoices numera por ordem de chegada numa janela só", () => {
  const voices = linkWindowVoices([
    { start: 0, end: 10, turns: [{ start: 5, end: 10, label: "SPEAKER_00" }, { start: 0, end: 5, label: "SPEAKER_01" }] },
  ]);
  assert.deepEqual(voices, [
    { start: 0, end: 5, voice: 0 },
    { start: 5, end: 10, voice: 1 },
  ]);
});

test("transcribeViaApi pede diarized_json e chunking automático no dialeto da OpenAI", async () => {
  const { calls, fetchImpl } = fakeFetch(() =>
    jsonResponse({ text: "oi", segments: [{ speaker: "A", start: 0, end: 1, text: "oi" }] })
  );
  const out = await transcribeViaApi(new Float32Array(SAMPLE_RATE), SAMPLE_RATE, settings(), {
    diarize: "openai",
    fetchImpl,
    sleep: noSleep,
  });
  const form = calls[0].init.body;
  assert.equal(form.get("response_format"), "diarized_json");
  assert.equal(form.get("chunking_strategy"), "auto");
  assert.equal(out.chunks[0].text, "oi");
  assert.deepEqual(out.voices, [{ start: 0, end: 1, voice: 0 }]);
});

// Escolher gpt-4o-transcribe-diarize só pra transcrever ainda precisa de
// diarized_json: o modelo recusa verbose_json.
test("transcribeViaApi usa diarized_json com modelo de diarização mesmo sem pedir quem falou", async () => {
  const { calls, fetchImpl } = fakeFetch(() => jsonResponse({ text: "", segments: [] }));
  await transcribeViaApi(new Float32Array(SAMPLE_RATE), SAMPLE_RATE, settings({ model: "gpt-4o-transcribe-diarize" }), {
    fetchImpl,
    sleep: noSleep,
  }).catch(() => {});
  assert.equal(calls[0].init.body.get("response_format"), "diarized_json");
});

test("transcribeViaApi sem diarização não devolve vozes", async () => {
  const { fetchImpl } = fakeFetch(() => jsonResponse({ text: "oi", segments: [{ start: 0, end: 1, text: "oi" }] }));
  const out = await transcribeViaApi(new Float32Array(SAMPLE_RATE), SAMPLE_RATE, settings(), { fetchImpl, sleep: noSleep });
  assert.equal(out.voices, undefined);
});

test("diarizeViaApi usa a API de diarização, com diarize=true no dialeto da Together", async () => {
  const { calls, fetchImpl } = fakeFetch(() =>
    jsonResponse({
      text: "oi olá",
      segments: [],
      speaker_segments: [
        { speaker_id: "SPEAKER_00", start: 0, end: 0.5, text: "oi" },
        { speaker_id: "SPEAKER_01", start: 0.5, end: 1, text: "olá" },
      ],
    })
  );
  const s = {
    ...settings(),
    diarization: { method: "api", api: { provider: "together", apiKey: "tg" } },
  };
  const out = await diarizeViaApi(new Float32Array(SAMPLE_RATE), SAMPLE_RATE, s, { fetchImpl, sleep: noSleep });
  assert.match(calls[0].url, /api\.together\.ai\/v1\/audio\/transcriptions$/);
  assert.equal(calls[0].init.headers.Authorization, "Bearer tg");
  const form = calls[0].init.body;
  assert.equal(form.get("diarize"), "true");
  assert.equal(form.get("response_format"), "verbose_json");
  assert.equal(form.get("model"), "openai/whisper-large-v3");
  assert.equal(out.voices, 2);
  assert.deepEqual(out.segments.map((v) => v.voice), [0, 1]);
});

test("probe com target diarização testa a API de diarização com os parâmetros dela", async () => {
  const { calls, fetchImpl } = fakeFetch(() => jsonResponse({ text: "", segments: [] }));
  const s = { ...settings(), diarization: { method: "api", api: { provider: "openai", apiKey: "sk" } } };
  const res = await probe(s, { fetchImpl, target: "diarization" });
  assert.equal(res.ok, true);
  assert.match(calls[0].url, /api\.openai\.com/);
  assert.equal(calls[0].init.body.get("response_format"), "diarized_json");
});
