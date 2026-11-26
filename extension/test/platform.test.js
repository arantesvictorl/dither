import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  PLATFORMS, TAB_URL_PATTERNS, platformFor, platformName, isMeetingUrl, canHostCall, isRecordableTab,
  meetingKey, keyOutlivesCall, meetingLabel, displayUrl, pickMeetingTab,
} from "../src/lib/platform.js";
import * as meet from "../src/lib/meet.js";

const MEET_URLS = [
  "https://meet.google.com/acf-fqam-dps",
  "https://meet.google.com/acf-fqam-dps?hs=1",
  "https://meet.google.com/meet/phg-nrwi-zvv",
  "https://meet.google.com/meet/PHG-nrwi-zvv?authuser=0&hs=122&",
  "https://meet.google.com/meet/",
  "https://meet.google.com/landing",
  "https://meet.google.com/home?authuser=1",
  "https://meet.google.com/acf-fqam-dpsx",
];
const TEAMS_APP = "https://teams.microsoft.com/v2/";
const TEAMS_MEETING = "https://teams.live.com/meet/9312345678901?p=abc";
const OTHER = ["https://example.com/abc-defg-hij", "chrome://extensions", "", undefined, null];

test("platformFor escolhe o adapter pelo site", () => {
  assert.equal(platformName("https://meet.google.com/landing"), "Meet");
  assert.equal(platformName(TEAMS_APP), "Teams");
  assert.equal(platformName("https://teams.cloud.microsoft/"), "Teams");
  assert.equal(platformName(TEAMS_MEETING), "Teams");
  for (const url of OTHER) assert.equal(platformFor(url), null);
  assert.equal(platformFor("https://meet.google.com.evil.example/abc-defg-hij"), null);
});

// A trava do Meet: tudo que o background e o popup perguntavam ao lib/meet.js
// tem que sair igual pelo seam.
test("para URLs do Meet o seam responde exatamente o que o lib/meet.js respondia", () => {
  for (const url of MEET_URLS) {
    assert.equal(isMeetingUrl(url), meet.isMeetingUrl(url), url);
    assert.equal(canHostCall(url), meet.isMeetingUrl(url), url);
    assert.equal(isRecordableTab(url, false), meet.isMeetingUrl(url), url);
    assert.equal(isRecordableTab(url, true), meet.isMeetingUrl(url), url);
    assert.equal(meetingKey(url), meet.meetingCode(url), url);
    assert.equal(meetingLabel(url), meet.meetingCode(url) || "", url);
    assert.equal(displayUrl(url), url.replace(/^https:\/\//, "").slice(0, 40), url);
    assert.equal(keyOutlivesCall(url), false);
  }
});

test("o adapter do Meet é o lib/meet.js, função por função", () => {
  const site = platformFor("https://meet.google.com/abc-defg-hij");
  for (const fn of ["isInActiveCall", "isOnEndScreen", "meetingName", "selfName", "observeCaptions", "observeSpeakers", "turnOnCaptions", "turnOffCaptions"]) {
    assert.equal(site[fn], meet[fn], fn);
  }
  // O que só o Teams tem não existe no Meet: o content script e o probe caem
  // no caminho de sempre.
  assert.equal(site.micMuted, null);
  assert.equal(site.callEnded, null);
  assert.equal(site.remoteAudio, null);
});

test("os resultados do adapter do Meet nos fixtures de sempre não mudaram", () => {
  const site = platformFor("https://meet.google.com/abc-defg-hij");
  const doc = ({ title = "", innerText = "", inCall = false, self = null } = {}) => ({
    title,
    body: { innerText },
    querySelector: (sel) => {
      if (sel.includes("jsname") && inCall) return {};
      if (sel.startsWith("header img") && self) return { getAttribute: (k) => (k === "alt" ? self : null) };
      return null;
    },
    querySelectorAll: () => [],
  });
  assert.equal(site.isInActiveCall(doc({ inCall: true })), true);
  assert.equal(site.isInActiveCall(doc()), false);
  assert.equal(site.isOnEndScreen(doc({ innerText: "Você saiu da reunião" })), true);
  assert.equal(site.isOnEndScreen(doc({ innerText: "Pessoas (4)" })), false);
  assert.equal(site.meetingName(doc({ title: "Meet - Alinhamento ENAP" })), "Alinhamento ENAP");
  assert.equal(site.meetingName(doc({ title: "Meet - acf-fqam-dps" })), null);
  assert.equal(site.selfName(doc({ self: "Victor Arantes" })), "Victor Arantes");
  assert.equal(site.selfName(doc()), null);
});

test("no Teams a URL quase nunca diz que há reunião: vale o sinal de call da aba", () => {
  assert.equal(isMeetingUrl(TEAMS_APP), false);
  assert.equal(canHostCall(TEAMS_APP), true);
  assert.equal(isRecordableTab(TEAMS_APP, false), false, "o Teams parado no chat não é uma reunião");
  assert.equal(isRecordableTab(TEAMS_APP, true), true);
  assert.equal(isRecordableTab(TEAMS_MEETING, false), true);
  assert.equal(meetingLabel(TEAMS_APP), "Teams");
  assert.equal(keyOutlivesCall(TEAMS_APP), true);
  for (const url of OTHER) {
    assert.equal(isMeetingUrl(url), false);
    assert.equal(canHostCall(url), false);
    assert.equal(isRecordableTab(url, true), false, "sinal de call fora de um site de reunião não vale");
    assert.equal(meetingKey(url), null);
    assert.equal(meetingLabel(url), "");
  }
});

test("meetingKey: trocar de tela no Teams não é sair da reunião, sair do site é", () => {
  assert.equal(meetingKey(TEAMS_APP), meetingKey("https://teams.microsoft.com/v2/?meetingjoin=true"));
  assert.equal(meetingKey(TEAMS_APP), meetingKey(TEAMS_MEETING));
  assert.notEqual(meetingKey(TEAMS_APP), null);
  assert.equal(meetingKey("https://www.office.com/"), null);
  assert.notEqual(meetingKey(TEAMS_APP), meetingKey("https://meet.google.com/abc-defg-hij"));
});

test("pickMeetingTab: só abas do Meet, a regra é a de sempre (a ativa, senão a primeira)", () => {
  const a = { id: 1, url: "https://meet.google.com/landing", active: false };
  const b = { id: 2, url: "https://meet.google.com/abc-defg-hij", active: true };
  assert.equal(pickMeetingTab([a, b]), b);
  assert.equal(pickMeetingTab([a, { ...b, active: false }]), a);
  assert.equal(pickMeetingTab([]), null);
  assert.equal(pickMeetingTab(undefined), null);
});

test("pickMeetingTab: o Teams aberto fora de uma call não conta, e não esconde o Meet", () => {
  const teamsIdle = { id: 1, url: TEAMS_APP, active: true };
  const meetTab = { id: 2, url: "https://meet.google.com/abc-defg-hij", active: false };
  assert.equal(pickMeetingTab([teamsIdle]), null);
  assert.equal(pickMeetingTab([teamsIdle, meetTab]), meetTab);
  assert.equal(pickMeetingTab([teamsIdle], new Set([1])), teamsIdle);
  // Nenhuma ativa: a que está em call ganha da que só está aberta.
  const meetLanding = { id: 3, url: "https://meet.google.com/landing", active: false };
  assert.equal(pickMeetingTab([meetLanding, { ...teamsIdle, active: false }], new Set([1])).id, 1);
});

test("pickMeetingTab: com uma aba ativa por janela, ganha a que está em call", () => {
  const meetLanding = { id: 1, url: "https://meet.google.com/landing", active: true };
  const teamsCall = { id: 2, url: TEAMS_APP, active: true };
  assert.equal(pickMeetingTab([meetLanding, teamsCall], new Set([2])), teamsCall);
  // Sem ninguém em call, a primeira ativa, como sempre.
  assert.equal(pickMeetingTab([meetLanding, { ...teamsCall, url: TEAMS_MEETING }]), meetLanding);
});

// O manifest não pode importar o seam, então a lista de sites existe em dois
// lugares. Este teste é o que impede que se afastem.
test("o manifest injeta os scripts e pede permissão para todo site do seam", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(TAB_URL_PATTERNS, PLATFORMS.flatMap((p) => p.urlPatterns));
  for (const pattern of TAB_URL_PATTERNS) assert.ok(manifest.host_permissions.includes(pattern), pattern);
  assert.equal(manifest.content_scripts.length, 5);
  for (const entry of manifest.content_scripts) {
    // A largura que o site enxerga só é mexida no Meet (ver src/page-width.js).
    const expected = entry.js[0] === "dist/page-width.js" ? PLATFORMS[0].urlPatterns : TAB_URL_PATTERNS;
    assert.deepEqual([...entry.matches].sort(), [...expected].sort(), entry.js[0]);
    assert.equal(entry.all_frames, false, "a reunião roda no frame de cima nos dois sites");
  }
  // As fontes, o fundo e o símbolo do painel da página: liberados para os sites do seam e
  // só eles.
  assert.equal(manifest.web_accessible_resources.length, 1);
  const [fonts] = manifest.web_accessible_resources;
  assert.deepEqual(fonts.resources, ["fonts/*.woff2", "patterns/background-dark.svg", "icons/symbol.svg"]);
  assert.deepEqual([...fonts.matches].sort(), [...TAB_URL_PATTERNS].sort());
});
