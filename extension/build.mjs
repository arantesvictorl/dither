import * as esbuild from "esbuild";
import { mkdir, rm, readdir, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

const watch = process.argv.includes("--watch");
const minify = process.argv.includes("--minify");

async function copyOrtRuntime() {
  const src = "node_modules/onnxruntime-web/dist";
  const dst = "dist/ort";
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
  target: "chrome120",
  sourcemap: true,
  minify,
  logLevel: "info",
  outdir: "dist",
  loader: { ".wasm": "file" },
};

const entries = {
  background: "src/background.js",
  offscreen: "src/offscreen.js",
  popup: "src/popup.js",
  content: "src/content.js",
  "mic-probe": "src/mic-probe.js",
  viewer: "src/viewer.js",
  options: "src/options.js",
};

const ctx = await esbuild.context({
  ...common,
  entryPoints: entries,
});

if (watch) {
  await ctx.watch();
  await copyOrtRuntime();
  console.log("watching for changes...");
} else {
  await ctx.rebuild();
  await ctx.dispose();
  await copyOrtRuntime();
  console.log("build done.");
}
