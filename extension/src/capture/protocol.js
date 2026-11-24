// O vocabulário da captura na página, compartilhado pelos três lados:
// background (capture/page.js) ⇄ ponte (capture-bridge.js) ⇄ página
// (capture-probe.js, MAIN world).
//
// O caminho é o mesmo nos dois navegadores: no Firefox é a única captura, no
// Chrome é o modo "page" do roteador (capture/router.js).
//
// Só constantes: este arquivo é importado inclusive pelo probe, que roda no
// mundo da página e não pode carregar nada com efeito.

// Alvo de bus pros comandos do background à ponte (callTab).
export const CAPTURE_BRIDGE = "capture-bridge";

// Port de longa duração ponte → background: chunks a cada 5s + acks de volta.
// Também é o que segura o background acordado durante a gravação (event page
// no Firefox, service worker no Chrome).
export const CAPTURE_PORT = "capture-audio";

// Tags do window.postMessage entre ponte e probe (mesmo padrão do "micState"
// do mic-probe.js — o campo __meetWhisper distingue nossos envelopes).
export const CONTROL_TAG = "capControl"; // ponte → probe: { action, reqId, ... }
export const EVENT_TAG = "capEvent"; // probe → ponte: { type, ... }
