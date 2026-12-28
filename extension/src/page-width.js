// A largura que o MEET enxerga: roda no MAIN world da página, em document_start.
//
// O Meet não diagrama a call pelo tamanho das caixas: o JS dele lê a largura da
// janela e escreve a grade dos vídeos em pixels. Estreitar o palco por CSS só
// corta os quadros. Para abrir espaço ao painel, o Meet precisa achar que a
// janela é menor — é o que o Tactiq faz. Aqui `innerWidth` e `clientWidth`
// descontam a largura que o painel reservou; com o painel fechado, nada muda.
//
// A reserva vem num atributo do <html>, posto pelo content script isolado
// (lib/dock.js): atributo de DOM atravessa os mundos, getter de JS não. E tem
// de ser document_start, antes de o Meet guardar qualquer leitura.

import { RESERVE_ATTR } from "./lib/dock.js";

(() => {
  if (window.__ditherPageWidth) return;
  window.__ditherPageWidth = true;

  const root = document.documentElement;
  const innerWidth =
    Object.getOwnPropertyDescriptor(window, "innerWidth")?.get ||
    Object.getOwnPropertyDescriptor(Window.prototype, "innerWidth")?.get;
  if (!root || typeof innerWidth !== "function") return;

  const reserve = () => {
    const px = Number(root.getAttribute(RESERVE_ATTR));
    return px > 0 ? px : 0;
  };

  try {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      get() {
        const width = innerWidth.call(window);
        return Math.max(0, width - reserve());
      },
    });
    Object.defineProperty(root, "clientWidth", {
      configurable: true,
      get() {
        return window.innerWidth;
      },
    });
  } catch {}
})();
