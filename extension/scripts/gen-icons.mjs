import sharp from "sharp";
import { mkdir } from "node:fs/promises";

const svg = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1a73e8"/>
      <stop offset="100%" stop-color="#174ea6"/>
    </linearGradient>
  </defs>
  <rect width="128" height="128" rx="28" fill="url(#g)"/>
  <rect x="24" y="48" width="12" height="32" rx="6" fill="#fff"/>
  <rect x="44" y="28" width="12" height="72" rx="6" fill="#fff"/>
  <rect x="64" y="40" width="12" height="48" rx="6" fill="#fff"/>
  <rect x="84" y="52" width="12" height="24" rx="6" fill="#fff"/>
</svg>
`.trim();

const sizes = [16, 32, 48, 128];

await mkdir("icons", { recursive: true });
for (const size of sizes) {
  await sharp(Buffer.from(svg))
    .resize(size, size)
    .png()
    .toFile(`icons/icon${size}.png`);
  console.log(`generated icons/icon${size}.png`);
}
