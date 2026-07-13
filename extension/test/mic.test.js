import test from "node:test";
import assert from "node:assert/strict";
import { classify, chooseMic, micCandidates, realInputs, advice } from "../src/lib/mic.js";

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

test("advice só alerta no Bluetooth", () => {
  assert.equal(advice("bluetooth").warn, true);
  assert.equal(advice("builtin").warn, false);
  assert.equal(advice("other").text, "");
});
