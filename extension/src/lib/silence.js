// O alarme de gravação muda: o Meet mostra gente falando e nada chega no arquivo.
//
// As legendas são a testemunha. Elas vêm dos servidores do Google, que só
// legendam o áudio que de fato receberam, então "a legenda diz que fulano falou"
// prova que havia voz. Se no mesmo intervalo o ramo correspondente da gravação
// ficou em silêncio, a gravação perdeu essa fonte, mesmo com a reunião de pé.
//
// Dois ramos, porque falham por motivos diferentes:
//
//   mic    — a SUA fala (legenda com o seu nome) e o ramo do mic mudo. Foi o caso
//            da reunião de 09/11/2026: o Meet seguiu transmitindo sua voz, a
//            gravação ficou presa num track que não soava, e 16 minutos de fala
//            sumiram sem aviso.
//   remote — a fala dos OUTROS e o som da reunião mudo.
//
// Sem saber quem é você (o nome não apareceu no DOM), as duas viram uma só: fala
// de qualquer um contra o maior dos dois níveis (`all`).
//
// Nada aqui toca em áudio nem em DOM: recebe amostras de nível (dBFS, uma por
// segundo, do probe) e eventos de fala (das legendas), e responde se falta algo.

export const SILENCE_WINDOW_MS = 20_000;
// Quantas falas dentro da janela pra acusar: uma legenda solta pode ser ruído.
export const MIN_SPEECH_EVENTS = 3;
// Fala de verdade passa fácil de -45 dBFS no mix; o chão de ruído de um mic vivo
// fica perto de -85. Abaixo disto, pra efeito de "tem voz", é silêncio.
export const SILENT_DB = -60;
// As legendas chegam de 0,5 a 2,5 s depois da fala: a janela de fala é deslocada
// pra trás em relação à de nível.
export const CAPTION_LAG_MS = 2500;
// Amostras de nível precisam cobrir quase a janela toda, senão não há base pra
// dizer que esteve mudo (início da gravação, port reconectando).
const MIN_COVERAGE = 0.75;

/**
 * @param now relógio injetável (teste).
 */
export function createSilenceWatch({ now = () => Date.now(), windowMs = SILENCE_WINDOW_MS } = {}) {
  let levels = []; // { ts, mic, remote, micLive }
  let speech = []; // { ts, self }
  let selfName = null;

  function prune() {
    const cut = now() - windowMs - CAPTION_LAG_MS - 5000;
    levels = levels.filter((l) => l.ts >= cut);
    speech = speech.filter((s) => s.ts >= cut);
  }

  return {
    setSelf(name) {
      if (name) selfName = name;
    },

    addLevels(samples = []) {
      for (const s of samples) {
        if (Number.isFinite(s?.ts)) levels.push(s);
      }
      prune();
    },

    // Eventos de fala `{ ts_ms, speaker, type }`: só os inícios contam.
    addSpeech(events = []) {
      for (const e of events) {
        if (e?.type !== "start" || !Number.isFinite(e.ts_ms)) continue;
        speech.push({ ts: e.ts_ms, speaker: e.speaker });
      }
      prune();
    },

    /**
     * O que está faltando agora: `{ mic, remote, all }`, cada um true/false.
     * `all` só é avaliado quando não se sabe quem é você.
     */
    check() {
      const t = now();
      const lv = levels.filter((l) => l.ts > t - windowMs && l.ts <= t);
      const out = { mic: false, remote: false, all: false };
      if (lv.length < (windowMs / 1000) * MIN_COVERAGE) return out;

      const from = t - windowMs - CAPTION_LAG_MS;
      const said = speech.filter((s) => s.ts > from && s.ts <= t);
      const mine = said.filter((s) => selfName && s.speaker === selfName).length;
      const others = said.length - mine;

      const loudest = (key) => Math.max(...lv.map((l) => (Number.isFinite(l[key]) ? l[key] : -120)));
      const micMax = loudest("mic");
      const remoteMax = loudest("remote");

      if (!selfName) {
        out.all = said.length >= MIN_SPEECH_EVENTS && Math.max(micMax, remoteMax) < SILENT_DB;
        return out;
      }
      out.mic = mine >= MIN_SPEECH_EVENTS && micMax < SILENT_DB;
      out.remote = others >= MIN_SPEECH_EVENTS && remoteMax < SILENT_DB;
      return out;
    },

    reset() {
      levels = [];
      speech = [];
      selfName = null;
    },
  };
}
