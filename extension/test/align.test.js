import test from "node:test";
import assert from "node:assert/strict";
import {
  buildIntervals, assignSpeakers, attachSpeakers, textOverlap, nameVoices, voiceIntervals, turnIntervals,
  shiftIntervals, speakerTimeline, speakingSpan,
} from "../src/lib/align.js";
import { resolveSpeakers } from "../src/lib/transcript.js";

const T0 = 1_000_000; // início da sessão, em ms
const ev = (sec, speaker, type) => ({ ts_ms: T0 + sec * 1000, speaker, type });

test("buildIntervals converte eventos em intervalos relativos ao início da sessão", () => {
  const intervals = buildIntervals([ev(2, "Ana", "start"), ev(5, "Ana", "stop")], T0);
  assert.deepEqual(intervals, [{ start: 2, end: 5, speaker: "Ana" }]);
});

test("buildIntervals deixa aberta a fala que nunca fechou", () => {
  const [it] = buildIntervals([ev(1, "Ana", "start")], T0);
  assert.equal(it.end, Infinity);
});

test("buildIntervals descarta a fala que terminou antes do áudio começar", () => {
  assert.deepEqual(buildIntervals([ev(-3, "Ana", "start"), ev(-1, "Ana", "stop")], T0), []);
});

// O áudio só começa a existir alguns segundos depois do clique (criação do
// offscreen, tabCapture, abertura do mic). Quem já estava falando nesse intervalo
// tinha o `start` descartado, o `stop` não achava par, e a fala inteira sumia.
test("buildIntervals ancora em 0 a fala já em curso quando o áudio começou", () => {
  const intervals = buildIntervals([ev(-2, "Ana", "start"), ev(6, "Ana", "stop")], T0);
  assert.deepEqual(intervals, [{ start: 0, end: 6, speaker: "Ana" }]);
});

test("assignSpeakers põe quem mais fala na frente", () => {
  const intervals = [
    { start: 0, end: 10, speaker: "Ana" },
    { start: 0, end: 4, speaker: "Bruno" },
  ];
  assert.deepEqual(assignSpeakers(0, 10, intervals), ["Ana", "Bruno"]);
});

test("assignSpeakers descarta a voz secundária que mal aparece no trecho", () => {
  const intervals = [
    { start: 0, end: 10, speaker: "Ana" },
    { start: 0, end: 1, speaker: "Bruno" }, // 10% do trecho, abaixo do mínimo de 20%
  ];
  assert.deepEqual(assignSpeakers(0, 10, intervals), ["Ana"]);
});

test("assignSpeakers devolve lista vazia quando ninguém falava no trecho", () => {
  assert.deepEqual(assignSpeakers(0, 5, [{ start: 90, end: 99, speaker: "Ana" }]), []);
});

// Listar todo mundo que se sobrepõe ao trecho ("Ana + Bruno") era pior do que
// escolher um: no benchmark contra o Gemini, 87,5% → 94,7% de palavras certas.
test("attachSpeakers entrega UM nome por trecho, como lista", () => {
  const transcript = { chunks: [{ timestamp: [0, 10], text: "oi pessoal" }] };
  const events = [ev(0, "Ana", "start"), ev(10, "Ana", "stop"), ev(0, "Bruno", "start"), ev(9, "Bruno", "stop")];
  const { segments } = attachSpeakers(transcript, events, T0);
  assert.deepEqual(segments[0].speakers, ["Ana"]);
  assert.equal(segments[0].speaker, undefined);
});

test("attachSpeakers funde trechos repetidos adjacentes", () => {
  const transcript = {
    chunks: [
      { timestamp: [0, 5], text: "vamos começar" },
      { timestamp: [5, 8], text: "Vamos começar." }, // mesma frase, pontuação diferente
      { timestamp: [8, 12], text: "primeiro item da pauta" },
    ],
  };
  const { segments } = attachSpeakers(transcript, [], T0);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].end, 8); // absorveu o intervalo do duplicado
  assert.equal(segments[1].text, "primeiro item da pauta");
});

// === Duplicatas de borda de janela ===
// Os textos abaixo saíram de uma transcrição real: a mesma fala, decodificada duas
// vezes (uma em cada janela de 30 s), com uma palavra diferente em cada.

test("textOverlap ignora prefixo a mais — o que a distância de caractere não fazia", () => {
  // Pela distância de Levenshtein isso dava 0,846: abaixo do limiar de 0,85 por
  // quatro milésimos, e a duplicata passava batida.
  const a = "E assim, para esse cenário já bem específico, funciona.";
  const b = "Para esse cenário já bem específico, funciona.";
  assert.equal(textOverlap(a, b), 1, "o trecho curto está inteiro dentro do longo");
});

test("textOverlap pega a fala redecodificada com uma palavra trocada", () => {
  const r = textOverlap("Ah, já já funciona bastante.", "Ah, já já ganhou bastante.");
  assert.ok(r >= 0.8, `esperava >= 0.8, veio ${r}`);
});

test("attachSpeakers funde a duplicata mesmo com outro trecho no meio", () => {
  // Exatamente o que apareceu na transcrição: a fala do Victor sai duas vezes, com
  // a fala do Eduardo entre as duas — e fora de ordem.
  const transcript = {
    chunks: [
      { timestamp: [403, 405], text: "Ah, já já funciona bastante." },
      { timestamp: [402, 403], text: "Para esse cenário já bem específico, funciona." },
      { timestamp: [404, 406], text: "Ah, já já ganhou bastante." },
    ],
  };
  const { segments } = attachSpeakers(transcript, [], T0, { durationSec: 410 });
  assert.equal(segments.length, 2, "as duas versões da mesma fala viram uma");
  assert.deepEqual(
    segments.map((s) => s.start),
    [402, 403],
    "e os trechos saem em ordem cronológica"
  );
  assert.equal(segments[1].text, "Ah, já já funciona bastante.");
  assert.equal(segments[1].end, 406, "o intervalo cobre as duas decodificações");
});

test("attachSpeakers não apaga uma frase repetida de verdade, longe da janela", () => {
  const transcript = {
    chunks: [
      { timestamp: [10, 12], text: "não concordo com isso" },
      { timestamp: [80, 82], text: "não concordo com isso" }, // 70s depois: falou de novo
    ],
  };
  const { segments } = attachSpeakers(transcript, [], T0, { durationSec: 90 });
  assert.equal(segments.length, 2);
});

// O Whisper emite o último trecho sem timestamp de fechamento. Sem clampar, ele
// virava um trecho de duração zero — e o fim da reunião saía sem locutor.
test("attachSpeakers clampa o trecho final sem fim na duração do áudio", () => {
  const transcript = { chunks: [{ timestamp: [50, null], text: "então é isso, valeu" }] };
  const events = [ev(48, "Ana", "start"), ev(60, "Ana", "stop")];
  const { segments } = attachSpeakers(transcript, events, T0, { durationSec: 62 });
  assert.equal(segments[0].end, 62);
  assert.deepEqual(segments[0].speakers, ["Ana"], "o fim da reunião tem dono");
});

test("attachSpeakers usa o início do próximo trecho quando não sabe a duração", () => {
  const transcript = {
    chunks: [
      { timestamp: [0, null], text: "oi" },
      { timestamp: [7, 9], text: "tudo bem" },
    ],
  };
  const { segments } = attachSpeakers(transcript, [], T0);
  assert.equal(segments[0].end, 7);
});

// O dedup estende o intervalo do trecho que sobrevive. Rodando depois da
// atribuição, o locutor continuava sendo o do trecho original, mais curto.
test("attachSpeakers atribui o locutor sobre o intervalo já fundido", () => {
  const transcript = {
    chunks: [
      { timestamp: [0, 2], text: "vamos começar" },
      { timestamp: [2, 10], text: "vamos começar!" }, // duplicado: funde, e o fim vai a 10
    ],
  };
  // Ana fala 0-2; Bruno fala 2-10. Sobre o intervalo fundido (0-10) quem domina é
  // o Bruno — atribuir sobre o trecho original (0-2) daria Ana.
  const events = [
    ev(0, "Ana", "start"), ev(2, "Ana", "stop"),
    ev(2, "Bruno", "start"), ev(10, "Bruno", "stop"),
  ];
  const { segments } = attachSpeakers(transcript, events, T0, { durationSec: 10 });
  assert.equal(segments.length, 1);
  assert.equal(segments[0].end, 10);
  assert.deepEqual(segments[0].speakers, ["Bruno"]);
});

// === Atribuição por palavra (diarização + horário por palavra) ===

const w = (start, end, text) => ({ start, end, text });

test("attachSpeakers parte o trecho onde a diarização diz que quem fala mudou", () => {
  const transcript = {
    chunks: [
      {
        timestamp: [0, 6],
        text: "pode falar Bruno. Obrigado Ana",
        words: [w(0, 1, " pode"), w(1, 2, " falar"), w(2, 3, " Bruno."), w(3.5, 4.5, " Obrigado"), w(4.5, 5.5, " Ana")],
      },
    ],
  };
  const intervals = [fala(0, 3.2, "Ana"), fala(3.3, 6, "Bruno")];
  const { segments } = attachSpeakers(transcript, [], T0, { intervals, perWord: true });
  assert.deepEqual(
    segments.map((s) => [s.speakers[0], s.text, s.start, s.end]),
    [["Ana", "pode falar Bruno.", 0, 3], ["Bruno", "Obrigado Ana", 3.5, 5.5]]
  );
});

test("palavra num silêncio da diarização fica com o turno mais perto", () => {
  const transcript = { chunks: [{ timestamp: [0, 4], text: "sim claro", words: [w(0, 1, "sim"), w(3, 4, "claro")] }] };
  // A voz da Ana só foi marcada de 0 a 1,5: "claro" (3-4) está a 2 s dela, no limite.
  const { segments } = attachSpeakers(transcript, [], T0, { intervals: [fala(0, 1.5, "Ana")], perWord: true });
  assert.deepEqual(segments.map((s) => s.speakers[0]), ["Ana"]);
  assert.equal(segments[0].text, "sim claro");
});

test("sem horário por palavra, a diarização dá um nome por trecho", () => {
  const transcript = { chunks: [{ timestamp: [0, 10], text: "trecho inteiro" }] };
  const intervals = [fala(0, 7, "Ana"), fala(7, 10, "Bruno")];
  const { segments } = attachSpeakers(transcript, [], T0, { intervals, perWord: true });
  assert.equal(segments.length, 1);
  assert.deepEqual(segments[0].speakers, ["Ana"]);
});

test("com intervalos só das legendas, não parte por palavra (o horário delas é grosseiro)", () => {
  const transcript = {
    chunks: [{ timestamp: [0, 4], text: "a b", words: [w(0, 1, "a"), w(3, 4, "b")] }],
  };
  const events = [ev(0, "Ana", "start"), ev(2, "Ana", "stop"), ev(2, "Bruno", "start"), ev(4, "Bruno", "stop")];
  const { segments } = attachSpeakers(transcript, events, T0);
  assert.equal(segments.length, 1);
});

// === Nome por turno ===

test("turnIntervals dá ao turno o nome da legenda que cobre a maior parte dele", () => {
  // O modelo juntou Ana e Carla na voz 0 (nome global: Ana). O segundo turno da
  // voz 0 é coberto pela legenda da Carla: fica Carla.
  const voices = [seg(0, 10, 0), seg(10, 20, 1), seg(20, 30, 0)];
  const captions = [fala(0, 10, "Ana"), fala(10, 20, "Bruno"), fala(20, 30, "Carla")];
  const names = new Map([[0, "Ana"], [1, "Bruno"]]);
  assert.deepEqual(
    turnIntervals(voices, captions, { names }).map((t) => t.speaker),
    ["Ana", "Bruno", "Carla"]
  );
});

test("turnIntervals mantém o nome da voz quando a legenda cobre pouco do turno", () => {
  const voices = [seg(0, 10, 0)];
  const captions = [fala(8, 10, "Bruno")];
  assert.deepEqual(turnIntervals(voices, captions, { names: new Map([[0, "Ana"]]) }).map((t) => t.speaker), ["Ana"]);
});

test("turnIntervals compensa o atraso da legenda", () => {
  const voices = [seg(0, 4, 0)];
  const captions = [fala(1.5, 5.5, "Bruno")]; // legenda 1,5 s atrasada
  assert.equal(turnIntervals(voices, captions, { names: new Map([[0, "Ana"]]), lagSec: 1.5 })[0].speaker, "Bruno");
  assert.equal(turnIntervals(voices, captions, { names: new Map([[0, "Ana"]]), lagSec: 0 })[0].speaker, "Bruno");
});

// === Vozes do modelo → nomes ===

const seg = (start, end, voice) => ({ start, end, voice });
const fala = (start, end, speaker) => ({ start, end, speaker });

test("nameVoices dá a cada voz o nome da legenda com que mais coincide", () => {
  const voices = [seg(0, 10, 0), seg(10, 20, 1), seg(20, 30, 0)];
  const captions = [fala(0, 10, "Ana"), fala(10, 20, "Bruno"), fala(20, 30, "Ana")];
  const { names } = nameVoices(voices, captions);
  assert.deepEqual(Object.fromEntries(names), { 0: "Ana", 1: "Bruno" });
});

// A legenda aparece depois da fala. Sem compensar, as trocas rápidas de turno
// caem na conta de quem falou antes.
test("nameVoices descobre o atraso das legendas", () => {
  const voices = [seg(0, 4, 0), seg(4, 6, 1), seg(6, 10, 0), seg(10, 12, 1)];
  const lag = 1.5;
  const captions = voices.map((v) => fala(v.start + lag, v.end + lag, v.voice ? "Bruno" : "Ana"));
  const { names, lagSec } = nameVoices(voices, captions);
  assert.equal(lagSec, 1.5);
  assert.deepEqual(Object.fromEntries(names), { 0: "Ana", 1: "Bruno" });
});

test("nameVoices chama de Pessoa N, por ordem de chegada, quem a legenda não cobre", () => {
  const voices = [seg(0, 5, 0), seg(5, 10, 1), seg(10, 15, 2)];
  const { names } = nameVoices(voices, [fala(5, 10, "Bruno")]);
  assert.deepEqual(Object.fromEntries(names), { 0: "Pessoa 1", 1: "Bruno", 2: "Pessoa 2" });
});

test("nameVoices sem legenda nenhuma ainda separa as vozes", () => {
  const { names } = nameVoices([seg(0, 5, 0), seg(5, 10, 1)], []);
  assert.deepEqual([...names.values()], ["Pessoa 1", "Pessoa 2"]);
});

// O modelo às vezes parte uma pessoa em duas vozes. As duas são ela.
test("nameVoices junta numa pessoa as duas vozes em que o modelo a partiu", () => {
  const voices = [seg(0, 20, 0), seg(20, 25, 1), seg(25, 35, 2)];
  const captions = [fala(0, 25, "Ana"), fala(25, 35, "Bruno")];
  const { names } = nameVoices(voices, captions);
  assert.deepEqual(Object.fromEntries(names), { 0: "Ana", 1: "Ana", 2: "Bruno" });
});

// Uma legenda de meio segundo por cima de uma voz que fala 10 minutos não é
// evidência de quem ela é.
test("nameVoices não batiza uma voz com coincidência irrisória", () => {
  const { names } = nameVoices([seg(0, 600, 0)], [fala(100, 100.5, "Ana")]);
  assert.equal(names.get(0), "Pessoa 1");
});

test("nameVoices lida com legenda aberta até o fim da gravação", () => {
  const { names } = nameVoices([seg(0, 30, 0)], [fala(0, Infinity, "Ana")], { durationSec: 30 });
  assert.equal(names.get(0), "Ana");
});

test("attachSpeakers usa os intervalos do modelo quando eles vêm", () => {
  const voices = [seg(0, 5, 0), seg(5, 10, 1)];
  const names = new Map([[0, "Ana"], [1, "Pessoa 1"]]);
  const transcript = {
    chunks: [
      { timestamp: [0, 5], text: "oi" },
      { timestamp: [5, 10], text: "tudo bem?" },
    ],
  };
  // As legendas dizem outra coisa — e são ignoradas.
  const events = [ev(0, "Bruno", "start"), ev(10, "Bruno", "stop")];
  const out = attachSpeakers(transcript, events, T0, { intervals: voiceIntervals(voices, names) });
  assert.deepEqual(out.segments.map((s) => s.speakers), [["Ana"], ["Pessoa 1"]]);
});

// === Legendas como reserva e horário espremido ===

const chunk = (start, end, text) => ({ timestamp: [start, end], text });

test("attachSpeakers usa a legenda no trecho em que o modelo não ouviu voz", () => {
  const transcript = { chunks: [chunk(10, 20, "minha pergunta é sobre reflexão")] };
  const intervals = [{ start: 0, end: 5, speaker: "Ana" }];
  const fallbackIntervals = [{ start: 9, end: 21, speaker: "Bruno" }];
  const { segments } = attachSpeakers(transcript, [], T0, { intervals, fallbackIntervals });
  assert.deepEqual(segments[0].speakers, ["Bruno"]);
});

test("attachSpeakers ignora a legenda onde o modelo já achou alguém", () => {
  const transcript = { chunks: [chunk(10, 20, "minha pergunta é sobre reflexão")] };
  const intervals = [{ start: 9, end: 21, speaker: "Ana" }];
  const fallbackIntervals = [{ start: 9, end: 21, speaker: "Bruno" }];
  const { segments } = attachSpeakers(transcript, [], T0, { intervals, fallbackIntervals });
  assert.deepEqual(segments[0].speakers, ["Ana"]);
});

test("speakingSpan mantém o horário de um trecho com ritmo de fala normal", () => {
  assert.deepEqual(speakingSpan({ start: 10, end: 14, text: "um dois três quatro cinco seis" }), { start: 10, end: 14 });
});

test("speakingSpan estende o trecho espremido sobre o silêncio seguinte, até o próximo trecho", () => {
  const text = Array.from({ length: 30 }, (_, i) => `p${i}`).join(" ");
  assert.deepEqual(speakingSpan({ start: 10, end: 10, text }, { prevEnd: 2, nextStart: 50 }), { start: 10, end: 20 });
  assert.deepEqual(speakingSpan({ start: 10, end: 10, text }, { prevEnd: 2, nextStart: 14 }), { start: 4, end: 14 });
});

test("attachSpeakers acha a voz de um trecho espremido que caiu num silêncio", () => {
  const text = Array.from({ length: 20 }, (_, i) => `p${i}`).join(" ");
  const transcript = { chunks: [chunk(5, 5, "oi"), chunk(10, 10, text), chunk(40, 42, "obrigado")] };
  const intervals = [
    { start: 4, end: 6, speaker: "Ana" },
    { start: 11, end: 16, speaker: "Bruno" },
    { start: 39, end: 43, speaker: "Ana" },
  ];
  const { segments } = attachSpeakers(transcript, [], T0, { intervals });
  assert.deepEqual(segments.map((s) => s.speakers[0]), ["Ana", "Bruno", "Ana"]);
});

test("attachSpeakers mantém o nome de um trecho espremido cujo instante já cai numa voz", () => {
  const text = Array.from({ length: 20 }, (_, i) => `p${i}`).join(" ");
  const transcript = { chunks: [chunk(10, 10, text), chunk(30, 32, "obrigado")] };
  const intervals = [
    { start: 9, end: 10.5, speaker: "Ana" },
    { start: 10.5, end: 25, speaker: "Bruno" },
  ];
  const { segments } = attachSpeakers(transcript, [], T0, { intervals });
  assert.deepEqual(segments[0].speakers, ["Ana"]);
});

test("speakerTimeline sem vozes devolve só as legendas, sem reserva", () => {
  const events = [ev(1, "Ana", "start"), ev(4, "Ana", "stop")];
  const timeline = speakerTimeline(events, T0);
  assert.deepEqual(timeline.intervals, [{ start: 1, end: 4, speaker: "Ana" }]);
  assert.equal(timeline.perWord, false);
  assert.equal(timeline.fallbackIntervals, null);
});

test("speakerTimeline com vozes devolve as legendas de reserva no relógio do áudio", () => {
  const events = [ev(2, "Ana", "start"), ev(12, "Ana", "stop")];
  const voiceSegments = [{ start: 1, end: 11, voice: 0 }];
  const timeline = speakerTimeline(events, T0, { voiceSegments, durationSec: 20 });
  assert.equal(timeline.perWord, true);
  assert.equal(timeline.names.get(0), "Ana");
  assert.deepEqual(timeline.fallbackIntervals, shiftIntervals(buildIntervals(events, T0), timeline.lagSec));
});

// O trecho sem voz no meio de um turno já herdava o nome do vizinho ao exibir
// (`resolveSpeakers`); a legenda de quem disse "uhum" não pode tomar o lugar dele.
test("attachSpeakers não usa a legenda num trecho que herdaria o nome do turno", () => {
  const transcript = {
    chunks: [chunk(0, 5, "começo da apresentação"), chunk(5.4, 6.4, "e aqui"), chunk(6.6, 12, "continua a explicação")],
  };
  const intervals = [
    { start: 0, end: 5.2, speaker: "Ana" },
    { start: 6.6, end: 12, speaker: "Ana" },
  ];
  const fallbackIntervals = [
    { start: 0, end: 12, speaker: "Ana" },
    { start: 5, end: 7, speaker: "Bruno" },
  ];
  const { segments } = attachSpeakers(transcript, [], T0, { intervals, fallbackIntervals });
  assert.deepEqual(segments[1].speakers, []);
  assert.deepEqual(resolveSpeakers(segments).map((s) => s[0]), ["Ana", "Ana", "Ana"]);
});

test("speakingSpan só reconstrói acima de 6 palavras por segundo", () => {
  const text = (count) => Array.from({ length: count }, (_, i) => `p${i}`).join(" ");
  assert.deepEqual(speakingSpan({ start: 10, end: 12, text: text(12) }), { start: 10, end: 12 });
  assert.deepEqual(speakingSpan({ start: 10, end: 12, text: text(13) }, { nextStart: 50 }), { start: 10, end: 10 + 13 / 3 });
});

test("speakingSpan não invade vizinhos sobrepostos ao trecho", () => {
  const text = Array.from({ length: 30 }, (_, i) => `p${i}`).join(" ");
  assert.deepEqual(speakingSpan({ start: 10, end: 10, text }, { prevEnd: 12, nextStart: 9 }), { start: 10, end: 10 });
});
