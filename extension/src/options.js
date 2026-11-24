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
  LOCAL, API, LOCAL_MODELS, PRECISIONS, PROVIDERS, DEFAULTS,
  LOCAL_DIARIZE_MODELS, DIARIZE_PRECISIONS, DIARIZE_PROVIDERS, DIARIZE_FORMATS,
  getSettings, saveSettings, normalize, providerById, diarizeProviderById, resolveApi, resolveDiarizeApi,
  endpointOf, problemsWith, diarizesInTranscription, sanitizeFolder, downloadPath,
  builtInSpeakers,
} from "./lib/settings.js";
import { probe } from "./lib/stt-api.js";
import { TRANSCRIPTION, DIARIZATION, checkRepo, searchModels, describeCheck } from "./lib/hub.js";
import { initThemeToggle } from "./lib/theme.js";
import { initCompanionSection } from "./options-companion.js";

const $ = (id) => document.getElementById(id);

const CUSTOM_MODEL = "__custom__";

// As notas de lib/settings.js servem a outras telas e algumas são longas para
// uma legenda de linha. Aqui ficam as versões curtas; sem entrada, vale a da lib.
const SHORT_NOTES = {
  model: { "onnx-community/whisper-large-v3-turbo": "A melhor qualidade. Baixa cerca de 800 MB." },
  provider: {
    groq: "O mais barato, cerca de US$ 0,04 por hora.",
    azure: "Em Modelo, use o nome do seu deployment.",
  },
  diarizeModel: { [LOCAL_DIARIZE_MODELS[0]?.id]: "Separa até 8 vozes. Baixa cerca de 400 MB." },
  diarizePrecision: { int8: "Baixa só 100 MB, mas é bem mais lento." },
  diarizeProvider: { custom: "Um servidor seu, no formato da OpenAI ou da Together." },
};
const noteOf = (group, item) => (item ? SHORT_NOTES[group][item.id] || item.note || "" : "");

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
  model.appendChild(new Option("Outro, do Hugging Face…", CUSTOM_MODEL));

  for (const p of PRECISIONS) $("precision").appendChild(new Option(p.label, p.id));
  for (const p of PROVIDERS) $("provider").appendChild(new Option(p.label, p.id));
  for (const [id, label] of LANGUAGES) $("language").appendChild(new Option(label, id));
  const dModel = $("diarize-model-select");
  for (const m of LOCAL_DIARIZE_MODELS) dModel.appendChild(new Option(m.label, m.id));
  dModel.appendChild(new Option("Outro, do Hugging Face…", CUSTOM_MODEL));
  for (const p of DIARIZE_PRECISIONS) $("diarize-precision").appendChild(new Option(p.label, p.id));
  for (const p of DIARIZE_PROVIDERS) $("diarize-provider").appendChild(new Option(p.label, p.id));
  for (const f of DIARIZE_FORMATS) $("diarize-format").appendChild(new Option(f.label, f.id));
}

// === Formulário ⇄ Configurações ===

function toForm(s) {
  $(s.engine === API ? "engine-api" : "engine-local").checked = true;
  $("auto-transcribe").checked = s.autoTranscribe;
  $("auto-start").checked = s.autoStart;
  $("one-click-start").checked = s.oneClickStart;

  const known = LOCAL_MODELS.some((m) => m.id === s.local.model);
  $("model-select").value = known ? s.local.model : CUSTOM_MODEL;
  $("model-custom").value = known ? "" : s.local.model;
  $("precision").value = s.local.precision;

  const d = s.diarization;
  $(`diarize-${d.method}`).checked = true;
  const knownD = LOCAL_DIARIZE_MODELS.some((m) => m.id === d.local.model);
  $("diarize-model-select").value = knownD ? d.local.model : CUSTOM_MODEL;
  $("diarize-model-custom").value = knownD ? "" : d.local.model;
  $("diarize-precision").value = d.local.precision;
  $("diarize-provider").value = d.api.provider;
  $("diarize-base-url").value = d.api.baseUrl;
  $("diarize-api-key").value = d.api.apiKey;
  $("diarize-api-model").value = d.api.model;
  $("diarize-format").value = d.api.format;

  $("provider").value = s.api.provider;
  $("base-url").value = s.api.baseUrl;
  $("api-key").value = s.api.apiKey;
  $("api-model").value = s.api.model;
  $("upload-limit").value = s.api.uploadLimitMb;
  $("api-speakers").value = s.api.speakers;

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
    oneClickStart: $("one-click-start").checked,
    local: {
      model: picked === CUSTOM_MODEL ? $("model-custom").value : picked,
      precision: $("precision").value,
    },
    diarization: {
      method: document.querySelector('input[name="diarize"]:checked')?.value,
      local: {
        model: $("diarize-model-select").value === CUSTOM_MODEL ? $("diarize-model-custom").value : $("diarize-model-select").value,
        precision: $("diarize-precision").value,
      },
      api: {
        provider: $("diarize-provider").value,
        baseUrl: $("diarize-base-url").value,
        apiKey: $("diarize-api-key").value,
        model: $("diarize-api-model").value,
        format: $("diarize-format").value,
      },
    },
    api: {
      provider: $("provider").value,
      baseUrl: $("base-url").value,
      model: $("api-model").value,
      apiKey: $("api-key").value,
      uploadLimitMb: $("upload-limit").value,
      speakers: $("api-speakers").value,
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
  $("model-note").textContent = noteOf("model", LOCAL_MODELS.find((m) => m.id === picked));
  $("precision-note").textContent = PRECISIONS.find((p) => p.id === $("precision").value)?.note || "";

  renderDiarization();

  const preset = providerById($("provider").value);
  $("provider-note").textContent = noteOf("provider", preset);
  $("base-url").placeholder = preset.baseUrl || "https://seu-servidor/v1";
  $("api-model").placeholder = preset.model || "whisper-1";
  // Os gpt-4o-transcribe não retornam timestamps, e sem eles o align.js não tem
  // como cruzar os trechos com as Falas — a transcrição sai sem quem falou.
  $("api-model-note").textContent = preset.id === "openai"
    ? "Para nomes, use whisper-1 ou gpt-4o-transcribe-diarize."
    : "";

  const datalist = $("api-model-options");
  datalist.innerHTML = "";
  for (const m of preset.models) datalist.appendChild(new Option(m));

  // Modelo que transcreve e diz quem falou na mesma chamada (Scribe v2, MAI
  // Transcribe…): dizer o que vai acontecer evita configurar a diarização à toa.
  const form = fromForm();
  const builtIn = builtInSpeakers(form);
  const model = resolveApi(form).model;
  $("api-speakers-note").textContent = builtIn
    ? "Sim. A seção Quem falou não é usada."
    : $("api-speakers").value === "auto" && model
      ? "Não reconheci este modelo. Se ele diz, escolha Sim."
      : "";
  $("diarize-builtin-note").hidden = !builtIn;

  // O erro mais fácil de cometer aqui é colar a rota inteira e receber 404 sem
  // explicação. Mostrar a URL final resolve isso antes de acontecer.
  const url = endpointOf($("base-url").value || preset.baseUrl);
  $("endpoint-preview").textContent = url
    ? `Vai chamar ${url}`
    : preset.id === "azure" ? "Inclua a api-version na URL." : "";
  // A URL mora em "Avançado", mas sem ela Azure e servidor próprio não andam.
  if (!preset.baseUrl) $("api-advanced").open = true;

  $("autosave-details").hidden = !$("autosave-enabled").checked;
  // O campo é livre e a pasta é saneada na hora de salvar ("C:\x" vira "x"):
  // mostrar o caminho final evita a surpresa de procurar arquivo onde não está.
  const folder = sanitizeFolder($("autosave-folder").value);
  $("autosave-preview").textContent = `Salva em Downloads/${downloadPath(folder, "")}`.replace(/\/$/, "");
}

function renderDiarization() {
  const method = document.querySelector('input[name="diarize"]:checked')?.value;
  $("diarize-local-fields").hidden = method !== LOCAL;
  $("diarize-api-fields").hidden = method !== API;
  $("diarize-test-btn").hidden = method !== API;

  const picked = $("diarize-model-select").value;
  $("diarize-model-custom-field").hidden = picked !== CUSTOM_MODEL;
  $("diarize-model-note").textContent = noteOf("diarizeModel", LOCAL_DIARIZE_MODELS.find((m) => m.id === picked));
  $("diarize-precision-note").textContent =
    noteOf("diarizePrecision", DIARIZE_PRECISIONS.find((p) => p.id === $("diarize-precision").value));

  const preset = diarizeProviderById($("diarize-provider").value);
  $("diarize-provider-note").textContent = noteOf("diarizeProvider", preset);
  $("diarize-base-url").placeholder = preset.baseUrl || "https://seu-servidor/v1";
  $("diarize-api-model").placeholder = preset.model || "nome-do-modelo";
  // Presets já sabem o dialeto; só a URL própria precisa dizer qual fala.
  $("diarize-format-field").hidden = Boolean(preset.format);
  if (!preset.baseUrl) $("diarize-advanced").open = true;
  const datalist = $("diarize-api-model-options");
  datalist.innerHTML = "";
  for (const m of preset.models) datalist.appendChild(new Option(m));

  // Uma chamada só, quando dá: dizer isso evita a pessoa achar que paga duas vezes.
  const form = fromForm();
  $("diarize-shared-note").textContent = method === API
    ? diarizesInTranscription(form)
      ? "O áudio vai uma vez só."
      : form.engine === API
        ? "O áudio é enviado e cobrado duas vezes."
        : "Só a separação de vozes usa a API."
    : "";
}

// === Hugging Face: busca e conferência ===
//
// Os dois campos de "outro modelo" buscam no Hub enquanto se digita (o datalist
// vira a lista de sugestões) e conferem o repo quando ele fica completo: os
// arquivos que a extensão vai pedir existem nessa precisão? Repo errado aqui é
// melhor que repo errado no fim de uma reunião de uma hora.

const HUB_FIELDS = {
  [TRANSCRIPTION]: {
    input: "model-custom", list: "model-options", check: "model-check", select: "model-select",
    precision: () => $("precision").value,
  },
  [DIARIZATION]: {
    input: "diarize-model-custom", list: "diarize-model-options", check: "diarize-model-check", select: "diarize-model-select",
    precision: () => $("diarize-precision").value,
  },
};

const REPO = /^[\w.-]+\/[\w.-]+$/;
const hubVerdict = { [TRANSCRIPTION]: null, [DIARIZATION]: null }; // último resultado, por repo+precisão
const timers = {};

function debounce(key, ms, fn) {
  clearTimeout(timers[key]);
  timers[key] = setTimeout(fn, ms);
}

async function hubSearch(kind) {
  const f = HUB_FIELDS[kind];
  const q = $(f.input).value.trim();
  const results = await searchModels(kind, q);
  // O campo pode ter mudado enquanto a busca voava.
  if ($(f.input).value.trim() !== q) return;
  const list = $(f.list);
  list.innerHTML = "";
  for (const m of results) list.appendChild(new Option(m.id, m.id));
}

async function hubCheck(kind) {
  const f = HUB_FIELDS[kind];
  const el = $(f.check);
  if ($(f.select).value !== CUSTOM_MODEL) {
    el.textContent = "";
    return null;
  }
  const repo = $(f.input).value.trim();
  const precision = f.precision();
  if (!REPO.test(repo)) {
    el.textContent = repo ? "Use o formato organização/modelo." : "";
    el.className = "cap hub-check";
    return null;
  }
  const key = `${repo}|${precision}`;
  if (hubVerdict[kind]?.key === key) return hubVerdict[kind].result;
  el.textContent = "Verificando…";
  el.className = "cap hub-check";
  const result = await checkRepo(repo, kind, precision);
  hubVerdict[kind] = { key, result };
  if (`${$(f.input).value.trim()}|${f.precision()}` === key) {
    el.textContent = describeCheck(result, kind);
    el.className = `cap hub-check ${result.ok ? "ok" : result.ok === false ? "err" : ""}`;
  }
  return result;
}

function wireHubField(kind) {
  const f = HUB_FIELDS[kind];
  $(f.input).addEventListener("input", () => {
    debounce(`search-${kind}`, 300, () => hubSearch(kind));
    debounce(`check-${kind}`, 700, () => hubCheck(kind));
  });
  $(f.input).addEventListener("change", () => hubCheck(kind));
  $(f.select).addEventListener("change", () => {
    if ($(f.select).value === CUSTOM_MODEL) {
      hubSearch(kind);
      hubCheck(kind);
    }
  });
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

  // Repo próprio é conferido no Hub antes de salvar. Só bloqueia o que é
  // CERTEZA de quebrar (não existe, falta arquivo, exige login); sem rede, salva.
  for (const [kind, used] of [
    [TRANSCRIPTION, next.engine === LOCAL],
    [DIARIZATION, next.diarization.method === LOCAL],
  ]) {
    if (!used) continue;
    const result = await hubCheck(kind);
    if (result?.ok === false) {
      setStatus(describeCheck(result, kind), "err");
      return;
    }
  }

  const urls = [];
  if (next.engine === API) urls.push(resolveApi(next).baseUrl);
  if (next.diarization.method === API) urls.push(resolveDiarizeApi(next).baseUrl);
  let granted = true;
  for (const url of urls) granted = (await requestHostPermission(url)) && granted;

  current = await saveSettings(next);
  // A pasta salva é a saneada ("C:\Reuniões" virou "Reuniões"): devolver ao
  // campo evita o usuário achar que o que ele digitou é o que vai valer.
  $("autosave-folder").value = current.autoSave.folder;
  render();
  setStatus(
    granted ? "Salvo." : "Salvo, mas sem permissão para esse endereço.",
    granted ? "ok" : "err"
  );
}

async function onTest(target = "transcription") {
  const next = fromForm();
  const problems = problemsWith(next);
  if (problems.length) {
    setStatus(problems[0], "err");
    return;
  }
  const api = target === "diarization" ? resolveDiarizeApi(next) : resolveApi(next);
  await requestHostPermission(api.baseUrl);

  const btn = $(target === "diarization" ? "diarize-test-btn" : "test-btn");
  btn.disabled = true;
  setStatus("Testando…", "busy");
  const res = await probe(next, { target });
  btn.disabled = false;

  if (res.ok) setStatus(`Funcionou. Resposta em ${res.ms} ms.`, "ok");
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
    ? "Começa alguns segundos depois de você entrar."
    : "O Chrome pede antes um clique no ícone da extensão.";

for (const id of [
  "engine-local", "engine-api", "model-select", "precision", "provider",
  "diarize-local", "diarize-api", "diarize-meet", "diarize-model-select", "diarize-precision", "diarize-provider",
  "autosave-enabled", "autosave-transcript", "autosave-audio",
]) {
  $(id).addEventListener("change", render);
}
$("base-url").addEventListener("input", render);
$("api-model").addEventListener("input", render);
$("api-speakers").addEventListener("change", render);
$("diarize-base-url").addEventListener("input", render);
$("diarize-api-model").addEventListener("input", render);
// Trocar a precisão muda os arquivos exigidos: confere de novo.
$("precision").addEventListener("change", () => hubCheck(TRANSCRIPTION));
$("diarize-precision").addEventListener("change", () => hubCheck(DIARIZATION));
wireHubField(TRANSCRIPTION);
wireHubField(DIARIZATION);
$("autosave-folder").addEventListener("input", render);

for (const [toggle, field] of [["key-toggle", "api-key"], ["diarize-key-toggle", "diarize-api-key"]]) {
  $(toggle).addEventListener("click", () => {
    const input = $(field);
    const hidden = input.type === "password";
    input.type = hidden ? "text" : "password";
    $(toggle).textContent = hidden ? "Ocultar" : "Mostrar";
  });
}

$("save-btn").addEventListener("click", onSave);
$("test-btn").addEventListener("click", () => onTest("transcription"));
$("diarize-test-btn").addEventListener("click", () => onTest("diarization"));

getSettings().then((s) => {
  current = s;
  toForm(s);
  hubCheck(TRANSCRIPTION);
  hubCheck(DIARIZATION);
});

initCompanionSection();
