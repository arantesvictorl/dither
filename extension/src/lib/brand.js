// A marca do Dither: o nome e o símbolo. O símbolo tem uma fonte só,
// icons/symbol.svg: as telas da extensão o usam direto no HTML, o painel na
// reunião usa `brandSymbol`, e scripts/gen-icons.mjs gera os PNGs dele.

export const BRAND_NAME = "Dither";
export const SYMBOL_PATH = "icons/symbol.svg";

/**
 * O símbolo como <img>, no tamanho dado. Uma imagem e não SVG em linha: o
 * arquivo é o mesmo das telas, e montar SVG a partir de texto numa página com
 * Trusted Types (o Meet) esbarraria na política dela.
 */
export function brandSymbol(size, { doc = document, className = "" } = {}) {
  const img = doc.createElement("img");
  img.src = chrome.runtime.getURL(SYMBOL_PATH);
  img.alt = "";
  img.width = size;
  img.height = size;
  img.draggable = false;
  img.setAttribute("aria-hidden", "true");
  if (className) img.className = className;
  return img;
}
