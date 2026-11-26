// O fundo do Dither: blocos grandes em tons próximos do fundo, alguns blocos
// partidos em quadrados médios e poucos fragmentos de xadrez miúdo, onde o
// bloco parece se desfazer em pixels. Baixo contraste e bastante respiro: é a
// textura da marca, não uma estampa que disputa com os cartões.
//
// Como sai:
//   - Grade de blocos de 64 px. O tom de cada bloco vem de um campo de ruído
//     suave (manchas, sem diagonal nem xadrez) mais uma variação própria; cerca
//     de metade fica na cor do fundo.
//   - Alguns blocos se dividem em 4 quadrados de 32 px, cada um com seu tom.
//   - Na fronteira entre dois tons, alguns blocos se desfazem: o quadrante
//     virado para o vizinho vira um xadrez de 8 px no tom dele.
//
// Tudo é decidido pela posição de cada bloco (hash), então o desenho é sempre
// o mesmo, sem sorteio. Ele não se repete num ladrilho: é feito no tamanho de
// quem o mostra, em pixels reais, nunca esticado, e refeito quando o tamanho
// ou o tema mudam (`mountDitherBackground`). O canvas e o SVG desenham as
// mesmas formas (`ditherShapes`), um path por cor.

export const DITHER = {
  block: 64, // o quadrado grande
  medium: 32, // o bloco partido em quatro
  fine: 8, // a casa do xadrez dos fragmentos
  noiseCells: 4, // blocos por célula do campo de ruído (o tamanho das manchas)
  splitChance: 0.22,
  fragmentChance: 0.45,
};

// [fundo, tom 1, tom 2] de cada tema: tons próximos, contraste discreto.
const COLORS = {
  dark: ["#22232A", "#272831", "#2C2E38"],
  light: ["#EEEEE3", "#E8E8DC", "#E2E2D5"],
};

/** [fundo, tom 1, tom 2] do tema. */
export function ditherColors(theme = "dark") {
  return COLORS[theme === "light" ? "light" : "dark"];
}

// Hash inteiro de (x, y, sal) para [0, 1): o mesmo bloco dá sempre o mesmo valor.
function hash(x, y, salt = 0) {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(salt + 1, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const smooth = (t) => t * t * (3 - 2 * t);

// Ruído de valor suave em coordenadas de bloco: as manchas de tom.
function field(i, j) {
  const n = DITHER.noiseCells;
  const gx = Math.floor(i / n);
  const gy = Math.floor(j / n);
  const tx = smooth((i - gx * n) / n);
  const ty = smooth((j - gy * n) / n);
  const a = hash(gx, gy, 7);
  const b = hash(gx + 1, gy, 7);
  const c = hash(gx, gy + 1, 7);
  const d = hash(gx + 1, gy + 1, 7);
  return a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
}

// O tom (0 = fundo, 1, 2) a partir do campo e de uma variação.
function tone(value) {
  if (value < 0.55) return 0;
  if (value < 0.78) return 1;
  return 2;
}

/**
 * As formas de um retângulo de largura × altura px: { tone, kind, x, y, size },
 * na ordem de pintura (blocos antes dos fragmentos). `kind`: "large",
 * "medium" ou "fine". Formas no tom do fundo só aparecem nos fragmentos (os
 * "buracos" de um bloco que se desfaz).
 */
export function ditherShapes(width, height) {
  const { block, medium, fine, splitChance, fragmentChance } = DITHER;
  const cols = Math.ceil(width / block);
  const rows = Math.ceil(height / block);
  // Uma coluna e uma linha a mais: o bloco da borda também vê o vizinho de fora.
  const split = (i, j) => hash(i, j, 1) < splitChance;
  const ownTone = (i, j) => (split(i, j) ? -1 : tone(field(i, j) + (hash(i, j, 2) - 0.5) * 0.3));
  const blocks = [];
  const fragments = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const x = i * block;
      const y = j * block;
      if (split(i, j)) {
        const base = field(i, j);
        for (let q = 0; q < 4; q++) {
          const t = tone(base + (hash(i, j, 10 + q) - 0.5) * 0.5);
          if (t) blocks.push({ tone: t, kind: "medium", x: x + (q % 2) * medium, y: y + Math.floor(q / 2) * medium, size: medium });
        }
        continue;
      }
      const own = ownTone(i, j);
      if (own) blocks.push({ tone: own, kind: "large", x, y, size: block });
      // O fragmento fica na fronteira com um vizinho de outro tom: o quadrante
      // virado para ele se desfaz em xadrez no tom do vizinho.
      if (hash(i, j, 3) >= fragmentChance) continue;
      const sides = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ].filter(([di, dj]) => {
        const t = ownTone(i + di, j + dj);
        return t >= 0 && t !== own;
      });
      if (sides.length === 0) continue;
      const [di, dj] = sides[Math.floor(hash(i, j, 4) * sides.length)];
      const other = ownTone(i + di, j + dj);
      const pick = hash(i, j, 5) < 0.5 ? 0 : 1; // qual dos dois quadrantes daquele lado
      const qx = di === 1 ? 1 : di === -1 ? 0 : pick;
      const qy = dj === 1 ? 1 : dj === -1 ? 0 : pick;
      const fx = x + qx * medium;
      const fy = y + qy * medium;
      const n = medium / fine;
      for (let v = 0; v < n; v++) {
        for (let u = 0; u < n; u++) {
          if ((u + v) % 2 === 0) fragments.push({ tone: other, kind: "fine", x: fx + u * fine, y: fy + v * fine, size: fine });
        }
      }
    }
  }
  return [...blocks, ...fragments];
}

// Agrupa as formas em camadas (blocos, depois fragmentos) e, em cada uma, um
// path por tom, na ordem de pintura.
function layers(width, height) {
  const out = [];
  for (const kinds of [["large", "medium"], ["fine"]]) {
    const byTone = new Map();
    for (const s of ditherShapes(width, height)) {
      if (!kinds.includes(s.kind)) continue;
      byTone.set(s.tone, (byTone.get(s.tone) || "") + `M${s.x} ${s.y}h${s.size}v${s.size}h-${s.size}Z`);
    }
    for (const t of [0, 1, 2]) if (byTone.has(t)) out.push({ tone: t, d: byTone.get(t) });
  }
  return out;
}

/** O fundo como SVG de largura × altura px. */
export function generateDitherBackground(width = 640, height = 480, theme = "dark") {
  const colors = ditherColors(theme);
  const paths = layers(width, height)
    .map(({ tone: t, d }) => `<path d="${d}" fill="${colors[t]}"/>`)
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="${colors[0]}"/>${paths}</svg>`;
}

/**
 * Desenha o fundo num canvas de largura × altura px CSS. `scale` é a
 * densidade de pixels da tela: o canvas é criado nela, e as formas são
 * preenchidas na escala inteira mais próxima, para caírem em pixels inteiros.
 */
export function renderDitherCanvas(canvas, { width, height, theme = "dark", scale = 1, Path = globalThis.Path2D }) {
  const colors = ditherColors(theme);
  const ratio = Math.max(1, Math.round(scale));
  canvas.width = Math.ceil(width * ratio);
  canvas.height = Math.ceil(height * ratio);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = colors[0];
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  for (const { tone: t, d } of layers(width, height)) {
    ctx.fillStyle = colors[t];
    ctx.fill(new Path(d));
  }
}

/** O tema que a interface mostra agora: o forçado pelo botão ou o do sistema. */
export function currentTheme(doc = document, win = window) {
  const forced = doc.documentElement.getAttribute("data-theme");
  if (forced === "light" || forced === "dark") return forced;
  return win.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

/**
 * Põe o fundo atrás do conteúdo de `host` e o mantém em dia. Com `host` sendo o
 * <body>, o canvas cobre a janela (fixo); com outro elemento, cobre o elemento,
 * que precisa formar o próprio contexto de empilhamento. `theme`: função que
 * diz o tema (padrão: o da interface). Devolve uma função que desmonta.
 */
export function mountDitherBackground(host, { theme = () => currentTheme(), doc = document, win = window } = {}) {
  const page = host === doc.body;
  const canvas = doc.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  Object.assign(canvas.style, {
    position: page ? "fixed" : "absolute",
    inset: "0",
    width: "100%",
    height: "100%",
    zIndex: "-1",
    pointerEvents: "none",
  });
  host.prepend(canvas);

  let drawn = "";
  let queued = false;
  const draw = () => {
    queued = false;
    const width = page ? win.innerWidth : host.clientWidth;
    const height = page ? win.innerHeight : host.clientHeight;
    const scale = win.devicePixelRatio || 1;
    const mode = theme();
    const key = `${width}x${height}@${scale}/${mode}`;
    if (!width || !height || key === drawn) return;
    drawn = key;
    renderDitherCanvas(canvas, { width, height, theme: mode, scale });
  };
  const schedule = () => {
    if (queued) return;
    queued = true;
    win.requestAnimationFrame(draw);
  };

  draw();
  const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
  resize?.observe(page ? doc.documentElement : host);
  win.addEventListener("resize", schedule);
  const themeAttr = new MutationObserver(schedule);
  themeAttr.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const scheme = win.matchMedia?.("(prefers-color-scheme: light)");
  scheme?.addEventListener?.("change", schedule);

  return () => {
    resize?.disconnect();
    themeAttr.disconnect();
    win.removeEventListener("resize", schedule);
    scheme?.removeEventListener?.("change", schedule);
    canvas.remove();
  };
}
