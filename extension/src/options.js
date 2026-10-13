// A tela de configurações. Adapter puro: lê o formulário, entrega pra
// `lib/settings.js` decidir o que é válido, e mostra o que ela responder.
//
// A permissão de host é pedida aqui e não no manifest de propósito: a URL da API
// é digitada pelo usuário, então não há como listá-la de antemão. `optional_host_permissions`
// + `chrome.permissions.request` no clique (que é o gesto que o Chrome exige) é o
// único jeito de falar com um endpoint arbitrário sem pedir "acesso a todos os sites"
// na instalação.
//
// Mas ela NÃO é um portão. OpenAI, Groq e Together respondem com
// `Access-Control-Allow-Origin`, então a chamada funciona por CORS mesmo sem
// permissão nenhuma — verificado. Quem precisa dela é o servidor que não manda
// CORS (um whisper.cpp na sua máquina, um proxy interno). Recusar o prompt e ficar
// impedido de salvar uma configuração que ia funcionar seria um jeito bobo de
// travar o usuário.

import {
  LOCAL, API, LOCAL_MODELS, PRECISIONS, PROVIDERS, DEFAULTS, DIARIZERS, DIARIZE_PRECISIONS, MEET_DIARIZATION,
  getSettings, saveSettings, normalize, providerById, resolveApi, endpointOf, problemsWith,
  sanitizeFolder, downloadPath,
} from "./lib/settings.js";
import { probe } from "./lib/stt-api.js";
import { initThemeToggle } from "./lib/theme.js";

const $ = (id) => document.getElementById(id);

const CUSTOM_MODEL = "__custom__";

const LANGUAGES = [
  ["portuguese", "Português"],
  ["english", "Inglês"],
  ["spanish", "Espanhol"],
  ["french", "Francês"],
  ["german", "Alemão"],
  ["italian", "Italiano"],
];

let current = normalize(DEFAULTS);

// === Montagem dos selects ===

function fillSelects() {
  const model = $("model-select");
  for (const m of LOCAL_MODELS) {
    model.appendChild(new Option(m.label, m.id));
  }
  model.appendChild(new Option("Outro modelo do Hugging Face…", CUSTOM_MODEL));

  for (const p of PRECISIONS) $("precision").appendChild(new Option(p.label, p.id));
  for (const p of PROVIDERS) $("provider").appendChild(new Option(p.label, p.id));
  for (const [id, label] of LANGUAGES) $("language").appendChild(new Option(label, id));
  for (const d of DIARIZERS) $("diarizer").appendChild(new Option(d.label, d.id));
  for (const p of DIARIZE_PRECISIONS) $("diarize-precision").appendChild(new Option(p.label, p.id));
}

// === Formulário ⇄ Configurações ===

function toForm(s) {
  $(s.engine === API ? "engine-api" : "engine-local").checked = true;
  $("auto-transcribe").checked = s.autoTranscribe;
  $("auto-start").checked = s.autoStart;

  const known = LOCAL_MODELS.some((m) => m.id === s.local.model);
  $("model-select").value = known ? s.local.model : CUSTOM_MODEL;
  $("model-custom").value = known ? "" : s.local.model;
  $("precision").value = s.local.precision;
  $("diarizer").value = s.diarization.method;
  $("diarize-precision").value = s.diarization.precision;

  $("provider").value = s.api.provider;
  $("base-url").value = s.api.baseUrl;
  $("api-key").value = s.api.apiKey;
  $("api-model").value = s.api.model;
  $("upload-limit").value = s.api.uploadLimitMb;

  $("language").value = LANGUAGES.some(([id]) => id === s.language) ? s.language : "portuguese";

  $("autosave-enabled").checked = s.autoSave.enabled;
  $("autosave-folder").value = s.autoSave.folder;
  $("autosave-transcript").checked = s.autoSave.transcript;
  $("autosave-audio").checked = s.autoSave.audio;

  render();
}

function fromForm() {
  const picked = $("model-select").value;
  return normalize({
    engine: $("engine-api").checked ? API : LOCAL,
    language: $("language").value,
    autoTranscribe: $("auto-transcribe").checked,
    autoStart: $("auto-start").checked,
    local: {
      model: picked === CUSTOM_MODEL ? $("model-custom").value : picked,
      precision: $("precision").value,
    },
    diarization: {
      method: $("diarizer").value,
      precision: $("diarize-precision").value,
    },
    api: {
      provider: $("provider").value,
      baseUrl: $("base-url").value,
      model: $("api-model").value,
      apiKey: $("api-key").value,
      uploadLimitMb: $("upload-limit").value,
    },
    autoSave: {
      enabled: $("autosave-enabled").checked,
      folder: $("autosave-folder").value,
      transcript: $("autosave-transcript").checked,
      audio: $("autosave-audio").checked,
    },
  });
}

// === Render ===

function render() {
  const isApi = $("engine-api").checked;
  $("local-section").hidden = isApi;
  $("api-section").hidden = !isApi;
  $("test-btn").hidden = !isApi;

  const picked = $("model-select").value;
  $("model-custom-field").hidden = picked !== CUSTOM_MODEL;
  $("model-note").textContent = LOCAL_MODELS.find((m) => m.id === picked)?.note || "";
  $("precision-note").textContent = PRECISIONS.find((p) => p.id === $("precision").value)?.note || "";

  const diarizer = $("diarizer").value;
  $("diarizer-note").textContent = DIARIZERS.find((d) => d.id === diarizer)?.note || "";
  $("diarize-precision-field").hidden = diarizer === MEET_DIARIZATION;
  $("diarize-precision-note").textContent =
    DIARIZE_PRECISIONS.find((p) => p.id === $("diarize-precision").value)?.note || "";

  const preset = providerById($("provider").value);
  $("provider-note").textContent = preset.note;
  $("base-url").placeholder = preset.baseUrl || "https://seu-servidor/v1";
  $("api-model").placeholder = preset.model || "whisper-1";
  // Os gpt-4o-transcribe não retornam timestamps, e sem eles o align.js não tem
  // como cruzar os trechos com as Falas — a transcrição sai sem quem falou.
  $("api-model-note").textContent = preset.id === "openai"
    ? "Use whisper-1: os modelos gpt-4o-transcribe não retornam timestamps, e sem eles não dá para identificar quem falou."
    : "";

  const datalist = $("api-model-options");
  datalist.innerHTML = "";
  for (const m of preset.models) datalist.appendChild(new Option(m));

  // O erro mais fácil de cometer aqui é colar a rota inteira e receber 404 sem
  // explicação. Mostrar a URL final resolve isso antes de acontecer.
  const url = endpointOf($("base-url").value || preset.baseUrl);
  $("endpoint-preview").textContent = url ? `Endpoint: POST ${url}` : "";

  $("autosave-details").hidden = !$("autosave-enabled").checked;
  // O campo é livre e a pasta é saneada na hora de salvar ("C:\x" vira "x"):
  // mostrar o caminho final evita a surpresa de procurar arquivo onde não está.
  const folder = sanitizeFolder($("autosave-folder").value);
  $("autosave-preview").textContent = `Salva em: Downloads/${downloadPath(folder, "2026-08-12_14h30_Reuniao.txt")}`;
}

// === Permissão de host ===

function originOf(url) {
  try {
    return `${new URL(url).origin}/*`;
  } catch {
    return null;
  }
}

// Tenta obter a permissão pro endereço. Devolve se conseguiu — e segue a vida de
// qualquer jeito.
async function requestHostPermission(baseUrl) {
  const origins = [originOf(baseUrl)].filter(Boolean);
  if (!origins.length) return false;
  try {
    if (await chrome.permissions.contains({ origins })) return true;
    return await chrome.permissions.request({ origins });
  } catch {
    return false;
  }
}

// === Status ===

let statusTimer = null;
function setStatus(text, kind = "") {
  const el = $("status");
  el.textContent = text;
  el.className = `status ${kind}`;
  clearTimeout(statusTimer);
  if (text && kind !== "busy") statusTimer = setTimeout(() => setStatus(""), 6000);
}

// === Ações ===

async function onSave() {
  const next = fromForm();
  const problems = problemsWith(next);
  if (problems.length) {
    setStatus(problems[0], "err");
    return;
  }
  const granted = next.engine === API ? await requestHostPermission(resolveApi(next).baseUrl) : true;

  current = await saveSettings(next);
  // A pasta salva é a saneada ("C:\Reuniões" virou "Reuniões"): devolver ao
  // campo evita o usuário achar que o que ele digitou é o que vai valer.
  $("autosave-folder").value = current.autoSave.folder;
  render();
  setStatus(
    granted ? "Salvo." : "Salvo. Sem autorização para esse endereço, a conexão pode falhar.",
    granted ? "ok" : "err"
  );
}

async function onTest() {
  const next = fromForm();
  const problems = problemsWith(next);
  if (problems.length) {
    setStatus(problems[0], "err");
    return;
  }
  await requestHostPermission(resolveApi(next).baseUrl);

  $("test-btn").disabled = true;
  setStatus("Testando…", "busy");
  const res = await probe(next);
  $("test-btn").disabled = false;

  if (res.ok) setStatus(`Conectado. O serviço respondeu em ${res.ms} ms.`, "ok");
  else setStatus(res.error, "err");
}

// === Ligação ===

fillSelects();
initThemeToggle($("theme-btn"));

// A ressalva do Chrome é real e específica dele: `tabCapture` exige que a
// extensão tenha sido invocada na aba, então o começo espontâneo costuma ser
// recusado. No Firefox a captura acontece dentro da página e não há esse pedágio.
$("auto-start-note").textContent =
  MW_BROWSER === "firefox"
    ? "A gravação começa uns segundos depois de você entrar na call. Parar na mão não faz ela recomeçar — a próxima reunião grava de novo."
    : "O Chrome só deixa capturar o áudio de uma aba depois de um clique no ícone da extensão: sem esse clique, a gravação automática é recusada e vira um aviso. Funciona quando você já usou a extensão naquela aba.";

for (const id of [
  "engine-local", "engine-api", "model-select", "precision", "provider", "diarizer", "diarize-precision",
  "autosave-enabled", "autosave-transcript", "autosave-audio",
]) {
  $(id).addEventListener("change", render);
}
$("base-url").addEventListener("input", render);
$("autosave-folder").addEventListener("input", render);

$("key-toggle").addEventListener("click", () => {
  const input = $("api-key");
  const hidden = input.type === "password";
  input.type = hidden ? "text" : "password";
  $("key-toggle").textContent = hidden ? "Ocultar" : "Mostrar";
});

$("save-btn").addEventListener("click", onSave);
$("test-btn").addEventListener("click", onTest);

getSettings().then((s) => {
  current = s;
  toForm(s);
});
