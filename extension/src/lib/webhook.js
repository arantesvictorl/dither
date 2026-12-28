// Envio automático para um endpoint HTTP (webhook) ao terminar a gravação ou a
// transcrição. Funciona igualmente no Chrome e no Firefox/Zen sem precisar de
// helper nativo do navegador: basta um servidor HTTP (ex.: na rede local ou no
// próprio computador) recebendo `multipart/form-data`.
//
// Mesma regra de ferro do autosave.js: o arquivo no servidor é cópia do que já
// está salvo no IndexedDB. Falha de rede, timeout ou servidor fora do ar NUNCA
// derruba a gravação nem a transcrição — apenas registra no console e na sessão.

import { getChunkBlobs } from "./db.js";
import { formatTranscript, filenameFor, segmentSpeakers } from "./transcript.js";
import { getSettings } from "./settings.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 10_000;

function uniqueSpeakers(transcript) {
  const seen = new Set();
  for (const seg of transcript?.segments || []) {
    for (const sp of segmentSpeakers(seg)) {
      if (sp) seen.add(sp);
    }
  }
  return [...seen];
}

/** Metadados JSON enviados no campo `metadata` do multipart/form-data. */
export function buildMeetingMetadata(session, transcript = null, event = "transcript") {
  const txtName = filenameFor(session, "txt");
  return {
    event,
    sessionId: session?.id ?? null,
    meetName: session?.meetName ?? null,
    meetUrl: session?.meetUrl ?? null,
    startedAt: session?.startedAt ?? null,
    stoppedAt: session?.stoppedAt ?? null,
    finishedAt: session?.finishedAt ?? null,
    audioDurationSec: session?.audioDurationSec ?? null,
    engine: session?.engine ?? null,
    engineModel: session?.engineModel ?? null,
    diarization: session?.diarization ?? null,
    speakers: transcript ? uniqueSpeakers(transcript) : [],
    filenameBase: txtName.replace(/\.txt$/, ""),
  };
}

function headersFor(cfg, extra = {}) {
  const h = { ...extra };
  if (cfg.token) h.Authorization = `Bearer ${cfg.token}`;
  return h;
}

async function postForm(url, form, { token = "", extraHeaders = {}, timeoutMs = DEFAULT_TIMEOUT_MS, fetchFn = fetch } = {}) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: headersFor({ token }, extraHeaders),
      body: form,
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.text()).trim().slice(0, 200);
      } catch {}
      throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
    }
    return res;
  } catch (err) {
    if (err?.name === "AbortError") throw new Error("tempo esgotado ao enviar para o endpoint");
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function loadWebhookConfig(loadSettings) {
  try {
    const cfg = (await loadSettings()).webhook;
    if (!cfg?.enabled || !cfg.url || !/^https?:\/\//i.test(cfg.url)) return null;
    return cfg;
  } catch (err) {
    console.error("[dither] webhook: não deu pra ler as configurações:", err);
    return null;
  }
}

/**
 * Envia o áudio (.webm) ao parar a gravação, quando habilitado.
 * Nunca propaga exceção: devolve `{ sent, error? }`.
 */
export async function webhookAudio(session, deps = {}) {
  const { loadSettings = getSettings, loadChunks = getChunkBlobs, fetchFn = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = deps;
  if (!session) return { sent: false };
  const cfg = await loadWebhookConfig(loadSettings);
  if (!cfg?.audio) return { sent: false };

  const blobs = await loadChunks(session.id).catch(() => []);
  if (!blobs.length) {
    console.warn("[dither] webhook: sem áudio pra enviar");
    return { sent: false };
  }

  const audioBlob = new Blob(blobs, { type: blobs[0].type || "audio/webm" });
  const form = new FormData();
  form.append("metadata", JSON.stringify(buildMeetingMetadata(session, null, "audio")));
  form.append("audio", audioBlob, filenameFor(session, "webm"));

  try {
    await postForm(cfg.url, form, { token: cfg.token, fetchFn, timeoutMs });
    console.log(`[dither] webhook: áudio enviado para ${cfg.url}`);
    return { sent: true };
  } catch (err) {
    console.error(`[dither] webhook: falhou ao enviar áudio para ${cfg.url}:`, err);
    return { sent: false, error: String(err?.message || err) };
  }
}

/**
 * Envia a transcrição (.txt) e/ou dados de alinhamento (.alignment.json) ao
 * concluir a transcrição. Nunca propaga exceção: devolve `{ sent, error? }`.
 */
export async function webhookTranscript(session, transcript, alignmentRecord = null, deps = {}) {
  const { loadSettings = getSettings, fetchFn = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = deps;
  if (!session) return { sent: false };
  const cfg = await loadWebhookConfig(loadSettings);
  if (!cfg) return { sent: false };

  const wantTxt = Boolean(cfg.transcript && transcript);
  const wantAlign = Boolean(cfg.alignment && alignmentRecord);
  if (!wantTxt && !wantAlign) return { sent: false };

  const form = new FormData();
  form.append("metadata", JSON.stringify(buildMeetingMetadata(session, transcript, "transcript")));
  if (wantTxt) {
    const text = formatTranscript({ ...session, transcript });
    form.append("transcript", new Blob([text], { type: "text/plain;charset=utf-8" }), filenameFor(session, "txt"));
  }
  if (wantAlign) {
    form.append(
      "alignment",
      new Blob([JSON.stringify(alignmentRecord)], { type: "application/json" }),
      filenameFor(session, "alignment.json")
    );
  }

  try {
    await postForm(cfg.url, form, { token: cfg.token, fetchFn, timeoutMs });
    console.log(`[dither] webhook: transcrição enviada para ${cfg.url}`);
    return { sent: true };
  } catch (err) {
    console.error(`[dither] webhook: falhou ao enviar transcrição para ${cfg.url}:`, err);
    return { sent: false, error: String(err?.message || err) };
  }
}

/**
 * Testa o endpoint configurado enviando um POST leve com `event: "test"`.
 * Devolve `{ ok: true, ms }` ou `{ ok: false, error }`.
 */
export async function probeWebhook(settings, { fetchFn = fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const cfg = settings?.webhook;
  if (!cfg?.url || !/^https?:\/\//i.test(cfg.url)) {
    return { ok: false, error: "Informe uma URL válida começando com http:// ou https://." };
  }
  const form = new FormData();
  form.append("metadata", JSON.stringify({ event: "test", test: true }));
  const t0 = Date.now();
  try {
    await postForm(cfg.url, form, {
      token: cfg.token,
      extraHeaders: { "X-Dither-Test": "1" },
      fetchFn,
      timeoutMs,
    });
    return { ok: true, ms: Date.now() - t0 };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}
