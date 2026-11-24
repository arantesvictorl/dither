// O App (companheiro para Mac): um programa à parte, opcional, que a extensão
// alimenta por HTTP em 127.0.0.1. Ele mostra tudo o que a extensão faz e libera
// o que o navegador não deixa: gravar os arquivos em qualquer pasta do disco e
// cruzar as reuniões com o Google Agenda.
//
// A regra que este módulo existe para garantir: **a extensão funciona igual sem
// o App**. Por isso
//   - nada aqui é chamado enquanto o usuário não parear (`isLinked`);
//   - toda chamada tem prazo curto e devolve `null` em vez de estourar;
//   - ninguém no caminho da gravação espera por uma resposta daqui.
//
// O protocolo (v1) está documentado em mac/README.md. O token do pareamento fica
// em `chrome.storage.local`, nunca em `sync`, pelo mesmo motivo das API keys.

import { meetingCode } from "./meet.js";
import { resolveSpeakers } from "./transcript.js";

export const DEFAULT_PORT = 47823;
export const PROTOCOL = 1;
/** O que pedir em `permissions.request`: match pattern não tem porta. */
export const HOST_PATTERN = "http://127.0.0.1/*";

const KEY = "companion";
const SYNCED_KEY = "companionSynced";

export const DEFAULTS = Object.freeze({
  enabled: false,
  port: DEFAULT_PORT,
  token: "",
  pairedAt: null,
  // O último `state` que o App devolveu: pasta, formatos e agenda. É cache —
  // serve pro popup e pro nome da reunião sem ir à rede.
  state: null,
  lastSeenAt: null,
});

export function normalize(raw = {}) {
  const port = Number(raw?.port);
  return {
    enabled: Boolean(raw?.enabled),
    port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_PORT,
    token: typeof raw?.token === "string" ? raw.token : "",
    pairedAt: Number.isFinite(raw?.pairedAt) ? raw.pairedAt : null,
    state: raw?.state && typeof raw.state === "object" ? raw.state : null,
    lastSeenAt: Number.isFinite(raw?.lastSeenAt) ? raw.lastSeenAt : null,
  };
}

/** Pareado e ligado: só aí a extensão fala com o App. */
export function isLinked(cfg) {
  return Boolean(cfg?.enabled && cfg?.token);
}

export function baseUrl(port = DEFAULT_PORT) {
  return `http://127.0.0.1:${port}`;
}

export async function getCompanion() {
  try {
    const stored = await chrome.storage.local.get(KEY);
    return normalize(stored[KEY]);
  } catch {
    return normalize();
  }
}

export async function saveCompanion(patch) {
  const next = normalize({ ...(await getCompanion()), ...patch });
  await chrome.storage.local.set({ [KEY]: next });
  return next;
}

export function onCompanionChanged(cb) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[KEY]) cb(normalize(changes[KEY].newValue));
  });
}

// === Cliente HTTP ===

const TIMEOUT_MS = 4000;
// O áudio de uma reunião longa são dezenas de MB atravessando o loopback e
// sendo escritos em disco do outro lado.
const UPLOAD_TIMEOUT_MS = 120_000;

/**
 * `load` devolve a configuração atual (porta + token) a cada chamada, então o
 * cliente não guarda credencial velha. Todo método devolve o JSON da resposta,
 * ou `null` se o App não respondeu, recusou ou demorou demais.
 */
export function createClient({ load = getCompanion, fetchFn = (...a) => fetch(...a) } = {}) {
  async function request(method, path, { body, json, auth = true, timeout = TIMEOUT_MS, port } = {}) {
    let cfg;
    try {
      cfg = await load();
    } catch {
      return null;
    }
    if (auth && !cfg?.token) return null;
    const headers = {};
    if (auth) headers.Authorization = `Bearer ${cfg.token}`;
    let payload = body;
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(json);
    } else if (body?.type) {
      headers["Content-Type"] = body.type;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetchFn(`${baseUrl(port ?? cfg?.port)}${path}`, {
        method,
        headers,
        body: payload,
        signal: ctrl.signal,
        cache: "no-store",
      });
      if (!res.ok) return { ok: false, status: res.status };
      const data = await res.json().catch(() => ({}));
      return { ok: true, status: res.status, ...data };
    } catch {
      return null; // App fechado, porta errada, prazo estourado: tudo normal
    } finally {
      clearTimeout(timer);
    }
  }

  const ok = (res) => (res?.ok ? res : null);

  return {
    ping: async (port) => ok(await request("GET", "/v1/ping", { auth: false, port })),
    requestPair: async (info, port) => ok(await request("POST", "/v1/pair", { auth: false, json: info, port })),
    pollPair: async (requestId, port) =>
      ok(await request("GET", `/v1/pair/${encodeURIComponent(requestId)}`, { auth: false, port })),
    // Estes devolvem a resposta crua (com `status`) porque quem chama precisa
    // distinguir "App fechado" (null) de "token revogado" (401).
    state: () => request("GET", "/v1/state"),
    pushStatus: (status) => request("PUT", "/v1/status", { json: status }),
    putSession: (id, record) => request("PUT", `/v1/sessions/${encodeURIComponent(id)}`, { json: record }),
    putTranscript: (id, payload) =>
      request("PUT", `/v1/sessions/${encodeURIComponent(id)}/transcript`, { json: payload, timeout: UPLOAD_TIMEOUT_MS }),
    putAudio: (id, blob) =>
      request("PUT", `/v1/sessions/${encodeURIComponent(id)}/audio`, { body: blob, timeout: UPLOAD_TIMEOUT_MS }),
  };
}

// === Pareamento ===
//
// A extensão pede, o App mostra o pedido com um código curto, a pessoa confere
// que é o mesmo código nos dois lados e aprova no App. Só então o token desce.
// Ninguém copia e cola segredo.

export const PAIR_POLL_MS = 1000;

/**
 * Conduz o pareamento até o fim. `onCode(code)` é chamado assim que o App
 * devolve o código, pra tela mostrar. Resolve com
 * `{ ok: true, token }` ou `{ ok: false, reason }`, onde reason é
 * "offline" | "denied" | "expired" | "cancelled".
 */
export async function pair({
  client,
  port = DEFAULT_PORT,
  info = {},
  onCode = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  cancelled = () => false,
  maxPolls = 150,
}) {
  const req = await client.requestPair(info, port);
  if (!req?.requestId) return { ok: false, reason: "offline" };
  onCode(req.code);
  for (let i = 0; i < maxPolls; i++) {
    await sleep(PAIR_POLL_MS);
    if (cancelled()) return { ok: false, reason: "cancelled" };
    const res = await client.pollPair(req.requestId, port);
    if (!res) return { ok: false, reason: "offline" };
    if (res.status === "approved" && res.token) return { ok: true, token: res.token };
    if (res.status === "denied") return { ok: false, reason: "denied" };
    if (res.status === "expired") return { ok: false, reason: "expired" };
  }
  return { ok: false, reason: "expired" };
}

// === O que vai para o App ===

/** O registro da Sessão, sem o que só interessa à extensão (diário da captura). */
export function sessionRecord(session) {
  const pick = [
    "id", "meetUrl", "meetName", "startedAt", "audioStartedAt", "stoppedAt", "finishedAt",
    "status", "error", "stopReason", "stopDetail", "audioDurationSec", "segmentCount",
    "engine", "engineModel", "engineProvider", "diarization", "uniqueSpeakerCount",
  ];
  const out = {};
  for (const k of pick) if (session[k] !== undefined && session[k] !== null) out[k] = session[k];
  out.meetingCode = meetingCode(session.meetUrl || "") || null;
  return out;
}

/** Muda quando algo que o App mostra mudou. */
export function metaFingerprint(session) {
  return JSON.stringify(sessionRecord(session));
}

/**
 * A transcrição como o App a recebe: cada trecho já com quem falou resolvido
 * (a herança de voz dentro do turno mora em `resolveSpeakers`, e reescrevê-la
 * em Swift seria ter a mesma regra em dois lugares).
 */
export function transcriptPayload(session, transcript) {
  const segments = transcript?.segments || [];
  const speakers = resolveSpeakers(segments);
  return {
    session: sessionRecord(session),
    transcript: {
      text: transcript?.text || "",
      segments: segments.map((s, i) => ({
        start: s.start || 0,
        end: s.end ?? s.start ?? 0,
        text: String(s.text || "").trim(),
        speakers: speakers[i],
      })),
    },
  };
}

// === Sincronização ===
//
// A extensão é a dona dos dados; o App é um espelho. Em vez de avisar o App a
// cada mudança (e perder as que aconteceram com ele fechado), uma reconciliação
// compara o que existe com o que já foi enviado e manda a diferença. Roda depois
// de cada evento que importa e de minuto em minuto; reunião gravada com o App
// fechado sobe na próxima vez que ele abrir.

const DONE = "done";
const RECORDING = "recording";
export const AUDIO_RETRY_MS = 10 * 60 * 1000;

/**
 * O que falta mandar. Puro: recebe as Sessões, o que já foi enviado
 * (`{ [id]: { meta, transcript, audio } }`) e a configuração.
 * Devolve ações na ordem em que devem sair, da Sessão mais antiga pra mais nova.
 */
export function planSync(sessions, synced = {}, cfg = {}, now = Date.now()) {
  const save = cfg.state?.save;
  const wantAudio = Boolean(save?.enabled && save?.audio);
  const actions = [];
  const ordered = [...sessions].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  for (const s of ordered) {
    const sent = synced[s.id] || {};
    if (metaFingerprint(s) !== sent.meta) actions.push({ type: "meta", id: s.id });
    if (s.status === DONE && s.finishedAt && sent.transcript !== s.finishedAt) {
      actions.push({ type: "transcript", id: s.id });
    }
    // Só o áudio do que foi gravado depois do pareamento: conectar o App não
    // pode disparar o envio de meses de reuniões antigas.
    const afterPairing = cfg.pairedAt != null && (s.startedAt || 0) >= cfg.pairedAt;
    // Um envio que o App não conseguiu gravar (pasta fora do ar) espera um
    // pouco antes de tentar de novo: são dezenas de MB a cada tentativa.
    const waiting = sent.audioRetryAt != null && now < sent.audioRetryAt;
    if (wantAudio && afterPairing && s.status !== RECORDING && !sent.audio && !waiting) {
      actions.push({ type: "audio", id: s.id });
    }
  }
  return actions;
}

/** O que guardar de `synced` depois que as Sessões `ids` deixaram de existir. */
export function pruneSynced(synced, ids) {
  const keep = new Set(ids);
  return Object.fromEntries(Object.entries(synced || {}).filter(([id]) => keep.has(id)));
}

/**
 * A reconciliação. `deps` são as leituras do banco e o cliente — em produção o
 * background passa os de verdade; num teste, fakes.
 *
 * Uma de cada vez: duas rodando juntas mandariam o mesmo áudio duas vezes. Um
 * pedido que chega no meio marca "roda de novo ao terminar".
 */
export function createSync({
  client,
  load = getCompanion,
  save = saveCompanion,
  listSessions,
  getTranscript,
  getChunkBlobs,
  loadSynced = defaultLoadSynced,
  storeSynced = defaultStoreSynced,
  now = () => Date.now(),
}) {
  let running = null;
  let again = false;

  async function run() {
    const cfg = await load();
    if (!isLinked(cfg)) return { ran: false, reason: "unlinked" };

    // O `state` vem primeiro: é ele que diz se o App quer o áudio, e uma
    // resposta 401 aqui significa que o pareamento foi revogado do outro lado.
    const state = await client.state();
    if (!state) return { ran: false, reason: "offline" };
    if (!state.ok) {
      if (state.status === 401) await save({ enabled: false, token: "", state: null });
      return { ran: false, reason: state.status === 401 ? "revoked" : "refused" };
    }
    const { ok: _ok, status: _status, ...appState } = state;
    const fresh = await save({ state: appState, lastSeenAt: now() });

    const sessions = await listSessions();
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const synced = pruneSynced(await loadSynced(), byId.keys());
    let sent = 0;

    for (const action of planSync(sessions, synced, fresh, now())) {
      const s = byId.get(action.id);
      const entry = (synced[s.id] ||= {});
      let res = null;
      if (action.type === "meta") {
        res = await client.putSession(s.id, sessionRecord(s));
        if (res?.ok) entry.meta = metaFingerprint(s);
      } else if (action.type === "transcript") {
        const transcript = await getTranscript(s.id).catch(() => null);
        if (!transcript) continue;
        res = await client.putTranscript(s.id, transcriptPayload(s, transcript));
        if (res?.ok) entry.transcript = s.finishedAt;
      } else if (action.type === "audio") {
        const blobs = await getChunkBlobs(s.id).catch(() => []);
        if (!blobs.length) {
          entry.audio = true; // sem áudio gravado: não há o que mandar, nunca
          continue;
        }
        const blob = new Blob(blobs, { type: blobs[0].type || "audio/webm" });
        res = await client.putAudio(s.id, blob);
        // "Enviado" é o arquivo gravado do outro lado (`path`), não um 200: o
        // App não guarda cópia do áudio, então o que ele não gravou tem que
        // subir de novo. 404 é a reunião removida no App, e aí é definitivo.
        if (res?.ok && res.path) {
          entry.audio = true;
          delete entry.audioRetryAt;
        } else if (res?.status === 404) {
          entry.audio = true;
        } else if (res) {
          entry.audioRetryAt = now() + AUDIO_RETRY_MS;
          res = { ok: false, status: res.status };
        }
      }
      if (res === null) break; // o App sumiu no meio: o resto fica pra próxima
      if (res.ok) sent++;
    }
    await storeSynced(synced);
    return { ran: true, sent };
  }

  async function syncNow() {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      let result;
      try {
        do {
          again = false;
          result = await run();
        } while (again);
      } catch (err) {
        // Nada daqui pode vazar pra quem chamou: o App é opcional.
        console.warn("[meet-whisper] sincronização com o App falhou:", err?.message || err);
        result = { ran: false, reason: "error" };
      } finally {
        running = null;
      }
      return result;
    })();
    return running;
  }

  return { syncNow };
}

async function defaultLoadSynced() {
  try {
    return (await chrome.storage.local.get(SYNCED_KEY))[SYNCED_KEY] || {};
  } catch {
    return {};
  }
}

function defaultStoreSynced(synced) {
  return chrome.storage.local.set({ [SYNCED_KEY]: synced }).catch(() => {});
}

/** Esquece o que já foi enviado: um App novo (ou reinstalado) recebe tudo de novo. */
export function resetSynced() {
  return chrome.storage.local.remove(SYNCED_KEY).catch(() => {});
}

// === Agenda ===

// Quanto antes do horário marcado ainda conta como "esta reunião": gente entra
// adiantada. Depois do fim vale a mesma folga — reunião estoura.
const EVENT_SLACK_MS = 30 * 60 * 1000;

/**
 * O evento da agenda que corresponde a uma reunião, pelo código do Meet. Uma
 * reunião recorrente usa o mesmo código toda semana, então entre os candidatos
 * vale o que está acontecendo em `at` — ou o mais próximo dele.
 */
export function eventForMeeting(events, code, at = Date.now()) {
  if (!code || !Array.isArray(events)) return null;
  let best = null;
  let bestDist = Infinity;
  for (const ev of events) {
    if (ev?.meetingCode !== code) continue;
    if (at < ev.start - EVENT_SLACK_MS || at > ev.end + EVENT_SLACK_MS) continue;
    const dist = Math.abs(at - ev.start);
    if (dist < bestDist) {
      best = ev;
      bestDist = dist;
    }
  }
  return best;
}

/** As próximas reuniões com link do Meet, da mais próxima em diante. */
export function upcomingEvents(events, at = Date.now(), limit = 3) {
  if (!Array.isArray(events)) return [];
  return events
    .filter((ev) => /^https:\/\/meet\.google\.com\//.test(ev?.meetUrl || "") && ev.end > at)
    .sort((a, b) => a.start - b.start)
    .slice(0, limit);
}

// === Status ao vivo ===

/** O que o App mostra enquanto a extensão trabalha. */
export function liveStatus({ snapshot, meetUrl = null, meetingName = null, modelProgress = null, browser, version }) {
  return {
    protocol: PROTOCOL,
    browser,
    extensionVersion: version,
    recording: Boolean(snapshot?.recording),
    sessionId: snapshot?.recording ? snapshot.sessionId : null,
    startedAt: snapshot?.recording ? snapshot.startedAt : null,
    meetingCode: meetingCode(meetUrl || "") || null,
    meetingName: meetingName || null,
    activeSpeakers: snapshot?.recording ? snapshot.activeSpeakers || [] : [],
    modelProgress: modelProgress || null,
  };
}

// === O elo ===
//
// O que o background usa: três verbos, nenhum deles estoura e nenhum precisa ser
// esperado. `pulse` acompanha o heartbeat da aba (1/s) e por isso é contido por
// tempo ANTES de ler a configuração — sem App pareado, o custo é uma comparação.

export const PULSE_RECORDING_MS = 5_000;
export const PULSE_IDLE_MS = 30_000;

export function createLink({
  client,
  sync,
  buildStatus,
  load = getCompanion,
  save = saveCompanion,
  now = () => Date.now(),
}) {
  let lastPulseAt = -Infinity;

  async function pushStatus() {
    const cfg = await load();
    if (!isLinked(cfg)) return null;
    const res = await client.pushStatus(await buildStatus());
    if (res?.ok) {
      const { ok: _ok, status: _status, ...state } = res;
      await save({ state, lastSeenAt: now() });
    } else if (res?.status === 401) {
      await save({ enabled: false, token: "", state: null });
    }
    return res;
  }

  const quiet = (p) =>
    Promise.resolve(p).catch((err) => {
      console.warn("[meet-whisper] o App não recebeu o status:", err?.message || err);
      return null;
    });

  return {
    /** Sinal de vida. Sai no máximo a cada 5 s gravando, 30 s parado. */
    pulse({ recording = false } = {}) {
      const gap = recording ? PULSE_RECORDING_MS : PULSE_IDLE_MS;
      if (now() - lastPulseAt < gap) return Promise.resolve(null);
      lastPulseAt = now();
      return quiet(pushStatus());
    },

    /** Algo mudou (começou, parou, transcreveu): status na hora e reconciliação. */
    changed() {
      lastPulseAt = now();
      return quiet(pushStatus().then(() => sync.syncNow()));
    },

    /** O título que a agenda dá a esta reunião, ou null. Só lê o cache. */
    async eventTitle(meetUrl, at = now()) {
      try {
        const cfg = await load();
        if (!isLinked(cfg)) return null;
        const ev = eventForMeeting(cfg.state?.calendar?.events, meetingCode(meetUrl || ""), at);
        return ev?.title || null;
      } catch {
        return null;
      }
    },
  };
}
