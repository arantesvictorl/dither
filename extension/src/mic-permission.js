// A página que pede a permissão de microfone (só Chrome).
//
// Existe porque o Chrome NÃO ancora o balão de permissão num popup de extensão:
// o getUserMedia chamado de lá falha na hora, sem mostrar nada ao usuário —
// parece a extensão quebrada. Numa aba da extensão o prompt aparece normalmente,
// e a permissão vale pra origem inteira: concedida aqui, o offscreen grava.
//
// No Firefox esta página nem é empacotada — lá o mic vem de dentro da página do
// Meet, com a permissão que o Meet já tem.

import { permissionState } from "./lib/mic.js";

const $ = (id) => document.getElementById(id);

function show(text, kind = "") {
  const el = $("status");
  el.textContent = text;
  el.className = `status ${kind}`;
}

async function refresh() {
  const state = await permissionState();
  if (state === "granted") {
    $("allow").hidden = true;
    $("intro").hidden = true;
    show("Microfone permitido. Pode fechar esta aba.", "ok");
  } else if (state === "denied") {
    // Bloqueado de vez: pedir de novo não adianta, então a única ação da tela
    // (e por isso a principal) é abrir as configurações.
    $("allow").hidden = true;
    $("intro").hidden = true;
    $("open-settings").classList.remove("secondary");
    $("blocked").hidden = false;
    show("Microfone bloqueado.", "warn");
  }
}

$("allow").addEventListener("click", async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    $("allow").hidden = true;
    $("blocked").hidden = true;
    $("intro").hidden = true;
    show("Microfone permitido. Pode fechar esta aba.", "ok");
    // Aba aberta pela extensão pode se fechar; se o navegador recusar, o texto
    // acima já disse que pode fechar na mão.
    setTimeout(() => window.close(), 1500);
  } catch (e) {
    if (e?.name === "NotAllowedError") {
      $("intro").hidden = true;
      $("blocked").hidden = false;
      show("O navegador recusou o acesso.", "warn");
    } else {
      show(`Erro no microfone: ${e?.message || e}`, "warn");
    }
  }
});

$("open-settings").addEventListener("click", () => {
  chrome.tabs.create({ url: `chrome://settings/content/siteDetails?site=chrome-extension://${chrome.runtime.id}` });
});

refresh();
