import test from "node:test";
import assert from "node:assert/strict";
import {
  isTeamsUrl, isMeetingUrl, meetingKey, teamsMeetingNumber, displayUrl,
  isInActiveCall, isOnEndScreen, meetingName, selfName, callEnded, micMuted,
  parseCaptions, findCaptionContainer, createCaptionReader, captionsToggleState,
  turnOnCaptions, turnOffCaptions, observeCaptions, observeSpeakers, isMainAudio, mainAudioLooksDead,
} from "../src/lib/teams.js";
import { createCaptionTracker } from "../src/lib/captions.js";
import { el, fakeDocument } from "./fake-dom.js";

// Nada disto foi visto numa reunião de verdade: os fixtures reproduzem a
// estrutura que outros projetos descrevem no código deles. Quando o Teams
// mudar o DOM, é aqui que se reproduz a quebra.

const LIGHT = "https://teams.live.com/light-meetings/launch?anon=true&coords=eyJtZWV0aW5nQ29kZSI6IjkzIn0%3D";
const CLASSIC =
  "https://teams.microsoft.com/l/meetup-join/19%3ameeting_NjQ0ZmE5%40thread.v2/0?context=%7b%22Tid%22%3a%22x%22%7d";

// === URL ===

test("isTeamsUrl aceita os três hosts do cliente web e mais nenhum", () => {
  assert.equal(isTeamsUrl("https://teams.microsoft.com/v2/"), true);
  assert.equal(isTeamsUrl("https://teams.cloud.microsoft/"), true);
  assert.equal(isTeamsUrl("https://teams.live.com/v2/"), true);
  assert.equal(isTeamsUrl("https://meet.google.com/abc-defg-hij"), false);
  assert.equal(isTeamsUrl("https://teams.microsoft.com.evil.example/v2/"), false);
  assert.equal(isTeamsUrl("http://teams.microsoft.com/v2/"), false);
  assert.equal(isTeamsUrl("não é url"), false);
  assert.equal(isTeamsUrl(undefined), false);
});

test("isMeetingUrl do Teams só reconhece os links que têm cara de reunião", () => {
  assert.equal(isMeetingUrl("https://teams.live.com/meet/9312345678901?p=abc"), true);
  assert.equal(isMeetingUrl("https://teams.microsoft.com/meet/2233445566778?p=abc"), true);
  assert.equal(isMeetingUrl(CLASSIC), true);
  assert.equal(isMeetingUrl(LIGHT), true);
  assert.equal(isMeetingUrl("https://teams.microsoft.com/dl/launcher/launcher.html?url=%2F_%23%2Fmeet%2F123"), false);
  assert.equal(isMeetingUrl("https://teams.microsoft.com/v2/"), false);
  assert.equal(isMeetingUrl("https://teams.cloud.microsoft/"), false);
  assert.equal(isMeetingUrl("https://example.com/meet/9312345678901"), false);
});

test("a identidade da reunião no Teams é a aba: não muda com a URL da SPA", () => {
  const urls = ["https://teams.microsoft.com/v2/", "https://teams.microsoft.com/v2/?meetingjoin=true", CLASSIC, LIGHT, "https://teams.cloud.microsoft/#/calendar"];
  const keys = new Set(urls.map(meetingKey));
  assert.equal(keys.size, 1);
  assert.notEqual([...keys][0], null);
  assert.equal(meetingKey("https://example.com/"), null);
  assert.equal(meetingKey(undefined), null);
});

test("displayUrl encurta o link do Teams para caber no popup", () => {
  assert.equal(teamsMeetingNumber("https://teams.live.com/meet/9312345678901?p=abc"), "9312345678901");
  assert.equal(displayUrl("https://teams.live.com/meet/9312345678901?p=abc"), "teams.live.com/meet/9312345678901");
  assert.equal(displayUrl(LIGHT), "teams.live.com");
  assert.equal(displayUrl(""), "");
});

// === Call ===

test("isInActiveCall depende do botão de desligar, em qualquer das formas conhecidas", () => {
  assert.equal(isInActiveCall(fakeDocument([el("button", { id: "hangup-button" })])), true);
  assert.equal(isInActiveCall(fakeDocument([el("button", { "data-tid": "hangup-main-btn" })])), true);
  assert.equal(isInActiveCall(fakeDocument([el("button", { "data-tid": "call-hangup" })])), true);
  // Tela de entrada: tem botão de entrar, não tem o de desligar.
  assert.equal(isInActiveCall(fakeDocument([el("button", { "data-tid": "prejoin-join-button" })])), false);
  // "Leave" em outro canto do Teams não é uma call.
  assert.equal(isInActiveCall(fakeDocument([el("button", { "aria-label": "Leave team" })])), false);
  assert.equal(isInActiveCall(fakeDocument()), false);
});

test("sala de espera não é call, mesmo que o botão de desligar já exista", () => {
  const join = el("button", { "data-tid": "prejoin-join-button" });
  const doc = fakeDocument([hangup(), join]);
  assert.equal(isInActiveCall(doc), false);
  join.remove();
  doc.body.innerText = "Someone will let you in shortly";
  assert.equal(isInActiveCall(doc), false);
  doc.body.innerText = "";
  assert.equal(isInActiveCall(doc), true);
  // Depois de admitido, o aviso de que OUTRA pessoa espera não derruba a call.
  doc.body.innerText = "Ana is waiting. Someone will let you in shortly";
  assert.equal(isInActiveCall(doc), true);
});

test("isOnEndScreen reconhece a tela de saída e a de nova tentativa", () => {
  assert.equal(isOnEndScreen(fakeDocument([], { innerText: "Did you leave by mistake? Rejoin" })), true);
  assert.equal(isOnEndScreen(fakeDocument([el("div", { "data-tid": "calling-retry-screen" })])), true);
  assert.equal(isOnEndScreen(fakeDocument([], { innerText: "Chat  Calendário" })), false);
});

test("um DOM que não responde vale como 'não achei', nunca como erro", () => {
  const hostile = {
    title: null,
    body: null,
    querySelector: () => {
      throw new Error("seletor recusado");
    },
    querySelectorAll: () => {
      throw new Error("seletor recusado");
    },
  };
  for (const doc of [hostile, {}, fakeDocument()]) {
    assert.equal(isInActiveCall(doc), false);
    assert.equal(isOnEndScreen(doc), false);
    assert.equal(meetingName(doc), null);
    assert.equal(selfName(doc), null);
    assert.equal(micMuted(doc), null);
    assert.equal(findCaptionContainer(doc), null);
    assert.deepEqual(parseCaptions(doc), []);
    assert.equal(turnOffCaptions(doc), false);
    const events = [];
    const stop = observeSpeakers({ onEvent: (e) => events.push(e), doc, setTimer: () => 0, clearTimer: () => {}, getStyle: () => ({}) });
    stop();
    assert.deepEqual(events, []);
  }
});

// === Nome ===

test("meetingName tira o nome do título da aba e recusa os genéricos", () => {
  assert.equal(meetingName(fakeDocument([], { title: "Planejamento semanal | Microsoft Teams" })), "Planejamento semanal");
  assert.equal(meetingName(fakeDocument([], { title: "(3) Chat | Planejamento semanal | Microsoft Teams" })), "Planejamento semanal");
  assert.equal(meetingName(fakeDocument([], { title: "Microsoft Teams meeting | Microsoft Teams" })), null);
  assert.equal(meetingName(fakeDocument([], { title: "Calendário | Microsoft Teams" })), null);
  assert.equal(meetingName(fakeDocument([], { title: "" })), null);
});

test("o título e o nome vistos na tela de entrada valem durante a call e somem com ela", () => {
  const title = el("span", { "data-tid": "meeting-header-title", title: "Revisão do trimestre" });
  const input = el("input", { "data-tid": "prejoin-display-name-input", value: "Victor Arantes" });
  const doc = fakeDocument([title, input], { title: "Microsoft Teams" });
  assert.equal(isInActiveCall(doc), false); // o heartbeat de antes da call é quem aprende
  title.remove();
  input.remove();
  doc.body.appendChild(el("button", { id: "hangup-button" }));
  assert.equal(isInActiveCall(doc), true);
  assert.equal(meetingName(doc), "Revisão do trimestre");
  assert.equal(selfName(doc), "Victor Arantes");
  callEnded(doc);
  assert.equal(meetingName(doc), null);
  assert.equal(selfName(doc), null);
});

test("o nome tirado do título da aba fica até a call acabar", () => {
  const doc = fakeDocument([hangup()], { title: "Calendário | Microsoft Teams" });
  assert.equal(isInActiveCall(doc), true);
  assert.equal(meetingName(doc), null);
  doc.title = "Planejamento semanal | Microsoft Teams";
  assert.equal(meetingName(doc), "Planejamento semanal");
  // A pessoa passa pelo chat e por uma seção sem nome no meio da reunião.
  doc.title = "Chat | Bruno Lima | Microsoft Teams";
  assert.equal(meetingName(doc), "Planejamento semanal");
  doc.title = "Equipes | Microsoft Teams";
  assert.equal(meetingName(doc), "Planejamento semanal");
  callEnded(doc);
  assert.equal(meetingName(doc), null);
  // Fora de uma call nada fica guardado.
  const idle = fakeDocument([], { title: "Bruno Lima | Microsoft Teams" });
  assert.equal(meetingName(idle), "Bruno Lima");
  idle.title = "Arquivos | Microsoft Teams";
  assert.equal(meetingName(idle), null);
});

// === Mudo ===

test("micMuted lê o botão do microfone: o rótulo é a ação, não o estado", () => {
  const withBtn = (attrs) => fakeDocument([el("button", { id: "microphone-button", ...attrs })]);
  assert.equal(micMuted(withBtn({ "aria-label": "Mute mic (Ctrl+Shift+M)" })), false);
  assert.equal(micMuted(withBtn({ "aria-label": "Unmute mic (Ctrl+Shift+M)" })), true);
  assert.equal(micMuted(withBtn({ "data-state": "mic-off", "aria-label": "Ativar som" })), true);
  assert.equal(micMuted(withBtn({ "aria-label": "Ativar som" })), null, "idioma desconhecido: não sei");
  assert.equal(micMuted(fakeDocument([el("button", { id: "mic-button", "aria-label": "Mute mic" })])), false);
});

// === Legendas ===

const text = (t) => el("span", { "data-tid": "closed-caption-text" }, t);
const author = (n) => el("span", { "data-tid": "author" }, n);

// Cliente completo (anfitrião): wrapper > janela > lista > items-renderer >
// ChatMessageCompact > autor + (closed-caption-message > texto).
function hostLayout(lines) {
  const rows = lines.map(([who, said]) =>
    el("div", { "data-tid": "closed-captions-v2-items-renderer" }, [
      el("div", { class: "fui-ChatMessageCompact" }, [
        el("div", {}, [author(who)]),
        el("div", { "data-tid": "closed-caption-message" }, [text(said)]),
      ]),
    ])
  );
  return el("div", { "data-tid": "closed-caption-renderer-wrapper" }, [
    el("div", { "data-tid": "closed-caption-v2-window-wrapper" }, [
      el("div", { "data-tid": "closed-caption-v2-virtual-list-content" }, rows),
    ]),
  ]);
}

// Convidado: a lista tem um div por linha, sem items-renderer nem classe.
function guestLayout(lines) {
  return el("div", { "data-tid": "closed-caption-v2-window-wrapper" }, [
    el("div", { "data-tid": "closed-caption-v2-virtual-list-content" }, lines.map(([who, said]) => el("div", {}, [author(who), text(said)]))),
  ]);
}

const LINES = [["Ana Souza", "Bom dia, pessoal."], ["Bruno Lima", "Bom dia!"], ["Ana Souza", "Vamos começar?"]];
const EXPECTED = LINES.map(([speaker, t]) => ({ speaker, text: t }));

test("parseCaptions lê o layout do cliente completo", () => {
  assert.deepEqual(parseCaptions(fakeDocument([hostLayout(LINES)])), EXPECTED);
});

test("parseCaptions lê o layout do convidado, sem invólucro de linha", () => {
  assert.deepEqual(parseCaptions(fakeDocument([guestLayout(LINES)])), EXPECTED);
});

test("parseCaptions pareia por ordem quando autor e texto vêm soltos na lista", () => {
  const flat = el("div", { "data-tid": "closed-captions-renderer" }, LINES.flatMap(([who, said]) => [author(who), text(said)]));
  assert.deepEqual(parseCaptions(fakeDocument([flat])), EXPECTED);
});

test("parseCaptions aceita os seletores de reserva e um painel de nome novo", () => {
  const panel = el("div", { "data-tid": "closed-caption-v3-panel" }, [
    el("div", {}, [el("span", { "data-tid": "caption-author" }, "Ana Souza"), el("span", { "data-tid": "live-caption-text" }, "Oi.")]),
  ]);
  // O botão da barra também casa com o coringa, e vem antes no DOM: não pode
  // ser confundido com o painel.
  const button = el("button", { id: "closed-captions-button", "data-tid": "closed-captions-button-on" }, "Captions");
  assert.deepEqual(parseCaptions(fakeDocument([button, panel])), [{ speaker: "Ana Souza", text: "Oi." }]);
});

test("parseCaptions devolve lista vazia sem painel, e linha sem autor fica sem nome", () => {
  assert.deepEqual(parseCaptions(fakeDocument([el("button", { "data-tid": "closed-captions-button-off" })])), []);
  const orphan = el("div", { "data-tid": "closed-caption-renderer-wrapper" }, [el("div", {}, [text("Alguém falou.")]), el("div", {}, [text("E de novo.")])]);
  assert.deepEqual(parseCaptions(fakeDocument([orphan])), [{ speaker: "", text: "Alguém falou." }, { speaker: "", text: "E de novo." }]);
});

test("o leitor entrega uma linha por falante (a última) e ignora linha antiga que volta ao DOM", () => {
  const read = createCaptionReader();
  assert.deepEqual(read(EXPECTED), [{ speaker: "Ana Souza", text: "Vamos começar?" }, { speaker: "Bruno Lima", text: "Bom dia!" }]);
  // Ana segue falando: a linha dela cresce.
  const grown = [...EXPECTED.slice(0, 2), { speaker: "Ana Souza", text: "Vamos começar? Primeiro ponto." }];
  assert.equal(read(grown)[0].text, "Vamos começar? Primeiro ponto.");
  // O usuário rola o painel: a lista virtualizada solta a linha nova e fica a
  // antiga. Não é fala nova.
  assert.equal(read(grown.slice(0, 2)).find((b) => b.speaker === "Ana Souza").text, "Vamos começar? Primeiro ponto.");
  // Já uma frase repetida, com a anterior ainda na tela, é fala nova.
  const repeated = [...grown, { speaker: "Ana Souza", text: "Bom dia, pessoal." }];
  assert.equal(read(repeated).find((b) => b.speaker === "Ana Souza").text, "Bom dia, pessoal.");
});

test("frase curta repetida em linha nova é fala nova, mesmo com a antiga fora da tela", () => {
  const read = createCaptionReader();
  const tracker = createCaptionTracker({ silenceMs: 2500 });
  const events = [];
  const emit = (e) => events.push(e);
  const line = (speaker, t) => ({ speaker, text: t, el: {} });
  const pump = (lines, ts) => tracker.update(read(lines), ts, emit);

  const ana1 = line("Ana", "Sim");
  pump([ana1], 1000);
  ana1.text = "Sim.";
  pump([ana1], 1500);
  // Bruno fala bastante e a lista virtualizada solta a linha da Ana.
  const b1 = line("Bruno", "Então o plano é este.");
  pump([ana1, b1], 6000);
  const b2 = line("Bruno", "Começamos na segunda.");
  pump([b1, b2], 12000);
  const before = events.length;
  // Ana concorda de novo: linha nova no fim, com a do Bruno ainda acima.
  const ana2 = line("Ana", "Sim");
  pump([b1, b2, ana2], 15000);
  ana2.text = "Sim.";
  pump([b1, b2, ana2], 15500);
  assert.deepEqual(events.slice(before).filter((e) => e.speaker === "Ana"), [{ ts_ms: 15000, speaker: "Ana", type: "start" }]);

  // A mesma frase, idêntica, em outra linha nova: ainda é fala.
  tracker.update(read([b2, ana2]), 20000, emit);
  const mark = events.length;
  const ana3 = line("Ana", "Sim.");
  pump([b2, ana2, ana3], 21000);
  assert.deepEqual(events.slice(mark).filter((e) => e.speaker === "Ana"), [{ ts_ms: 21000, speaker: "Ana", type: "start" }]);

  // Rolar para cima: elementos novos, mas a linha que fechava a lista sumiu.
  // É releitura, não fala.
  tracker.update(read([b2, ana2, ana3]), 30000, emit);
  const scroll = events.length;
  pump([line("Bruno", "Então o plano é este."), line("Ana", "Sim")], 31000);
  assert.deepEqual(events.slice(scroll).filter((e) => e.type === "start"), []);
});

test("as legendas do Teams viram os mesmos eventos de fala do Meet", () => {
  const read = createCaptionReader();
  const tracker = createCaptionTracker({ silenceMs: 2500 });
  const events = [];
  const emit = (e) => events.push(e);
  const pump = (lines, ts) => tracker.update(read(parseCaptions(fakeDocument([hostLayout(lines)]))), ts, emit);

  pump([["Ana Souza", "Bom"]], 1000);
  pump([["Ana Souza", "Bom dia, pessoal."]], 2000);
  // A linha terminada da Ana fica na tela enquanto o Bruno fala: não é fala dela.
  pump([["Ana Souza", "Bom dia, pessoal."], ["Bruno Lima", "Bom"]], 5000);
  pump([["Ana Souza", "Bom dia, pessoal."], ["Bruno Lima", "Bom dia!"]], 6000);
  pump([["Ana Souza", "Bom dia, pessoal."], ["Bruno Lima", "Bom dia!"], ["Ana Souza", "Vamos"]], 9000);
  tracker.flush(9500, emit);

  assert.deepEqual(events, [
    { ts_ms: 1000, speaker: "Ana Souza", type: "start" },
    { ts_ms: 5000, speaker: "Bruno Lima", type: "start" },
    { ts_ms: 2000, speaker: "Ana Souza", type: "stop" },
    { ts_ms: 9000, speaker: "Ana Souza", type: "start" },
    { ts_ms: 6000, speaker: "Bruno Lima", type: "stop" },
    { ts_ms: 9000, speaker: "Ana Souza", type: "stop" },
  ]);
});

// === Ligar as legendas ===

test("captionsToggleState lê o estado antes de qualquer clique", () => {
  assert.equal(captionsToggleState(el("button", { "data-tid": "closed-captions-button-on" })), "on");
  assert.equal(captionsToggleState(el("button", { "data-tid": "closed-captions-button-off" })), "off");
  assert.equal(captionsToggleState(el("div", { role: "menuitemcheckbox", "aria-checked": "true" })), "on");
  assert.equal(captionsToggleState(el("div", { id: "closed-captions-button" }, "Turn on live captions")), "off");
  assert.equal(captionsToggleState(el("div", { id: "closed-captions-button" }, "Turn off live captions")), "on");
  assert.equal(captionsToggleState(el("div", { id: "closed-captions-button" }, "Desativar legendas ao vivo")), "on");
  assert.equal(captionsToggleState(el("div", { id: "closed-captions-button" })), null);
  assert.equal(captionsToggleState(null), null);
});

// Timers imediatos e um relógio que anda 5 s por consulta: o processo inteiro
// (tentativas, esperas, desistência) corre em poucos milissegundos.
function fastTimers() {
  let t = 0;
  return { setTimer: (fn) => setImmediate(fn), now: () => (t += 5000) };
}
// Espera em voltas do laço de eventos, não em milissegundos: não depende de
// quão ocupada está a máquina que roda os testes.
async function settled() {
  for (let i = 0; i < 1500; i++) await new Promise((r) => setImmediate(r));
}
const hangup = () => el("button", { id: "hangup-button" });

function toggleButton(state) {
  const btn = el("button", { id: "closed-captions-button", "data-tid": `closed-captions-button-${state}` });
  btn.onClick = () => btn.setAttribute("data-tid", btn.getAttribute("data-tid").endsWith("-on") ? "closed-captions-button-off" : "closed-captions-button-on");
  return btn;
}

test("liga as legendas pelo botão da barra, esconde o painel e desfaz tudo ao parar", async () => {
  const btn = toggleButton("off");
  const doc = fakeDocument([hangup(), btn]);
  assert.equal(turnOnCaptions(doc, fastTimers()), true);
  await settled();
  assert.equal(btn.clicks, 1);
  assert.equal(captionsToggleState(btn), "on");
  assert.notEqual(doc.getElementById("mw-teams-captions-hide"), null);

  assert.equal(turnOffCaptions(doc), true);
  await settled();
  assert.equal(btn.clicks, 2);
  assert.equal(captionsToggleState(btn), "off");
  assert.equal(doc.getElementById("mw-teams-captions-hide"), null);
});

test("legendas que o usuário já tinha ligado não são tocadas nem escondidas", async () => {
  const btn = toggleButton("on");
  const doc = fakeDocument([hangup(), btn]);
  turnOnCaptions(doc, fastTimers());
  await settled();
  assert.equal(btn.clicks, 0);
  assert.equal(doc.getElementById("mw-teams-captions-hide"), null);
  assert.equal(turnOffCaptions(doc), false);
  await settled();
  assert.equal(btn.clicks, 0);
});

test("liga as legendas pelo menu Mais e Idioma e fala, e fecha o menu que abriu", async () => {
  const more = el("button", { id: "callingButtons-showMoreBtn", "aria-expanded": "false" });
  const menu = el("div", { role: "menu" });
  const doc = fakeDocument([hangup(), more]);
  const item = el("div", { id: "closed-captions-button" }, "Turn on live captions");
  const language = el("div", { id: "LanguageSpeechMenuControl-id" });
  language.onClick = () => menu.appendChild(item);
  more.onClick = () => {
    const open = more.getAttribute("aria-expanded") === "true";
    more.setAttribute("aria-expanded", open ? "false" : "true");
    if (open) menu.remove();
    else doc.body.appendChild(menu).appendChild(language);
  };
  turnOnCaptions(doc, fastTimers());
  await settled();
  assert.equal(item.clicks, 1);
  assert.equal(more.getAttribute("aria-expanded"), "false", "o menu volta fechado");
  assert.equal(turnOffCaptions(doc), true);
});

// Timers que guardam quanto cada espera pediu, para conferir o ritmo.
function recordingTimers() {
  const waits = [];
  let t = 0;
  return { waits, setTimer: (fn, ms) => (waits.push(ms), setImmediate(fn)), now: () => (t += 5000) };
}

test("sem controle de legendas, insiste pouco: duas tentativas seguidas e depois uma por minuto", async () => {
  const more = el("button", { id: "callingButtons-showMoreBtn", "aria-expanded": "false" });
  const doc = fakeDocument([hangup(), more]);
  const timers = recordingTimers();
  turnOnCaptions(doc, timers);
  await settled();
  assert.equal(more.clicks, 7);
  assert.equal(timers.waits.filter((ms) => ms === 60_000).length, 5);
  assert.equal(turnOffCaptions(doc), false);
});

test("o item de legendas que aparece depois ainda é achado", async () => {
  const more = el("button", { id: "callingButtons-showMoreBtn", "aria-expanded": "false" });
  const doc = fakeDocument([hangup(), more]);
  const item = el("div", { id: "closed-captions-button" }, "Turn on live captions");
  let opens = 0;
  more.onClick = () => {
    const open = more.getAttribute("aria-expanded") === "true";
    more.setAttribute("aria-expanded", open ? "false" : "true");
    // Só na quarta abertura o Teams já tem o item no menu.
    if (!open && ++opens === 4) doc.body.appendChild(item);
  };
  turnOnCaptions(doc, fastTimers());
  await settled();
  assert.equal(item.clicks, 1);
  assert.equal(opens, 4);
  assert.equal(more.getAttribute("aria-expanded"), "false");
});

test("o menu que demora a desenhar é esperado, não abandonado", async () => {
  const more = el("button", { id: "callingButtons-showMoreBtn", "aria-expanded": "false" });
  const doc = fakeDocument([hangup(), more]);
  const item = el("div", { id: "closed-captions-button" }, "Turn on live captions");
  let ticks = 0;
  // O item entra no DOM dez esperas depois do clique (um segundo de verdade).
  const setTimer = (fn) => setImmediate(() => (++ticks === 10 && doc.body.appendChild(item), fn()));
  more.onClick = () => more.setAttribute("aria-expanded", more.getAttribute("aria-expanded") === "true" ? "false" : "true");
  turnOnCaptions(doc, { setTimer, now: () => 0 });
  await settled();
  assert.equal(item.clicks, 1);
  assert.equal(more.clicks, 2, "abriu uma vez e fechou");
});

test("o Mais de outra tela do Teams nunca é clicado", async () => {
  // Só o data-tid genérico: vale o que está na barra da call, não o primeiro do DOM.
  const chatMore = el("button", { "data-tid": "more-button", "aria-expanded": "false" });
  const callMore = el("button", { "data-tid": "more-button", "aria-expanded": "false" });
  const item = el("div", { id: "closed-captions-button" }, "Turn on live captions");
  const bar = el("div", { role: "toolbar" }, [callMore, el("div", {}, [hangup()])]);
  const doc = fakeDocument([el("div", {}, [chatMore]), el("div", {}, [bar])]);
  callMore.onClick = () => {
    const open = callMore.getAttribute("aria-expanded") === "true";
    callMore.setAttribute("aria-expanded", open ? "false" : "true");
    if (!open) doc.body.appendChild(item);
  };
  item.onClick = () => (item.textContent = "Turn off live captions");
  turnOnCaptions(doc, fastTimers());
  await settled();
  assert.equal(item.clicks, 1);
  assert.equal(chatMore.clicks, 0);

  // A call acaba, a barra some, a gravação para: nada é clicado na tela que sobrou.
  bar.remove();
  item.remove();
  assert.equal(turnOffCaptions(doc), true);
  await settled();
  assert.equal(chatMore.clicks, 0);
  assert.equal(item.clicks, 1);
});

test("item sem estado legível: espera o painel antes de arriscar o clique", async () => {
  const item = el("button", { id: "closed-captions-button" }, "Captions");
  const doc = fakeDocument([hangup(), item]);
  // As legendas já estavam ligadas e alguém fala dentro da espera: o painel
  // aparece e o clique, que as desligaria, não acontece.
  let t = 0;
  const waits = [];
  const setTimer = (fn, ms) => {
    waits.push(ms);
    if (waits.length === 3) doc.body.appendChild(hostLayout([["Ana Souza", "Oi."]]));
    setImmediate(fn);
  };
  turnOnCaptions(doc, { setTimer, now: () => (t += 1000) });
  await settled();
  assert.equal(item.clicks, 0);
  assert.equal(turnOffCaptions(doc), false);

  // Sem painel até o fim da espera, as legendas estavam mesmo desligadas.
  const item2 = el("button", { id: "closed-captions-button" }, "Captions");
  const doc2 = fakeDocument([hangup(), item2]);
  let t2 = 0;
  turnOnCaptions(doc2, { setTimer: (fn) => setImmediate(fn), now: () => (t2 += 4000) });
  await settled();
  assert.equal(item2.clicks, 1);
  assert.equal(turnOffCaptions(doc2), true);
});

test("o painel que nós ligamos é escondido também direto no elemento", async () => {
  const btn = toggleButton("off");
  const doc = fakeDocument([hangup(), btn]);
  const stop = observeCaptions({ onEvent: () => {}, doc, tickMs: 5 });
  turnOnCaptions(doc, fastTimers());
  await settled();
  const panel = doc.body.appendChild(hostLayout([["Ana Souza", "Oi."]]));
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(panel.style.props, { opacity: "0", "pointer-events": "none" });
  stop();
  turnOffCaptions(doc);
  assert.deepEqual(panel.style.props, {});
});

// === Indicador de fala ===

test("observeSpeakers segue o anel de quem fala e dá o nome do tile", () => {
  const ring = (name) => {
    const r = el("div", { "data-tid": "voice-level-stream-outline" });
    return [el("div", { "data-tid": `video-item-container-${name}` }, [el("div", {}, [r])]), r];
  };
  const [anaTile, anaRing] = ring("Ana Souza");
  const [brunoTile, brunoRing] = ring("Bruno Lima");
  const doc = fakeDocument([anaTile, brunoTile]);
  const lit = new Set();
  const getStyle = (node, pseudo) =>
    pseudo === "::before" ? { content: '""', opacity: lit.has(node) ? "1" : "0" } : { content: "none", opacity: "1" };
  let poll = null;
  let ts = 0;
  const events = [];
  const stop = observeSpeakers({ onEvent: (e) => events.push(e), doc, now: () => ts, getStyle, setTimer: (fn) => (poll = fn), clearTimer: () => {} });
  assert.deepEqual(events, [], "o anel existir não é falar");

  ts = 1000;
  lit.add(anaRing);
  poll();
  ts = 2000;
  lit.delete(anaRing);
  lit.add(brunoRing);
  poll();
  ts = 3000;
  stop();
  assert.deepEqual(events, [
    { ts_ms: 1000, speaker: "Ana Souza", type: "start" },
    { ts_ms: 2000, speaker: "Bruno Lima", type: "start" },
    { ts_ms: 2000, speaker: "Ana Souza", type: "stop" },
    { ts_ms: 3000, speaker: "Bruno Lima", type: "stop" },
  ]);
});

test("um anel aceso sem parar é sinal quebrado: a reserva se desliga", () => {
  const r = el("div", { "data-tid": "voice-level-stream-outline" });
  const doc = fakeDocument([el("div", { "data-tid": "video-item-container-Ana" }, [r])]);
  let poll = null;
  let ts = 0;
  const events = [];
  observeSpeakers({ onEvent: (e) => events.push(e), doc, now: () => ts, getStyle: () => ({ content: '""', opacity: "1" }), setTimer: (fn) => (poll = fn), clearTimer: () => {} });
  ts = 200_000;
  poll();
  ts = 300_000;
  poll();
  assert.deepEqual(events.map((e) => e.type), ["start", "stop"]);
});

// === Áudio remoto ===

test("isMainAudio reconhece o mix principal pelo id do track ou do stream", () => {
  assert.equal(isMainAudio("mainAudio-1"), true);
  assert.equal(isMainAudio("a1b2", ["{x}", "MainAudio0"]), true);
  assert.equal(isMainAudio("a1b2", ["{x}"]), false);
  assert.equal(isMainAudio(undefined), false);
  assert.equal(mainAudioLooksDead({ mainSilentMs: 25_000, spareLoudSamples: 3 }), true);
  assert.equal(mainAudioLooksDead({ mainSilentMs: 25_000, spareLoudSamples: 0 }), false, "silêncio de todos não é defeito");
  assert.equal(mainAudioLooksDead({ mainSilentMs: 5_000, spareLoudSamples: 9 }), false);
});

test("fora de uma call ninguém mexe no menu do Teams", async () => {
  const more = el("button", { "data-tid": "more-button", "aria-expanded": "false" });
  const doc = fakeDocument([more]);
  turnOnCaptions(doc, fastTimers());
  await settled();
  assert.equal(more.clicks, 0);
  assert.equal(turnOffCaptions(doc), false);
});
