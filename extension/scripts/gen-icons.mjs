// Gera os ícones da extensão e o ícone do app para Mac a partir de UMA marca,
// desenhada aqui: o quadrado cobalto com as barras de voz em papel.
//
//   icons/icon{16,32,48,128}.png      ícone normal
//   icons/icon-rec{...}.png           gravando (ponto vermelho no canto)
//   icons/source.svg / source.png     a marca em 1024, pra reuso
//   ../mac/Resources/AppIcon.png      a marca na grade de ícones da Apple
//
// As cores são as de theme.css (--brand, --brand-ink).
import sharp from "sharp";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

const COBALT = "#2447e0";
const PAPER = "#f3f4f6";
const REC = "#dc2626";

// Alturas das barras, como fração da altura do quadrado. Cinco no tamanho
// grande; nos ícones de 16 e 32 px só três, mais grossas, pra não virar borrão.
const BARS_FULL = [0.22, 0.4, 0.56, 0.32, 0.16];
const BARS_SMALL = [0.3, 0.56, 0.38];

/** A marca num quadrado `size`, ocupando `box` px centrados (o resto é margem). */
export function markSvg(size, { box = size, bars = BARS_FULL } = {}) {
  const off = (size - box) / 2;
  const radius = box * 0.225;
  const gapRatio = bars.length === 3 ? 0.9 : 0.75; // vão entre barras, em larguras de barra
  const span = box * (bars.length === 3 ? 0.5 : 0.56);
  const w = span / (bars.length + (bars.length - 1) * gapRatio);
  const step = w * (1 + gapRatio);
  const x0 = off + (box - span) / 2;
  const rects = bars
    .map((h, i) => {
      const height = box * h;
      const y = off + (box - height) / 2;
      return `<rect x="${(x0 + i * step).toFixed(2)}" y="${y.toFixed(2)}" width="${w.toFixed(2)}" height="${height.toFixed(2)}" rx="${(w / 2).toFixed(2)}" fill="${PAPER}"/>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect x="${off}" y="${off}" width="${box}" height="${box}" rx="${radius}" fill="${COBALT}"/>${rects}</svg>`;
}

const png = (svg) => sharp(Buffer.from(svg)).png();

await mkdir("icons", { recursive: true });
await writeFile("icons/source.svg", markSvg(1024) + "\n");
await png(markSvg(1024)).toFile("icons/source.png");

for (const size of [16, 32, 48, 128]) {
  const bars = size <= 32 ? BARS_SMALL : BARS_FULL;
  // Desenhado 4x maior e reduzido: as bordas saem mais limpas do que rasterizar
  // direto no tamanho final.
  const logo = await png(markSvg(size * 4, { bars })).resize(size, size).toBuffer();
  await sharp(logo).toFile(`icons/icon${size}.png`);

  // Variante "gravando": ponto vermelho no canto superior direito, com halo
  // branco pra contrastar em qualquer barra de ferramentas.
  const dot = Math.max(4, Math.round(size * 0.42));
  const halo = dot + Math.max(1, Math.round(size * 0.05));
  const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${size - halo / 2}" cy="${halo / 2}" r="${halo / 2}" fill="#fff"/><circle cx="${size - halo / 2}" cy="${halo / 2}" r="${dot / 2}" fill="${REC}"/></svg>`;
  await sharp(logo).composite([{ input: Buffer.from(overlay) }]).png().toFile(`icons/icon-rec${size}.png`);
  console.log(`icons/icon${size}.png + icon-rec${size}.png`);
}

// O ícone do app: a grade da Apple pede o quadrado em 824 px num canvas de 1024.
if (existsSync("../mac/Resources")) {
  await png(markSvg(1024, { box: 824 })).toFile("../mac/Resources/AppIcon.png");
  console.log("../mac/Resources/AppIcon.png");
}
