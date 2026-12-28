import { execSync } from "node:child_process";
import { readFileSync, mkdirSync, existsSync, rmSync, cpSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const firefox = process.argv.includes("--firefox");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const version = manifest.version;
const stagingDir = join(root, ".pkg-staging");
const outPath = join(root, firefox ? `dither-firefox-v${version}.xpi` : `dither-v${version}.zip`);

if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true });
mkdirSync(stagingDir, { recursive: true });

if (firefox) {
  console.log(`==> Building dist-firefox/ (minified)`);
  execSync("node build.mjs --firefox --minify", { stdio: "inherit", cwd: root });

  console.log(`==> Staging Firefox files`);
  cpSync(join(root, "dist-firefox"), stagingDir, { recursive: true });
} else {
  console.log(`==> Building dist/ (minified)`);
  execSync("node build.mjs --minify", { stdio: "inherit", cwd: root });

  console.log(`==> Staging Chrome files`);
  const filesToCopy = [
    "manifest.json",
    "popup.html",
    "offscreen.html",
    "mic-permission.html",
    "viewer.html",
    "options.html",
    "theme.css",
    "skin.css",
    "dither.css",
    "dist",
    "icons",
    "fonts",
  ];

  for (const f of filesToCopy) {
    const src = join(root, f);
    if (!existsSync(src)) {
      console.warn(`! missing: ${f}`);
      continue;
    }
    cpSync(src, join(stagingDir, f), { recursive: true });
  }
}

// Remove source maps do dist (não precisam pra distribuição)
execSync(`find "${stagingDir}/dist" -name "*.map" -delete`, { stdio: "inherit" });

console.log(`==> Creating package`);
if (existsSync(outPath)) rmSync(outPath);
execSync(`cd "${stagingDir}" && zip -r "${outPath}" .`, { stdio: "inherit" });

rmSync(stagingDir, { recursive: true });

const sizeKb = Math.round(statSync(outPath).size / 1024);
console.log(`\n✓ Created ${outPath} (${sizeKb} KB)`);
