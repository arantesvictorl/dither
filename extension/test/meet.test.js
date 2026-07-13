import test from "node:test";
import assert from "node:assert/strict";
import { isMeetingUrl, isInActiveCall, isOnEndScreen, meetingName, extractName } from "../src/lib/meet.js";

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

test("extractName devolve null quando nenhuma pista sobra", () => {
  assert.equal(extractName(fakeTile({ text: "" }), fakeDoc()), null);
});
