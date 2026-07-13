import * as esbuild from "esbuild";
import { cp, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";

const watch = process.argv.includes("--watch");

async function copyOrtRuntime() {
  const src = "node_modules/onnxruntime-web/dist";
  const dst = "dist/ort";
  if (!existsSync(src)) {
    console.warn(`[build] onnxruntime-web not found at ${src} — run npm install`);
    return;
  }
  await mkdir(dst, { recursive: true });
  await cp(src, dst, { recursive: true });
  console.log(`[build] copied ORT runtime → ${dst}`);
}

const common = {
  bundle: true,
  format: "esm",
  target: "chrome120",
  sourcemap: true,
  logLevel: "info",
  outdir: "dist",
  loader: { ".wasm": "file" },
};

const entries = {
  background: "src/background.js",
  offscreen: "src/offscreen.js",
  popup: "src/popup.js",
  content: "src/content.js",
  viewer: "src/viewer.js",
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
