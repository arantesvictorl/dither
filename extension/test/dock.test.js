import { test } from "node:test";
import assert from "node:assert/strict";
import {
  presentation,
  techniquesFor,
  techniqueCss,
  judge,
  createDock,
  GENERIC_TECHNIQUES,
  BODY_BOX,
  fill,
  DOCK_WIDTH,
  MIN_SITE_WIDTH,
} from "../src/lib/dock.js";
import { PLATFORMS } from "../src/lib/platform.js";

test("presentation: sempre a coluna; em tela cheia some", () => {
  assert.equal(presentation(), "dock");
  assert.equal(presentation({ fullscreen: false }), "dock");
  assert.equal(presentation({ fullscreen: true }), "hidden");
});

test("techniquesFor: as do site primeiro, as genéricas depois, sem repetir", () => {
  const site = [{ id: "a", rules: [BODY_BOX] }, { id: "caixa", rules: [BODY_BOX, fill("#x")] }, { id: "torta" }, null];
  const ids = techniquesFor(site).map((t) => t.id);
  assert.deepEqual(ids, ["a", "caixa", "html"]);
  assert.equal(techniquesFor(site)[1].rules.length, 2);
  assert.deepEqual(techniquesFor().map((t) => t.id), GENERIC_TECHNIQUES.map((t) => t.id));
});

test("techniqueCss: troca a largura e marca tudo como !important", () => {
  const css = techniqueCss({ id: "t", rules: [BODY_BOX, fill("#raiz")] }, 320);
  assert.match(css, /^body \{ width: calc\(100vw - 320px\) !important;/);
  assert.match(css, /contain: layout !important;/);
  assert.match(css, /#raiz \{ width: 100% !important; max-width: 100% !important; \}/);
  assert.doesNotMatch(css, /\{w\}/);
  for (const decl of css.match(/[a-z-]+: [^;{}]+;/g)) assert.match(decl, /!important;$/);
});

test("cada site tem a sua lista de técnicas, e todas viram CSS", () => {
  for (const site of PLATFORMS) {
    assert.ok(site.dock.techniques.length >= 2, site.id);
    assert.ok(site.dock.stage.length >= 1, site.id);
    for (const t of techniquesFor(site.dock.techniques)) {
      // O encaixe não é CSS fixo: acha o palco e mede na hora.
      if (t.stage) {
        assert.equal(typeof t.find, "function", `${site.id}/${t.id}`);
        continue;
      }
      const css = techniqueCss(t, DOCK_WIDTH);
      assert.ok(css.includes(`${DOCK_WIDTH}px`), `${site.id}/${t.id}`);
      assert.doesNotMatch(css, /\{w\}|undefined/);
    }
  }
  // No Meet o encaixe por reserva vem primeiro; a caixa é a reserva dele.
  assert.equal(PLATFORMS[0].dock.techniques[0].stage, true);
  assert.equal(PLATFORMS[0].dock.techniques[0].mode, "reserve");
  assert.match(techniqueCss(PLATFORMS[0].dock.techniques[0], 376), /\.cNfpK, \.crqnQb \{ max-width: calc\(100% - 376px\) !important/);
  assert.match(techniqueCss(PLATFORMS[0].dock.techniques[1]), /#yDmH0d \{ width: 100% !important/);
  assert.match(techniqueCss(PLATFORMS[1].dock.techniques[0]), /#app \{ width: 100% !important/);
});

const good = (over = {}) => ({ viewport: 1280, limit: 960, overflowX: 0, stage: { left: 0, right: 960 }, rights: [470, 944], spill: 0, hits: 0, hit: "", ...over });

test("judge: aprova o site que ficou inteiro à esquerda da coluna", () => {
  assert.deepEqual(judge(good()), { ok: true, why: "" });
  assert.equal(judge(good({ stage: null, rights: [] })).ok, true);
  assert.equal(judge(good({ stage: { left: 0, right: 960.6 } })).ok, true);
  // O site abriu um painel dele: o palco encolhe e continua valendo.
  assert.equal(judge(good({ stage: { left: 0, right: 600 } })).ok, true);
});

test("judge: reprova cada jeito de o site continuar sob a coluna", () => {
  assert.equal(judge(null).ok, false);
  assert.equal(judge(good({ limit: MIN_SITE_WIDTH - 1 })).ok, false);
  assert.equal(judge(good({ overflowX: 320 })).ok, false);
  assert.equal(judge(good({ hits: 3, hit: "#yDmH0d" })).ok, false);
  assert.match(judge(good({ hits: 3, hit: "#yDmH0d" })).why, /#yDmH0d/);
  assert.equal(judge(good({ stage: { left: 0, right: 1280 } })).ok, false);
  assert.equal(judge(good({ rights: [470, 1264] })).ok, false);
});

test("judge: quadros que passaram a sobrar do palco reprovam, os que já sobravam não", () => {
  assert.equal(judge(good({ spill: 2 }), good({ spill: 0 })).ok, false);
  assert.equal(judge(good({ spill: 2 }), good({ spill: 2 })).ok, true);
  // Sem a medida de antes (conferência posterior) a comparação não entra.
  assert.equal(judge(good({ spill: 2 })).ok, true);
});

// Uma página de mentira: `works` diz quais técnicas empurram o site.
function fakeEnv(works) {
  const env = {
    css: null,
    applied: [],
    clears: 0,
    refuse: new Set(),
    breakNow: false,
    apply(css) {
      env.clear();
      const id = /\/\* (\S+) \*\//.exec(css)?.[1];
      env.applied.push(id);
      if (env.refuse.has(id)) return false;
      env.css = id;
      return true;
    },
    clear() {
      if (env.css) env.clears++;
      env.css = null;
    },
    measure() {
      if (!env.css) return good({ hits: 12 });
      return works.has(env.css) && !env.breakNow ? good() : good({ hits: 5 });
    },
    settle: async () => {},
    wait: async () => {},
    log() {},
  };
  return env;
}
// O id viaja dentro do CSS como seletor de mentira, para o env saber qual é.
const tech = (id) => ({ id, rules: [[`/* ${id} */ body`, { width: "calc(100vw - {w})" }]] });
const flush = async () => {
  for (let i = 0; i < 20; i++) await null;
};

test("createDock: fica com a primeira técnica que passa na medição e desfaz as outras", async () => {
  const env = fakeEnv(new Set(["b"]));
  const states = [];
  const dock = createDock({ techniques: [tech("a"), tech("b"), tech("c")], env, onChange: (s) => states.push(s) });
  assert.equal(dock.state, "off");
  dock.want(true);
  assert.equal(dock.state, "trying");
  await flush();
  assert.equal(dock.state, "on");
  assert.equal(dock.technique, "b");
  assert.equal(dock.proven, true);
  assert.deepEqual(env.applied, ["a", "b"]);
  assert.equal(env.css, "b");
  assert.deepEqual(states, ["trying", "on"]);
});

test("createDock: sem técnica que passe na medida, a primeira fica aplicada e o estado é failed", async () => {
  const env = fakeEnv(new Set());
  const dock = createDock({ techniques: [tech("a"), tech("b")], env });
  dock.want(true);
  await flush();
  assert.equal(dock.state, "failed");
  // A coluna aparece de qualquer jeito: meio empurrão é melhor que nenhum.
  assert.equal(env.css, "a");
  // Pedir de novo na mesma call não tenta outra vez.
  dock.want(true);
  await flush();
  assert.deepEqual(env.applied, ["a", "b", "a"]);
  // Recolher tira tudo da página.
  dock.want(false);
  assert.equal(dock.state, "off");
  assert.equal(env.css, null);
});

test("createDock: uma folha que a página recusa conta como técnica que não serviu", async () => {
  const env = fakeEnv(new Set(["a", "b"]));
  env.refuse.add("a");
  const dock = createDock({ techniques: [tech("a"), tech("b")], env });
  dock.want(true);
  await flush();
  assert.equal(dock.technique, "b");
});

test("createDock: want(false) tira tudo da página, e a volta começa pela técnica que serviu", async () => {
  const env = fakeEnv(new Set(["b"]));
  const dock = createDock({ techniques: [tech("a"), tech("b")], env });
  dock.want(true);
  await flush();
  dock.want(false);
  assert.equal(dock.state, "off");
  assert.equal(env.css, null);
  dock.want(true);
  await flush();
  assert.equal(dock.state, "on");
  assert.deepEqual(env.applied, ["a", "b", "b"]);
});

test("createDock: desistir no meio de uma tentativa não deixa nada para trás", async () => {
  const env = fakeEnv(new Set(["a"]));
  let release;
  env.settle = () => new Promise((resolve) => (release = resolve));
  const dock = createDock({ techniques: [tech("a")], env });
  dock.want(true);
  assert.equal(env.css, "a");
  dock.want(false);
  assert.equal(env.css, null);
  release();
  await flush();
  assert.equal(dock.state, "off");
  assert.equal(env.css, null);
});

test("createDock: recheck troca de técnica quando a que valia deixa de servir", async () => {
  const works = new Set(["a", "b"]);
  const env = fakeEnv(works);
  const dock = createDock({ techniques: [tech("a"), tech("b")], env });
  dock.want(true);
  await flush();
  assert.equal(dock.technique, "a");
  works.delete("a");
  await dock.recheck();
  await flush();
  assert.equal(dock.state, "on");
  assert.equal(dock.technique, "b");
  works.delete("b");
  await dock.recheck();
  await flush();
  assert.equal(dock.state, "failed");
  // Nenhuma passa mais: fica a primeira, e a coluna continua.
  assert.equal(env.css, "a");
});

test("createDock: uma medida ruim que se conserta sozinha não derruba a coluna", async () => {
  const env = fakeEnv(new Set(["a"]));
  const dock = createDock({ techniques: [tech("a")], env });
  dock.want(true);
  await flush();
  env.breakNow = true;
  env.wait = async () => {
    env.breakNow = false;
  };
  await dock.recheck();
  assert.equal(dock.state, "on");
  assert.equal(env.css, "a");
});

test("createDock: destroy limpa a página em qualquer estado", async () => {
  const env = fakeEnv(new Set(["a"]));
  const dock = createDock({ techniques: [tech("a")], env });
  dock.want(true);
  await flush();
  dock.destroy();
  assert.equal(env.css, null);
  assert.equal(dock.state, "off");
});

test("createDock: sem técnica nenhuma, falha de saída", () => {
  const dock = createDock({ techniques: [], env: fakeEnv(new Set()) });
  dock.want(true);
  assert.equal(dock.state, "failed");
});

// === O encaixe: só o palco encolhe ===

test("createDock: o encaixe usa a regra medida pelo env e o veredito do palco", async () => {
  const env = fakeEnv(new Set());
  let stale = false;
  let measured = 0;
  env.stageCss = () => (measured++, "/* palco */ x {}");
  env.judgeStage = () => ({ ok: true, why: "" });
  env.stageStale = () => stale;
  Object.defineProperty(env, "slot", { get: () => ({ top: 60, bottom: 80 }) });
  const dock = createDock({ techniques: [{ id: "palco", stage: true, find: () => ({}) }, tech("a")], env });
  dock.want(true);
  await flush();
  assert.equal(dock.state, "on");
  assert.equal(dock.technique, "palco");
  assert.equal(dock.slotted, true);
  assert.equal(env.css, "palco");
  // Sem a janela mudar, conferir de novo não mexe em nada.
  const before = measured;
  await dock.recheck();
  assert.equal(measured, before);
  // A janela mudou: refaz a conta, na mesma técnica.
  stale = true;
  await dock.recheck();
  assert.equal(measured, before + 1);
  assert.equal(dock.technique, "palco");
});

test("createDock: sem palco, o encaixe não vale e a próxima técnica entra", async () => {
  const env = fakeEnv(new Set(["a"]));
  env.stageCss = () => null;
  const dock = createDock({ techniques: [{ id: "palco", stage: true, find: () => null }, tech("a")], env });
  dock.want(true);
  await flush();
  assert.equal(dock.state, "on");
  assert.equal(dock.technique, "a");
  assert.equal(dock.slotted, false);
});

test("createDock: achado o palco, nunca cai na coluna de fora a fora", async () => {
  // A caixa ("a") passaria na medida, mas com palco ela nem é tentada.
  const env = fakeEnv(new Set(["a"]));
  env.stageCss = (t) => `/* ${t.id} */ x {}`;
  env.judgeStage = () => ({ ok: false, why: "o palco não encolheu" });
  env.stageStale = () => false;
  Object.defineProperty(env, "slot", { get: () => ({ top: 60, bottom: 80, right: 16 }) });
  const dock = createDock({
    techniques: [{ id: "margem", stage: true, find: () => ({}) }, { id: "largura", stage: true, find: () => ({}) }, tech("a")],
    env,
  });
  dock.want(true);
  await flush();
  assert.equal(dock.state, "failed");
  // Fica o último encaixe tentado, e o painel continua encaixado.
  assert.equal(env.css, "largura");
  assert.equal(dock.slotted, true);
  assert.ok(!env.applied.includes("a"));
});
