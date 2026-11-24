// A seção "App para Mac" das Configurações: parear, ver o que o App liberou,
// desconectar. Toda a regra está em lib/companion.js; aqui é só tela.

import {
  DEFAULT_PORT, HOST_PATTERN, createClient, getCompanion, saveCompanion, onCompanionChanged,
  isLinked, pair, resetSynced, upcomingEvents,
} from "./lib/companion.js";
import { call, BACKGROUND } from "./lib/bus.js";

const $ = (id) => document.getElementById(id);
const client = createClient();

let pairing = null; // { cancelled } enquanto um pedido espera a aprovação no App
let notice = null; // mensagem do último pedido que não deu certo

const REASONS = {
  offline: "Não encontrei o app aberto neste Mac. Abra o Meet Whisper para Mac e tente de novo.",
  denied: "O pedido foi recusado no app.",
  expired: "O pedido expirou sem resposta. Tente de novo com o app aberto.",
  cancelled: "",
};

function portFromForm() {
  const port = Number($("companion-port").value);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_PORT;
}

// Sem a permissão a conversa ainda funciona (o App responde com CORS), mas com
// ela o navegador nem pergunta. Precisa sair direto do clique.
function requestLoopbackPermission() {
  try {
    return chrome.permissions.request({ origins: [HOST_PATTERN] }).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

function fact(label, text) {
  const li = document.createElement("li");
  const b = document.createElement("b");
  b.textContent = label;
  const span = document.createElement("span");
  span.textContent = text;
  li.append(b, span);
  return li;
}

function describeSave(save) {
  if (!save?.enabled) return "Desligado no app. Ligue em Ajustes para salvar numa pasta do Mac.";
  const what = [save.transcript && `transcrição (.${save.format || "md"})`, save.audio && "áudio (.webm)"].filter(Boolean);
  return `${save.folder || "pasta escolhida no app"}: ${what.join(" e ") || "nada marcado"}`;
}

function describeCalendar(calendar) {
  if (!calendar?.connected) return "Não conectado. Conecte o Google Agenda na aba Agenda do app.";
  const next = upcomingEvents(calendar.events, Date.now(), 1)[0];
  if (!next) return `${calendar.account || "Conectado"}. Nenhuma reunião com Meet nos próximos dias.`;
  const when = new Date(next.start).toLocaleString("pt-BR", { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return `${calendar.account || "Conectado"}. Próxima: ${next.title} (${when}).`;
}

function render(cfg) {
  const linked = isLinked(cfg);
  const waiting = Boolean(pairing);
  const card = $("companion-card");
  card.classList.toggle("on", linked && !waiting);
  card.classList.toggle("wait", waiting);

  $("companion-connect").hidden = linked || waiting;
  $("companion-cancel").hidden = !waiting;
  $("companion-sync").hidden = !linked || waiting;
  $("companion-disconnect").hidden = !linked || waiting;
  $("companion-port-field").hidden = linked || waiting;
  $("companion-facts").hidden = !linked || waiting;

  if (waiting) return; // o texto do pareamento é escrito por quem conduz o pedido

  if (!linked) {
    $("companion-title").textContent = "Não conectado";
    $("companion-sub").textContent = notice || "Abra o app no Mac e clique em Conectar.";
    return;
  }

  const seen = cfg.lastSeenAt && Date.now() - cfg.lastSeenAt < 3 * 60_000;
  $("companion-title").textContent = seen ? "Conectado" : "Conectado (app fechado)";
  $("companion-sub").textContent = seen
    ? `Meet Whisper para Mac ${cfg.state?.version || ""}`.trim()
    : "As reuniões são enviadas quando o app abrir de novo.";
  const facts = $("companion-facts");
  facts.replaceChildren(
    fact("Arquivos", describeSave(cfg.state?.save)),
    fact("Agenda", describeCalendar(cfg.state?.calendar))
  );
}

async function onConnect() {
  const permission = requestLoopbackPermission(); // antes de qualquer await: é o gesto
  const port = portFromForm();
  notice = null;
  pairing = { cancelled: false };
  const mine = pairing;
  render(await getCompanion());
  $("companion-title").textContent = "Procurando o app…";
  $("companion-sub").textContent = "";
  await permission;

  const res = await pair({
    client,
    port,
    info: { client: MW_BROWSER === "firefox" ? "Firefox" : "Chrome", extensionVersion: chrome.runtime.getManifest().version },
    cancelled: () => mine.cancelled,
    onCode: (code) => {
      $("companion-title").innerHTML = `Confirme no app: <span class="pair-code"></span>`;
      $("companion-title").querySelector(".pair-code").textContent = code;
      $("companion-sub").textContent = "O app está mostrando este código. Clique em Aprovar lá.";
    },
  });
  if (pairing === mine) pairing = null;

  if (res.ok) {
    await resetSynced();
    await saveCompanion({ enabled: true, port, token: res.token, pairedAt: Date.now(), state: null, lastSeenAt: null });
    await call(BACKGROUND, "companionSync");
  } else {
    notice = REASONS[res.reason] || null;
  }
  render(await getCompanion());
}

async function onDisconnect() {
  await saveCompanion({ enabled: false, token: "", pairedAt: null, state: null, lastSeenAt: null });
  await resetSynced();
  notice = null;
}

async function onSync() {
  const btn = $("companion-sync");
  btn.disabled = true;
  btn.textContent = "Sincronizando…";
  await call(BACKGROUND, "companionSync");
  btn.disabled = false;
  btn.textContent = "Sincronizar agora";
  render(await getCompanion());
}

export async function initCompanionSection() {
  const cfg = await getCompanion();
  $("companion-port").value = cfg.port;
  render(cfg);
  $("companion-connect").addEventListener("click", onConnect);
  $("companion-cancel").addEventListener("click", () => {
    if (pairing) pairing.cancelled = true;
  });
  $("companion-disconnect").addEventListener("click", onDisconnect);
  $("companion-sync").addEventListener("click", onSync);
  onCompanionChanged(render);
}
