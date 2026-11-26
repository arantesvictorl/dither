// Gera o fundo do popup: um ladrilho de 8×8 casas, cada casa lisa ou com um
// xadrez de pixel 1, 2 ou 4 (numa casa de 8). O ladrilho se repete sem emenda;
// o giro leve fica no CSS do popup.
//
//   patterns/popup-dark.svg    tema escuro
//   patterns/popup-light.svg   tema claro
//
//   node scripts/gen-pattern.mjs
import { mkdir, writeFile } from "node:fs/promises";

// 0 = claro, 8 = escuro; 1, 2, 4 = tamanho do pixel do xadrez.
const PATTERN = [
  [8, 8, 2, 8, 2, 2, 0, 0],
  [8, 8, 8, 1, 2, 2, 0, 0],
  [2, 2, 8, 8, 0, 0, 0, 4],
  [2, 2, 8, 8, 0, 0, 1, 0],
  [0, 1, 0, 0, 8, 8, 4, 4],
  [2, 0, 0, 0, 8, 8, 4, 4],
  [0, 0, 4, 4, 1, 8, 8, 8],
  [0, 0, 4, 4, 8, 4, 8, 8],
];
const UNITS = 64; // o ladrilho, em pixels do desenho (8 casas de 8)
const SCALE = 5; // pixels de tela por pixel do desenho: ladrilho de 320px

// [claro, escuro] de cada tema.
const THEMES = {
  light: ["#edede1", "#e2e1d7"],
  dark: ["#313730", "#272926"],
};

const isDark = (x, y) => {
  const s = PATTERN[Math.floor(y / 8)][Math.floor(x / 8)];
  return s === 8 || (s !== 0 && (Math.floor(x / s) + Math.floor(y / s)) % 2 === 0);
};

function svg([light, dark]) {
  const rects = [];
  for (let y = 0; y < UNITS; y++) {
    let x = 0;
    while (x < UNITS) {
      if (!isDark(x, y)) {
        x++;
        continue;
      }
      const start = x;
      while (x < UNITS && isDark(x, y)) x++;
      rects.push(`<rect x="${start}" y="${y}" width="${x - start}" height="1"/>`);
    }
  }
  const size = UNITS * SCALE;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${UNITS} ${UNITS}" shape-rendering="crispEdges"><rect width="${UNITS}" height="${UNITS}" fill="${light}"/><g fill="${dark}">${rects.join("")}</g></svg>\n`;
}

await mkdir(new URL("../patterns/", import.meta.url), { recursive: true });
for (const [name, colors] of Object.entries(THEMES)) {
  await writeFile(new URL(`../patterns/popup-${name}.svg`, import.meta.url), svg(colors));
}
console.log("patterns/popup-{dark,light}.svg");
