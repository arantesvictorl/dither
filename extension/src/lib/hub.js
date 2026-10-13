// O Hugging Face Hub como catálogo: buscar modelos e conferir, ANTES de salvar,
// se o repo escolhido tem os arquivos que a extensão vai pedir.
//
// Por que conferir: um repo errado só falharia no fim da próxima reunião — depois
// de uma hora gravando, no meio da transcrição, com um "HTTP 404" que não diz qual
// arquivo faltou. A API do Hub (`/api/models/{repo}`) lista os arquivos de graça,
// então dá pra dizer na hora, na tela de configurações.
//
// As regras (quais arquivos cada escolha exige) são puras e testáveis; a rede é
// injetada.

import { dtypeFor, SORTFORMER_FILES, diarizeWeightsFor } from "./settings.js";

const HUB = "https://huggingface.co";

export const TRANSCRIPTION = "transcription";
export const DIARIZATION = "diarization";

// O sufixo que o transformers.js v3 põe no nome do arquivo por dtype
// (DEFAULT_DTYPE_SUFFIX_MAPPING em utils/dtypes.js).
const DTYPE_SUFFIX = {
  fp32: "",
  fp16: "_fp16",
  int8: "_int8",
  uint8: "_uint8",
  q8: "_quantized",
  q4: "_q4",
  q4f16: "_q4f16",
  bnb4: "_bnb4",
};

/**
 * Os arquivos que uma escolha vai baixar. Transcrição: o Whisper do transformers.js
 * (encoder + decoder na precisão escolhida). Diarização: o layout do `sortformer.js`.
 */
export function requiredFiles(kind, precision) {
  if (kind === DIARIZATION) {
    const F = SORTFORMER_FILES;
    return [F.embed, ...diarizeWeightsFor(precision).map((w) => F[w]), F.melFilters, F.silence];
  }
  const dtype = dtypeFor(precision);
  return [
    "config.json",
    `onnx/encoder_model${DTYPE_SUFFIX[dtype.encoder_model] ?? ""}.onnx`,
    `onnx/decoder_model_merged${DTYPE_SUFFIX[dtype.decoder_model_merged] ?? ""}.onnx`,
  ];
}

/**
 * O veredito sobre um repo, a partir do que `/api/models/{repo}` devolveu.
 * `{ ok, missing: string[], gated }` — `gated` é repo que exige aceitar termos e
 * login, coisa que a extensão não tem como fazer (não guarda token do Hub).
 */
export function assessRepo(info, kind, precision) {
  const files = new Set((info?.siblings || []).map((s) => s.rfilename));
  const missing = requiredFiles(kind, precision).filter((f) => !files.has(f));
  const gated = Boolean(info?.gated);
  return { ok: missing.length === 0 && !gated, missing, gated };
}

/**
 * Confere o repo no Hub. Devolve `{ ok, missing, gated }`, ou `{ ok: false,
 * notFound: true }`, ou `{ ok: null, error }` quando não deu pra perguntar (sem
 * rede) — "não sei" não pode virar "está errado" e travar quem está offline.
 */
export async function checkRepo(repo, kind, precision, { fetchImpl = fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(`${HUB}/api/models/${repo}`);
  } catch (err) {
    return { ok: null, error: "Não deu para verificar agora (sem internet?). Dá para salvar assim mesmo." };
  }
  // O Hub responde 401 (não 404) pra repo inexistente quando não há login.
  if (res.status === 404 || res.status === 401) return { ok: false, notFound: true, missing: [] };
  if (!res.ok) return { ok: null, error: `O Hugging Face não respondeu (erro ${res.status}). Dá para salvar assim mesmo.` };
  return assessRepo(await res.json(), kind, precision);
}

/** A URL de busca do Hub pra cada tipo de modelo. */
export function searchUrl(kind, query) {
  const q = encodeURIComponent(String(query || "").trim() || (kind === DIARIZATION ? "diarization onnx" : "whisper"));
  const common = `search=${q}&sort=downloads&direction=-1&limit=20`;
  // Transcrição: só o que o transformers.js roda. Diarização: não há filtro que
  // garanta o layout, então busca por nome — e a conferência separa o que serve.
  return kind === DIARIZATION
    ? `${HUB}/api/models?${common}`
    : `${HUB}/api/models?${common}&filter=transformers.js&pipeline_tag=automatic-speech-recognition`;
}

/** Busca no Hub. Devolve `[{ id, downloads }]` — vazio se a rede falhar. */
export async function searchModels(kind, query, { fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(searchUrl(kind, query));
    if (!res.ok) return [];
    const list = await res.json();
    return (Array.isArray(list) ? list : []).map((m) => ({ id: m.id || m.modelId, downloads: m.downloads || 0 })).filter((m) => m.id);
  } catch {
    return [];
  }
}

/** A mensagem pra tela, a partir do veredito. */
export function describeCheck(result, kind) {
  if (result.ok === null) return result.error;
  if (result.notFound) return "Repositório não encontrado (ou é privado).";
  if (result.gated) return "Esse repositório pede login no Hugging Face, e a extensão não consegue baixá-lo.";
  if (result.missing.length) {
    const hint = kind === DIARIZATION
      ? " Ele precisa ter os mesmos arquivos do NealCaren/Nemotron-3-Diarization-ONNX."
      : " Tente outra precisão ou um modelo da onnx-community.";
    return `Não serve: faltam ${result.missing.join(", ")}.${hint}`;
  }
  return "Encontrado. Tem tudo o que precisa.";
}
