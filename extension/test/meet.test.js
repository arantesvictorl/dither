import test from "node:test";
import assert from "node:assert/strict";
import { isMeetingUrl, meetingCode, isInActiveCall, isOnEndScreen, meetingName, extractName, selfName, resolveCaptionSpeaker } from "../src/lib/meet.js";

// As funções do adapter recebem o documento, então um fixture mínimo basta —
// nada de browser. Quando o Meet mudar o DOM, é aqui que se reproduz a quebra.
const fakeDoc = ({ title = "", innerText = "", inCall = false, selfName = null, tiles = [] } = {}) => ({
  title,
  body: { innerText },
  querySelector: (sel) => {
    if (sel.includes("jsname") && inCall) return {};
    if (sel.startsWith("header img") && selfName) return { getAttribute: (k) => (k === "alt" ? selfName : null) };
    return null;
  },
  querySelectorAll: () => tiles,
});

const fakeTile = ({ ariaLabel = null, id = null, text = "", selfName = null } = {}) => ({
  getAttribute: (k) => ({ "aria-label": ariaLabel, "data-participant-id": id })[k] ?? null,
  textContent: text,
  querySelector: (sel) =>
    sel === "[data-self-name]" && selfName ? { getAttribute: () => selfName } : null,
});

test("isMeetingUrl reconhece o código de reunião e recusa o resto do Meet", () => {
  assert.equal(isMeetingUrl("https://meet.google.com/acf-fqam-dps"), true);
  assert.equal(isMeetingUrl("https://meet.google.com/acf-fqam-dps?hs=1"), true);
  assert.equal(isMeetingUrl("https://meet.google.com/landing"), false);
  assert.equal(isMeetingUrl(undefined), false);
});

test("isMeetingUrl aceita o formato /meet/<código> que o Meet usa desde out/2026", () => {
  assert.equal(isMeetingUrl("https://meet.google.com/meet/phg-nrwi-zvv"), true);
  assert.equal(isMeetingUrl("https://meet.google.com/meet/phg-nrwi-zvv?authuser=0&hs=122&"), true);
  assert.equal(isMeetingUrl("https://meet.google.com/meet/"), false);
  assert.equal(isMeetingUrl("https://meet.google.com/home?authuser=1"), false);
  assert.equal(isMeetingUrl("https://meet.google.com/acf-fqam-dpsx"), false);
});

test("meetingCode é o mesmo nas duas URLs da mesma reunião", () => {
  assert.equal(meetingCode("https://meet.google.com/phg-nrwi-zvv?authuser=0&hs=122&ijlm="), "phg-nrwi-zvv");
  assert.equal(meetingCode("https://meet.google.com/meet/PHG-nrwi-zvv?authuser=0"), "phg-nrwi-zvv");
  assert.equal(meetingCode("https://meet.google.com/landing"), null);
  assert.equal(meetingCode(undefined), null);
});

test("isInActiveCall depende do botão de sair, que só existe dentro da call", () => {
  assert.equal(isInActiveCall(fakeDoc({ inCall: true })), true);
  assert.equal(isInActiveCall(fakeDoc({ inCall: false })), false);
});

test("isOnEndScreen reconhece a tela de fim nos dois idiomas", () => {
  assert.equal(isOnEndScreen(fakeDoc({ innerText: "Você saiu da reunião" })), true);
  assert.equal(isOnEndScreen(fakeDoc({ innerText: "The meeting has ended" })), true);
  assert.equal(isOnEndScreen(fakeDoc({ innerText: "Pessoas (4)" })), false);
});

test("meetingName tira o prefixo do título e ignora o código de reunião", () => {
  assert.equal(meetingName(fakeDoc({ title: "Meet - Alinhamento ENAP" })), "Alinhamento ENAP");
  assert.equal(meetingName(fakeDoc({ title: "Meet — Retrospectiva" })), "Retrospectiva");
  assert.equal(meetingName(fakeDoc({ title: "Meet - acf-fqam-dps" })), null, "código não é nome");
  assert.equal(meetingName(fakeDoc({ title: "Meet" })), null);
});

test("extractName usa o aria-label do tile quando ele é um nome", () => {
  const doc = fakeDoc();
  assert.equal(extractName(fakeTile({ ariaLabel: "Ana Paula" }), doc), "Ana Paula");
});

test("extractName recusa aria-label de botão e cai pro texto do tile", () => {
  const doc = fakeDoc();
  const tile = fakeTile({ ariaLabel: "Fixar", text: "Mais opções para Anamore_vert" });
  assert.equal(extractName(tile, doc), "Ana");
});

// Bug pré-existente, agora observável: o lookahead da heurística #3 para em
// qualquer palavra capitalizada, e um sobrenome parece o começo do bloco de
// texto repetido que ele queria evitar. Consertar exige um fixture do DOM real
// do Meet — mexer no regex às cegas quebra os casos que hoje funcionam.
test("extractName corta o sobrenome capitalizado", () => {
  const tile = fakeTile({ ariaLabel: "Fixar", text: "Mais opções para Ana Paulamore_vert" });
  assert.equal(extractName(tile, fakeDoc()), "Ana");
});

test("extractName devia preservar o nome completo", { todo: "precisa de fixture do DOM do Meet" }, () => {
  const tile = fakeTile({ ariaLabel: "Fixar", text: "Mais opções para Ana Paulamore_vert" });
  assert.equal(extractName(tile, fakeDoc()), "Ana Paula");
});

test("extractName pega o nome duplicado que o overlay do Meet renderiza", () => {
  assert.equal(extractName(fakeTile({ text: "Ana SilvaAna Silvadevices" }), fakeDoc()), "Ana Silva");
});

test("extractName usa data-self-name antes de desistir", () => {
  assert.equal(extractName(fakeTile({ selfName: "Victor Arantes" }), fakeDoc()), "Victor Arantes");
});

test("extractName cai no avatar do header como último recurso", () => {
  const doc = fakeDoc({ selfName: "Victor Arantes" });
  assert.equal(extractName(fakeTile({ text: "" }), doc), "Victor Arantes");
});

test("selfName acha o nome do usuário no header e devolve null sem pista", () => {
  assert.equal(selfName(fakeDoc({ selfName: "Victor Arantes" })), "Victor Arantes");
  assert.equal(selfName(fakeDoc({})), null);
});

// A legenda nunca escreve o SEU nome — escreve "Você"/"You". Sem a tradução, a
// mesma pessoa vira duas vozes: "Victor" (indicador de mic) + "Você" (legenda).
test("resolveCaptionSpeaker troca o rótulo de self pelo nome real", () => {
  assert.equal(resolveCaptionSpeaker("Você", "Victor"), "Victor");
  assert.equal(resolveCaptionSpeaker("you", "Victor"), "Victor");
  assert.equal(resolveCaptionSpeaker("Ana Souza", "Victor"), "Ana Souza");
  assert.equal(resolveCaptionSpeaker("Você", null), "Você", "sem nome conhecido, mantém o rótulo");
  assert.equal(resolveCaptionSpeaker("", "Victor"), "");
});

test("extractName devolve null quando nenhuma pista sobra", () => {
  assert.equal(extractName(fakeTile({ text: "" }), fakeDoc()), null);
});
