import { test } from "node:test";
import assert from "node:assert/strict";
import {
  panelView,
  viewKey,
  fmtTimer,
  progressPct,
  shortError,
  clampTop,
  normalizeUi,
  createSpeakerTracker,
  fitMode,
  sideFor,
  BOTTOM_RESERVE,
  EDGE_MARGIN,
  DEFAULT_TOP,
} from "../src/lib/panel-model.js";

test("fmtTimer: mm:ss, e h:mm:ss depois de uma hora", () => {
  assert.equal(fmtTimer(0), "00:00");
  assert.equal(fmtTimer(754_000), "12:34");
  assert.equal(fmtTimer(3_600_000 + 61_000), "1:01:01");
  assert.equal(fmtTimer(-5), "00:00");
  assert.equal(fmtTimer(undefined), "00:00");
});

test("progressPct só devolve número quando há progresso em andamento", () => {
  assert.equal(progressPct(null), null);
  assert.equal(progressPct({ status: "ready" }), null);
  assert.equal(progressPct({ status: "done", progress: 100 }), null);
  assert.equal(progressPct({ status: "upload", part: 1, total: 3, progress: 33.4 }), 33);
  assert.equal(progressPct({ status: "diarize", what: "diarizer", progress: 180 }), 100);
  assert.equal(progressPct({ status: "initiate" }), null);
});

test("shortError aponta o ícone quando falta o gesto do Chrome", () => {
  assert.equal(shortError("Error: Extension has not been invoked for the current page (see activeTab permission)."), "Use o ícone");
  assert.equal(shortError("já gravando"), "Já gravando");
  assert.equal(shortError("outra gravação já está sendo iniciada"), "Já gravando");
  assert.equal(shortError("falta a permissão de microfone"), "Permita o microfone");
  assert.equal(shortError("qualquer outra coisa bem comprida"), "Não deu para gravar");
  assert.equal(shortError(null), "Não deu para gravar");
});

test("os textos do painel não têm travessão, ponto médio nem marcador", () => {
  const views = [
    panelView({ callLive: true }),
    panelView({ callLive: true, pending: true }),
    panelView({ callLive: true, otherRecording: true }),
    panelView({ callLive: true, needsIcon: true }),
    panelView({ recording: true, startedAt: 0, now: 1000 }),
    ...["stopped", "transcribing", "done", "failed"].map((status) => panelView({ session: { id: "a", status } })),
  ];
  const texts = views.flatMap((v) => [v.label, v.button?.label || ""]);
  texts.push(shortError("x"), shortError("has not been invoked"), shortError("já gravando"), shortError("permissão de microfone"));
  for (const t of texts) assert.doesNotMatch(t, /[—–·•…]/, t);
});

test("desligado nas configurações, o painel não existe em estado nenhum", () => {
  assert.equal(panelView({ enabled: false, callLive: true }), null);
  assert.equal(panelView({ enabled: false, recording: true, startedAt: 1 }), null);
  assert.equal(panelView({ enabled: false, session: { id: "a", status: "done" } }), null);
});

test("fora de call e sem nada gravado, o painel some", () => {
  assert.equal(panelView({ callLive: false }), null);
  assert.equal(panelView({ callLive: false, session: null }), null);
});

test("em call e sem gravar: Pronto, com o botão Gravar", () => {
  const v = panelView({ callLive: true });
  assert.equal(v.state, "ready");
  assert.equal(v.label, "Pronto");
  assert.deepEqual(v.button, { label: "Gravar", action: "start", kind: "primary", disabled: false });
  assert.equal(v.showSpeakers, false);
  assert.equal(v.closable, false);
  assert.equal(v.pill, "");
});

test("Gravar desabilitado sempre traz o motivo na linha de estado", () => {
  const starting = panelView({ callLive: true, pending: true });
  assert.equal(starting.button.disabled, true);
  assert.equal(starting.label, "Iniciando");
  assert.equal(starting.tone, "busy");
  const other = panelView({ callLive: true, otherRecording: true });
  assert.equal(other.button.disabled, true);
  assert.equal(other.label, "Outra aba gravando");
  assert.equal(other.tone, "idle");
  assert.notEqual(viewKey(starting), viewKey(other));
});

test("recusado por falta do clique no ícone: o aviso fica e o botão sai", () => {
  const v = panelView({ callLive: true, needsIcon: true });
  assert.equal(v.state, "ready");
  assert.equal(v.label, "Use o ícone");
  assert.equal(v.button, null);
  assert.notEqual(viewKey(v), viewKey(panelView({ callLive: true })));
  // Gravando (pelo ícone), o painel volta a ser o de sempre.
  assert.equal(panelView({ callLive: true, needsIcon: true, recording: true, startedAt: 0, now: 0 }).button.label, "Parar");
  assert.equal(panelView({ callLive: false, needsIcon: true }), null);
});

test("a pílula diz o estado: relógio gravando, Pronta e Falhou depois, nada no Pronto", () => {
  assert.equal(panelView({ callLive: true }).pill, "");
  assert.equal(panelView({ session: { id: "a", status: "done" } }).pill, "Pronta");
  assert.equal(panelView({ session: { id: "a", status: "failed" } }).pill, "Falhou");
  assert.equal(panelView({ session: { id: "a", status: "transcribing" } }).pill, "");
  assert.equal(panelView({ session: { id: "a", status: "stopped" } }).pill, "");
});

test("gravando: relógio grande, Parar, quem falou, e o relógio na pílula", () => {
  const v = panelView({ callLive: true, recording: true, startedAt: 1_000, now: 755_000 });
  assert.equal(v.state, "recording");
  assert.equal(v.label, "Gravando");
  assert.equal(v.timer, "12:34");
  assert.equal(v.pill, "12:34");
  assert.equal(v.button.label, "Parar");
  assert.equal(v.button.action, "stop");
  assert.equal(v.button.kind, "stop");
  assert.equal(v.showSpeakers, true);
});

test("a gravação aparece mesmo se a call ainda não foi confirmada", () => {
  assert.equal(panelView({ callLive: false, recording: true, startedAt: 0, now: 0 }).state, "recording");
});

test("transcrevendo: sem botão, com a barra só quando o progresso é conhecido", () => {
  const semBarra = panelView({ session: { id: "a", status: "transcribing", progress: null } });
  assert.equal(semBarra.label, "Transcrevendo");
  assert.equal(semBarra.button, null);
  assert.equal(semBarra.progress, null);
  const comBarra = panelView({ session: { id: "a", status: "transcribing", progress: { status: "upload", progress: 40 } } });
  assert.equal(comBarra.progress, 40);
});

test("pronta: Ver transcrição, e dá para fechar", () => {
  const v = panelView({ callLive: false, session: { id: "a", status: "done" } });
  assert.equal(v.label, "Pronta");
  assert.equal(v.button.label, "Ver transcrição");
  assert.equal(v.button.action, "view");
  assert.equal(v.closable, true);
});

test("falhou: Tentar de novo, com o erro guardado para a dica", () => {
  const v = panelView({ session: { id: "a", status: "failed", error: "sem áudio" } });
  assert.equal(v.label, "Falhou");
  assert.equal(v.button.label, "Tentar de novo");
  assert.equal(v.button.action, "transcribe");
  assert.equal(v.detail, "sem áudio");
});

test("gravada e não transcrita: o botão transcreve", () => {
  const v = panelView({ session: { id: "a", status: "stopped" } });
  assert.equal(v.label, "Gravada");
  assert.equal(v.button.action, "transcribe");
});

test("a Sessão fechada pelo usuário some: em call volta o Pronto, fora dela o painel sai", () => {
  const session = { id: "a", status: "done" };
  assert.equal(panelView({ callLive: true, session, dismissedId: "a" }).state, "ready");
  assert.equal(panelView({ callLive: false, session, dismissedId: "a" }), null);
  assert.equal(panelView({ callLive: false, session, dismissedId: "outra" }).state, "done");
});

test("uma Sessão que ainda consta como gravando não segura o painel depois da call", () => {
  assert.equal(panelView({ callLive: false, session: { id: "a", status: "recording" } }), null);
});

test("o aviso curto ocupa a linha de estado sem trocar o botão", () => {
  const v = panelView({ callLive: true, notice: "Use o ícone" });
  assert.equal(v.label, "Use o ícone");
  assert.equal(v.tone, "rec");
  assert.equal(v.button.label, "Gravar");
});

test("viewKey ignora o relógio e muda com o que é desenhado", () => {
  const a = panelView({ recording: true, startedAt: 0, now: 1_000 });
  const b = panelView({ recording: true, startedAt: 0, now: 9_000 });
  assert.notEqual(a.timer, b.timer);
  assert.equal(viewKey(a), viewKey(b));
  assert.notEqual(viewKey(a), viewKey(panelView({ callLive: true })));
  assert.notEqual(viewKey(panelView({ callLive: true })), viewKey(panelView({ callLive: true, pending: true })));
  assert.equal(viewKey(null), "");
});

test("clampTop mantém o painel entre o topo e a barra da call", () => {
  assert.equal(clampTop(-50, 800, 200), EDGE_MARGIN);
  assert.equal(clampTop(100, 800, 200), 100);
  assert.equal(clampTop(9999, 800, 200), 800 - BOTTOM_RESERVE - 200);
  assert.equal(clampTop(300, 200, 200), EDGE_MARGIN, "janela baixa demais: o topo ganha");
  assert.equal(clampTop("x", 800, 200), DEFAULT_TOP);
});

test("normalizeUi preenche o que falta e recusa lixo", () => {
  assert.deepEqual(normalizeUi(undefined), { collapsed: false, top: DEFAULT_TOP, side: "right" });
  assert.deepEqual(normalizeUi({ collapsed: 1, top: 140.6, side: "left" }), { collapsed: true, top: 141, side: "left" });
  assert.deepEqual(normalizeUi({ top: -3, side: "meio" }), { collapsed: false, top: DEFAULT_TOP, side: "right" });
});

test("sideFor: a borda da metade da janela onde o ponteiro está", () => {
  assert.equal(sideFor(100, 1200), "left");
  assert.equal(sideFor(900, 1200), "right");
  assert.equal(sideFor(600, 1200), "right");
});

test("fitMode: janela baixa tira a lista de quem falou e depois vira pílula", () => {
  const room = (h) => h + BOTTOM_RESERVE + EDGE_MARGIN; // a janela em que cabem h px
  assert.equal(fitMode(335, 140, room(335)), "full");
  assert.equal(fitMode(335, 140, room(334)), "compact");
  assert.equal(fitMode(335, 140, room(195)), "compact");
  assert.equal(fitMode(335, 140, room(194)), "pill");
  assert.equal(fitMode(200, 0, room(199)), "pill", "sem lista não há o que tirar");
});

test("na lista de falas, quem fala agora vem primeiro e depois quem falou por último", () => {
  const t = createSpeakerTracker();
  for (const name of ["Ana", "Bruno", "Carla", "Daniel"]) {
    t.apply({ type: "start", speaker: name });
    t.apply({ type: "stop", speaker: name });
  }
  assert.deepEqual(t.list().map((s) => s.name), ["Daniel", "Carla", "Bruno", "Ana"]);
  // Ana fala e segue falando enquanto outros entram e saem: ela não desce.
  t.apply({ type: "start", speaker: "Ana" });
  t.apply({ type: "start", speaker: "Bruno" });
  t.apply({ type: "stop", speaker: "Bruno" });
  assert.deepEqual(t.list(), [
    { name: "Ana", active: true },
    { name: "Bruno", active: false },
    { name: "Daniel", active: false },
    { name: "Carla", active: false },
  ]);
});

test("o rastreador de falas diz quando algo mudou e quem fala agora", () => {
  const t = createSpeakerTracker();
  assert.equal(t.apply({ type: "start", speaker: "Ana" }), true);
  assert.equal(t.apply({ type: "start", speaker: "Bruno" }), true);
  assert.equal(t.apply({ type: "start", speaker: "Ana" }), false, "nada mudou");
  assert.equal(t.apply({ type: "stop", speaker: "Ana" }), true);
  assert.equal(t.apply({ type: "stop", speaker: "Ana" }), false);
  assert.equal(t.apply({ type: "start", speaker: "  " }), false);
  assert.deepEqual(t.list(), [
    { name: "Bruno", active: true },
    { name: "Ana", active: false },
  ]);
  t.reset();
  assert.deepEqual(t.list(), []);
});
