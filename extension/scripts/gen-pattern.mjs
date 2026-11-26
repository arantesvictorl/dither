// Gera o fundo do popup e do painel na reunião: o padrão procedural do Meet Whisper (quadrados grandes
// em dois tons, com quadriculados de vários tamanhos escolhidos por um hash
// periódico). A textura sai uma vez, aqui, como SVG estático; o giro fica no
// CSS de quem usa (popup.html e src/panel.js).
//
//   patterns/background-dark.svg    tema escuro (e o painel na reunião)
//   patterns/background-light.svg   tema claro
//
//   node scripts/gen-pattern.mjs
//
// A geometria, o hash e a ordem de pintura são os do gerador original. O que
// muda é só a forma de escrever o SVG, sem mudar a imagem:
//
//   - Toda coordenada é múltipla de scale/32, então o desenho é escrito nessa
//     unidade (viewBox) e o tamanho real vem de width/height.
//   - Cada quadriculado começa num múltiplo do tamanho da própria casa, então
//     ele é UM <rect> pintado por um <pattern> global (3 tamanhos de casa × 2
//     fases), em vez de n² retângulos.
//   - Os quadrados grandes viram um <pattern> só, pintado primeiro: nenhum
//     deles cobre o que veio antes (os enfeites de uma casa nunca invadem uma
//     casa desenhada depois dela, só a de cima, que já foi pintada).
//   - Só entra o que cai dentro do ladrilho. O hash tem período 32, então o
//     ladrilho emenda sozinho; da linha 32 só sobra o quadriculado fino, que
//     sobe s/8 para dentro da linha 31.
import { mkdir, writeFile } from "node:fs/promises";

const OPTIONS = { seed: 45, scale: 115, contrast: 14, angle: 6, period: 32 };

const { seed, scale: s, contrast, period } = OPTIONS;
const U = 32; // unidades por casa grande (a menor casa é s/32)
const TILE_UNITS = period * U;
const TILE_PX = s * period;

// [claro, escuro] de cada tema. O claro é o do gerador; o escuro aplica a
// mesma regra de contraste sobre o claro do tema escuro.
const shade = ([r, g, b]) => [r - contrast, g - contrast, b - contrast];
const hex = (rgb) => `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const THEMES = {
  light: [hex([238, 238, 227]), hex(shade([238, 238, 227]))],
  dark: [hex([49, 55, 48]), hex(shade([49, 55, 48]))],
};

const mod = (v, n) => ((v % n) + n) % n;

// O hash periódico do gerador, sem mudança.
function hash(x, y) {
  x = mod(x + 16, period) - 16;
  y = mod(y + 16, period) - 16;
  const v = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
  return v - Math.floor(v);
}

// Um quadriculado: origem (x, y) e lado em unidades, n casas por lado, e a fase
// do gerador (a casa (i, j) é escura quando i + j + fase é ímpar). No pattern
// global a casa de índice (I, J) é escura quando I + J + p é ímpar; com a
// origem em (X, Y) casas, p = fase + X + Y.
const pieces = [];
const used = new Set();
function checker(x, y, size, n, phase) {
  const d = size / n;
  const p = mod(phase + x / d + y / d, 2);
  const id = `c${d}p${p}`;
  used.add(id);
  pieces.push(`<rect x="${x}" y="${y}" width="${size}" height="${size}" fill="url(#${id})"/>`);
}

// A composição, na ordem do gerador. As casas da coluna -1 e 32 e da linha -1
// caem fora do ladrilho e não entram.
for (let y = 0; y <= period; y++) {
  for (let x = 0; x < period; x++) {
    const phase = mod(x + y, 2);
    const r = hash(x, y);
    const a = hash(y + 11, x - 7);
    const q = Math.floor(a * 4);
    const ox = ((q % 2) * U) / 2;
    const oy = (Math.floor(q / 2) * U) / 2;
    const inside = y < period;

    if (inside && r > 0.22) checker(x * U + ox, y * U + oy, U / 2, r > 0.7 ? 8 : 4, phase);
    if (inside && r > 0.43) checker(x * U + U / 2 - ox + U / 4, y * U + U / 2 - oy, U / 4, 4, 1 - phase);
    if (a > 0.55) checker(x * U + U / 2, y * U - U / 8, U / 4, 8, phase);
  }
}

// Um pattern de xadrez: casas de lado d, escura quando I + J + p é ímpar.
function checkerPattern(id, d, p, dark) {
  const at = p === 1 ? [[0, 0], [d, d]] : [[d, 0], [0, d]];
  const squares = at.map(([x, y]) => `<rect x="${x}" y="${y}" width="${d}" height="${d}"/>`).join("");
  return `<pattern id="${id}" width="${2 * d}" height="${2 * d}" patternUnits="userSpaceOnUse"><rect width="${2 * d}" height="${2 * d}" fill="var(--l)"/><g fill="${dark}">${squares}</g></pattern>`;
}

function svg([light, dark]) {
  const defs = [checkerPattern("base", U, 0, dark)];
  for (const id of [...used].sort()) {
    const [, d, p] = /^c(\d+)p(\d)$/.exec(id);
    defs.push(checkerPattern(id, Number(d), Number(p), dark));
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${TILE_PX}" height="${TILE_PX}" viewBox="0 0 ${TILE_UNITS} ${TILE_UNITS}">` +
    `<defs>${defs.join("").replaceAll("var(--l)", light)}</defs>` +
    `<rect width="${TILE_UNITS}" height="${TILE_UNITS}" fill="url(#base)"/>` +
    pieces.join("") +
    `</svg>\n`
  );
}

await mkdir(new URL("../patterns/", import.meta.url), { recursive: true });
for (const [name, colors] of Object.entries(THEMES)) {
  await writeFile(new URL(`../patterns/background-${name}.svg`, import.meta.url), svg(colors));
}
console.log(`patterns/background-{dark,light}.svg (ladrilho de ${TILE_PX}px, giro de ${OPTIONS.angle}° no CSS)`);
