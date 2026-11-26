import { execSync } from "node:child_process";
import { readFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { cpSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const version = manifest.version;
const stagingDir = join(root, ".pkg-staging");
const zipPath = join(root, `meet-whisper-v${version}.zip`);

console.log(`==> Building dist/ (minified)`);
execSync("node build.mjs --minify", { stdio: "inherit", cwd: root });

console.log(`==> Staging files`);
if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true });
mkdirSync(stagingDir, { recursive: true });

const filesToCopy = [
  "manifest.json",
  "popup.html",
  "offscreen.html",
  "mic-permission.html",
  "viewer.html",
  "options.html",
  "theme.css",
  "skin.css",
  "patterns",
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

// Remove source maps do dist (não precisam pra distribuição)
execSync(`find ${stagingDir}/dist -name "*.map" -delete`, { stdio: "inherit" });

console.log(`==> Creating zip`);
if (existsSync(zipPath)) rmSync(zipPath);
execSync(`cd "${stagingDir}" && zip -r "${zipPath}" .`, { stdio: "inherit" });

rmSync(stagingDir, { recursive: true });

const sizeKb = Math.round(execSync(`stat -f%z "${zipPath}"`).toString().trim() / 1024);
console.log(`\n✓ Created ${zipPath} (${sizeKb} KB)`);
