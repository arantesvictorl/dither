import test from "node:test";
import assert from "node:assert/strict";
import { normalize, problemsWith } from "../src/lib/settings.js";
import { buildMeetingMetadata, webhookAudio, webhookTranscript, probeWebhook } from "../src/lib/webhook.js";
import { filenameFor } from "../src/lib/transcript.js";

const SESSION = {
  id: "s42",
  startedAt: new Date("2026-08-12T14:30:00").getTime(),
  stoppedAt: new Date("2026-08-12T14:35:00").getTime(),
  finishedAt: new Date("2026-08-12T14:36:00").getTime(),
  meetName: "Planejamento Semanal",
  meetUrl: "https://meet.google.com/abc-defg-hij",
  audioDurationSec: 300,
  engine: "local",
  engineModel: "onnx-community/whisper-large-v3-turbo",
  diarization: "local",
};

const TRANSCRIPT = {
  segments: [
    { start: 0, end: 2, text: "olá pessoal", speakers: ["Ana"] },
    { start: 3, end: 5, text: "tudo bem", speakers: ["Bruno"] },
  ],
};

test("settings.webhook: defaults, normalização e validação em problemsWith", () => {
  const def = normalize();
  assert.deepEqual(def.webhook, {
    enabled: false,
    url: "",
    token: "",
    transcript: true,
    audio: false,
    alignment: false,
  });
  assert.deepEqual(problemsWith(def), []);

  // Habilitado sem URL → problema
  assert.ok(problemsWith({ webhook: { enabled: true, url: "" } }).some((p) => p.includes("URL")));
  assert.ok(problemsWith({ webhook: { enabled: true, url: "ftp://example.com" } }).some((p) => p.includes("http")));
  assert.deepEqual(problemsWith({ webhook: { enabled: true, url: "http://127.0.0.1:8787/meetings" } }), []);

  // Tudo desmarcado volta transcript = true
  const allOff = normalize({ webhook: { enabled: true, url: "http://127.0.0.1:8787", transcript: false, audio: false, alignment: false } });
  assert.equal(allOff.webhook.transcript, true);
});

test("buildMeetingMetadata inclui falantes únicos e filenameBase", () => {
  const meta = buildMeetingMetadata(SESSION, TRANSCRIPT, "transcript");
  assert.equal(meta.event, "transcript");
  assert.equal(meta.sessionId, "s42");
  assert.equal(meta.meetName, "Planejamento Semanal");
  assert.deepEqual(meta.speakers, ["Ana", "Bruno"]);
  assert.equal(`${meta.filenameBase}.txt`, filenameFor(SESSION, "txt"));
});

test("webhookAudio e webhookTranscript não fazem nada quando desligados", async () => {
  let called = 0;
  const deps = {
    loadSettings: async () => normalize({ webhook: { enabled: false, url: "http://127.0.0.1:8787/meetings" } }),
    loadChunks: async () => [new Blob(["audio"], { type: "audio/webm" })],
    fetchFn: async () => {
      called++;
      return new Response("ok");
    },
  };
  assert.deepEqual(await webhookAudio(SESSION, deps), { sent: false });
  assert.deepEqual(await webhookTranscript(SESSION, TRANSCRIPT, { v: 1 }, deps), { sent: false });
  assert.equal(called, 0);
});

test("webhookAudio envia multipart com metadata + arquivo .webm e Authorization Bearer", async () => {
  let gotUrl, gotInit;
  const res = await webhookAudio(SESSION, {
    loadSettings: async () =>
      normalize({ webhook: { enabled: true, url: "http://127.0.0.1:8787/meetings", token: "segredo", audio: true } }),
    loadChunks: async () => [new Blob(["audio-bytes"], { type: "audio/webm" })],
    fetchFn: async (url, init) => {
      gotUrl = url;
      gotInit = init;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  assert.equal(res.sent, true);
  assert.equal(gotUrl, "http://127.0.0.1:8787/meetings");
  assert.equal(gotInit.method, "POST");
  assert.equal(gotInit.headers.Authorization, "Bearer segredo");
  assert.ok(gotInit.body instanceof FormData);
  const meta = JSON.parse(gotInit.body.get("metadata"));
  assert.equal(meta.event, "audio");
  assert.equal(meta.sessionId, "s42");
  const audio = gotInit.body.get("audio");
  assert.equal(audio.name, filenameFor(SESSION, "webm"));
  assert.equal(await audio.text(), "audio-bytes");
});

test("webhookTranscript envia transcrição formatada e alignment opcional", async () => {
  let gotBody;
  const record = { version: 1, session: { id: "s42" } };
  const res = await webhookTranscript(SESSION, TRANSCRIPT, record, {
    loadSettings: async () =>
      normalize({
        webhook: { enabled: true, url: "https://meu-servidor.example/meetings", transcript: true, alignment: true },
      }),
    fetchFn: async (_url, init) => {
      gotBody = init.body;
      return new Response("ok", { status: 200 });
    },
  });

  assert.equal(res.sent, true);
  const meta = JSON.parse(gotBody.get("metadata"));
  assert.equal(meta.event, "transcript");
  assert.deepEqual(meta.speakers, ["Ana", "Bruno"]);
  const txt = gotBody.get("transcript");
  assert.equal(txt.name, filenameFor(SESSION, "txt"));
  assert.match(await txt.text(), /Ana: olá pessoal/);
  const align = gotBody.get("alignment");
  assert.equal(align.name, filenameFor(SESSION, "alignment.json"));
  assert.deepEqual(JSON.parse(await align.text()), record);
});

test("falha HTTP no webhook não lança exceção e devolve erro legível", async () => {
  const origErr = console.error;
  console.error = () => {};
  try {
    const res = await webhookTranscript(SESSION, TRANSCRIPT, null, {
      loadSettings: async () => normalize({ webhook: { enabled: true, url: "http://127.0.0.1:8787/meetings" } }),
      fetchFn: async () => new Response("token inválido", { status: 401 }),
    });
    assert.equal(res.sent, false);
    assert.match(res.error, /HTTP 401/);
  } finally {
    console.error = origErr;
  }
});

test("probeWebhook envia X-Dither-Test e reporta ok + latência", async () => {
  let gotHeaders, gotMeta;
  const res = await probeWebhook(
    normalize({ webhook: { enabled: true, url: "http://127.0.0.1:8787/meetings", token: "tok" } }),
    {
      fetchFn: async (_url, init) => {
        gotHeaders = init.headers;
        gotMeta = JSON.parse(init.body.get("metadata"));
        return new Response(JSON.stringify({ ok: true, test: true }), { status: 200 });
      },
    }
  );
  assert.equal(res.ok, true);
  assert.equal(typeof res.ms, "number");
  assert.equal(gotHeaders["X-Dither-Test"], "1");
  assert.equal(gotHeaders.Authorization, "Bearer tok");
  assert.equal(gotMeta.test, true);
});

test("getSettings herda webhook de chrome.storage.managed quando local ainda não configurou", async () => {
  const { getSettings } = await import("../src/lib/settings.js");
  const prev = globalThis.chrome;
  globalThis.chrome = {
    runtime: { id: "test-ext" },
    storage: {
      local: { get: async () => ({ settings: { language: "english" } }) },
      managed: {
        get: async () => ({
          settings: {
            webhook: { enabled: true, url: "http://127.0.0.1:8787/meetings", token: "abc", transcript: true },
          },
        }),
      },
    },
  };
  try {
    const s = await getSettings();
    assert.equal(s.language, "english");
    assert.equal(s.webhook.enabled, true);
    assert.equal(s.webhook.url, "http://127.0.0.1:8787/meetings");
    assert.equal(s.webhook.token, "abc");
  } finally {
    globalThis.chrome = prev;
  }
});
