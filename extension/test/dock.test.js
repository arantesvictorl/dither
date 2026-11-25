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
  MIN_DOCK_VIEWPORT,
  MIN_SITE_WIDTH,
} from "../src/lib/dock.js";
import { PLATFORMS } from "../src/lib/platform.js";

test("presentation: ao lado só com a opção, janela larga, fora de tela cheia e sem falha", () => {
  const wide = { mode: "side", viewportWidth: 1280 };
  assert.equal(presentation(wide), "dock");
  assert.equal(presentation({ ...wide, mode: "float" }), "float");
  assert.equal(presentation({ ...wide, viewportWidth: MIN_DOCK_VIEWPORT - 1 }), "float");
  assert.equal(presentation({ ...wide, viewportWidth: MIN_DOCK_VIEWPORT }), "dock");
  assert.equal(presentation({ ...wide, fullscreen: true }), "hidden");
  assert.equal(presentation({ ...wide, failed: true }), "float");
  assert.equal(presentation({ mode: "side" }), "float");
});

test("presentation: o cartão flutuante segue na tela cheia, como sempre", () => {
  assert.equal(presentation({ mode: "float", viewportWidth: 1280, fullscreen: true }), "float");
  assert.equal(presentation({ mode: "side", viewportWidth: 1280, fullscreen: true, failed: true }), "float");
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
      const css = techniqueCss(t, DOCK_WIDTH);
      assert.ok(css.includes(`${DOCK_WIDTH}px`), `${site.id}/${t.id}`);
      assert.doesNotMatch(css, /\{w\}|undefined/);
    }
  }
  assert.match(techniqueCss(PLATFORMS[0].dock.techniques[0]), /#yDmH0d \{ width: 100% !important/);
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

test("createDock: sem técnica que sirva, nada fica na página e o estado é failed até o reset", async () => {
  const env = fakeEnv(new Set());
  const dock = createDock({ techniques: [tech("a"), tech("b")], env });
  dock.want(true);
  await flush();
  assert.equal(dock.state, "failed");
  assert.equal(env.css, null);
  assert.equal(dock.technique, null);
  // Pedir de novo na mesma call não tenta outra vez.
  dock.want(true);
  await flush();
  assert.deepEqual(env.applied, ["a", "b"]);
  dock.want(false);
  assert.equal(dock.state, "failed");
  // Outra call: tenta de novo.
  dock.want(true);
  dock.reset();
  await flush();
  assert.deepEqual(env.applied, ["a", "b", "a", "b"]);
  assert.equal(dock.state, "failed");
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
  assert.equal(env.css, null);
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
