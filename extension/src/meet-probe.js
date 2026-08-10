// PLANO B — não está ativo. Fora do manifest e do build desde que as LEGENDAS do
// Meet (lib/captions.js) viraram a fonte de "quem falou": elas dão o nome certo e
// já atualizam com a aba em segundo plano, o que era o motivo deste probe existir.
// Mantido no repo com seus testes caso as legendas se mostrem insuficientes.
//
// O probe de áudio do Meet: roda no MAIN world da página, em document_start.
//
// Por que MAIN world: um content script isolado não enxerga o `RTCPeerConnection`
// que a página do Meet cria — só o código no mundo principal consegue interceptá-lo.
// Por que document_start: o hook precisa estar instalado ANTES de o Meet abrir as
// conexões, senão perde as que já existem.
//
// O que faz: guarda os receivers de áudio de cada RTCPeerConnection e, a cada
// ~200 ms, lê `getContributingSources()` — o nível de áudio por voz (CSRC). Isso é
// o sinal que NÃO congela quando a aba vai para segundo plano (ao contrário do
// indicador de mic no DOM). Reporta os níveis ao content script (mundo isolado) por
// `window.postMessage`; quem decide o que fazer com isso é o content.js.
//
// Este arquivo é só a torneira de dados. Nenhuma regra de "quem falou" mora aqui —
// isso é `lib/diarize.js`. E nenhum áudio atravessa: só números (CSRC + nível).

(() => {
  if (window.__meetWhisperProbe) return;
  window.__meetWhisperProbe = true;

  const OrigPC = window.RTCPeerConnection;
  if (typeof OrigPC !== "function") return;

  const receivers = new Set();

  function hook(pc) {
    try {
      pc.addEventListener("track", (e) => {
        if (e.receiver && e.track?.kind === "audio") receivers.add(e.receiver);
      });
    } catch {}
  }

  // Envolve o construtor preservando protótipo e cadeia — o Meet usa
  // `new RTCPeerConnection(...)` e checa `instanceof`, então nada pode mudar de forma.
  function PatchedPC(...args) {
    const pc = Reflect.construct(OrigPC, args, new.target || PatchedPC);
    hook(pc);
    return pc;
  }
  PatchedPC.prototype = OrigPC.prototype;
  Object.setPrototypeOf(PatchedPC, OrigPC);
  try {
    window.RTCPeerConnection = PatchedPC;
  } catch {
    return; // se não deu pra substituir, desiste em silêncio — o DOM segue como fonte
  }

  const SAMPLE_MS = 200;
  let debugLogged = false;

  setInterval(() => {
    const active = [];
    for (const r of receivers) {
      let sources;
      try {
        sources = r.getContributingSources?.() || [];
      } catch {
        continue;
      }
      for (const s of sources) {
        if (typeof s?.source === "number" && typeof s?.audioLevel === "number") {
          active.push({ csrc: s.source, level: s.audioLevel });
        }
      }
    }

    // Uma linha, uma vez, quando o probe começa a ver vozes de fato — confirma em
    // reunião real que o caminho de áudio funciona (o DOM pode estar congelado e
    // isto ainda aparece). Depois disso fica quieto.
    if (!debugLogged && active.length > 0) {
      debugLogged = true;
      console.log(`[meet-whisper] probe de áudio ativo: ${receivers.size} receivers, ${active.length} vozes vistas.`);
    }

    if (active.length > 0) {
      window.postMessage({ __meetWhisper: "audioLevels", active }, "*");
    }
  }, SAMPLE_MS);
})();
