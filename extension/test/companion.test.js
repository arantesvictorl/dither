import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PORT, DEFAULTS, normalize, isLinked, baseUrl, createClient, pair, sessionRecord,
  metaFingerprint, transcriptPayload, planSync, pruneSynced, createSync, eventForMeeting,
  upcomingEvents, liveStatus,
} from "../src/lib/companion.js";

// O que estes testes pregam no chão: o App é opcional. Sem pareamento a extensão
// não toca na rede; com o App fechado, lento ou quebrado, nada estoura e nada
// trava — a gravação nunca depende de uma resposta daqui.

const LINKED = { enabled: true, port: DEFAULT_PORT, token: "tok", pairedAt: 1000, state: null };

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// === Configuração ===

test("o padrão é desligado: sem parear, a extensão não está ligada a App nenhum", () => {
  assert.equal(isLinked(normalize()), false);
  assert.equal(isLinked(DEFAULTS), false);
  assert.equal(isLinked({ enabled: true, token: "" }), false);
  assert.equal(isLinked({ enabled: false, token: "tok" }), false);
  assert.equal(isLinked(LINKED), true);
});

test("normalize conserta porta inválida e descarta lixo", () => {
  assert.equal(normalize({ port: "abc" }).port, DEFAULT_PORT);
  assert.equal(normalize({ port: 80 }).port, DEFAULT_PORT);
  assert.equal(normalize({ port: 50000 }).port, 50000);
  assert.equal(normalize({ token: 42 }).token, "");
  assert.equal(normalize({ state: "x" }).state, null);
});

test("o endereço é sempre o loopback", () => {
  assert.equal(baseUrl(), `http://127.0.0.1:${DEFAULT_PORT}`);
  assert.equal(baseUrl(5000), "http://127.0.0.1:5000");
});

// === Cliente ===

test("sem token, chamada autenticada nem sai", async () => {
  let calls = 0;
  const client = createClient({ load: async () => normalize(), fetchFn: async () => (calls++, jsonResponse(200, {})) });
  assert.equal(await client.state(), null);
  assert.equal(await client.pushStatus({}), null);
  assert.equal(await client.putSession("s1", {}), null);
  assert.equal(calls, 0);
});

test("App fechado (fetch rejeita) vira null, não exceção", async () => {
  const client = createClient({
    load: async () => LINKED,
    fetchFn: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  assert.equal(await client.state(), null);
  assert.equal(await client.ping(), null);
  assert.equal(await client.putAudio("s1", new Blob(["x"])), null);
});

test("a configuração quebrada também não estoura", async () => {
  const client = createClient({
    load: async () => {
      throw new Error("storage indisponível");
    },
    fetchFn: async () => jsonResponse(200, {}),
  });
  assert.equal(await client.state(), null);
});

test("App que não responde é abandonado no prazo", async () => {
  const client = createClient({
    load: async () => LINKED,
    fetchFn: (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
  });
  const t0 = Date.now();
  // O ping usa o prazo curto; o teste só precisa provar que ele existe.
  const res = await client.ping();
  assert.equal(res, null);
  assert.ok(Date.now() - t0 < 6000);
});

test("o token vai no header e o corpo como JSON", async () => {
  const seen = [];
  const client = createClient({
    load: async () => LINKED,
    fetchFn: async (url, init) => (seen.push({ url, init }), jsonResponse(200, { path: "/x" })),
  });
  const res = await client.putSession("a/b", { id: "a/b" });
  assert.equal(res.ok, true);
  assert.equal(seen[0].url, `http://127.0.0.1:${DEFAULT_PORT}/v1/sessions/a%2Fb`);
  assert.equal(seen[0].init.method, "PUT");
  assert.equal(seen[0].init.headers.Authorization, "Bearer tok");
  assert.equal(seen[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(seen[0].init.body), { id: "a/b" });
});

test("o áudio sobe cru, com o tipo do blob, e o ping sem token", async () => {
  const seen = [];
  const client = createClient({
    load: async () => LINKED,
    fetchFn: async (url, init) => (seen.push({ url, init }), jsonResponse(200, {})),
  });
  const blob = new Blob(["abc"], { type: "audio/webm" });
  await client.putAudio("s1", blob);
  await client.ping();
  assert.equal(seen[0].init.body, blob);
  assert.equal(seen[0].init.headers["Content-Type"], "audio/webm");
  assert.equal(seen[1].init.headers.Authorization, undefined);
});

test("401 chega a quem chamou, pra distinguir revogado de fechado", async () => {
  const client = createClient({ load: async () => LINKED, fetchFn: async () => jsonResponse(401, {}) });
  assert.deepEqual(await client.state(), { ok: false, status: 401 });
});

// === Pareamento ===

function pairClient(script) {
  let i = 0;
  return {
    requestPair: async () => script.request,
    pollPair: async () => script.polls[Math.min(i++, script.polls.length - 1)],
  };
}

const noSleep = async () => {};

test("pareamento aprovado devolve o token e mostra o código antes", async () => {
  const codes = [];
  const res = await pair({
    client: pairClient({
      request: { requestId: "r1", code: "4821" },
      polls: [{ status: "pending" }, { status: "pending" }, { status: "approved", token: "segredo" }],
    }),
    onCode: (c) => codes.push(c),
    sleep: noSleep,
  });
  assert.deepEqual(res, { ok: true, token: "segredo" });
  assert.deepEqual(codes, ["4821"]);
});

test("App fechado, pedido recusado, expirado e cancelado: cada um com seu motivo", async () => {
  assert.deepEqual(
    await pair({ client: pairClient({ request: null, polls: [] }), sleep: noSleep }),
    { ok: false, reason: "offline" }
  );
  assert.deepEqual(
    await pair({ client: pairClient({ request: { requestId: "r", code: "1" }, polls: [{ status: "denied" }] }), sleep: noSleep }),
    { ok: false, reason: "denied" }
  );
  assert.deepEqual(
    await pair({ client: pairClient({ request: { requestId: "r", code: "1" }, polls: [{ status: "expired" }] }), sleep: noSleep }),
    { ok: false, reason: "expired" }
  );
  assert.deepEqual(
    await pair({ client: pairClient({ request: { requestId: "r", code: "1" }, polls: [{ status: "pending" }] }), sleep: noSleep, maxPolls: 3 }),
    { ok: false, reason: "expired" }
  );
  assert.deepEqual(
    await pair({ client: pairClient({ request: { requestId: "r", code: "1" }, polls: [{ status: "pending" }] }), sleep: noSleep, cancelled: () => true }),
    { ok: false, reason: "cancelled" }
  );
  assert.deepEqual(
    await pair({ client: pairClient({ request: { requestId: "r", code: "1" }, polls: [null] }), sleep: noSleep }),
    { ok: false, reason: "offline" }
  );
});

// === O que vai para o App ===

const SESSION = {
  id: "s1",
  meetUrl: "https://meet.google.com/abc-defg-hij",
  meetName: "Planejamento",
  startedAt: 2000,
  status: "done",
  finishedAt: 9000,
  audioDurationSec: 60,
  captureEvents: [{ ts: 1, type: "micLost" }],
  error: null,
};

test("o registro leva o código da reunião e deixa o diário da captura de fora", () => {
  const rec = sessionRecord(SESSION);
  assert.equal(rec.meetingCode, "abc-defg-hij");
  assert.equal(rec.meetName, "Planejamento");
  assert.equal("captureEvents" in rec, false);
  assert.equal("error" in rec, false);
});

test("a impressão digital muda com o status e ignora o que o App não vê", () => {
  const a = metaFingerprint(SESSION);
  assert.equal(metaFingerprint({ ...SESSION, captureEvents: [] }), a);
  assert.notEqual(metaFingerprint({ ...SESSION, status: "failed" }), a);
});

test("a transcrição sobe com quem falou já resolvido dentro do turno", () => {
  const payload = transcriptPayload(SESSION, {
    text: "oi tudo bem",
    segments: [
      { start: 0, end: 1, text: " oi ", speakers: ["Ana"] },
      { start: 1, end: 2, text: "tudo bem", speakers: [] }, // órfão no mesmo turno
    ],
  });
  assert.equal(payload.session.id, "s1");
  assert.deepEqual(payload.transcript.segments[0], { start: 0, end: 1, text: "oi", speakers: ["Ana"] });
  assert.deepEqual(payload.transcript.segments[1].speakers, ["Ana"]);
});

// === Plano de sincronização ===

const WANT_AUDIO = { ...LINKED, state: { save: { enabled: true, audio: true, transcript: true } } };

test("Sessão nova e pronta: registro, transcrição e áudio, nessa ordem", () => {
  assert.deepEqual(planSync([SESSION], {}, WANT_AUDIO), [
    { type: "meta", id: "s1" },
    { type: "transcript", id: "s1" },
    { type: "audio", id: "s1" },
  ]);
});

test("nada mudou, nada é enviado", () => {
  const synced = { s1: { meta: metaFingerprint(SESSION), transcript: 9000, audio: true } };
  assert.deepEqual(planSync([SESSION], synced, WANT_AUDIO), []);
});

test("transcrita de novo: a transcrição sobe outra vez, o áudio não", () => {
  const again = { ...SESSION, finishedAt: 12000 };
  const synced = { s1: { meta: metaFingerprint(SESSION), transcript: 9000, audio: true } };
  assert.deepEqual(planSync([again], synced, WANT_AUDIO), [
    { type: "meta", id: "s1" },
    { type: "transcript", id: "s1" },
  ]);
});

test("gravando: só o registro — o áudio ainda não está completo", () => {
  const live = { ...SESSION, status: "recording", finishedAt: undefined };
  assert.deepEqual(planSync([live], {}, WANT_AUDIO), [{ type: "meta", id: "s1" }]);
});

test("o áudio só sobe se o App pediu e a reunião é posterior ao pareamento", () => {
  const types = (cfg, s = SESSION) => planSync([s], {}, cfg).map((a) => a.type);
  assert.deepEqual(types(LINKED), ["meta", "transcript"]); // App ainda não disse o que quer
  assert.deepEqual(types({ ...WANT_AUDIO, state: { save: { enabled: true, audio: false } } }), ["meta", "transcript"]);
  assert.deepEqual(types({ ...WANT_AUDIO, state: { save: { enabled: false, audio: true } } }), ["meta", "transcript"]);
  assert.deepEqual(types({ ...WANT_AUDIO, pairedAt: 5000 }), ["meta", "transcript"]); // gravada antes de parear
});

test("as mais antigas sobem primeiro", () => {
  const older = { ...SESSION, id: "s0", startedAt: 1500 };
  const ids = planSync([SESSION, older], {}, LINKED).map((a) => a.id);
  assert.deepEqual(ids, ["s0", "s0", "s1", "s1"]);
});

test("o que foi apagado na extensão sai do controle de enviados", () => {
  assert.deepEqual(pruneSynced({ a: { meta: "x" }, b: { meta: "y" } }, ["b"]), { b: { meta: "y" } });
});

// === Reconciliação ===

function syncHarness({ cfg = WANT_AUDIO, sessions = [SESSION], client = {}, chunks = [new Blob(["a"], { type: "audio/webm" })] } = {}) {
  const calls = [];
  let stored = {};
  let config = { ...cfg };
  const ok = async (name, ...args) => (calls.push([name, ...args]), { ok: true, status: 200 });
  const fullClient = {
    state: async () => (calls.push(["state"]), { ok: true, status: 200, app: "meet-whisper-mac", save: cfg.state?.save }),
    putSession: (id, rec) => ok("putSession", id, rec),
    putTranscript: (id, p) => ok("putTranscript", id, p),
    putAudio: async (id, blob) => (calls.push(["putAudio", id, blob]), { ok: true, status: 200, path: `/pasta/${id}.webm` }),
    ...client,
  };
  const sync = createSync({
    client: fullClient,
    load: async () => config,
    save: async (patch) => (config = { ...config, ...patch }),
    listSessions: async () => sessions,
    getTranscript: async () => ({ text: "oi", segments: [{ start: 0, end: 1, text: "oi", speakers: ["Ana"] }] }),
    getChunkBlobs: async () => chunks,
    loadSynced: async () => stored,
    storeSynced: async (s) => (stored = s),
    now: () => 777,
  });
  return { sync, calls, synced: () => stored, config: () => config };
}

test("sem parear, a reconciliação não chama ninguém", async () => {
  const h = syncHarness({ cfg: normalize() });
  assert.deepEqual(await h.sync.syncNow(), { ran: false, reason: "unlinked" });
  assert.deepEqual(h.calls, []);
});

test("App fechado: nada enviado, nada marcado, nada estoura", async () => {
  const h = syncHarness({ client: { state: async () => null } });
  assert.deepEqual(await h.sync.syncNow(), { ran: false, reason: "offline" });
  assert.deepEqual(h.synced(), {});
});

test("caminho feliz: manda tudo, guarda o estado do App e não repete na segunda vez", async () => {
  const h = syncHarness();
  assert.deepEqual(await h.sync.syncNow(), { ran: true, sent: 3 });
  assert.deepEqual(h.calls.map((c) => c[0]), ["state", "putSession", "putTranscript", "putAudio"]);
  assert.equal(h.config().lastSeenAt, 777);
  assert.equal(h.config().state.app, "meet-whisper-mac");
  assert.equal("ok" in h.config().state, false);
  assert.deepEqual(h.synced().s1, { meta: metaFingerprint(SESSION), transcript: 9000, audio: true });

  h.calls.length = 0;
  assert.deepEqual(await h.sync.syncNow(), { ran: true, sent: 0 });
  assert.deepEqual(h.calls.map((c) => c[0]), ["state"]);
});

test("o App some no meio: o que subiu fica marcado e o resto espera a próxima", async () => {
  const h = syncHarness({ client: { putTranscript: async () => null } });
  await h.sync.syncNow();
  assert.deepEqual(h.synced().s1, { meta: metaFingerprint(SESSION) });
});

test("o App recusa um envio (500): segue para os próximos e tenta esse de novo depois", async () => {
  const h = syncHarness({ client: { putTranscript: async () => ({ ok: false, status: 500 }) } });
  assert.deepEqual(await h.sync.syncNow(), { ran: true, sent: 2 });
  assert.equal(h.synced().s1.transcript, undefined);
  assert.equal(h.synced().s1.audio, true);
});

test("áudio que o App aceitou mas não gravou não conta como enviado, e espera antes de tentar de novo", async () => {
  for (const answer of [{ ok: true, status: 200 }, { ok: false, status: 507 }]) {
    const h = syncHarness({ client: { putAudio: async () => answer } });
    assert.deepEqual(await h.sync.syncNow(), { ran: true, sent: 2 });
    assert.equal(h.synced().s1.audio, undefined);
    assert.equal(h.synced().s1.audioRetryAt, 777 + AUDIO_RETRY_MS);
  }
  const waiting = { s1: { meta: metaFingerprint(SESSION), transcript: 9000, audioRetryAt: 5000 } };
  assert.deepEqual(planSync([SESSION], waiting, WANT_AUDIO, 4999), []);
  assert.deepEqual(planSync([SESSION], waiting, WANT_AUDIO, 5000), [{ type: "audio", id: "s1" }]);
});

test("reunião removida no App (404 no áudio) não é reenviada para sempre", async () => {
  const h = syncHarness({ client: { putAudio: async () => ({ ok: false, status: 404 }) } });
  await h.sync.syncNow();
  assert.equal(h.synced().s1.audio, true);
});

test("pareamento revogado no App (401): a extensão se desliga sozinha", async () => {
  const h = syncHarness({ client: { state: async () => ({ ok: false, status: 401 }) } });
  assert.deepEqual(await h.sync.syncNow(), { ran: false, reason: "revoked" });
  assert.equal(isLinked(h.config()), false);
});

test("Sessão sem áudio gravado não é tentada para sempre", async () => {
  const h = syncHarness({ chunks: [] });
  await h.sync.syncNow();
  assert.equal(h.synced().s1.audio, true);
  assert.equal(h.calls.some((c) => c[0] === "putAudio"), false);
});

test("erro inesperado no meio não vaza para quem pediu a sincronização", async () => {
  const h = syncHarness({
    client: {
      putSession: async () => {
        throw new Error("boom");
      },
    },
  });
  assert.deepEqual(await h.sync.syncNow(), { ran: false, reason: "error" });
});

test("dois pedidos juntos não mandam o mesmo áudio duas vezes", async () => {
  const h = syncHarness();
  await Promise.all([h.sync.syncNow(), h.sync.syncNow(), h.sync.syncNow()]);
  assert.equal(h.calls.filter((c) => c[0] === "putAudio").length, 1);
});

// === Agenda ===

const HOUR = 3600_000;
const EVENTS = [
  { id: "e1", title: "Daily", start: 10 * HOUR, end: 10.5 * HOUR, meetingCode: "abc-defg-hij", meetUrl: "https://meet.google.com/abc-defg-hij" },
  { id: "e2", title: "Daily (amanhã)", start: 34 * HOUR, end: 34.5 * HOUR, meetingCode: "abc-defg-hij", meetUrl: "https://meet.google.com/abc-defg-hij" },
  { id: "e3", title: "1:1", start: 11 * HOUR, end: 12 * HOUR, meetingCode: "xyz-uvwx-rst", meetUrl: "https://meet.google.com/xyz-uvwx-rst" },
  { id: "e4", title: "Almoço", start: 12 * HOUR, end: 13 * HOUR, meetingCode: null, meetUrl: null },
];

test("reunião recorrente: vale a ocorrência que está acontecendo agora", () => {
  assert.equal(eventForMeeting(EVENTS, "abc-defg-hij", 10 * HOUR + 60_000).id, "e1");
  assert.equal(eventForMeeting(EVENTS, "abc-defg-hij", 34 * HOUR - 5 * 60_000).id, "e2");
});

test("fora do horário, ou com outro código, não há evento", () => {
  assert.equal(eventForMeeting(EVENTS, "abc-defg-hij", 20 * HOUR), null);
  assert.equal(eventForMeeting(EVENTS, "nao-exis-tee", 10 * HOUR), null);
  assert.equal(eventForMeeting(EVENTS, null, 10 * HOUR), null);
  assert.equal(eventForMeeting(null, "abc-defg-hij", 10 * HOUR), null);
});

test("próximas reuniões: só as com link do Meet, que ainda não acabaram, em ordem", () => {
  assert.deepEqual(upcomingEvents(EVENTS, 10.75 * HOUR).map((e) => e.id), ["e3", "e2"]);
  assert.deepEqual(upcomingEvents(EVENTS, 0, 1).map((e) => e.id), ["e1"]);
  assert.deepEqual(upcomingEvents(undefined), []);
});

// === Status ao vivo ===

test("parado, o status não carrega restos da gravação anterior", () => {
  const st = liveStatus({
    snapshot: { recording: false, sessionId: "velha", startedAt: 5, activeSpeakers: ["Ana"] },
    browser: "chrome",
    version: "0.4.0",
  });
  assert.equal(st.recording, false);
  assert.equal(st.sessionId, null);
  assert.equal(st.startedAt, null);
  assert.deepEqual(st.activeSpeakers, []);
});

test("gravando, leva a reunião e quem está falando", () => {
  const st = liveStatus({
    snapshot: { recording: true, sessionId: "s1", startedAt: 5, activeSpeakers: ["Ana"] },
    meetUrl: "https://meet.google.com/meet/abc-defg-hij",
    meetingName: "Daily",
    browser: "firefox",
    version: "0.4.0",
  });
  assert.equal(st.meetingCode, "abc-defg-hij");
  assert.equal(st.meetingName, "Daily");
  assert.deepEqual(st.activeSpeakers, ["Ana"]);
  assert.equal(st.browser, "firefox");
});

// === O elo ===

import { createLink, PULSE_RECORDING_MS, PULSE_IDLE_MS, AUDIO_RETRY_MS } from "../src/lib/companion.js";

function linkHarness({ cfg = LINKED, pushStatus } = {}) {
  let clock = 100_000;
  let config = { ...cfg };
  const calls = [];
  const link = createLink({
    client: {
      pushStatus: pushStatus || (async (st) => (calls.push(["status", st]), { ok: true, status: 200, app: "meet-whisper-mac" })),
    },
    sync: { syncNow: async () => (calls.push(["sync"]), { ran: true, sent: 0 }) },
    buildStatus: async () => ({ recording: false }),
    load: async () => config,
    save: async (patch) => (config = { ...config, ...patch }),
    now: () => clock,
  });
  return { link, calls, config: () => config, advance: (ms) => (clock += ms) };
}

test("sem parear, o elo não manda status nem sincroniza nada de fato", async () => {
  const h = linkHarness({ cfg: normalize() });
  await h.link.pulse();
  await h.link.changed();
  assert.deepEqual(h.calls.filter((c) => c[0] === "status"), []);
  assert.equal(await h.link.eventTitle("https://meet.google.com/abc-defg-hij"), null);
});

test("o pulso é contido: 30 s parado, 5 s gravando", async () => {
  const h = linkHarness();
  await h.link.pulse();
  await h.link.pulse();
  h.advance(PULSE_IDLE_MS - 1);
  await h.link.pulse();
  assert.equal(h.calls.length, 1);
  h.advance(1);
  await h.link.pulse();
  assert.equal(h.calls.length, 2);
  h.advance(PULSE_RECORDING_MS);
  await h.link.pulse({ recording: true });
  assert.equal(h.calls.length, 3);
});

test("mudança manda status na hora e reconcilia, mesmo dentro da janela do pulso", async () => {
  const h = linkHarness();
  await h.link.pulse();
  await h.link.changed();
  assert.deepEqual(h.calls.map((c) => c[0]), ["status", "status", "sync"]);
  assert.equal(h.config().state.app, "meet-whisper-mac");
});

test("App fechado ou quebrando: o elo engole e segue", async () => {
  const offline = linkHarness({ pushStatus: async () => null });
  assert.equal(await offline.link.pulse(), null);
  const broken = linkHarness({
    pushStatus: async () => {
      throw new Error("boom");
    },
  });
  assert.equal(await broken.link.pulse(), null);
  assert.equal(await broken.link.changed(), null);
});

test("401 no status desfaz o pareamento", async () => {
  const h = linkHarness({ pushStatus: async () => ({ ok: false, status: 401 }) });
  await h.link.pulse();
  assert.equal(isLinked(h.config()), false);
});

test("o título da agenda vem do cache, pela reunião e pelo horário", async () => {
  const h = linkHarness({ cfg: { ...LINKED, state: { calendar: { events: EVENTS } } } });
  assert.equal(await h.link.eventTitle("https://meet.google.com/abc-defg-hij", 10 * HOUR), "Daily");
  assert.equal(await h.link.eventTitle("https://meet.google.com/abc-defg-hij", 20 * HOUR), null);
  assert.equal(await h.link.eventTitle("https://example.com", 10 * HOUR), null);
});
