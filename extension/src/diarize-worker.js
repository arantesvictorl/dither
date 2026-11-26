// A diarização fora da thread principal.
//
// O modelo (lib/diarizer.js) roda em WASM numa thread só, e cada bloco é uma
// chamada síncrona: do começo ao fim da reunião, a thread que o chama não volta
// ao laço de eventos. Na thread do offscreen, isso travaria a gravação e as
// mensagens da extensão por minutos a cada transcrição. Aqui o modelo ocupa
// uma thread só dele.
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
