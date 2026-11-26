import * as esbuild from "esbuild";
import { mkdir, rm, readdir, copyFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

const watch = process.argv.includes("--watch");
const minify = process.argv.includes("--minify");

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
  // A captura na página do Meet (probe no MAIN world + ponte isolada): grava
  // sem o gesto que o tabCapture exige (ver src/capture/router.js).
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

// O Dither é só para o Chrome: dist/ fica dentro da raiz carregável.
const OUTDIR = "dist";
const TARGET = "chrome120";
// mic-permission é a aba que ancora o prompt de mic que o popup não consegue mostrar.
const entryPoints = { ...sharedEntries, offscreen: "src/offscreen.js", "mic-permission": "src/mic-permission.js" };

async function finish() {
  await assertContentScriptsWrapped(OUTDIR);
  await copyOrtRuntime(join(OUTDIR, "ort"));
}

const perTarget = { target: TARGET, outdir: OUTDIR };
const ctxs = [
  await esbuild.context({ ...common, ...perTarget, entryPoints }),
  await esbuild.context({ ...common, ...perTarget, format: "iife", entryPoints: contentEntries }),
];

if (watch) {
  for (const ctx of ctxs) {
    // O watch não espera o primeiro build; o rebuild garante os arquivos em
    // disco antes da conferência do finish.
    await ctx.rebuild();
    await ctx.watch();
  }
  await finish();
  console.log("watching for changes...");
} else {
  for (const ctx of ctxs) {
    await ctx.rebuild();
    await ctx.dispose();
  }
  await finish();
  console.log("build done.");
}
