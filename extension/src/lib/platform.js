// O seam entre a extensão e o site da reunião. Hoje são dois: Google Meet e
// Microsoft Teams (cliente web). Cada um tem o seu adapter (lib/meet.js e
// lib/teams.js), que é o único lugar que sabe como aquele site desenha uma
// reunião. Este arquivo só escolhe o adapter pela URL e responde, para os dois,
// as perguntas que o background e o popup fazem sem ter DOM nenhum.
//
// O resto do código não compara hostname: pergunta aqui.

import * as meet from "./meet.js";
import * as teams from "./teams.js";

const MEET_URL_PATTERNS = ["https://meet.google.com/*"];

function isMeetHost(url) {
  return /^https:\/\/meet\.google\.com(?:[/?#]|$)/i.test(url || "");
}

// O Meet: a URL diz tudo (o código da reunião), e o adapter é o lib/meet.js
// como sempre foi.
const MEET = {
  id: "meet",
  name: "Meet",
  urlPatterns: MEET_URL_PATTERNS,
  claims: isMeetHost,
  isMeetingUrl: meet.isMeetingUrl,
  // Só a página de uma reunião pode ter call.
  canHostCall: meet.isMeetingUrl,
  meetingKey: meet.meetingCode,
  keyOutlivesCall: false,
  // O popup sempre tratou qualquer aba do Meet como "a reunião", até a da
  // página inicial. Fica como era.
  everyTabCounts: true,
  meetingLabel: (url) => meet.meetingCode(url) || "",
  displayUrl: (url) => (url || "").replace(/^https:\/\//, "").slice(0, 40),
  isInActiveCall: meet.isInActiveCall,
  isOnEndScreen: meet.isOnEndScreen,
  meetingName: meet.meetingName,
  selfName: meet.selfName,
  observeCaptions: meet.observeCaptions,
  observeSpeakers: meet.observeSpeakers,
  turnOnCaptions: meet.turnOnCaptions,
  turnOffCaptions: meet.turnOffCaptions,
  micMuted: null,
  callEnded: null,
  remoteAudio: null,
  pageProvesCall: false,
  dock: meet.DOCK,
};

// O Teams: a URL diz pouco. Qualquer página dele pode ter uma call (quem entra
// pelo calendário não muda para uma URL de reunião), e a reunião de uma aba é a
// própria aba até a call acabar.
const TEAMS = {
  id: "teams",
  name: "Teams",
  urlPatterns: teams.TEAMS_URL_PATTERNS,
  claims: teams.isTeamsUrl,
  isMeetingUrl: teams.isMeetingUrl,
  canHostCall: teams.isTeamsUrl,
  meetingKey: teams.meetingKey,
  keyOutlivesCall: true,
  everyTabCounts: false,
  meetingLabel: () => "Teams",
  displayUrl: teams.displayUrl,
  isInActiveCall: teams.isInActiveCall,
  isOnEndScreen: teams.isOnEndScreen,
  meetingName: teams.meetingName,
  selfName: teams.selfName,
  observeCaptions: teams.observeCaptions,
  observeSpeakers: teams.observeSpeakers,
  turnOnCaptions: teams.turnOnCaptions,
  turnOffCaptions: teams.turnOffCaptions,
  micMuted: teams.micMuted,
  callEnded: teams.callEnded,
  remoteAudio: {
    isMain: teams.isMainAudio,
    looksDead: teams.mainAudioLooksDead,
    silentDb: teams.REMOTE_SILENT_DB,
    loudDb: teams.REMOTE_LOUD_DB,
  },
  // A call segue de pé com a pessoa no chat ou no calendário, e ninguém sabe
  // se o botão de desligar continua no DOM nessa hora. A conexão de áudio da
  // página, vista pelo probe, segura a call que o botão começou.
  pageProvesCall: true,
  dock: teams.DOCK,
};

export const PLATFORMS = [MEET, TEAMS];

/** Os padrões de URL de todos os sites: o manifest e o tabs.query usam estes. */
export const TAB_URL_PATTERNS = PLATFORMS.flatMap((p) => p.urlPatterns);

/** O adapter do site desta URL, ou null se não é um site de reunião. */
export function platformFor(url) {
  return PLATFORMS.find((p) => p.claims(url)) || null;
}

/** "Meet", "Teams" ou null. */
export function platformName(url) {
  return platformFor(url)?.name ?? null;
}

/** A URL, sozinha, já é de uma reunião. */
export function isMeetingUrl(url) {
  return Boolean(platformFor(url)?.isMeetingUrl(url));
}

/** A página pode ter uma call, mesmo que a URL não diga. */
export function canHostCall(url) {
  return Boolean(platformFor(url)?.canHostCall(url));
}

/**
 * Dá para gravar esta aba? Ou a URL já é de uma reunião, ou o content script
 * dela disse que há uma call de pé (`inCall`). No Meet a primeira resposta
 * basta. No Teams a URL quase nunca diz, e é a segunda que vale: uma aba do
 * Teams parada no chat não é uma reunião.
 */
export function isRecordableTab(url, inCall = false) {
  return isMeetingUrl(url) || (Boolean(inCall) && canHostCall(url));
}

/**
 * A identidade da reunião que a URL mostra, ou null fora de uma. Serve para
 * distinguir "a mesma reunião com outra URL" de "saiu da reunião". No Meet é o
 * código; no Teams é fixa por aba (ver lib/teams.js).
 */
export function meetingKey(url) {
  return platformFor(url)?.meetingKey(url) ?? null;
}

/**
 * A identidade sobrevive ao fim da call? No Teams sim: ela é da aba, e
 * esquecê-la faria a próxima troca de URL passar por reunião nova.
 */
export function keyOutlivesCall(url) {
  return Boolean(platformFor(url)?.keyOutlivesCall);
}

/** O rótulo curto do popup: o código no Meet, o nome do site no Teams. */
export function meetingLabel(url) {
  return platformFor(url)?.meetingLabel(url) ?? "";
}

/** O endereço num tamanho que cabe na tela. */
export function displayUrl(url) {
  const p = platformFor(url);
  return p ? p.displayUrl(url) : (url || "").replace(/^https:\/\//, "");
}

/**
 * Entre as abas dos sites de reunião, a que o popup deve tratar como "a
 * reunião": a ativa que está em call, senão a ativa, senão uma que está em
 * call, senão a primeira. Abas que só
 * poderiam ter uma call e não têm (o Teams aberto o dia inteiro) ficam de fora.
 */
export function pickMeetingTab(tabs, inCallTabIds = new Set()) {
  const candidates = (tabs || []).filter((t) => {
    const p = platformFor(t?.url);
    if (!p) return false;
    return p.everyTabCounts || isRecordableTab(t.url, inCallTabIds.has(t.id));
  });
  // A busca cobre todas as janelas, e cada uma tem a sua aba ativa: entre as
  // ativas ganha a que está em call, senão a página inicial do Meet esquecida
  // em outra janela passaria na frente da reunião.
  return (
    candidates.find((t) => t.active && inCallTabIds.has(t.id)) ||
    candidates.find((t) => t.active) ||
    candidates.find((t) => inCallTabIds.has(t.id)) ||
    candidates[0] ||
    null
  );
}
