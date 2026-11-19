// A diarização fora da thread principal.
//
// O modelo (lib/diarizer.js) roda em WASM numa thread só, e cada bloco é uma
// chamada síncrona: do começo ao fim da reunião, a thread que o chama não volta
// ao laço de eventos. No Firefox essa thread era a do background — que mora no
// processo de extensões, compartilhado por TODAS as extensões do navegador. Com
// ela presa, o bloqueador de anúncios (e qualquer extensão que intercepta rede)
// parava de responder, e as páginas do navegador inteiro ficavam sem carregar
// por minutos a cada transcrição. Aqui o modelo ocupa uma thread só dele.
//
// Protocolo (lib/diarize-client.js é o outro lado):
//   → { audio: Float32Array (transferido), local: { model, precision } }
//   ← { type: "progress", progress }  …  { type: "done", result } | { type: "error", error }

import { diarize } from "./lib/diarizer.js";

self.onmessage = async (e) => {
  const { audio, local } = e.data || {};
  try {
    const result = await diarize(audio, local, {
      onProgress: (progress) => self.postMessage({ type: "progress", progress }),
    });
    self.postMessage({ type: "done", result });
  } catch (err) {
    self.postMessage({ type: "error", error: String(err?.message || err) });
  }
};
