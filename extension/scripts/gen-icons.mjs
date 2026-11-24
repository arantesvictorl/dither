// Gera os ícones da extensão e o ícone do app para Mac a partir de UMA marca,
// desenhada aqui no estilo das telas: adesivo de contorno grosso em tinta, com
// as barras de voz dentro.
//
//   icons/icon{16,32,48,128}.png      ícone normal
//   icons/icon-rec{...}.png           gravando (ponto coral no canto)
//   icons/source.svg / source.png     a marca em 1024, pra reuso
//   ../mac/Resources/AppIcon.png      a marca na grade de ícones da Apple
//   docs/icones.png                   as variações lado a lado (--sheet)
//
//   node scripts/gen-icons.mjs [sol|noite|balao] [--sheet]
//
// As cores são as de theme.css (--sun, --sun-ink, o degradê do fundo).
import sharp from "sharp";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

const SUN = "#ffd43b";
const INK = "#141b4d";
const REC = "#ff5a5f";
const WHITE = "#ffffff";

// Alturas das barras, como fração da altura da forma. Cinco no tamanho grande;
// nos ícones de 16 e 32 px só três, mais grossas, pra não virar borrão.
const BARS_FULL = [0.22, 0.4, 0.56, 0.32, 0.16];
const BARS_SMALL = [0.3, 0.56, 0.38];

function bars(cx, cy, box, heights, fill, scale = 1) {
  const gap = heights.length === 3 ? 0.9 : 0.75;
  const span = box * (heights.length === 3 ? 0.46 : 0.52) * scale;
  const w = span / (heights.length + (heights.length - 1) * gap);
  const step = w * (1 + gap);
  return heights
    .map((h, i) => {
      const height = box * h * scale;
      const x = cx - span / 2 + i * step;
      return `<rect x="${x.toFixed(2)}" y="${(cy - height / 2).toFixed(2)}" width="${w.toFixed(2)}" height="${height.toFixed(2)}" rx="${(w / 2).toFixed(2)}" fill="${fill}"/>`;
    })
    .join("");
}

// Três leituras da mesma marca:
//   sol    quadrado amarelo, barras em tinta (a marca que aparece nas telas)
//   noite  quadrado no degradê azul-violeta do fundo, barras amarelas
//   balao  balão de fala amarelo com as barras: "reunião" + "voz"
const VARIANTS = {
  sol: ({ off, box, stroke, heights }) => {
    const r = box * 0.26;
    const inset = stroke / 2;
    return (
      `<rect x="${off + inset}" y="${off + inset}" width="${box - stroke}" height="${box - stroke}" rx="${r}" fill="${SUN}" stroke="${INK}" stroke-width="${stroke}"/>` +
      bars(off + box / 2, off + box / 2, box, heights, INK)
    );
  },
  noite: ({ off, box, stroke, heights }) => {
    const r = box * 0.26;
    const inset = stroke / 2;
    return (
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2f5bff"/><stop offset="1" stop-color="#6a3df0"/></linearGradient></defs>` +
      `<rect x="${off + inset}" y="${off + inset}" width="${box - stroke}" height="${box - stroke}" rx="${r}" fill="url(#g)" stroke="${INK}" stroke-width="${stroke}"/>` +
      bars(off + box / 2, off + box / 2, box, heights, SUN)
    );
  },
  balao: ({ off, box, stroke, heights }) => {
    const inset = stroke / 2;
    const x = off + inset, y = off + inset, w = box - stroke, h = box * 0.76 - stroke;
    const r = box * 0.24;
    const tx = x + w * 0.26, tw = box * 0.2, ty = y + h, th = box * 0.2;
    // O corpo do balão e a pontinha num caminho só, pro contorno não cortar a emenda.
    const path =
      `M ${x + r} ${y} H ${x + w - r} Q ${x + w} ${y} ${x + w} ${y + r} V ${y + h - r} Q ${x + w} ${y + h} ${x + w - r} ${y + h} ` +
      `H ${tx + tw} L ${tx} ${ty + th} V ${ty} H ${x + r} Q ${x} ${y + h} ${x} ${y + h - r} V ${y + r} Q ${x} ${y} ${x + r} ${y} Z`;
    return (
      `<path d="${path}" fill="${SUN}" stroke="${INK}" stroke-width="${stroke}" stroke-linejoin="round"/>` +
      bars(off + box / 2, y + h / 2, box, heights, INK, 0.9)
    );
  },
};

/** A marca num quadrado `size`, ocupando `box` px centrados (o resto é margem). */
export function markSvg(size, { box = size, small = false, variant = "sol" } = {}) {
  const off = (size - box) / 2;
  const stroke = box * (small ? 0.085 : 0.06);
  const body = VARIANTS[variant]({ off, box, stroke, heights: small ? BARS_SMALL : BARS_FULL });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${body}</svg>`;
}

const png = (svg) => sharp(Buffer.from(svg)).png();
const args = process.argv.slice(2);
const variant = args.find((a) => VARIANTS[a]) || "sol";

async function icon(size, v) {
  // Desenhado 4x maior e reduzido: as bordas saem mais limpas.
  return png(markSvg(size * 4, { small: size <= 32, variant: v })).resize(size, size).toBuffer();
}

if (args.includes("--sheet")) {
  // As três variações, em 128, 48, 32 e 16 px, sobre a barra clara e a escura.
  const names = Object.keys(VARIANTS);
  const sizes = [128, 48, 32, 16];
  const colW = 330, rowH = 190, W = colW * names.length, H = rowH * 2 + 40;
  const layers = [];
  for (const [row, bg] of [["#f1f3f4", 0], ["#202124", 1]].map(([c, r]) => [r, c])) {
    layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${rowH}"><rect width="${W}" height="${rowH}" fill="${bg}"/></svg>`), left: 0, top: 40 + row * rowH });
    for (const [col, name] of names.entries()) {
      let x = col * colW + 24;
      for (const size of sizes) {
        layers.push({ input: await icon(size, name), left: x, top: 40 + row * rowH + Math.round((rowH - size) / 2) });
        x += size + 18;
      }
    }
  }
  const labels = names.map((n, i) => `<text x="${i * colW + 24}" y="27" font-family="sans-serif" font-size="18" font-weight="700" fill="#141b4d">${String.fromCharCode(65 + i)}: ${n}</text>`).join("");
  layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="40"><rect width="${W}" height="40" fill="#ffffff"/>${labels}</svg>`), left: 0, top: 0 });
  await mkdir("docs", { recursive: true });
  await sharp({ create: { width: W, height: H, channels: 4, background: WHITE } }).composite(layers).png().toFile("docs/icones.png");
  console.log("docs/icones.png");
}

await mkdir("icons", { recursive: true });
await writeFile("icons/source.svg", markSvg(1024, { variant }) + "\n");
await png(markSvg(1024, { variant })).toFile("icons/source.png");

for (const size of [16, 32, 48, 128]) {
  const logo = await icon(size, variant);
  await sharp(logo).toFile(`icons/icon${size}.png`);

  // Variante "gravando": ponto coral no canto superior direito, com contorno em
  // tinta, como os pontos de estado das telas.
  const dot = Math.max(5, Math.round(size * 0.44));
  const ring = Math.max(1, Math.round(size * 0.06));
  const c = size - dot / 2;
  const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${c}" cy="${dot / 2}" r="${dot / 2}" fill="${INK}"/><circle cx="${c}" cy="${dot / 2}" r="${dot / 2 - ring}" fill="${REC}"/></svg>`;
  await sharp(logo).composite([{ input: Buffer.from(overlay) }]).png().toFile(`icons/icon-rec${size}.png`);
  console.log(`icons/icon${size}.png + icon-rec${size}.png (${variant})`);
}

// O ícone do app: a grade da Apple pede a forma em 824 px num canvas de 1024.
if (existsSync("../mac/Resources")) {
  await png(markSvg(1024, { box: 824, variant })).toFile("../mac/Resources/AppIcon.png");
  console.log("../mac/Resources/AppIcon.png");
}
