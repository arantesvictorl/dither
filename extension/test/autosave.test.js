import test from "node:test";
import assert from "node:assert/strict";
import { autoSaveAlignment, autoSaveAudio, autoSaveTranscript } from "../src/lib/autosave.js";
import { filenameFor } from "../src/lib/transcript.js";

// O bug que motivou este arquivo: o .webm amarrado ao fim da transcrição nunca
// saía com a transcrição automática desligada. A regra que estes testes pregam
// no chão: o áudio sai no STOP da gravação, o texto sai quando a transcrição
// termina — cada um por si, cada um no seu gatilho.

const SESSION = {
  id: "s1",
  startedAt: new Date("2026-08-12T14:30:00").getTime(),
  meetName: "Planejamento",
  audioDurationSec: 60,
};

const TRANSCRIPT = {
  segments: [{ start: 0, end: 2, text: "olá", speakers: ["Ana"] }],
};

function harness(autoSave, { chunks = [new Blob(["audio"], { type: "audio/webm" })] } = {}) {
  const saved = []; // { path, blob }
  return {
    saved,
    saveFile: async (blob, path, opts = {}) => {
      saved.push({ blob, path, replace: Boolean(opts.replace) });
    },
    deps: {
      loadSettings: async () => ({ autoSave }),
      loadChunks: async () => chunks,
    },
  };
}

const ON = { enabled: true, folder: "Dither", audio: true, transcript: true };

test("desligado, nada é salvo — nem áudio nem texto", async () => {
  const h = harness({ ...ON, enabled: false });
  await autoSaveAudio(SESSION, h.saveFile, h.deps);
  await autoSaveTranscript(SESSION, TRANSCRIPT, h.saveFile, h.deps);
  assert.deepEqual(h.saved, []);
});

test("o stop salva o áudio — exatamente um .webm, na pasta escolhida", async () => {
  const h = harness(ON);
  await autoSaveAudio(SESSION, h.saveFile, h.deps);

  assert.equal(h.saved.length, 1);
  assert.equal(h.saved[0].path, `Dither/${filenameFor(SESSION, "webm")}`);
});

test("o fim da transcrição salva o texto — exatamente um .txt, com o conteúdo formatado", async () => {
  const h = harness(ON);
  await autoSaveTranscript(SESSION, TRANSCRIPT, h.saveFile, h.deps);

  assert.equal(h.saved.length, 1);
  assert.equal(h.saved[0].path, `Dither/${filenameFor(SESSION, "txt")}`);
  const text = await h.saved[0].blob.text();
  assert.match(text, /Planejamento/);
  assert.match(text, /Ana: olá/);
});

// O gatilho do áudio NÃO pode depender da flag de texto (e vice-versa): foi
// exatamente esse acoplamento que deixou o .webm sem sair.
test("cada flag governa só o seu arquivo", async () => {
  const soTexto = harness({ ...ON, audio: false });
  await autoSaveAudio(SESSION, soTexto.saveFile, soTexto.deps);
  await autoSaveTranscript(SESSION, TRANSCRIPT, soTexto.saveFile, soTexto.deps);
  assert.deepEqual(soTexto.saved.map((s) => s.path.split(".").pop()), ["txt"]);

  const soAudio = harness({ ...ON, transcript: false });
  await autoSaveAudio(SESSION, soAudio.saveFile, soAudio.deps);
  await autoSaveTranscript(SESSION, TRANSCRIPT, soAudio.saveFile, soAudio.deps);
  assert.deepEqual(soAudio.saved.map((s) => s.path.split(".").pop()), ["webm"]);
});

test("pasta vazia salva direto em Downloads, sem barra sobrando", async () => {
  const h = harness({ ...ON, folder: "" });
  await autoSaveAudio(SESSION, h.saveFile, h.deps);
  assert.equal(h.saved[0].path, filenameFor(SESSION, "webm"));
});

test("sem chunks de áudio, avisa e não salva — em vez de escrever um .webm vazio", async () => {
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const h = harness(ON, { chunks: [] });
    await autoSaveAudio(SESSION, h.saveFile, h.deps);
    assert.deepEqual(h.saved, []);
  } finally {
    console.warn = origWarn;
  }
});

// O arquivo em disco é cópia do que já está no IndexedDB: falha ao escrever não
// pode estourar pra cima e derrubar quem chamou (o stop ou a transcrição).
test("saveFile que falha não propaga o erro", async () => {
  const origError = console.error;
  console.error = () => {};
  try {
    const explode = async () => {
      throw new Error("disco cheio");
    };
    const deps = {
      loadSettings: async () => ({ autoSave: ON }),
      loadChunks: async () => [new Blob(["x"])],
    };
    await assert.doesNotReject(autoSaveAudio(SESSION, explode, deps));
    await assert.doesNotReject(autoSaveTranscript(SESSION, TRANSCRIPT, explode, deps));
  } finally {
    console.error = origError;
  }
});

// Configurações ilegíveis (storage corrompido, contexto morrendo) também não
// podem derrubar o chamador.
test("loadSettings que falha vira no-op silencioso", async () => {
  const origError = console.error;
  console.error = () => {};
  try {
    const saved = [];
    const deps = { loadSettings: async () => { throw new Error("storage morreu"); } };
    await assert.doesNotReject(autoSaveAudio(SESSION, async (b, p) => saved.push(p), deps));
    assert.deepEqual(saved, []);
  } finally {
    console.error = origError;
  }
});

test("transcrição refeita sobrescreve o .txt que a mesma sessão salvou; a primeira não", async () => {
  const cfg = { enabled: true, folder: "Dither", audio: true, transcript: true };
  // O navegador salvou como "nome (1).txt": outra sessão do mesmo minuto e
  // título já tinha o nome calculado.
  const uniquified = `Dither/${filenameFor(SESSION, "txt").replace(/\.txt$/, " (1).txt")}`;
  const first = harness(cfg);
  const saveAs = async (blob, path, opts) => {
    await first.saveFile(blob, path, opts);
    return uniquified;
  };
  assert.equal(await autoSaveTranscript(SESSION, TRANSCRIPT, saveAs, first.deps), uniquified);
  assert.equal(first.saved[0].replace, false);

  // Refeita: escreve por cima do arquivo DELA, não do nome calculado (que é o
  // da outra sessão).
  const again = harness(cfg);
  await autoSaveTranscript({ ...SESSION, transcriptSavedAt: 123, transcriptFile: uniquified }, TRANSCRIPT, again.saveFile, again.deps);
  assert.deepEqual(again.saved.map((s) => [s.path, s.replace]), [[uniquified, true]]);

  // Sem saber onde o .txt anterior ficou (salvo antes de `transcriptFile`
  // existir), não sobrescreve nada: o nome calculado pode ser de outra sessão.
  const old = harness(cfg);
  assert.equal(await autoSaveTranscript({ ...SESSION, transcriptSavedAt: 456, finishedAt: 456 }, TRANSCRIPT, old.saveFile, old.deps), true);
  assert.equal(old.saved[0].replace, false);
});

test("falha ao escrever o .txt devolve false (e não estoura)", async () => {
  const cfg = { enabled: true, folder: "Dither", audio: true, transcript: true };
  const h = harness(cfg);
  const failing = async () => {
    throw new Error("disco cheio");
  };
  assert.equal(await autoSaveTranscript(SESSION, TRANSCRIPT, failing, h.deps), false);
});

const RECORD = { format: "dither-alignment", version: 1 };

test("o registro do alinhamento só sai quando pedido", async () => {
  const off = harness(ON);
  assert.equal(await autoSaveAlignment(SESSION, RECORD, off.saveFile, off.deps), false);
  assert.deepEqual(off.saved, []);

  const on = harness({ ...ON, alignment: true });
  await autoSaveAlignment(SESSION, RECORD, on.saveFile, on.deps);
  assert.equal(on.saved.length, 1);
  assert.equal(on.saved[0].path, `Dither/${filenameFor(SESSION, "alignment.json")}`);
  assert.deepEqual(JSON.parse(await on.saved[0].blob.text()), RECORD);
});

test("transcrever de novo sobrescreve o registro do alinhamento salvo antes", async () => {
  const h = harness({ ...ON, alignment: true });
  await autoSaveAlignment({ ...SESSION, alignmentFile: "Dither/antigo.alignment.json" }, RECORD, h.saveFile, h.deps);
  assert.equal(h.saved[0].path, "Dither/antigo.alignment.json");
  assert.equal(h.saved[0].replace, true);
});
