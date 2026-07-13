import test from "node:test";
import assert from "node:assert/strict";
import { buildIntervals, assignSpeakers, attachSpeakers, textOverlap } from "../src/lib/align.js";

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

test("attachSpeakers entrega speakers como lista, não como rótulo", () => {
  const transcript = { chunks: [{ timestamp: [0, 10], text: "oi pessoal" }] };
  const events = [ev(0, "Ana", "start"), ev(10, "Ana", "stop"), ev(0, "Bruno", "start"), ev(9, "Bruno", "stop")];
  const { segments } = attachSpeakers(transcript, events, T0);
  assert.deepEqual(segments[0].speakers, ["Ana", "Bruno"]);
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
  assert.deepEqual(segments[0].speakers, ["Bruno", "Ana"]);
});
