import test from "node:test";
import assert from "node:assert/strict";
import {
  LOCAL, API, DEFAULT_MODEL,
  normalize, resolveApi, endpointOf, authHeadersFor, isoLanguage, problemsWith, isUsable, dtypeFor,
  sanitizeFolder, downloadPath, MEET_DIARIZATION, DEFAULT_DIARIZE_MODEL, diarizerRuntime, diarizeWeightsFor,
  resolveDiarizeApi, diarizesInTranscription, sendsAudioOut, builtInSpeakers, modelHasSpeakers,
} from "../src/lib/settings.js";

test("normalize devolve os defaults quando não há nada salvo", () => {
  const s = normalize();
  assert.equal(s.engine, LOCAL);
  assert.equal(s.local.model, DEFAULT_MODEL);
  assert.equal(s.local.precision, "auto");
  assert.equal(s.language, "portuguese");
});

// O storage pode ter sido escrito por uma versão antiga, ou por alguém curioso no
// DevTools. Nada disso pode derrubar a extensão.
test("normalize sobrevive a lixo no storage", () => {
  const s = normalize({
    engine: "quantum",
    local: { precision: "fp64" },
    api: { provider: "inexistente", uploadLimitMb: 9999 },
  });
  assert.equal(s.engine, LOCAL);
  assert.equal(s.local.precision, "auto");
  assert.equal(s.api.provider, "custom"); // provedor desconhecido cai no custom
  assert.equal(s.api.uploadLimitMb, 500); // clampado no teto
});

test("normalize clampa o limite de envio pra baixo também", () => {
  assert.equal(normalize({ api: { uploadLimitMb: 0 } }).api.uploadLimitMb, 1);
  assert.equal(normalize({ api: { uploadLimitMb: "abc" } }).api.uploadLimitMb, 24);
});

// Guardar a URL do preset no storage congelaria a escolha: trocar de provedor
// depois não mudaria nada, porque o campo já estaria preenchido.
test("resolveApi cai no preset quando o usuário não digitou nada", () => {
  const api = resolveApi({ engine: API, api: { provider: "groq", apiKey: "k" } });
  assert.equal(api.baseUrl, "https://api.groq.com/openai/v1");
  assert.equal(api.model, "whisper-large-v3-turbo");
});

test("resolveApi respeita o que o usuário digitou", () => {
  const api = resolveApi({
    engine: API,
    api: { provider: "groq", baseUrl: "http://localhost:8000/v1", model: "meu-whisper" },
  });
  assert.equal(api.baseUrl, "http://localhost:8000/v1");
  assert.equal(api.model, "meu-whisper");
});

test("endpointOf monta a rota a partir da base", () => {
  assert.equal(endpointOf("https://api.openai.com/v1"), "https://api.openai.com/v1/audio/transcriptions");
  assert.equal(endpointOf("https://api.openai.com/v1/"), "https://api.openai.com/v1/audio/transcriptions");
});

// O erro mais fácil de cometer: colar a rota inteira e receber
// /audio/transcriptions/audio/transcriptions, que dá 404 sem explicar por quê.
test("endpointOf não duplica a rota quando ela já veio colada", () => {
  assert.equal(
    endpointOf("https://api.openai.com/v1/audio/transcriptions"),
    "https://api.openai.com/v1/audio/transcriptions"
  );
});

// O Azure exige ?api-version= — cortar a query junto com a barra final mataria a
// chamada com um erro que não fala de URL nenhuma.
test("endpointOf preserva a query string (Azure)", () => {
  assert.equal(
    endpointOf("https://r.openai.azure.com/openai/v1?api-version=preview"),
    "https://r.openai.azure.com/openai/v1/audio/transcriptions?api-version=preview"
  );
});

test("endpointOf devolve vazio quando não há base", () => {
  assert.equal(endpointOf(""), "");
  assert.equal(endpointOf(null), "");
});

// A API quer ISO-639-1; o transformers.js quer o nome por extenso. Mandar
// "portuguese" pra OpenAI responde 400.
test("isoLanguage traduz o nome do idioma pro código da API", () => {
  assert.equal(isoLanguage("portuguese"), "pt");
  assert.equal(isoLanguage("english"), "en");
  assert.equal(isoLanguage("pt"), "pt");
  assert.equal(isoLanguage("pt-BR"), "pt");
  assert.equal(isoLanguage("klingon"), "");
});

test("authHeadersFor usa Bearer, e api-key no Azure", () => {
  assert.deepEqual(authHeadersFor({ apiKey: "k", authHeader: "bearer" }), { Authorization: "Bearer k" });
  assert.deepEqual(authHeadersFor({ apiKey: "k", authHeader: "api-key" }), { "api-key": "k" });
  assert.deepEqual(authHeadersFor({ apiKey: "", authHeader: "bearer" }), {});
});

test("problemsWith aprova o padrão de fábrica", () => {
  assert.deepEqual(problemsWith(normalize()), []);
  assert.ok(isUsable(normalize()));
});

test("problemsWith recusa um modelo local que não é organização/modelo", () => {
  const problems = problemsWith({ engine: LOCAL, local: { model: "whisper-base" } });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /organização\/modelo/);
});

test("problemsWith cobra URL, key e modelo quando o motor é a API", () => {
  const problems = problemsWith({ engine: API, api: { provider: "custom" } });
  assert.equal(problems.length, 3);
});

test("problemsWith aceita a API completa", () => {
  const settings = { engine: API, api: { provider: "openai", apiKey: "sk-teste" } };
  assert.deepEqual(problemsWith(settings), []); // URL e modelo vêm do preset
});

test("problemsWith recusa uma URL sem esquema", () => {
  const problems = problemsWith({
    engine: API,
    api: { provider: "custom", baseUrl: "localhost:8000/v1", apiKey: "k", model: "m" },
  });
  assert.match(problems[0], /https:\/\//);
});

test("dtypeFor mantém fp16 + q4 como o padrão de sempre", () => {
  assert.deepEqual(dtypeFor("auto"), { encoder_model: "fp16", decoder_model_merged: "q4" });
  assert.deepEqual(dtypeFor("fp32"), { encoder_model: "fp32", decoder_model_merged: "fp32" });
});

// === Automação da gravação ===

// O storage escrito por versões ANTERIORES a esses campos não pode mudar o
// comportamento de quem atualizou: transcrever ao parar sempre foi o padrão.
test("autoTranscribe é true por padrão, inclusive pra storage antigo sem o campo", () => {
  assert.equal(normalize().autoTranscribe, true);
  assert.equal(normalize({ engine: LOCAL, language: "portuguese" }).autoTranscribe, true);
  assert.equal(normalize({ autoTranscribe: false }).autoTranscribe, false);
});

// Entrar na reunião já grava. Quem desligou continua com desligado: o `false`
// salvo não pode ser atropelado pelo padrão novo.
test("autoStart é true por padrão, e o false que o usuário salvou é respeitado", () => {
  assert.equal(normalize().autoStart, true);
  assert.equal(normalize({ engine: LOCAL }).autoStart, true);
  assert.equal(normalize({ autoStart: false }).autoStart, false);
  assert.equal(normalize({ autoStart: true }).autoStart, true);
});

// O aviso na página sempre disse "clique no ícone pra gravar" — o default true
// é o que torna isso verdade. Storage antigo sem o campo também liga.
test("panelMode: ao lado por padrão, e o valor salvo é respeitado", () => {
  assert.equal(normalize().panelMode, "side");
  assert.equal(normalize({ engine: LOCAL }).panelMode, "side");
  for (const mode of ["side", "off"]) assert.equal(normalize({ panelMode: mode }).panelMode, mode);
  // O cartão flutuante deixou de existir: quem o tinha escolhido ganha a coluna.
  assert.equal(normalize({ panelMode: "float" }).panelMode, "side");
  assert.equal(normalize({ panelMode: "esquerda" }).panelMode, "side");
});

test("panelMode: a chave antiga inCallPanel migra, e some do que é salvo", () => {
  assert.equal(normalize({ inCallPanel: true }).panelMode, "side");
  assert.equal(normalize({ inCallPanel: false }).panelMode, "off");
  // O valor novo manda quando os dois existem.
  assert.equal(normalize({ inCallPanel: false, panelMode: "side" }).panelMode, "side");
  assert.equal("inCallPanel" in normalize({ inCallPanel: false }), false);
  assert.equal(normalize(normalize({ inCallPanel: false })).panelMode, "off");
});

test("oneClickStart é true por padrão, inclusive pra storage antigo", () => {
  assert.equal(normalize().oneClickStart, true);
  assert.equal(normalize({ engine: LOCAL }).oneClickStart, true);
  assert.equal(normalize({ oneClickStart: false }).oneClickStart, false);
});

// === Salvamento automático ===

test("autoSave é desligado por padrão, com a pasta padrão", () => {
  const a = normalize().autoSave;
  assert.equal(a.enabled, false);
  assert.equal(a.folder, "Dither");
  assert.equal(a.audio, true);
  assert.equal(a.transcript, true);
  assert.equal(a.alignment, false);
});

test("autoSave guarda o pedido do registro do alinhamento", () => {
  assert.equal(normalize({ autoSave: { alignment: true } }).autoSave.alignment, true);
});

// Ligado sem nenhum arquivo marcado seria um botão que não faz nada: o texto
// (o barato, e o que se procura depois) volta sozinho.
test("autoSave com os dois arquivos desmarcados religa a transcrição", () => {
  const a = normalize({ autoSave: { enabled: true, audio: false, transcript: false } }).autoSave;
  assert.equal(a.transcript, true);
  assert.equal(a.audio, false);
});

test("autoSave respeita desmarcar só um dos dois", () => {
  const soAudio = normalize({ autoSave: { audio: true, transcript: false } }).autoSave;
  assert.equal(soAudio.audio, true);
  assert.equal(soAudio.transcript, false);
  const soTexto = normalize({ autoSave: { audio: false, transcript: true } }).autoSave;
  assert.equal(soTexto.audio, false);
  assert.equal(soTexto.transcript, true);
});

// === Envio ===

test("o envio é desligado por padrão e guarda endereço e chave sem espaços", () => {
  assert.deepEqual(normalize().delivery, { enabled: false, url: "", token: "" });
  const { delivery } = normalize({ delivery: { enabled: true, url: " https://casa.ts.net/dither ", token: " abc " } });
  assert.deepEqual(delivery, { enabled: true, url: "https://casa.ts.net/dither", token: "abc" });
});

test("problemsWith cobra um endereço completo só com o envio ligado", () => {
  for (const url of ["", "casa.ts.net/dither", "ftp://casa/dither", "https://eu:senha@casa/dither"]) {
    assert.match(problemsWith({ delivery: { enabled: true, url } })[0], /Envio/, url);
    assert.deepEqual(problemsWith({ delivery: { enabled: false, url } }), []);
  }
  assert.deepEqual(problemsWith({ delivery: { enabled: true, url: "http://localhost:8000/dither" } }), []);
});

// === Pasta do salvamento ===
// `downloads.download` recusa caminho absoluto e `..` — e recusa em SILÊNCIO (o
// download falha inteiro). Sanear até uma subpasta válida é o que garante que a
// gravação sai, mesmo quando o usuário digita um caminho do Windows.

test("sanitizeFolder aceita subpastas normais", () => {
  assert.equal(sanitizeFolder("Dither"), "Dither");
  assert.equal(sanitizeFolder("Trabalho/Reuniões"), "Trabalho/Reuniões");
  assert.equal(sanitizeFolder("com espaço e acento é ok"), "com espaço e acento é ok");
});

test("sanitizeFolder poda caminho absoluto e travessia", () => {
  assert.equal(sanitizeFolder("/etc/passwd"), "etc/passwd");
  assert.equal(sanitizeFolder("../../secret"), "secret");
  assert.equal(sanitizeFolder(".."), "");
  assert.equal(sanitizeFolder("a/../b"), "a/b");
});

test("sanitizeFolder converte caminho de Windows em subpasta", () => {
  assert.equal(sanitizeFolder("C:\\Reuniões\\2026"), "C/Reuniões/2026");
});

test("sanitizeFolder remove os caracteres que quebram no Windows", () => {
  assert.equal(sanitizeFolder("com:dois*pontos?"), "comdoispontos");
  assert.equal(sanitizeFolder('aspas"e<setas>'), "aspasesetas");
  // Ponto/espaço no fim do segmento quebram no Windows; ponto no início vira
  // pasta oculta no Unix sem o usuário perceber.
  assert.equal(sanitizeFolder(".hidden"), "hidden");
  assert.equal(sanitizeFolder("trailing. "), "trailing");
});

test("sanitizeFolder colapsa separadores repetidos e vazios", () => {
  assert.equal(sanitizeFolder("a//b///c"), "a/b/c");
  assert.equal(sanitizeFolder("   "), "");
  assert.equal(sanitizeFolder(""), "");
  assert.equal(sanitizeFolder(null), "");
});

test("sanitizeFolder corta no separador ao estourar o limite — sem segmento pela metade", () => {
  const longo = "Reuniões/" + "y".repeat(150);
  assert.equal(sanitizeFolder(longo), "Reuniões");
  const semSeparador = "x".repeat(200);
  assert.equal(sanitizeFolder(semSeparador).length, 120);
});

test("downloadPath junta pasta e arquivo — e sem pasta vai direto pra Downloads", () => {
  assert.equal(downloadPath("Dither", "a.webm"), "Dither/a.webm");
  assert.equal(downloadPath("", "a.webm"), "a.webm");
  assert.equal(downloadPath("../x", "a.webm"), "x/a.webm");
});

test("normalize saneia a pasta do autoSave ao entrar", () => {
  assert.equal(normalize({ autoSave: { folder: "C:\\Reuniões" } }).autoSave.folder, "C/Reuniões");
});

// === Diarização ===

test("normalize liga a diarização por modelo local por padrão", () => {
  const s = normalize();
  assert.equal(s.diarization.method, LOCAL);
  assert.equal(s.diarization.local.model, DEFAULT_DIARIZE_MODEL);
  assert.equal(s.diarization.local.precision, "auto");
  assert.equal(s.diarization.api.provider, "openai");
});

test("normalize preserva legendas e API, e descarta lixo", () => {
  assert.equal(normalize({ diarization: { method: MEET_DIARIZATION } }).diarization.method, MEET_DIARIZATION);
  assert.equal(normalize({ diarization: { method: API } }).diarization.method, API);
  const s = normalize({ diarization: { method: "pyannote-9000", local: { model: "", precision: "fp64" } } });
  assert.equal(s.diarization.method, LOCAL);
  assert.equal(s.diarization.local.model, DEFAULT_DIARIZE_MODEL);
  assert.equal(s.diarization.local.precision, "auto");
});

// O formato da primeira versão (`method: "nemotron-3"`, precisão na raiz).
test("normalize migra a configuração de diarização antiga", () => {
  const s = normalize({ diarization: { method: "nemotron-3", precision: "int8" } });
  assert.equal(s.diarization.method, LOCAL);
  assert.equal(s.diarization.local.precision, "int8");
});

test("normalize aceita repo próprio de diarização", () => {
  const s = normalize({ diarization: { local: { model: " eu/meu-sortformer " } } });
  assert.equal(s.diarization.local.model, "eu/meu-sortformer");
});

test("problemsWith reclama de repo de diarização malformado e de API incompleta", () => {
  assert.match(problemsWith({ diarization: { local: { model: "sem-barra" } } })[0], /Quem falou/);
  const p = problemsWith({ diarization: { method: API, api: { provider: "custom" } } });
  assert.ok(p.some((x) => /Quem falou: falta a URL/.test(x)));
  assert.ok(p.some((x) => /Quem falou: falta a chave/.test(x)));
});

test("resolveDiarizeApi usa o preset e herda a key do mesmo serviço da transcrição", () => {
  const api = resolveDiarizeApi({
    api: { provider: "openai", apiKey: "sk-transcricao" },
    diarization: { method: API, api: { provider: "openai" } },
  });
  assert.equal(api.baseUrl, "https://api.openai.com/v1");
  assert.equal(api.model, "gpt-4o-transcribe-diarize");
  assert.equal(api.format, "openai");
  assert.equal(api.apiKey, "sk-transcricao");
});

test("resolveDiarizeApi não empresta a key pra outro serviço", () => {
  const api = resolveDiarizeApi({
    api: { provider: "openai", apiKey: "sk-openai" },
    diarization: { method: API, api: { provider: "together" } },
  });
  assert.equal(api.apiKey, "");
  assert.equal(api.format, "together");
});

test("resolveDiarizeApi: URL própria escolhe o formato", () => {
  const api = resolveDiarizeApi({
    diarization: { method: API, api: { provider: "custom", baseUrl: "http://localhost:8000/v1", model: "whisperx", format: "together" } },
  });
  assert.equal(api.format, "together");
  assert.equal(api.model, "whisperx");
});

test("diarizesInTranscription: mesmo serviço e modelo = uma chamada só", () => {
  const base = {
    engine: API,
    api: { provider: "openai", model: "gpt-4o-transcribe-diarize", apiKey: "k" },
    diarization: { method: API, api: { provider: "openai" } },
  };
  assert.equal(diarizesInTranscription(base), true);
  assert.equal(diarizesInTranscription({ ...base, api: { ...base.api, model: "whisper-1" } }), false);
  assert.equal(diarizesInTranscription({ ...base, engine: LOCAL }), false);
});

test("sendsAudioOut: a diarização numa API também manda o áudio pra fora", () => {
  assert.equal(sendsAudioOut({}), false);
  assert.equal(sendsAudioOut({ diarization: { method: API } }), true);
  assert.equal(sendsAudioOut({ engine: API, diarization: { method: MEET_DIARIZATION } }), true);
});

test("diarizeWeightsFor: automática precisa dos dois pesos", () => {
  assert.deepEqual(diarizeWeightsFor("auto"), ["fp32", "int8"]);
  assert.deepEqual(diarizeWeightsFor("int8"), ["int8"]);
});

test("diarizerRuntime: automática usa fp32 na GPU e int8 sem ela", () => {
  assert.deepEqual(diarizerRuntime("auto", true), { weights: "fp32", device: "webgpu" });
  assert.deepEqual(diarizerRuntime("auto", false), { weights: "int8", device: "wasm" });
});

// int8 é quantização dinâmica, que o WebGPU do ORT não roda: ir pra GPU só custaria cópia.
test("diarizerRuntime: int8 fica sempre no processador", () => {
  assert.deepEqual(diarizerRuntime("int8", true), { weights: "int8", device: "wasm" });
});

test("diarizerRuntime: fp32 sem GPU ainda roda, no processador", () => {
  assert.deepEqual(diarizerRuntime("fp32", false), { weights: "fp32", device: "wasm" });
});

// === Transcrição que já diz quem falou ===

const viaApi = (model, speakers) => ({ engine: API, api: { provider: "custom", baseUrl: "https://openrouter.ai/api/v1", model, apiKey: "k", speakers } });

test("builtInSpeakers liga sozinho pros modelos que devolvem o falante", () => {
  assert.equal(builtInSpeakers(viaApi("elevenlabs/scribe-v2")), true);
  assert.equal(builtInSpeakers(viaApi("microsoft/mai-transcribe-2")), true);
  assert.equal(builtInSpeakers(viaApi("gpt-4o-transcribe-diarize")), true);
  assert.equal(builtInSpeakers(viaApi("openai/whisper-large-v3-turbo")), false);
  assert.equal(modelHasSpeakers("openai/whisper-large-v3"), false);
  // O MAI Transcribe 1.5 não separa vozes (nem devolve horários): só do 2 em diante.
  assert.equal(modelHasSpeakers("microsoft/mai-transcribe-1.5"), false);
  assert.equal(modelHasSpeakers("elevenlabs/scribe-v2-medical"), true);
  // "transcribe" contém "scribe": não pode ligar por isso.
  for (const m of ["openai/gpt-4o-transcribe", "nvidia/nemotron-3.5-transcribe", "mistralai/voxtral-mini-transcribe-3-0", "openai/gpt-transcribe"]) {
    assert.equal(modelHasSpeakers(m), false, m);
  }
  assert.equal(modelHasSpeakers("scribe_v2"), true);
});

test("builtInSpeakers obedece a escolha explícita, e só vale com o motor numa API", () => {
  assert.equal(builtInSpeakers(viaApi("openai/whisper-large-v3-turbo", "on")), true);
  assert.equal(builtInSpeakers(viaApi("elevenlabs/scribe-v2", "off")), false);
  assert.equal(builtInSpeakers({ ...viaApi("elevenlabs/scribe-v2"), engine: "local" }), false);
  assert.equal(normalize(viaApi("x", "qualquer")).api.speakers, "auto");
});

test("com a transcrição dizendo quem falou, a API de diarização separada não manda áudio pra fora de novo", () => {
  const s = { ...viaApi("elevenlabs/scribe-v2"), diarization: { method: API, api: { provider: "custom", baseUrl: "http://127.0.0.1:8765/v1", model: "m" } } };
  assert.equal(sendsAudioOut(s), true); // a transcrição ainda manda
  assert.equal(sendsAudioOut({ ...s, engine: "local" }), true); // aí quem manda é a diarização
});
