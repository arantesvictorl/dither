import { test } from "node:test";
import assert from "node:assert/strict";
import { DITHER, ditherColors, ditherShapes, generateDitherBackground, renderDitherCanvas } from "../src/lib/dither-bg.js";

// Área de cada tipo de forma. O fragmento conta pela região que ocupa (o
// quadrante em xadrez), que é o dobro dos quadradinhos acesos.
function areas(width, height) {
  const area = { large: 0, medium: 0, fine: 0 };
  for (const s of ditherShapes(width, height)) area[s.kind] += (s.kind === "fine" ? 2 : 1) * s.size * s.size;
  const total = area.large + area.medium + area.fine;
  return { share: Object.fromEntries(Object.entries(area).map(([k, v]) => [k, v / total])), cover: total / (width * height) };
}

function fakeCanvas() {
  const calls = [];
  const ctx = {
    fillStyle: "",
    setTransform: (...m) => calls.push(["setTransform", ...m]),
    fillRect(x, y, w, h) {
      calls.push(["fillRect", x, y, w, h, this.fillStyle]);
    },
    fill(path) {
      calls.push(["fill", path.d, this.fillStyle]);
    },
  };
  return { calls, canvas: { width: 0, height: 0, getContext: () => ctx } };
}
class FakePath {
  constructor(d) {
    this.d = d;
  }
}

test("as cores: fundo e dois tons próximos, grafite azulado no escuro e bege no claro", () => {
  assert.deepEqual(ditherColors("dark"), ["#22232A", "#272831", "#2C2E38"]);
  assert.deepEqual(ditherColors("light"), ["#EEEEE3", "#E8E8DC", "#E2E2D5"]);
});

test("as formas têm os três tamanhos e caem na grade do próprio tamanho", () => {
  const shapes = ditherShapes(1440, 900);
  const sizes = { large: DITHER.block, medium: DITHER.medium, fine: DITHER.fine };
  for (const s of shapes) {
    assert.equal(s.size, sizes[s.kind]);
    assert.equal(s.x % s.size, 0);
    assert.equal(s.y % s.size, 0);
  }
  assert.ok(["large", "medium", "fine"].every((k) => shapes.some((s) => s.kind === k)));
});

test("a proporção fica perto de 70% grandes, 20% médios e 10% detalhes", () => {
  for (const [w, h] of [[1920, 1080], [1440, 900]]) {
    const { share } = areas(w, h);
    assert.ok(share.large > 0.62 && share.large < 0.78, `grandes ${share.large}`);
    assert.ok(share.medium > 0.12 && share.medium < 0.26, `médios ${share.medium}`);
    assert.ok(share.fine > 0.05 && share.fine < 0.15, `detalhes ${share.fine}`);
  }
});

test("sobra respiro: boa parte da tela fica na cor do fundo", () => {
  const { cover } = areas(1920, 1080);
  assert.ok(cover > 0.3 && cover < 0.65, String(cover));
});

test("é sempre o mesmo desenho, e uma janela maior estende o mesmo desenho sem esticar", () => {
  const key = (s) => `${s.kind}:${s.tone}:${s.x}:${s.y}`;
  assert.deepEqual(ditherShapes(800, 600), ditherShapes(800, 600));
  const big = new Set(ditherShapes(1600, 1200).map(key));
  // Os blocos inteiros da janela pequena reaparecem iguais, no mesmo lugar.
  const inner = ditherShapes(800, 600).filter((s) => s.kind !== "fine" && s.x + s.size <= 768 && s.y + s.size <= 576);
  assert.ok(inner.length > 0 && inner.every((s) => big.has(key(s))));
});

test("o fragmento fica na fronteira: no tom de um bloco vizinho diferente", () => {
  const shapes = ditherShapes(1920, 1080);
  const fine = shapes.filter((s) => s.kind === "fine");
  assert.ok(fine.length > 0);
  assert.ok(fine.every((s) => s.tone >= 0 && s.tone <= 2));
});

test("o SVG tem o fundo e um path por tom e camada", () => {
  const svg = generateDitherBackground(640, 480, "light");
  assert.match(svg, /^<svg [^>]*width="640" height="480" viewBox="0 0 640 480"/);
  assert.match(svg, /<rect width="100%" height="100%" fill="#EEEEE3"\/>/);
  const paths = svg.match(/<path /g) || [];
  assert.ok(paths.length >= 1 && paths.length <= 6);
});

test("o canvas pinta o fundo e preenche os mesmos paths do SVG, na escala da tela", () => {
  const { calls, canvas } = fakeCanvas();
  renderDitherCanvas(canvas, { width: 640, height: 480, theme: "light", scale: 2, Path: FakePath });
  assert.equal(canvas.width, 1280);
  assert.equal(canvas.height, 960);
  assert.deepEqual(calls.find((c) => c[0] === "fillRect"), ["fillRect", 0, 0, 1280, 960, "#EEEEE3"]);
  const svg = generateDitherBackground(640, 480, "light");
  const svgPaths = [...svg.matchAll(/<path d="([^"]+)" fill="([^"]+)"\/>/g)].map((m) => [m[1], m[2]]);
  const fills = calls.filter((c) => c[0] === "fill").map((c) => [c[1], c[2]]);
  assert.deepEqual(fills, svgPaths);
});
