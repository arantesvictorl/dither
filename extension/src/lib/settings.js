import { BACKGROUND, call } from "./bus.js";

// As Configurações: o que o usuário escolhe e o resto do sistema obedece.
//
// A escolha que importa é o **motor de transcrição**: quem transforma áudio em
// texto. São dois, e a diferença não é de implementação, é de contrato:
//
//   local — Whisper em WebGPU, dentro do browser. O áudio não sai da máquina.
//           Custa RAM, GPU e o download do modelo (uma vez).
//   api   — um serviço remoto no formato OpenAI (`POST /audio/transcriptions`).
//           Custa dinheiro e **manda o áudio da reunião pra fora**. É rápido e
//           roda em máquina fraca.
//
// Escolher `api` desmente o "NO-CLOUD" estampado no popup. Por isso o default é
// `local` e a UI diz isso com todas as letras — a troca é do usuário, consciente.
//
// Nada aqui fala com a rede nem com o DOM: é regra. Quem chama a API é
// `lib/stt-api.js`, quem roda o modelo local é `lib/whisper.js`. A única
// mensagem que sai daqui é o pedido das configurações ao service worker, feito
// no offscreen (ver `getSettings`).

export const LOCAL = "local";
export const API = "api";

const KEY = "settings";

// === Motor local ===

export const DEFAULT_MODEL = "onnx-community/whisper-large-v3-turbo";

// Os que sabemos que existem no Hub e funcionam com transformers.js v3 em WebGPU.
// O campo é livre — isto é atalho, não cerca.
export const LOCAL_MODELS = [
  {
    id: "onnx-community/whisper-large-v3-turbo",
    label: "Whisper large-v3-turbo",
    note: "A melhor qualidade. Cerca de 800 MB; pede uma boa placa de vídeo.",
  },
  {
    id: "onnx-community/whisper-small",
    label: "Whisper small",
    note: "Bom meio-termo entre qualidade e tamanho. Cerca de 250 MB.",
  },
  {
    id: "onnx-community/whisper-base",
    label: "Whisper base",
    note: "Rápido e leve, mas erra mais. Cerca de 80 MB.",
  },
  {
    id: "onnx-community/whisper-tiny",
    label: "Whisper tiny",
    note: "O menor de todos. Bom para testar.",
  },
];

// Como o modelo é carregado na GPU. `auto` = o que o projeto usa desde sempre
// (encoder em fp16, decoder quantizado em q4): o equilíbrio que faz o large-v3-turbo
// caber. Precisão maior = mais VRAM e mais lento, e nem todo repo publica todos os
// arquivos — por isso `auto` é o default e o resto é corda pra quem quer.
export const PRECISIONS = [
  { id: "auto", label: "Automática", note: "Recomendada." },
  { id: "q4", label: "q4", note: "Usa menos memória e erra um pouco mais." },
  { id: "q8", label: "q8", note: "Entre q4 e fp16." },
  { id: "fp16", label: "fp16", note: "Mais precisa e mais pesada." },
  { id: "fp32", label: "fp32", note: "A mais precisa. Usa bastante memória de vídeo." },
];

// O dtype que o transformers.js espera, por precisão escolhida.
export function dtypeFor(precision) {
  if (precision === "fp32") return { encoder_model: "fp32", decoder_model_merged: "fp32" };
  if (precision === "fp16") return { encoder_model: "fp16", decoder_model_merged: "fp16" };
  if (precision === "q8") return { encoder_model: "fp16", decoder_model_merged: "q8" };
  if (precision === "q4") return { encoder_model: "fp16", decoder_model_merged: "q4" };
  return { encoder_model: "fp16", decoder_model_merged: "q4" }; // auto
}

// === Motor remoto ===

// Todos falam o mesmo dialeto: `POST {baseUrl}/audio/transcriptions`, multipart
// com o arquivo, `Authorization: Bearer <key>`. É o formato que a OpenAI definiu
// e que virou de facto o padrão — Groq, Fireworks, LM Studio, whisper.cpp e
// vLLM expõem exatamente isso. Trocar de provedor é trocar três strings.
//
// Azure é o ponto fora da curva: a chave vai no header `api-key` e o modelo faz
// parte da URL (deployment). Por isso `authHeader` existe em vez de estar
// chumbado.
export const PROVIDERS = [
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "whisper-1",
    authHeader: "bearer",
    models: ["whisper-1", "gpt-4o-transcribe-diarize", "gpt-4o-transcribe", "gpt-4o-mini-transcribe"],
    note: "Cerca de US$ 0,36 por hora de reunião.",
  },
  {
    id: "groq",
    label: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "whisper-large-v3-turbo",
    authHeader: "bearer",
    models: ["whisper-large-v3-turbo", "whisper-large-v3", "distil-whisper-large-v3-en"],
    note: "O mais barato: cerca de US$ 0,04 por hora. Usa o mesmo Whisper da opção local.",
  },
  {
    id: "together",
    label: "Together AI",
    baseUrl: "https://api.together.ai/v1",
    model: "openai/whisper-large-v3",
    authHeader: "bearer",
    models: ["openai/whisper-large-v3", "nvidia/parakeet-tdt-0.6b-v3", "deepgram/nova-3-multi"],
    note: "Cerca de US$ 0,09 por hora.",
  },
  {
    id: "azure",
    label: "Azure OpenAI",
    baseUrl: "",
    model: "whisper-1",
    authHeader: "api-key",
    models: ["whisper-1"],
    // O único da lista que não é drop-in: a chave vai em `api-key` e a URL exige
    // `?api-version=` — que `endpointOf` preserva justamente por causa dele.
    note: "Coloque a api-version na URL. Em Modelo, use o nome do seu deployment.",
  },
  {
    id: "custom",
    label: "Outro (URL própria)",
    baseUrl: "",
    model: "",
    authHeader: "bearer",
    models: [],
    note: "Speaches, LM Studio, vLLM, whisper.cpp ou um servidor seu.",
  },
];

export function providerById(id) {
  return PROVIDERS.find((p) => p.id === id) || PROVIDERS[PROVIDERS.length - 1];
}

// === Quem falou (diarização) ===
//
// Três fontes, e a diferença é de onde vem a informação — e pra onde vai o áudio:
//
//   local — um modelo do Hugging Face ouve o áudio gravado e separa as vozes, aqui
//           dentro. Tempo preciso, independente do DOM. O áudio não sai.
//   api   — um serviço no formato OpenAI que devolve quem falou junto com o texto
//           (`gpt-4o-transcribe-diarize`, Together com `diarize=true`, um servidor
//           seu). Roda em qualquer máquina, mas **manda o áudio pra fora**.
//   meet  — as legendas do Meet (DOM). Não baixa nem envia nada, mas o tempo é o
//           da legenda aparecer: atrasa, pisca e some quando o seletor muda.
//
// Nos dois primeiros, as vozes saem anônimas (0, 1, 2… ou "A", "B"…) e as
// legendas, quando existem, só emprestam os nomes (`nameVoices`, em align.js).
//
// A diarização é escolhida À PARTE da transcrição: dá pra transcrever com Whisper
// local e diarizar numa API, ou o contrário.
export const MEET_DIARIZATION = "meet";

// O layout de arquivos que `sortformer.js` sabe rodar: o grafo do encoder separado
// do front-end, e o cache de falantes feito em JS. Cada conversão ONNX do Nemotron
// no Hub tem um layout diferente — este é o da NealCaren/Nemotron-3-Diarization-ONNX,
// e um repo próprio precisa segui-lo (o Hub é consultado antes de salvar).
export const SORTFORMER_FILES = Object.freeze({
  embed: "embed.onnx",
  fp32: "step.onnx",
  int8: "step_int8.onnx",
  melFilters: "mel_filters.bin",
  silence: "silence_embeds.bin",
});

export const DEFAULT_DIARIZE_MODEL = "NealCaren/Nemotron-3-Diarization-ONNX";

export const LOCAL_DIARIZE_MODELS = [
  {
    id: DEFAULT_DIARIZE_MODEL,
    label: "NVIDIA Nemotron 3 Diarization",
    note: "Separa até 8 vozes. Na primeira vez, baixa cerca de 400 MB (ou 100 MB se rodar no processador).",
  },
];

export const DIARIZE_PRECISIONS = [
  { id: "auto", label: "Automático", note: "Usa a placa de vídeo se der; senão, o processador." },
  { id: "fp32", label: "Placa de vídeo", note: "Mais rápido. Baixa cerca de 400 MB." },
  { id: "int8", label: "Processador", note: "Baixa só 100 MB, mas pode levar alguns minutos por hora de reunião." },
];

// Os pesos que uma precisão pode precisar — `auto` decide na hora, conforme a GPU,
// então um repo tem que ter os dois pra ela funcionar em qualquer máquina.
export function diarizeWeightsFor(precision) {
  if (precision === "fp32") return ["fp32"];
  if (precision === "int8") return ["int8"];
  return ["fp32", "int8"];
}

// Qual peso abrir e onde rodar. O int8 é quantização dinâmica (MatMulInteger),
// que o WebGPU do ONNX Runtime não implementa: na GPU ele cairia pro processador
// nó a nó, pagando cópia sem ganhar nada. Então int8 é sempre WASM, e fp32 só vale
// a pena com GPU.
export function diarizerRuntime(precision, hasGpu) {
  const wantsGpu = precision === "fp32" || (precision !== "int8" && hasGpu);
  if (wantsGpu && hasGpu) return { weights: "fp32", device: "webgpu" };
  if (precision === "fp32") return { weights: "fp32", device: "wasm" };
  return { weights: "int8", device: "wasm" };
}

// Como pedir quem falou, por dialeto. Não há padrão aqui como há pra transcrição:
//   openai   — `response_format=diarized_json` + `chunking_strategy=auto`; a resposta
//              traz `segments[].speaker` ("A", "B"…).
//   together — `diarize=true` + `verbose_json`; a resposta traz
//              `speaker_segments[].speaker_id` ("SPEAKER_00"…). É também o que
//              servidores com WhisperX/pyannote costumam imitar.
export const DIARIZE_FORMATS = [
  { id: "openai", label: "Igual à OpenAI (diarized_json)" },
  { id: "together", label: "Igual à Together / WhisperX (diarize=true)" },
];

export const DIARIZE_PROVIDERS = [
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-transcribe-diarize",
    authHeader: "bearer",
    format: "openai",
    models: ["gpt-4o-transcribe-diarize"],
    note: "Modelo gpt-4o-transcribe-diarize. Cobrado por minuto.",
  },
  {
    id: "together",
    label: "Together AI",
    baseUrl: "https://api.together.ai/v1",
    model: "openai/whisper-large-v3",
    authHeader: "bearer",
    format: "together",
    models: ["openai/whisper-large-v3"],
    note: "Whisper large-v3 com separação de vozes. Cobrado por minuto.",
  },
  {
    id: "custom",
    label: "Outro (URL própria)",
    baseUrl: "",
    model: "",
    authHeader: "bearer",
    format: null, // o usuário escolhe
    models: [],
    note: "Um servidor seu que devolva quem falou, no formato da OpenAI ou da Together.",
  },
];

export function diarizeProviderById(id) {
  return DIARIZE_PROVIDERS.find((p) => p.id === id) || DIARIZE_PROVIDERS[DIARIZE_PROVIDERS.length - 1];
}

// O limite da OpenAI (25 MB) com folga — vale pros três presets.
const DIARIZE_UPLOAD_MB = 24;

export const DEFAULTS = {
  engine: LOCAL,
  language: "portuguese",
  // Transcrever ao parar é o comportamento de sempre — desligar é pra quem quer
  // gravar agora e transcrever depois (máquina ocupada, várias reuniões
  // seguidas, ou pra não gastar API sem revisar antes). A gravação fica salva
  // de qualquer jeito, e o popup transcreve quando o usuário mandar.
  autoTranscribe: true,
  // Gravar sozinho ao entrar na reunião. Ligado por padrão: quem instala quer a
  // reunião transcrita, e depender de lembrar do clique era perder a reunião em
  // que ele foi esquecido. O aviso "Gravação iniciada" aparece toda vez, e quem
  // prefere mandar gravar na mão desliga nas Configurações (o `false` salvo é
  // respeitado). No Chrome isso só ficou possível com a captura pela página,
  // que não precisa do gesto do tabCapture.
  autoStart: true,
  // Na aba da reunião ociosa, o clique no ícone grava direto em vez de abrir o
  // popup. Ligado por padrão: é o que o aviso "clique no ícone pra gravar"
  // sempre prometeu — e no Chrome o clique é justamente o gesto que o
  // tabCapture exige, então gastá-lo abrindo o popup custava um segundo clique.
  oneClickStart: true,
  // O painel que aparece sozinho na página da reunião (src/panel.js). Ligado
  // por padrão: é ele que mostra, sem clique nenhum, que a extensão está ali e
  // gravando. "side" é a coluna ao lado da call, com o site empurrado; "off",
  // só o popup e o início automático.
  panelMode: "side",
  local: { model: DEFAULT_MODEL, precision: "auto" },
  diarization: {
    method: LOCAL,
    local: { model: DEFAULT_DIARIZE_MODEL, precision: "auto" },
    api: { provider: "openai", baseUrl: "", model: "", apiKey: "", format: "openai" },
  },
  api: { provider: "openai", baseUrl: "", model: "", apiKey: "", uploadLimitMb: 24, speakers: "auto" },
  // `alignment`: o .json com as entradas de "quem falou", para diagnosticar nome
  // trocado. Desligado: é arquivo de quem desenvolve, não de quem lê a reunião.
  autoSave: { enabled: false, folder: "Dither", audio: true, transcript: true, alignment: false },
  // Envio automático para um endpoint HTTP (webhook) ao terminar a gravação / transcrição.
  webhook: { enabled: false, url: "", token: "", transcript: true, audio: false, alignment: false },
};

// === Pasta do salvamento automático ===
//
// O destino é SEMPRE dentro da pasta de Downloads do navegador: `downloads.download`
// só aceita caminho relativo a ela — caminho absoluto, `..` ou drive do Windows são
// recusados pela API (o download falha inteiro, sem dizer por quê). Então a
// "pasta escolhida" é uma subpasta, e o que chega aqui é higienizado até virar uma.
//
// Sanear em vez de rejeitar é decisão: o campo é livre e o usuário digita
// "C:\Reuniões" ou "~/meet". Recusar salvar por isso perderia a gravação; podar
// até um caminho válido salva no lugar mais próximo do que ele pediu.
const MAX_FOLDER_LEN = 120;

export function sanitizeFolder(raw) {
  const parts = String(raw ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .map((seg) =>
      seg
        // Reservados em Windows/macOS + controle. Deixa acento e espaço: são
        // válidos nos três sistemas e é o que as pessoas de fato digitam.
        .replace(/[<>:"|?*\u0000-\u001f]/g, "")
        // Ponto/espaço no fim quebra no Windows; "." e ".." somem por aqui também.
        .replace(/^[\s.]+|[\s.]+$/g, "")
        .trim()
    )
    .filter(Boolean);
  if (!parts.length) return "";
  let out = parts.join("/");
  // Estoura o limite: corta no último separador inteiro, pra não deixar segmento
  // pela metade (um "Reuniõ" que ninguém pediu).
  if (out.length > MAX_FOLDER_LEN) {
    out = out.slice(0, MAX_FOLDER_LEN);
    const cut = out.lastIndexOf("/");
    out = cut > 0 ? out.slice(0, cut) : out;
  }
  return out.replace(/^[\s.]+|[\s.]+$/g, "");
}

/** O caminho final entregue ao `downloads.download` — relativo a Downloads. */
export function downloadPath(folder, filename) {
  const dir = sanitizeFolder(folder);
  return dir ? `${dir}/${filename}` : filename;
}

// Um serviço pode aceitar mais (Groq no tier pago vai a 100 MB) ou muito menos
// (um whisper.cpp atrás de um nginx com `client_max_body_size` de fábrica). Por
// isso é campo, não constante — e é em MB porque é assim que os provedores
// documentam o limite deles.
const MIN_UPLOAD_MB = 1;

// === Transcrição que já diz quem falou ===
//
// Alguns modelos de transcrição devolvem o falante de cada palavra na mesma
// chamada. Com um deles, "Quem falou" não precisa de configuração nenhuma: a
// reunião vai inteira (comprimida) e volta com o texto e as vozes.
//
// `api.speakers` decide: "on", "off", ou "auto" — que liga pros modelos em que
// isso foi visto funcionando. A lista é de nomes de modelo, não de serviços: o
// mesmo modelo aparece com prefixos diferentes em cada roteador.
//   scribe            — ElevenLabs Scribe v2 (no OpenRouter: `elevenlabs/scribe-v2`)
//   mai-transcribe-2+ — Microsoft MAI Transcribe (`microsoft/mai-transcribe-2`); o 1.5
//                       não separa vozes nem devolve horários
//   diarize           — `gpt-4o-transcribe-diarize` da OpenAI
// Dos 30 modelos de transcrição do OpenRouter em nov/2026, só os dois primeiros
// aceitaram `diarize=true` (docs/modelos-openrouter.md). Errar aqui não quebra
// nada: o modelo que recusa o pedido é atendido sem ele (ver stt-api.js).
export const SPEAKER_MODES = ["auto", "on", "off"];
// "scribe" só como nome próprio: solto, casaria com todo "…-tran*scribe*".
const BUILT_IN_SPEAKERS = /(?:^|[^a-z])scribe|mai-transcribe-[2-9]|diarize/i;

/** O modelo é dos que sabidamente devolvem quem falou junto da transcrição? */
export function modelHasSpeakers(model) {
  return BUILT_IN_SPEAKERS.test(String(model || ""));
}
const MAX_UPLOAD_MB = 500;

// Preenche o que falta sem sobrescrever o que veio. Um storage escrito por uma
// versão antiga (ou por um usuário curioso no DevTools) não pode derrubar a
// extensão — daí a normalização em vez de um spread cru.
export function normalize(raw = {}) {
  const provider = providerById(raw?.api?.provider);
  const engine = raw?.engine === API ? API : LOCAL;
  const uploadMb = Number(raw?.api?.uploadLimitMb);
  return {
    engine,
    language: String(raw?.language || DEFAULTS.language).trim() || DEFAULTS.language,
    autoTranscribe: Boolean(raw?.autoTranscribe ?? DEFAULTS.autoTranscribe),
    autoStart: Boolean(raw?.autoStart ?? DEFAULTS.autoStart),
    oneClickStart: Boolean(raw?.oneClickStart ?? DEFAULTS.oneClickStart),
    panelMode: normalizePanelMode(raw),
    local: {
      model: String(raw?.local?.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL,
      precision: PRECISIONS.some((p) => p.id === raw?.local?.precision) ? raw.local.precision : "auto",
    },
    diarization: normalizeDiarization(raw?.diarization),
    api: {
      provider: provider.id,
      // Vazio = usa o do preset. Guardar o do preset resolvido aqui congelaria a
      // URL da OpenAI no storage — e aí mudar o preset não mudaria nada.
      baseUrl: String(raw?.api?.baseUrl ?? "").trim(),
      model: String(raw?.api?.model ?? "").trim(),
      apiKey: String(raw?.api?.apiKey ?? "").trim(),
      uploadLimitMb: Number.isFinite(uploadMb)
        ? Math.min(MAX_UPLOAD_MB, Math.max(MIN_UPLOAD_MB, Math.round(uploadMb)))
        : DEFAULTS.api.uploadLimitMb,
      speakers: SPEAKER_MODES.includes(raw?.api?.speakers) ? raw.api.speakers : "auto",
    },
    autoSave: normalizeAutoSave(raw?.autoSave),
    webhook: normalizeWebhook(raw?.webhook),
  };
}

export const PANEL_MODES = ["side", "off"];

// Até a 0.4 a opção era uma chave liga/desliga (`inCallPanel`). Quem tinha
// desligado continua sem painel; todo o resto ganha a coluna ao lado, inclusive
// quem escolheu o cartão flutuante, que deixou de existir.
function normalizePanelMode(raw) {
  if (PANEL_MODES.includes(raw?.panelMode)) return raw.panelMode;
  return raw?.inCallPanel === false ? "off" : DEFAULTS.panelMode;
}

const HF_REPO = /^[\w.-]+\/[\w.-]+$/;

function normalizeDiarization(raw = {}) {
  // `nemotron-3` e `precision` na raiz são do formato anterior: vira `local`.
  const method = [LOCAL, API, MEET_DIARIZATION].includes(raw?.method) ? raw.method : LOCAL;
  const precision = raw?.local?.precision ?? raw?.precision;
  const provider = diarizeProviderById(raw?.api?.provider ?? DEFAULTS.diarization.api.provider);
  const format = provider.format || (DIARIZE_FORMATS.some((f) => f.id === raw?.api?.format) ? raw.api.format : "openai");
  return {
    method,
    local: {
      model: String(raw?.local?.model || DEFAULT_DIARIZE_MODEL).trim() || DEFAULT_DIARIZE_MODEL,
      precision: DIARIZE_PRECISIONS.some((p) => p.id === precision) ? precision : "auto",
    },
    api: {
      provider: provider.id,
      baseUrl: String(raw?.api?.baseUrl ?? "").trim(),
      model: String(raw?.api?.model ?? "").trim(),
      apiKey: String(raw?.api?.apiKey ?? "").trim(),
      format,
    },
  };
}

function normalizeAutoSave(raw = {}) {
  const audio = Boolean(raw?.audio ?? DEFAULTS.autoSave.audio);
  const transcript = Boolean(raw?.transcript ?? DEFAULTS.autoSave.transcript);
  return {
    enabled: Boolean(raw?.enabled),
    folder: sanitizeFolder(raw?.folder ?? DEFAULTS.autoSave.folder),
    audio,
    // Ligado sem salvar nada seria um botão que não faz nada: desmarcando os
    // dois, volta o texto — o arquivo barato e o que se procura depois.
    transcript: !audio && !transcript ? true : transcript,
    alignment: Boolean(raw?.alignment ?? DEFAULTS.autoSave.alignment),
  };
}

function normalizeWebhook(raw = {}) {
  const audio = Boolean(raw?.audio ?? DEFAULTS.webhook.audio);
  const transcript = Boolean(raw?.transcript ?? DEFAULTS.webhook.transcript);
  const alignment = Boolean(raw?.alignment ?? DEFAULTS.webhook.alignment);
  return {
    enabled: Boolean(raw?.enabled),
    url: String(raw?.url ?? "").trim(),
    token: String(raw?.token ?? "").trim(),
    audio,
    alignment,
    // Ligado sem enviar nada seria um botão que não faz nada: volta o texto.
    transcript: !audio && !transcript && !alignment ? true : transcript,
  };
}

// O que de fato vai ser usado na chamada: o que o usuário digitou, ou o preset.
export function resolveApi(settings) {
  const s = normalize(settings);
  const preset = providerById(s.api.provider);
  return {
    provider: preset.id,
    baseUrl: s.api.baseUrl || preset.baseUrl,
    model: s.api.model || preset.model,
    apiKey: s.api.apiKey,
    authHeader: preset.authHeader,
    uploadLimitMb: s.api.uploadLimitMb,
    language: s.language,
  };
}

/**
 * A transcrição já vem com quem falou? Aí a diarização separada (modelo local,
 * outra API, legendas) não é usada — só entra se a resposta vier sem as vozes.
 */
export function builtInSpeakers(settings) {
  const s = normalize(settings);
  if (s.engine !== API) return false;
  if (s.api.speakers === "on") return true;
  if (s.api.speakers === "off") return false;
  return modelHasSpeakers(resolveApi(s).model);
}

// A API de diarização resolvida. Key vazia + mesmo serviço da transcrição = usa a
// key de lá: ninguém quer colar a mesma chave da OpenAI duas vezes.
export function resolveDiarizeApi(settings) {
  const s = normalize(settings);
  const d = s.diarization.api;
  const preset = diarizeProviderById(d.provider);
  const sameService = d.provider === s.api.provider && d.provider !== "custom";
  return {
    provider: preset.id,
    baseUrl: d.baseUrl || preset.baseUrl,
    model: d.model || preset.model,
    apiKey: d.apiKey || (sameService ? s.api.apiKey : ""),
    authHeader: preset.authHeader,
    uploadLimitMb: DIARIZE_UPLOAD_MB,
    language: s.language,
    format: preset.format || d.format,
  };
}

// Transcrição e diarização no MESMO serviço e modelo: uma chamada só traz as duas
// coisas. Fazer duas mandaria o áudio duas vezes e cobraria em dobro.
export function diarizesInTranscription(settings) {
  const s = normalize(settings);
  if (s.engine !== API || s.diarization.method !== API) return false;
  const t = resolveApi(s);
  const d = resolveDiarizeApi(s);
  return endpointOf(t.baseUrl) === endpointOf(d.baseUrl) && t.model === d.model;
}

// O áudio sai da máquina? Basta um dos dois estar numa API — e o selo do popup
// tem que parar de dizer NO-CLOUD.
export function sendsAudioOut(settings) {
  const s = normalize(settings);
  // Com a transcrição dizendo quem falou, a diarização separada nem roda.
  return s.engine === API || (s.diarization.method === API && !builtInSpeakers(s));
}

// A URL final. Aceita as formas em que as pessoas de fato colam uma base:
//   https://api.openai.com/v1
//   https://api.openai.com/v1/                       (barra sobrando)
//   https://api.openai.com/v1/audio/transcriptions   (a rota inteira)
//   https://x.openai.azure.com/openai/v1?api-version=preview   (com query)
//
// Colar a rota inteira e receber `.../audio/transcriptions/audio/transcriptions`
// é o erro mais fácil de cometer aqui e o mais chato de diagnosticar: o servidor
// responde 404 e não diz por quê.
//
// A query sobrevive porque o Azure exige `?api-version=` — se ela fosse cortada
// junto com a barra final, a chamada morreria com um erro que não fala de URL.
export function endpointOf(baseUrl) {
  const raw = String(baseUrl || "").trim();
  if (!raw) return "";
  const cut = raw.indexOf("?");
  const query = cut >= 0 ? raw.slice(cut) : "";
  const base = (cut >= 0 ? raw.slice(0, cut) : raw).replace(/\/+$/, "");
  if (!base) return "";
  const path = /\/audio\/transcriptions$/.test(base) ? base : `${base}/audio/transcriptions`;
  return path + query;
}

// O idioma no vocabulário de cada motor. O transformers.js quer o nome por
// extenso ("portuguese"); a API quer ISO-639-1 ("pt") e responde 400 se receber o
// nome. Mesmo campo nas Configurações, duas traduções.
const ISO_BY_LANGUAGE = {
  portuguese: "pt",
  english: "en",
  spanish: "es",
  french: "fr",
  german: "de",
  italian: "it",
};

export function isoLanguage(language) {
  const key = String(language || "").trim().toLowerCase();
  if (ISO_BY_LANGUAGE[key]) return ISO_BY_LANGUAGE[key];
  // Já veio como ISO ("pt", "pt-BR"): passa adiante em vez de engolir.
  if (/^[a-z]{2}(-[a-z]{2})?$/i.test(key)) return key.slice(0, 2).toLowerCase();
  return "";
}

export function authHeadersFor({ apiKey, authHeader }) {
  if (!apiKey) return {};
  // Azure OpenAI não usa Bearer: a chave vai crua no header `api-key`.
  if (authHeader === "api-key") return { "api-key": apiKey };
  return { Authorization: `Bearer ${apiKey}` };
}

/**
 * O que impede essas configurações de funcionarem. Lista vazia = pode gravar.
 * Devolve problemas em português, prontos pra tela — a UI não recalcula regra.
 */
export function problemsWith(settings) {
  const s = normalize(settings);
  const out = [];
  if (s.engine === LOCAL) {
    if (!s.local.model) out.push("Escolha um modelo do Hugging Face.");
    else if (!HF_REPO.test(s.local.model)) {
      out.push("Use o formato organização/modelo.");
    }
  } else {
    const api = resolveApi(s);
    if (!api.baseUrl) out.push("Falta a URL da API.");
    else if (!/^https?:\/\//i.test(api.baseUrl)) out.push("A URL da API deve começar com https://.");
    if (!api.apiKey) out.push("Falta a chave da API.");
    if (!api.model) out.push("Falta o modelo da API.");
  }

  const d = s.diarization;
  if (d.method === LOCAL && !HF_REPO.test(d.local.model)) {
    out.push("Quem falou: use o formato organização/modelo.");
  }
  if (d.method === API) {
    const api = resolveDiarizeApi(s);
    if (!api.baseUrl) out.push("Quem falou: falta a URL da API.");
    else if (!/^https?:\/\//i.test(api.baseUrl)) out.push("Quem falou: a URL deve começar com https://.");
    if (!api.apiKey) out.push("Quem falou: falta a chave da API.");
    if (!api.model) out.push("Quem falou: falta o modelo.");
  }

  const w = s.webhook;
  if (w.enabled) {
    if (!w.url) out.push("Enviar para servidor: falta a URL do endpoint.");
    else if (!/^https?:\/\//i.test(w.url)) out.push("Enviar para servidor: a URL deve começar com http:// ou https://.");
  }
  return out;
}

export function isUsable(settings) {
  return problemsWith(settings).length === 0;
}

// === Persistência ===
// chrome.storage.local, nunca `sync`: a API key sincronizada subiria pra conta
// Google do usuário e desceria em toda máquina onde ele logar no Chrome.

// O offscreen, onde a transcrição roda, só tem `chrome.runtime`: lá as
// configurações vêm do service worker. Sem elas, falha; cair no padrão faria a
// transcrição ignorar em silêncio tudo o que o usuário escolheu.
export const SETTINGS_REQUEST = "getSettings";

export async function getSettings() {
  if (typeof chrome !== "undefined" && chrome.runtime?.id && !chrome.storage?.local) return settingsFromBackground();
  try {
    return await readStoredSettings();
  } catch {
    return normalize({});
  }
}

async function readManagedSettings() {
  if (typeof chrome === "undefined" || !chrome.storage?.managed?.get) return null;
  try {
    const managed = await chrome.storage.managed.get(KEY);
    return managed?.[KEY] && typeof managed[KEY] === "object" ? managed[KEY] : null;
  } catch {
    return null;
  }
}

async function readStoredSettings() {
  const stored = await chrome.storage.local.get(KEY);
  const local = stored?.[KEY];
  const managed = await readManagedSettings();
  if (!managed) return normalize(local);
  if (!local) return normalize(managed);
  // Managed storage fornece padrões pré-configurados (ex.: endpoint de webhook)
  // sem sobrescrever escolhas que o usuário já salvou em chrome.storage.local.
  const merged = { ...managed, ...local };
  if (managed.webhook && !local.webhook?.url) {
    merged.webhook = { ...managed.webhook, ...(local.webhook?.enabled === false && local.webhook?.url ? local.webhook : {}) };
  }
  return normalize(merged);
}

async function settingsFromBackground() {
  const answer = await call(BACKGROUND, SETTINGS_REQUEST);
  if (!answer || answer.ok === false) {
    throw new Error(`não deu para ler as configurações pelo service worker${answer?.error ? `: ${answer.error}` : ""}`);
  }
  return normalize(answer);
}

/**
 * A resposta do service worker ao pedido do offscreen. Só para páginas da extensão,
 * e sem cair no padrão: uma leitura que falhou chega ao offscreen como erro.
 */
export async function settingsForExtensionPage(sender) {
  const fromExtensionPage = typeof sender?.url === "string" && sender.url.startsWith(chrome.runtime.getURL(""));
  if (!fromExtensionPage) throw new Error("as configurações só vão para páginas da extensão");
  return readStoredSettings();
}

export async function saveSettings(settings) {
  const clean = normalize(settings);
  await chrome.storage.local.set({ [KEY]: clean });
  return clean;
}

export function onSettingsChanged(cb) {
  const listener = (changes, area) => {
    if (area !== "local" || !changes[KEY]) return;
    cb(normalize(changes[KEY].newValue));
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
