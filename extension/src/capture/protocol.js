// O vocabulário da captura do FIREFOX, compartilhado pelos três lados:
// background (capture/firefox.js) ⇄ ponte (capture-bridge.js) ⇄ página
// (capture-probe.js, MAIN world).
//
// Só constantes: este arquivo é importado inclusive pelo probe, que roda no
// mundo da página e não pode carregar nada com efeito.

// Alvo de bus pros comandos do background à ponte (callTab).
export const CAPTURE_BRIDGE = "capture-bridge";

// Port de longa duração ponte → background: chunks a cada 5s + acks de volta.
// Também é o que segura a event page acordada durante a gravação.
export const CAPTURE_PORT = "capture-audio";

// Tags do window.postMessage entre ponte e probe (mesmo padrão do "micState"
// do mic-probe.js — o campo __meetWhisper distingue nossos envelopes).
export const CONTROL_TAG = "capControl"; // ponte → probe: { action, reqId, ... }
export const EVENT_TAG = "capEvent"; // probe → ponte: { type, ... }
