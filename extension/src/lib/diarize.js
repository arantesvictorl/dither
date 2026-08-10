// PLANO B — não está ativo (par do src/meet-probe.js). As LEGENDAS do Meet
// (lib/captions.js) substituíram esta abordagem: dão o nome certo do Google e
// atualizam com a aba em segundo plano, tornando a correlação CSRC↔nome daqui
// desnecessária. Mantido no repo com seus testes como fallback documentado.
//
// Diarização por áudio: quem falou, aprendido do WebRTC + DOM.
//
// O problema que isto resolve: o indicador de fala do Meet só atualiza o DOM
// enquanto a aba está visível. Quando ela vai para segundo plano (você olha o
// código que está apresentando), o Meet congela a interface e a fala de todo mundo
// fica órfã — mas o áudio das tracks WebRTC continua chegando. `getContributingSources()`
// dá o nível de áudio por voz (CSRC) e não congela em segundo plano.
//
// A ideia: enquanto a aba está visível, cruza-se "qual CSRC está alto" com "qual
// nome o DOM diz que fala" e aprende-se CSRC→nome. Quando o DOM congela, atribui-se
// a fala pelo CSRC usando o que já foi aprendido. O DOM continua sendo a fonte
// primária quando disponível; o áudio é a rede de segurança para o segundo plano.
//
// Tudo aqui é regra pura, sem DOM nem rede: recebe amostras, devolve eventos de
// fala `{ ts_ms, speaker, type }` — o mesmo formato que o resto do sistema já usa.

// Uma voz cujo CSRC nunca coincidiu com um nome do DOM ainda precisa de rótulo.
// "Interlocutor 1/2/3" é honesto (não inventa um nome real) e estável dentro da
// sessão, e o usuário pode renomear depois. Só se emite isso quando o áudio é a
// única fonte — nunca sobrescreve um nome real vindo do DOM.
const UNKNOWN_PREFIX = "Interlocutor ";

// Nível de áudio (0..1) a partir do qual se considera uma voz "falando". O
// `audioLevel` do getContributingSources é derivado do dBov do RTP; ~0.01 é o
// mesmo patamar que outros gravadores usam para separar fala de silêncio de fundo.
const DEFAULT_SPEAK_THRESHOLD = 0.01;

// Aprende qual voz (CSRC) pertence a qual nome, por coincidência temporal: quando
// exatamente um CSRC está ativo e exatamente um nome está falando no DOM, é quase
// certo que são a mesma pessoa. Vota com o tempo, então um cruzamento ambíguo
// ocasional não fixa o nome errado.
export function createSpeakerMap() {
  const scores = new Map(); // csrc -> Map(nome -> votos)

  return {
    observe(activeCsrcs, activeNames) {
      if (activeCsrcs.length !== 1 || activeNames.length !== 1) return;
      const csrc = activeCsrcs[0];
      const name = activeNames[0];
      const votes = scores.get(csrc) || new Map();
      votes.set(name, (votes.get(name) || 0) + 1);
      scores.set(csrc, votes);
    },

    nameFor(csrc) {
      const votes = scores.get(csrc);
      if (!votes) return null;
      let best = null;
      let bestScore = 0;
      for (const [name, s] of votes) {
        if (s > bestScore) {
          best = name;
          bestScore = s;
        }
      }
      return best;
    },

    snapshot() {
      return [...scores.entries()].map(([csrc, votes]) => ({ csrc, names: [...votes.entries()] }));
    },
  };
}

/**
 * Consolida as duas fontes num único fluxo de eventos de fala.
 *
 * Uso: chame `setDomSpeakers` sempre que o conjunto de vozes ativas no DOM mudar,
 * e `setAudioLevels` a cada amostra do probe WebRTC. Ambos recebem `(dados, ts, emit)`,
 * e `emit({ ts_ms, speaker, type })` é chamado para cada início/fim de fala.
 */
export function createDiarizer({ speakThreshold = DEFAULT_SPEAK_THRESHOLD, stopSamples = 3 } = {}) {
  const map = createSpeakerMap();
  let domNames = []; // nomes que o DOM diz falando agora
  const audioActive = new Set(); // CSRCs considerados "falando" agora (com histerese)
  const belowCount = new Map(); // CSRC -> amostras consecutivas abaixo do limiar
  const speaking = new Set(); // nomes atualmente emitidos como "falando"
  const labelForCsrc = new Map(); // CSRC desconhecido -> "Interlocutor N" (estável na sessão)

  function unknownLabel(csrc) {
    if (!labelForCsrc.has(csrc)) labelForCsrc.set(csrc, `${UNKNOWN_PREFIX}${labelForCsrc.size + 1}`);
    return labelForCsrc.get(csrc);
  }

  function currentSpeakers() {
    // O DOM é a verdade quando fala: nomes reais entram sempre.
    const names = new Set(domNames);
    for (const csrc of audioActive) {
      const learned = map.nameFor(csrc);
      // Só usa o áudio para NOMEAR quando o DOM não está cobrindo esse CSRC — assim,
      // com a aba visível, o rótulo vem do DOM; com ela oculta, vem do que foi
      // aprendido (ou de um "Interlocutor N" se a voz nunca apareceu no DOM).
      if (learned) names.add(learned);
      else if (domNames.length === 0) names.add(unknownLabel(csrc));
    }
    return names;
  }

  function reconcile(ts, emit) {
    // Aprende quando há um par 1:1 sem ambiguidade.
    map.observe([...audioActive], domNames);

    const now = currentSpeakers();
    for (const name of now) {
      if (!speaking.has(name)) {
        speaking.add(name);
        emit({ ts_ms: ts, speaker: name, type: "start" });
      }
    }
    for (const name of [...speaking]) {
      if (!now.has(name)) {
        speaking.delete(name);
        emit({ ts_ms: ts, speaker: name, type: "stop" });
      }
    }
  }

  return {
    setDomSpeakers(names, ts, emit) {
      domNames = [...new Set(names)];
      reconcile(ts, emit);
    },
    setAudioLevels(levels, ts, emit) {
      // Histerese: uma voz vira "ativa" na hora que passa do limiar, mas só "para"
      // depois de `stopSamples` amostras seguidas em silêncio. Sem isso, a oscilação
      // natural do nível em torno do limiar geraria dezenas de start/stop por fala.
      const levelByCsrc = new Map(levels.map((l) => [l.csrc, l.level]));
      for (const csrc of new Set([...audioActive, ...levelByCsrc.keys()])) {
        const level = levelByCsrc.get(csrc) || 0;
        if (level >= speakThreshold) {
          audioActive.add(csrc);
          belowCount.set(csrc, 0);
        } else {
          const c = (belowCount.get(csrc) || 0) + 1;
          belowCount.set(csrc, c);
          if (c >= stopSamples) audioActive.delete(csrc);
        }
      }
      reconcile(ts, emit);
    },
    // Encerra as falas abertas (fim da gravação) — espelha o que o observeSpeakers faz.
    flush(ts, emit) {
      for (const name of [...speaking]) {
        speaking.delete(name);
        emit({ ts_ms: ts, speaker: name, type: "stop" });
      }
    },
    learnedMap: () => map.snapshot(),
  };
}
