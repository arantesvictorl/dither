import test from "node:test";
import assert from "node:assert/strict";
import {
  TRANSCRIPTION, DIARIZATION, requiredFiles, assessRepo, checkRepo, searchUrl, searchModels, describeCheck,
} from "../src/lib/hub.js";

const siblings = (...names) => ({ siblings: names.map((rfilename) => ({ rfilename })) });

test("requiredFiles do Whisper segue a precisão (encoder fp16 + decoder q4 na automática)", () => {
  assert.deepEqual(requiredFiles(TRANSCRIPTION, "auto"), [
    "config.json",
    "onnx/encoder_model_fp16.onnx",
    "onnx/decoder_model_merged_q4.onnx",
  ]);
  assert.deepEqual(requiredFiles(TRANSCRIPTION, "fp32").slice(1), ["onnx/encoder_model.onnx", "onnx/decoder_model_merged.onnx"]);
  assert.equal(requiredFiles(TRANSCRIPTION, "q8")[2], "onnx/decoder_model_merged_quantized.onnx");
});

test("requiredFiles da diarização é o layout do sortformer, com os pesos da precisão", () => {
  assert.deepEqual(requiredFiles(DIARIZATION, "int8"), ["embed.onnx", "step_int8.onnx", "mel_filters.bin", "silence_embeds.bin"]);
  assert.ok(requiredFiles(DIARIZATION, "auto").includes("step.onnx"));
  assert.ok(requiredFiles(DIARIZATION, "auto").includes("step_int8.onnx"));
});

test("assessRepo aprova o repo com tudo e aponta o que falta", () => {
  const full = siblings("embed.onnx", "step.onnx", "step_int8.onnx", "mel_filters.bin", "silence_embeds.bin");
  assert.deepEqual(assessRepo(full, DIARIZATION, "auto"), { ok: true, missing: [], gated: false });

  // Uma conversão com outro layout (um grafo só): não serve, e diz por quê.
  const other = siblings("nemotron-3-diarization.onnx");
  const r = assessRepo(other, DIARIZATION, "int8");
  assert.equal(r.ok, false);
  assert.ok(r.missing.includes("embed.onnx"));
});

test("assessRepo recusa repo que exige login", () => {
  const r = assessRepo({ ...siblings("config.json"), gated: "auto" }, TRANSCRIPTION, "fp32");
  assert.equal(r.gated, true);
  assert.equal(r.ok, false);
});

const res = (status, body) => ({ ok: status < 300, status, json: async () => body });

test("checkRepo consulta /api/models e avalia os arquivos", async () => {
  let url;
  const r = await checkRepo("eu/meu", DIARIZATION, "int8", {
    fetchImpl: async (u) => {
      url = u;
      return res(200, siblings("embed.onnx", "step_int8.onnx", "mel_filters.bin", "silence_embeds.bin"));
    },
  });
  assert.equal(url, "https://huggingface.co/api/models/eu/meu");
  assert.equal(r.ok, true);
});

test("checkRepo distingue repo inexistente de falta de rede", async () => {
  const missing = await checkRepo("eu/nada", TRANSCRIPTION, "auto", { fetchImpl: async () => res(401, {}) });
  assert.equal(missing.ok, false);
  assert.equal(missing.notFound, true);

  // Sem rede não é "errado": é "não sei" — e não pode travar quem está offline.
  const offline = await checkRepo("eu/x", TRANSCRIPTION, "auto", {
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  assert.equal(offline.ok, null);
});

test("searchUrl filtra por transformers.js na transcrição e busca por nome na diarização", () => {
  assert.match(searchUrl(TRANSCRIPTION, "small"), /search=small.*filter=transformers\.js.*pipeline_tag=automatic-speech-recognition/);
  assert.match(searchUrl(TRANSCRIPTION, ""), /search=whisper/);
  assert.doesNotMatch(searchUrl(DIARIZATION, "nemotron"), /filter=/);
});

test("searchModels devolve ids e engole falha de rede", async () => {
  const ok = await searchModels(TRANSCRIPTION, "whisper", {
    fetchImpl: async () => res(200, [{ id: "onnx-community/whisper-base", downloads: 10 }]),
  });
  assert.deepEqual(ok, [{ id: "onnx-community/whisper-base", downloads: 10 }]);
  const fail = await searchModels(TRANSCRIPTION, "x", { fetchImpl: async () => { throw new Error("offline"); } });
  assert.deepEqual(fail, []);
});

test("describeCheck explica o layout exigido quando faltam arquivos de diarização", () => {
  const msg = describeCheck({ ok: false, missing: ["embed.onnx"], gated: false }, DIARIZATION);
  assert.match(msg, /embed\.onnx/);
  assert.match(msg, /NealCaren/);
});
