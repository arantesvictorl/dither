// Gera os ícones da extensão a partir do símbolo da marca, icons/symbol.svg (a
// fonte única: as telas e o painel usam o mesmo arquivo).
//
//   icons/icon{16,32,48,128}.png      ícone normal
//   icons/icon-rec{...}.png           gravando (ponto coral no canto)
//   docs/icones.png                   os tamanhos lado a lado, no claro e no
//                                     escuro, para conferir a leitura (--sheet)
//
//   node scripts/gen-icons.mjs [--sheet]
import sharp from "sharp";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));

const INK = "#111A3D";
const REC = "#ff5a5f";
const SIZES = [16, 32, 48, 128];

const symbol = await readFile(new URL("../icons/symbol.svg", import.meta.url));

// Desenhado 8x maior e reduzido: as bordas saem mais limpas que rasterizar o
// SVG direto em 16 px.
function icon(size) {
  return sharp(symbol, { density: (72 * size * 8) / 64 })
    .resize(size, size, { kernel: "lanczos3" })
    .png()
    .toBuffer();
}

// Variante "gravando": ponto coral no canto superior direito, com contorno em
// tinta, como os pontos de estado das telas.
function recording(logo, size) {
  const dot = Math.max(5, Math.round(size * 0.44));
  const ring = Math.max(1, Math.round(size * 0.06));
  const c = size - dot / 2;
  const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${c}" cy="${dot / 2}" r="${dot / 2}" fill="${INK}"/><circle cx="${c}" cy="${dot / 2}" r="${dot / 2 - ring}" fill="${REC}"/></svg>`;
  return sharp(logo).composite([{ input: Buffer.from(overlay) }]).png().toBuffer();
}

await mkdir(new URL("../icons/", import.meta.url), { recursive: true });
const made = {};
for (const size of SIZES) {
  const logo = await icon(size);
  const rec = await recording(logo, size);
  made[size] = [logo, rec];
  await sharp(logo).toFile(here(`../icons/icon${size}.png`));
  await sharp(rec).toFile(here(`../icons/icon-rec${size}.png`));
  console.log(`icons/icon${size}.png + icon-rec${size}.png`);
}

if (process.argv.includes("--sheet")) {
  // Cada tamanho no tamanho real e ampliado 4x sem suavizar (para ver os
  // pixels), normal e gravando, sobre a barra clara e a escura do navegador.
  const ZOOM = 4;
  const gap = 24;
  const rowH = 128 * ZOOM / 2 + 40;
  const layers = [];
  let width = gap;
  const cols = [];
  for (const size of SIZES) {
    const zoomed = Math.min(size * ZOOM, 256);
    cols.push({ size, zoomed, x: width });
    width += size + 12 + zoomed * 2 + 12 + gap;
  }
  const height = rowH * 2;
  for (const [row, bg] of ["#f1f3f4", "#202124"].entries()) {
    layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${rowH}"><rect width="${width}" height="${rowH}" fill="${bg}"/></svg>`), left: 0, top: row * rowH });
    for (const { size, zoomed, x } of cols) {
      const top = row * rowH + Math.round((rowH - zoomed) / 2);
      const [logo, rec] = made[size];
      layers.push({ input: logo, left: x, top: row * rowH + Math.round((rowH - size) / 2) });
      for (const [k, img] of [logo, rec].entries()) {
        const big = await sharp(img).resize(zoomed, zoomed, { kernel: "nearest" }).png().toBuffer();
        layers.push({ input: big, left: x + size + 12 + k * (zoomed + 12), top });
      }
    }
  }
  await mkdir(new URL("../docs/", import.meta.url), { recursive: true });
  await sharp({ create: { width, height, channels: 4, background: "#ffffff" } })
    .composite(layers)
    .png()
    .toFile(here("../docs/icones.png"));
  console.log("docs/icones.png");
}
