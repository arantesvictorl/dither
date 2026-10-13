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
// `lib/stt-api.js`, quem roda o modelo local é `lib/whisper.js`.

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
    note: "A melhor qualidade. Ocupa cerca de 800 MB e exige uma GPU boa.",
  },
  {
    id: "onnx-community/whisper-small",
    label: "Whisper small",
    note: "Bom equilíbrio entre qualidade e peso. Ocupa cerca de 250 MB.",
  },
  {
    id: "onnx-community/whisper-base",
    label: "Whisper base",
    note: "Rápido e leve, mas erra mais. Ocupa cerca de 80 MB.",
  },
  {
    id: "onnx-community/whisper-tiny",
    label: "Whisper tiny",
    note: "O mais leve de todos. Serve para testar a extensão.",
  },
];

// Como o modelo é carregado na GPU. `auto` = o que o projeto usa desde sempre
// (encoder em fp16, decoder quantizado em q4): o equilíbrio que faz o large-v3-turbo
// caber. Precisão maior = mais VRAM e mais lento, e nem todo repo publica todos os
// arquivos — por isso `auto` é o default e o resto é corda pra quem quer.
export const PRECISIONS = [
  { id: "auto", label: "Automática", note: "Recomendada." },
  { id: "q4", label: "q4", note: "Usa menos memória, com um pouco mais de erro." },
  { id: "q8", label: "q8", note: "Meio-termo entre q4 e fp16." },
  { id: "fp16", label: "fp16", note: "Mais precisa e mais pesada." },
  { id: "fp32", label: "fp32", note: "Precisão máxima. Exige bastante memória de vídeo." },
];

// O dtype que o transformers.js espera, por precisão escolhida.
export function dtypeFor(precision) {
  if (precision === "fp32") return { encoder_model: "fp32", decoder_model_merged: "fp32" };
  if (precision === "fp16") return { encoder_model: "fp16", decoder_model_merged: "fp16" };
  if (precision === "q8") return { encoder_model: "fp16", decoder_model_merged: "q8" };
  if (precision === "q4") return { encoder_model: "fp16", decoder_model_merged: "q4" };
  return { encoder_model: "fp16", decoder_model_merged: "q4" }; // auto
}

// === Quem falou (diarização) ===
//
// Duas fontes, e a diferença é de onde vem a informação:
//
//   meet       — as legendas do Meet (DOM). Dão o NOME certo, mas o tempo é o da
//                legenda aparecer: atrasa, pisca, e some quando ninguém liga as
//                legendas ou o seletor muda.
//   nemotron-3 — um modelo que ouve o ÁUDIO gravado e separa as vozes. Tempo
//                preciso e independente do DOM, mas as vozes saem anônimas (voz
//                0, 1, 2…). As legendas, quando existem, só emprestam os nomes.
//
// O modelo roda local mesmo com o motor de transcrição em API: o áudio não sai
// da máquina por causa dele.
export const MEET_DIARIZATION = "meet";

export const DIARIZERS = [
  {
    id: "nemotron-3",
    label: "NVIDIA Nemotron 3 Diarization",
    note: "Separa até 8 vozes ouvindo o áudio. Baixa ~100 MB (CPU) ou ~400 MB (GPU) no primeiro uso.",
    // Conversão ONNX do nvidia/Nemotron-3-Diarization (licença OpenMDW-1.1).
    // O layout dos arquivos é contrato com `sortformer.js` — por isso não é campo livre.
    repo: "NealCaren/Nemotron-3-Diarization-ONNX",
    files: {
      embed: "embed.onnx",
      fp32: "step.onnx",
      int8: "step_int8.onnx",
      melFilters: "mel_filters.bin",
      silence: "silence_embeds.bin",
    },
  },
  {
    id: MEET_DIARIZATION,
    label: "Legendas do Meet",
    note: "Não baixa nada, mas depende do DOM do Meet e erra os tempos das falas.",
  },
];

export const DEFAULT_DIARIZER = "nemotron-3";

export function diarizerById(id) {
  return DIARIZERS.find((d) => d.id === id) || null;
}

export const DIARIZE_PRECISIONS = [
  { id: "auto", label: "Automática", note: "fp32 na GPU (WebGPU) quando houver; int8 no processador quando não." },
  { id: "fp32", label: "fp32 (GPU)", note: "Mais rápido com WebGPU. Baixa ~400 MB." },
  { id: "int8", label: "int8 (processador)", note: "Baixa ~100 MB e não usa a GPU, mas é bem mais lento." },
];

// Qual arquivo abrir e onde rodar. O int8 é quantização dinâmica (MatMulInteger),
// que o WebGPU do ONNX Runtime não implementa: na GPU ele cairia pro processador
// nó a nó, pagando cópia sem ganhar nada. Então int8 é sempre WASM, e fp32 só vale
// a pena com GPU.
export function diarizerRuntime(precision, hasGpu) {
  const wantsGpu = precision === "fp32" || (precision !== "int8" && hasGpu);
  if (wantsGpu && hasGpu) return { weights: "fp32", device: "webgpu" };
  if (precision === "fp32") return { weights: "fp32", device: "wasm" };
  return { weights: "int8", device: "wasm" };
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
    models: ["whisper-1", "gpt-4o-transcribe", "gpt-4o-mini-transcribe"],
    note: "Cerca de US$ 0,36 por hora de reunião. Aceita envios de até 25 MB.",
  },
  {
    id: "groq",
    label: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "whisper-large-v3-turbo",
    authHeader: "bearer",
    models: ["whisper-large-v3-turbo", "whisper-large-v3", "distil-whisper-large-v3-en"],
    note: "O mais barato, cerca de US$ 0,04 por hora. Roda o mesmo modelo da opção local.",
  },
  {
    id: "together",
    label: "Together AI",
    baseUrl: "https://api.together.ai/v1",
    model: "openai/whisper-large-v3",
    authHeader: "bearer",
    models: ["openai/whisper-large-v3", "nvidia/parakeet-tdt-0.6b-v3", "deepgram/nova-3-multi"],
    note: "Cerca de US$ 0,09 por hora. Aceita envios de até 500 MB.",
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
    note: "Inclua a api-version na URL. O modelo é o nome do seu deployment.",
  },
  {
    id: "custom",
    label: "Outro (URL própria)",
    baseUrl: "",
    model: "",
    authHeader: "bearer",
    models: [],
    note: "Speaches, LM Studio, vLLM, whisper.cpp ou um servidor da sua empresa.",
  },
];

export function providerById(id) {
  return PROVIDERS.find((p) => p.id === id) || PROVIDERS[PROVIDERS.length - 1];
}

export const DEFAULTS = {
  engine: LOCAL,
  language: "portuguese",
  // Transcrever ao parar é o comportamento de sempre — desligar é pra quem quer
  // gravar agora e transcrever depois (máquina ocupada, várias reuniões
  // seguidas, ou pra não gastar API sem revisar antes). A gravação fica salva
  // de qualquer jeito, e o popup transcreve quando o usuário mandar.
  autoTranscribe: true,
  // Gravar sozinho ao entrar na reunião. Desligado por padrão: gravar sem
  // ninguém ter pedido é o tipo de surpresa que ninguém quer numa reunião.
  autoStart: false,
  local: { model: DEFAULT_MODEL, precision: "auto" },
  diarization: { method: DEFAULT_DIARIZER, precision: "auto" },
  api: { provider: "openai", baseUrl: "", model: "", apiKey: "", uploadLimitMb: 24 },
  autoSave: { enabled: false, folder: "MeetWhisper", audio: true, transcript: true },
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
    local: {
      model: String(raw?.local?.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL,
      precision: PRECISIONS.some((p) => p.id === raw?.local?.precision) ? raw.local.precision : "auto",
    },
    diarization: {
      method: DIARIZERS.some((d) => d.id === raw?.diarization?.method) ? raw.diarization.method : DEFAULT_DIARIZER,
      precision: DIARIZE_PRECISIONS.some((p) => p.id === raw?.diarization?.precision) ? raw.diarization.precision : "auto",
    },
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
    },
    autoSave: normalizeAutoSave(raw?.autoSave),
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
    else if (!/^[\w.-]+\/[\w.-]+$/.test(s.local.model)) {
      out.push('O modelo precisa ter o formato "organização/modelo" — ex.: onnx-community/whisper-base.');
    }
    return out;
  }
  const api = resolveApi(s);
  if (!api.baseUrl) out.push("Falta a URL da API.");
  else if (!/^https?:\/\//i.test(api.baseUrl)) out.push("A URL da API precisa começar com https:// (ou http:// se for local).");
  if (!api.apiKey) out.push("Falta a API key.");
  if (!api.model) out.push("Falta o nome do modelo no serviço (ex.: whisper-1).");
  return out;
}

export function isUsable(settings) {
  return problemsWith(settings).length === 0;
}

// === Persistência ===
// chrome.storage.local, nunca `sync`: a API key sincronizada subiria pra conta
// Google do usuário e desceria em toda máquina onde ele logar no Chrome.

export async function getSettings() {
  try {
    const stored = await chrome.storage.local.get(KEY);
    return normalize(stored?.[KEY]);
  } catch {
    return normalize({});
  }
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
