// O probe do microfone do MEET: roda no MAIN world da página, em document_start.
//
// O que os participantes OUVEM da sua voz não é o que um getUserMedia nosso
// captura — é a track de áudio que o Meet coloca no RTCPeerConnection dele:
// o device que o Meet escolheu, com o mudo do Meet aplicado (mutar na reunião
// desabilita essa track). Um content script isolado não enxerga esse
// RTCPeerConnection; só o MAIN world consegue interceptá-lo — e document_start
// porque o hook precisa existir ANTES de o Meet abrir as conexões.
//
// O que sai daqui: `{ label, muted }` da track de envio, por window.postMessage,
// só quando muda. O label diz QUAL device gravar (o mesmo do Meet); o muted diz
// QUANDO silenciar o ramo do mic na gravação. Nenhum áudio atravessa — quem abre
// o device é o offscreen, do lado da extensão.
//
// Mesmo padrão de hook do src/meet-probe.js (o plano B da diarização): envolve o
// construtor preservando protótipo e instanceof, porque o Meet checa os dois.

(() => {
  if (window.__meetWhisperMicProbe) return;
  window.__meetWhisperMicProbe = true;

  const OrigPC = window.RTCPeerConnection;
  if (typeof OrigPC !== "function") return;

  const pcs = new Set();

  function PatchedPC(...args) {
    const pc = Reflect.construct(OrigPC, args, new.target || PatchedPC);
    pcs.add(pc);
    return pc;
  }
  PatchedPC.prototype = OrigPC.prototype;
  Object.setPrototypeOf(PatchedPC, OrigPC);
  try {
    window.RTCPeerConnection = PatchedPC;
  } catch {
    return; // não deu pra substituir: a gravação segue com o mic próprio, como antes
  }

  const SAMPLE_MS = 250;
  let last = null; // último { label, muted } reportado
  let sawTrack = false;

  function currentState() {
    for (const pc of [...pcs]) {
      if (pc.connectionState === "closed") {
        pcs.delete(pc);
        continue;
      }
      let senders;
      try {
        senders = pc.getSenders();
      } catch {
        continue;
      }
      for (const s of senders) {
        const t = s.track;
        if (t && t.kind === "audio" && t.readyState === "live") {
          sawTrack = true;
          // `enabled=false` é como o Meet muta; `muted` cobre o silêncio vindo
          // da fonte (device suspenso pelo sistema).
          return { label: t.label || "", muted: !t.enabled || t.muted };
        }
      }
    }
    // Já houve track de envio e agora não há nenhuma viva: o Meet soltou o mic
    // (desligado de vez na reunião) — pros participantes é silêncio.
    return sawTrack ? { label: last?.label || "", muted: true } : null;
  }

  setInterval(() => {
    const state = currentState();
    if (!state) return;
    if (last && last.label === state.label && last.muted === state.muted) return;
    last = state;
    window.postMessage({ __meetWhisper: "micState", label: state.label, muted: state.muted }, "*");
  }, SAMPLE_MS);
})();
