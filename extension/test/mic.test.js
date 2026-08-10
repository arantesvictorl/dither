import test from "node:test";
import assert from "node:assert/strict";
import { classify, chooseMic, chooseMicByLabel, micCandidates, realInputs } from "../src/lib/mic.js";

const dev = (deviceId, label) => ({ deviceId, label, kind: "audioinput" });

const BUILTIN = dev("b1", "MacBook Pro Microphone (Built-in)");
const AIRPODS = dev("a1", "AirPods Pro");
const WIRED = dev("w1", "Shure MV7 USB");
const SYSTEM_DEFAULT = dev("default", "Default - AirPods Pro");

test("classify separa embutido, Bluetooth e o resto", () => {
  assert.equal(classify(BUILTIN.label), "builtin");
  assert.equal(classify(AIRPODS.label), "bluetooth");
  assert.equal(classify("Sony WH-1000XM5"), "bluetooth");
  assert.equal(classify(WIRED.label), "other");
  assert.equal(classify(""), "other");
});

test("realInputs descarta os aliases do sistema", () => {
  const inputs = realInputs([SYSTEM_DEFAULT, dev("communications", "Communications"), BUILTIN]);
  assert.deepEqual(inputs.map((d) => d.deviceId), ["b1"]);
});

test("chooseMic respeita o mic escolhido quando ele ainda existe", () => {
  assert.equal(chooseMic([BUILTIN, AIRPODS], "a1"), "a1");
});

test("chooseMic prefere o embutido quando o escolhido sumiu", () => {
  assert.equal(chooseMic([AIRPODS, BUILTIN], "sumiu"), "b1");
});

test("chooseMic cai em qualquer não-Bluetooth quando não há embutido", () => {
  assert.equal(chooseMic([AIRPODS, WIRED]), "w1");
});

// A regressão que motivou o módulo: o popup caía em devices[0] e o offscreen no
// "default" do sistema. Só resta um Bluetooth: é ele, mas nunca o alias default —
// abrir o alias é o que força o fone pra HFP.
test("chooseMic nunca devolve o alias 'default', mesmo só havendo Bluetooth", () => {
  assert.equal(chooseMic([SYSTEM_DEFAULT, AIRPODS]), "a1");
});

test("chooseMic devolve null quando não há device nenhum", () => {
  assert.equal(chooseMic([]), null);
});

test("micCandidates tenta o escolhido e depois o fallback seguro", () => {
  assert.deepEqual(micCandidates([BUILTIN, AIRPODS], "a1"), ["a1", "b1"]);
});

test("micCandidates não repete quando o escolhido já é o fallback", () => {
  assert.deepEqual(micCandidates([BUILTIN, AIRPODS], "b1"), ["b1"]);
});

// O device do Meet chega pelo LABEL: deviceId é escopado por origem e o id que o
// Meet vê não vale nada na extensão.
test("chooseMicByLabel acha o device do Meet pelo rótulo", () => {
  assert.equal(chooseMicByLabel([BUILTIN, AIRPODS], "AirPods Pro"), "a1");
  assert.equal(chooseMicByLabel([BUILTIN], "Sumido da Lista"), null);
  assert.equal(chooseMicByLabel([BUILTIN], null), null);
});

test("micCandidates prioriza o mic do Meet quando não há escolha explícita", () => {
  assert.deepEqual(micCandidates([BUILTIN, AIRPODS], null, "AirPods Pro"), ["a1", "b1"]);
});

test("micCandidates: a escolha explícita do usuário vence o mic do Meet", () => {
  assert.deepEqual(micCandidates([BUILTIN, AIRPODS, WIRED], "w1", "AirPods Pro"), ["w1", "a1", "b1"]);
});

