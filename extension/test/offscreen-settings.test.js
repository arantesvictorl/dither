import test from "node:test";
import assert from "node:assert/strict";
import * as settingsModule from "../src/lib/settings.js";
import { autoSaveAudio, autoSaveTranscript } from "../src/lib/autosave.js";
import { filenameFor } from "../src/lib/transcript.js";

const { API, SETTINGS_REQUEST, getSettings, normalize } = settingsModule;

// O offscreen, onde a transcrição roda, só tem `chrome.runtime`: o Chrome não
// expõe `chrome.storage` lá, e quem lê as configurações salvas é o service worker.
const SAVED = normalize({
  engine: API,
  autoSave: { enabled: true, folder: "Reuniões", audio: true, transcript: true },
});

const SESSION = { id: "s1", startedAt: new Date("2026-08-12T14:30:00").getTime(), meetName: "Planejamento" };
const TRANSCRIPT = { segments: [{ start: 0, end: 2, text: "olá", speakers: ["Ana"] }] };

function offscreenChrome(answer) {
  const sent = [];
  globalThis.chrome = {
    runtime: {
      id: "dither",
      sendMessage: async (message) => {
        sent.push(message);
        return answer(message);
      },
    },
  };
  return sent;
}

function extensionChrome(readStorage) {
  globalThis.chrome = {
    runtime: { id: "dither", getURL: (path) => `chrome-extension://dither/${path}` },
    storage: { local: { get: readStorage } },
  };
}

test.afterEach(() => {
  delete globalThis.chrome;
});

test("no offscreen, getSettings devolve o que está salvo, pedido ao service worker", async () => {
  const sent = offscreenChrome(() => SAVED);
  const settings = await getSettings();
  assert.equal(settings.engine, API);
  assert.deepEqual(settings.autoSave, SAVED.autoSave);
  assert.deepEqual(sent.map(({ target, type }) => [target, type]), [["background", SETTINGS_REQUEST]]);
});

test("no offscreen, getSettings falha quando o service worker não entrega as configurações", async () => {
  const failures = [
    () => { throw new Error("Could not establish connection"); },
    () => ({ ok: false, error: "Error: só páginas da extensão" }),
  ];
  for (const failure of failures) {
    offscreenChrome(failure);
    await assert.rejects(getSettings(), /configurações/);
  }
});

test("no offscreen, o download automático ligado salva o .txt quando a transcrição termina", async () => {
  offscreenChrome(() => SAVED);
  const saved = [];
  await autoSaveTranscript(SESSION, TRANSCRIPT, async (blob, path) => saved.push(path));
  assert.deepEqual(saved, [`Reuniões/${filenameFor(SESSION, "txt")}`]);
});

test("no offscreen, o download automático ligado salva o .webm quando a gravação para", async () => {
  offscreenChrome(() => SAVED);
  const saved = [];
  const loadChunks = async () => [new Blob(["audio"], { type: "audio/webm" })];
  await autoSaveAudio(SESSION, async (blob, path) => saved.push(path), { loadChunks });
  assert.deepEqual(saved, [`Reuniões/${filenameFor(SESSION, "webm")}`]);
});

test("o service worker entrega as configurações só a páginas da extensão", async () => {
  extensionChrome(async () => ({ settings: SAVED }));
  const { settingsForExtensionPage } = settingsModule;
  assert.deepEqual(await settingsForExtensionPage({ url: "chrome-extension://dither/offscreen.html" }), SAVED);
  assert.deepEqual(await settingsForExtensionPage({ tab: { id: 3 }, url: "chrome-extension://dither/viewer.html" }), SAVED);
  for (const sender of [{ tab: { id: 7 }, url: "https://meet.google.com/abc" }, { url: "chrome-extension://outra/offscreen.html" }, {}]) {
    await assert.rejects(settingsForExtensionPage(sender), /páginas da extensão/);
  }
});

// O padrão só serve a quem lê o storage direto; pro offscreen, viraria escolha salva.
test("o service worker avisa o offscreen quando não consegue ler o storage", async () => {
  extensionChrome(async () => { throw new Error("storage corrompido"); });
  await assert.rejects(settingsModule.settingsForExtensionPage({ url: "chrome-extension://dither/offscreen.html" }), /storage corrompido/);
});
