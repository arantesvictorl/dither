import * as esbuild from "esbuild";
import { mkdir, rm, readdir, copyFile, readFile, writeFile, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

const watch = process.argv.includes("--watch");
const minify = process.argv.includes("--minify");

// Alvos: `npm run build` continua sendo SÓ o Chrome, com o mesmo layout de
// sempre (dist/ dentro da raiz carregável). O Firefox é opt-in (--firefox) e
// sai como árvore completa em dist-firefox/ — manifest próprio, sem offscreen,
// com a captura via página. --all constrói os dois.
const targets = process.argv.includes("--all")
  ? ["chrome", "firefox"]
  : process.argv.includes("--firefox")
    ? ["firefox"]
    : ["chrome"];

// MW_FIREFOX_OUT: outra pasta de saída pro build do Firefox — pra testar um build
// sem tocar na pasta que um Firefox pode estar usando como add-on temporário.
const FIREFOX_ROOT = process.env.MW_FIREFOX_OUT || "dist-firefox";

async function copyOrtRuntime(dst) {
  const src = "node_modules/onnxruntime-web/dist";
  if (!existsSync(src)) {
    console.warn(`[build] onnxruntime-web not found at ${src} — run npm install`);
    return;
  }
  // Só o que o ORT busca em runtime via `wasmPaths`: os loaders ort-wasm-* (.mjs
  // + .wasm, jsep pro WebGPU e a variante pura de fallback). O resto dos ~86 MB
  // do pacote são bundles de entrada que o esbuild já resolve — no zip final,
  // copiá-los era só peso morto.
  await rm(dst, { recursive: true, force: true });
  await mkdir(dst, { recursive: true });
  const files = (await readdir(src)).filter((f) => f.startsWith("ort-wasm-"));
  for (const f of files) await copyFile(join(src, f), join(dst, f));
  console.log(`[build] copied ORT runtime (${files.length} arquivos) → ${dst}`);
}

// "mw-capture" é o único import que diverge por navegador: o background pede o
// backend de captura e o build decide qual entregar. Assim o bundle do Chrome
// nunca carrega o código do Firefox (e vice-versa).
function capturePlugin(impl) {
  return {
    name: "mw-capture",
    setup(build) {
      build.onResolve({ filter: /^mw-capture$/ }, () => ({
        path: join(process.cwd(), "src", "capture", `${impl}.js`),
      }));
    },
  };
}

const common = {
  bundle: true,
  format: "esm",
  sourcemap: true,
  minify,
  logLevel: "info",
  loader: { ".wasm": "file" },
};

const sharedEntries = {
  background: "src/background.js",
  popup: "src/popup.js",
  viewer: "src/viewer.js",
  options: "src/options.js",
  // Worker da diarização: carregado por URL (new Worker), não por <script>.
  "diarize-worker": "src/diarize-worker.js",
};

// O que é injetado na página do Meet. Sai como IIFE, não como módulo: content
// script roda como script clássico, e os de um mesmo mundo dividem UM escopo
// global. Sem o invólucro, as funções de topo de content.js e capture-bridge.js
// caem no mesmo lugar e a que carrega depois sobrescreve a outra (no build
// minificado os nomes viram letras soltas e colidem de verdade), e as do MAIN
// world viram propriedades do `window` da página do Meet.
const contentEntries = {
  content: "src/content.js",
  "mic-probe": "src/mic-probe.js",
  // A captura na página do Meet (probe no MAIN world + ponte isolada). Nasceu
  // só do Firefox; o Chrome passou a usá-la pra gravar sem o gesto que o
  // tabCapture exige (ver src/capture/router.js).
  "capture-bridge": "src/capture-bridge.js",
  "capture-probe": "src/capture-probe.js",
  // A largura da janela que o Meet enxerga, para o painel ao lado.
  "page-width": "src/page-width.js",
};

// Confere o que saiu, em vez de confiar na configuração: um content script que
// volte a sair sem o invólucro quebra só no pacote minificado, longe dos testes.
const IIFE_START = /^\s*(?:"use strict";\s*)?\(\s*\(\s*\)\s*=>\s*\{/;

async function assertContentScriptsWrapped(outdir) {
  for (const name of Object.keys(contentEntries)) {
    const file = join(outdir, `${name}.js`);
    const code = await readFile(file, "utf8");
    if (!IIFE_START.test(code)) {
      throw new Error(`[build] ${file} saiu sem o invólucro IIFE: os content scripts dividiriam o escopo global`);
    }
  }
}

const targetConfig = {
  chrome: {
    outdir: "dist",
    target: "chrome120",
    plugins: [capturePlugin("chrome")],
    // MW_BROWSER: pro código compartilhado de UI desviar por navegador em build
    // time — o ramo morto sai do bundle, então o Chrome nunca carrega código
    // de Firefox (e vice-versa).
    define: { MW_BROWSER: '"chrome"' },
    // mic-permission só existe no Chrome: é a aba que ancora o prompt de mic
    // que o popup não consegue mostrar. No Firefox o mic vem da página do Meet.
    entryPoints: { ...sharedEntries, offscreen: "src/offscreen.js", "mic-permission": "src/mic-permission.js" },
  },
  firefox: {
    outdir: join(FIREFOX_ROOT, "dist"),
    target: "firefox128", // world MAIN em content_scripts exige 128+
    plugins: [capturePlugin("firefox")],
    define: { MW_BROWSER: '"firefox"' },
    entryPoints: { ...sharedEntries },
  },
};

// O manifest do Firefox deriva do manifest.json (que segue sendo o do Chrome,
// intocado): mesmas permissões menos as que o Firefox não conhece, background
// como página de evento (tem DOM, é onde o motor roda). Os content scripts
// são os mesmos: os dois da captura na página já vêm do manifest.json, e
// acrescentá-los aqui de novo os injetaria em dobro.
function firefoxManifest(m) {
  const out = structuredClone(m);
  out.permissions = m.permissions.filter((p) => !["tabCapture", "offscreen"].includes(p));
  out.background = { page: "background.html" };
  out.browser_specific_settings = {
    gecko: {
      id: "meet-whisper@eduagarcia",
      // world MAIN nos content_scripts pede 128+; data_collection_permissions, 140+.
      strict_min_version: "140.0",
      // AMO exige a declaração desde 2025; tudo roda e fica local — nada é coletado.
      data_collection_permissions: { required: ["none"] },
    },
  };
  return out;
}

const BACKGROUND_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Meet Whisper Background</title>
  </head>
  <body>
    <script type="module" src="dist/background.js"></script>
  </body>
</html>
`;

// Monta a árvore carregável do Firefox: tudo que o package.mjs empacota pro
// Chrome, menos o offscreen, mais o background.html e o manifest derivado.
async function assembleFirefoxTree() {
  const staticFiles = ["popup.html", "viewer.html", "options.html", "theme.css", "skin.css"];
  for (const f of staticFiles) await copyFile(f, join(FIREFOX_ROOT, f));
  for (const dir of ["icons", "fonts", "patterns"]) {
    await rm(join(FIREFOX_ROOT, dir), { recursive: true, force: true });
    await cp(dir, join(FIREFOX_ROOT, dir), { recursive: true });
  }
  await writeFile(join(FIREFOX_ROOT, "background.html"), BACKGROUND_HTML);
  const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
  await writeFile(join(FIREFOX_ROOT, "manifest.json"), JSON.stringify(firefoxManifest(manifest), null, 2) + "\n");
  console.log(`[build] assembled ${FIREFOX_ROOT}/ (manifest + html + assets)`);
}

async function finishTarget(name) {
  await assertContentScriptsWrapped(targetConfig[name].outdir);
  if (name === "firefox") {
    await copyOrtRuntime(join(FIREFOX_ROOT, "dist", "ort"));
    await assembleFirefoxTree();
  } else {
    await copyOrtRuntime("dist/ort");
  }
}

const contexts = [];
for (const name of targets) {
  const cfg = targetConfig[name];
  const perTarget = { target: cfg.target, outdir: cfg.outdir, plugins: cfg.plugins, define: cfg.define };
  contexts.push({
    name,
    ctxs: [
      await esbuild.context({ ...common, ...perTarget, entryPoints: cfg.entryPoints }),
      await esbuild.context({ ...common, ...perTarget, format: "iife", entryPoints: contentEntries }),
    ],
  });
}

if (watch) {
  for (const { name, ctxs } of contexts) {
    for (const ctx of ctxs) {
      // O watch não espera o primeiro build; o rebuild garante os arquivos em
      // disco antes da conferência do finishTarget.
      await ctx.rebuild();
      await ctx.watch();
    }
    await finishTarget(name);
  }
  console.log(`watching for changes (${targets.join(", ")})...`);
} else {
  for (const { name, ctxs } of contexts) {
    for (const ctx of ctxs) {
      await ctx.rebuild();
      await ctx.dispose();
    }
    await finishTarget(name);
  }
  console.log(`build done (${targets.join(", ")}).`);
}
