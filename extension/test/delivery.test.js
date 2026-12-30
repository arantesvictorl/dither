import test from "node:test";
import assert from "node:assert/strict";
import { DELIVERY, DELIVERY_ALARM, createDelivery, deliveryPayload, postTranscript } from "../src/lib/delivery.js";
import { filenameFor, formatTranscript } from "../src/lib/transcript.js";

const TRANSCRIPT = { segments: [{ start: 0, end: 2, text: "olá", speakers: ["Ana"] }] };
const session = (id, extra = {}) => ({
  id,
  startedAt: new Date("2026-12-30T14:30:00").getTime(),
  meetName: "Planejamento",
  audioDurationSec: 60.4,
  ...extra,
});

const SENT = { status: DELIVERY.SENT, error: null };
const OFFLINE = { status: DELIVERY.PENDING, error: "O servidor não respondeu.", unreachable: true };
const BUSY = { status: DELIVERY.PENDING, error: "O servidor respondeu 503." };
const REFUSED = { status: DELIVERY.FAILED, error: "O servidor respondeu 401." };

// `answer(payload)` é o servidor. As sessões e as transcrições ficam em memória.
function harness({ sessions = [session("s1")], enabled = true, answer = () => SENT } = {}) {
  const rows = new Map(sessions.map((s) => [s.id, s]));
  const texts = new Map(sessions.map((s) => [s.id, TRANSCRIPT]));
  const h = { rows, texts, posts: [], notices: [], alarm: null, enabled, answer };
  h.delivery = createDelivery({
    notify: (title) => h.notices.push(title),
    loadSettings: async () => ({ delivery: { enabled: h.enabled, url: "https://casa/dither", token: "t" } }),
    db: {
      listSessions: async () => [...rows.values()],
      getTranscript: async (id) => texts.get(id),
      updateSession: async (id, patch) => void rows.set(id, { ...rows.get(id), ...patch }),
    },
    post: async (target, payload) => {
      h.posts.push(payload);
      return h.answer(payload);
    },
    alarms: {
      create: async (name) => void (h.alarm = name),
      clear: async () => void (h.alarm = null),
      get: async () => h.alarm ?? undefined,
    },
  });
  h.status = (id) => rows.get(id).delivery?.status;
  return h;
}

test("o corpo leva o mesmo texto e nome do .txt exportado, com a hora em UTC", () => {
  const s = session("s1");
  const payload = deliveryPayload(s, TRANSCRIPT);
  assert.deepEqual(payload, {
    format: "dither-transcript",
    version: 1,
    id: "s1",
    name: "Planejamento",
    startedAt: new Date(s.startedAt).toISOString(),
    durationSec: 60,
    filename: filenameFor(s, "txt"),
    text: formatTranscript({ ...s, transcript: TRANSCRIPT }),
  });
});

test("transcrição pronta é enviada e não deixa alarme", async () => {
  const h = harness();
  await h.delivery.request("s1");
  assert.deepEqual(h.posts.map((p) => p.id), ["s1"]);
  assert.equal(h.status("s1"), DELIVERY.SENT);
  assert.equal(h.alarm, null);
  assert.deepEqual(h.notices, []);
});

test("desligado, nada sai e a sessão não é marcada", async () => {
  const h = harness({ enabled: false });
  await h.delivery.request("s1");
  assert.deepEqual(h.posts, []);
  assert.equal(h.status("s1"), undefined);
});

test("servidor fora do ar: fica pendente, avisa uma vez e o alarme entrega depois", async () => {
  const h = harness({ answer: () => OFFLINE });
  await h.delivery.request("s1");
  await h.delivery.retry();
  assert.equal(h.status("s1"), DELIVERY.PENDING);
  assert.equal(h.alarm, DELIVERY_ALARM);
  assert.equal(h.notices.length, 1);

  h.answer = () => SENT;
  await h.delivery.retry();
  assert.equal(h.status("s1"), DELIVERY.SENT);
  assert.equal(h.alarm, null);
});

test("recusa definitiva não é repetida sozinha; pedir de novo envia", async () => {
  const h = harness({ answer: () => REFUSED });
  await h.delivery.request("s1");
  await h.delivery.retry();
  assert.equal(h.posts.length, 1);
  assert.equal(h.status("s1"), DELIVERY.FAILED);
  assert.equal(h.alarm, null);
  assert.equal(h.notices.length, 1);

  h.answer = () => SENT;
  await h.delivery.request("s1");
  assert.equal(h.status("s1"), DELIVERY.SENT);
});

test("uma sessão que o servidor não aceita agora não segura as outras; servidor fora do ar, sim", async () => {
  const pending = { delivery: { status: DELIVERY.PENDING, error: null } };
  const sessions = () => [session("a", pending), session("b", pending)];

  const busy = harness({ sessions: sessions(), answer: (p) => (p.id === "a" ? BUSY : SENT) });
  await busy.delivery.retry();
  assert.deepEqual([busy.status("a"), busy.status("b")], [DELIVERY.PENDING, DELIVERY.SENT]);
  assert.equal(busy.alarm, DELIVERY_ALARM);

  const offline = harness({ sessions: sessions(), answer: () => OFFLINE });
  await offline.delivery.retry();
  assert.equal(offline.posts.length, 1);
  assert.equal(offline.alarm, DELIVERY_ALARM);
});

test("transcrição refeita durante o envio da anterior também é enviada", async () => {
  const h = harness();
  let release;
  h.answer = () => new Promise((resolve) => (release = () => resolve(SENT)));
  const first = h.delivery.request("s1");
  while (!release) await new Promise((r) => setImmediate(r));

  h.texts.set("s1", { segments: [{ start: 0, end: 2, text: "corrigido", speakers: ["Ana"] }] });
  const second = h.delivery.request("s1");
  h.answer = () => SENT;
  release();
  await Promise.all([first, second]);
  assert.equal(h.posts.length, 2);
  assert.match(h.posts[1].text, /corrigido/);
});

test("ao acordar, retoma o pendente só se o alarme não existir mais", async () => {
  const sessions = [session("s1", { delivery: { status: DELIVERY.PENDING, error: null } })];
  const h = harness({ sessions });
  h.alarm = DELIVERY_ALARM;
  await h.delivery.resume();
  assert.equal(h.posts.length, 0);
  h.alarm = null;
  await h.delivery.resume();
  assert.equal(h.posts.length, 1);
});

test("postTranscript manda JSON com a chave e sem cookies", async () => {
  let call;
  const ok = async (url, init) => ((call = { url, init }), new Response(null, { status: 202 }));
  assert.deepEqual(await postTranscript({ url: "https://casa/dither", token: "abc" }, { id: "s1" }, ok), SENT);
  assert.equal(call.url, "https://casa/dither");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.credentials, "omit");
  assert.equal(call.init.headers.Authorization, "Bearer abc");
  assert.deepEqual(JSON.parse(call.init.body), { id: "s1" });

  await postTranscript({ url: "https://casa/dither", token: "" }, {}, ok);
  assert.equal("Authorization" in call.init.headers, false);
});

test("postTranscript separa o que passa sozinho do que precisa de conserto", async () => {
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const to = (fetchFn) => postTranscript({ url: "https://casa/dither", token: "" }, {}, fetchFn);
    for (const status of [500, 502, 503, 429, 408]) {
      assert.equal((await to(async () => new Response(null, { status }))).status, DELIVERY.PENDING, String(status));
    }
    for (const status of [400, 401, 403, 404, 413, 422]) {
      assert.equal((await to(async () => new Response(null, { status }))).status, DELIVERY.FAILED, String(status));
    }
    // Com `redirect: "manual"`, o navegador devolve isto em vez de seguir.
    const redirect = await to(async () => ({ ok: false, status: 0, type: "opaqueredirect" }));
    assert.equal(redirect.status, DELIVERY.FAILED);
    const offline = await to(async () => { throw new TypeError("Failed to fetch"); });
    assert.deepEqual(offline, OFFLINE);
  } finally {
    console.warn = origWarn;
  }
});
