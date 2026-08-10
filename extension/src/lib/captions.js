// As legendas do Meet como fonte de "quem falou".
//
// Por que legendas e não o indicador de microfone: as legendas são geradas pelos
// servidores do Google (o ASR deles), que sabem qual voz é de quem — então trazem
// o nome CERTO, sem depender de eco nem de qual tile está na tela. E chegam pela
// rede, atualizando o DOM mesmo com a aba em segundo plano (é por isso que o Tactiq
// continua transcrevendo quando você sai da aba). É a fonte que os transcritores
// de mercado usam.
//
// O que NÃO se faz aqui: usar o TEXTO das legendas como transcrição. O texto é o do
// Whisper (melhor qualidade, e temos o áudio). As legendas entram só para dizer
// quem estava falando em cada intervalo — o `align.js` cruza isso com os trechos do
// Whisper, igual fazia com o indicador de mic.
//
// Regra pura: recebe os blocos de legenda visíveis a cada atualização e devolve
// eventos de fala `{ ts_ms, speaker, type }` — o mesmo formato de sempre.

// Tempo sem a legenda de um falante crescer para considerá-lo parado. As legendas
// do Meet vão sendo reescritas enquanto a pessoa fala; quando ela para, o texto
// congela. ~2,5 s cobre uma pausa natural sem cortar a fala no meio.
const DEFAULT_SILENCE_MS = 2500;

export function createCaptionTracker({ silenceMs = DEFAULT_SILENCE_MS } = {}) {
  const lastText = new Map(); // speaker -> último texto visto
  const lastGrow = new Map(); // speaker -> ts da última vez que o texto mudou
  const speaking = new Set(); // speakers atualmente "falando"

  // Fecha quem não teve a legenda atualizada há silenceMs. O stop é datado em
  // lastGrow (quando a fala de fato acabou), não no ts atual — senão cada fala
  // ganharia silenceMs de sobra no fim, colando no próximo trecho.
  function expire(ts, emit) {
    for (const speaker of [...speaking]) {
      const grewAt = lastGrow.get(speaker) || 0;
      if (ts - grewAt >= silenceMs) {
        speaking.delete(speaker);
        emit({ ts_ms: grewAt, speaker, type: "stop" });
      }
    }
  }

  return {
    // `blocks`: [{ speaker, text }] das legendas visíveis agora. `ts`: relógio de parede.
    update(blocks, ts, emit) {
      for (const block of blocks) {
        const speaker = (block?.speaker || "").trim();
        const text = (block?.text || "").trim();
        if (!speaker || !text) continue;
        if (text === lastText.get(speaker)) continue; // não cresceu: ignora
        lastText.set(speaker, text);
        lastGrow.set(speaker, ts);
        if (!speaking.has(speaker)) {
          speaking.add(speaker);
          emit({ ts_ms: ts, speaker, type: "start" });
        }
      }
      expire(ts, emit);
    },

    // Chamado por um timer, sem novos blocos: só fecha quem já parou.
    tick(ts, emit) {
      expire(ts, emit);
    },

    // Fim da gravação: fecha o que ficou aberto.
    flush(ts, emit) {
      for (const speaker of [...speaking]) {
        speaking.delete(speaker);
        emit({ ts_ms: lastGrow.get(speaker) || ts, speaker, type: "stop" });
      }
    },
  };
}
