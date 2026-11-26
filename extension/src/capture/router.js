// O roteador da captura do CHROME: escolhe, a cada gravação, entre dois modos.
//
//   "tab"   tabCapture + offscreen (capture/chrome.js). É o caminho de sempre e
//           continua sendo o usado toda vez que existe um gesto: botão do popup,
//           clique no ícone, atalho.
//   "page"  a captura na página do Meet (capture/page.js), a mesma do Firefox.
//           Só entra quando o Chrome recusa o tabCapture por falta de gesto, que
//           é o caso de gravar sozinho ao entrar na reunião.
//
// Quem decide é o `prepare`: tenta o tabCapture e só cai pra página quando a
// recusa é a de falta de gesto E a ponte responde naquela aba. Em qualquer outra
// situação o erro original segue adiante, e o background mostra o aviso de
// sempre pedindo o clique. A regra é esta: o modo "page" nunca pode deixar o
// usuário pior do que ele estava sem ele.
//
// Fábrica pura, sem `chrome.*`: as peças reais entram por capture/chrome.js e
// os testes entram com fakes.

/** A recusa do tabCapture sem gesto. O background testa a mesma frase pra
 *  decidir o texto do aviso, então as duas pontas precisam concordar. */
export const NOT_INVOKED_RE = /has not been invoked|invoked for the current page/i;

const MODE_KEY = "captureMode";

// Quanto o roteador espera a página confirmar que parou depois de um início
// que falhou. Aba travada não responde nunca, e o início seguinte (o clique do
// usuário) não pode ficar preso atrás dessa limpeza.
const CLEANUP_TIMEOUT_MS = 3000;

/**
 * `tab` e `page`: os dois backends. `storage`: { get(key), set(key, value),
 * remove(key) } que sobrevive ao service worker dormir. `pingBridge(tabId)`:
 * resolve { ok: true } quando a ponte da captura está viva na aba.
 * `recordMode(sessionId, mode)`: anota o modo na Sessão, pra diagnóstico.
 * `engineAlive()`: resolve true quando o offscreen (onde mora o motor) existe.
 */
export function createChromeCapture({ tab, page, storage, pingBridge, recordMode = async () => {}, engineAlive = async () => true }) {
  // O modo da gravação em andamento: { mode, sessionId } ou null. Espelhado no
  // storage porque o service worker pode morrer no meio da gravação, e sem saber
  // o modo o stop iria pro offscreen com a gravação rodando na página.
  let active = null;
  let restorePromise = null;

  function restore() {
    if (!restorePromise) {
      restorePromise = Promise.resolve()
        .then(() => storage.get(MODE_KEY))
        .then((saved) => {
          // Um start que aconteceu enquanto o storage era lido vale mais.
          if (!active && saved?.mode) active = saved;
        })
        .catch(() => {});
    }
    return restorePromise;
  }

  async function currentMode() {
    await restore();
    return active?.mode === "page" ? "page" : "tab";
  }

  function remember(mode, sessionId) {
    active = { mode, sessionId };
    return Promise.resolve()
      .then(() => storage.set(MODE_KEY, active))
      .catch(() => {});
  }

  function forget() {
    active = null;
    return Promise.resolve()
      .then(() => storage.remove(MODE_KEY))
      .catch(() => {});
  }

  return {
    /** Os eventos do modo "tab" chegam por mensagem do offscreen e o serve() do
     *  background já os trata. Os do modo "page" precisam do port, e o listener
     *  tem que ser registrado já: é ele que acorda o service worker. */
    init(handlers) {
      tab.init?.(handlers);
      page.init(handlers);
    },

    /**
     * `gesture: false` é o início automático avisando que ninguém clicou em
     * nada. Aí a primeira tentativa do tabCapture vai sem trazer a aba pra
     * frente: quem entrou na reunião e foi pra outra aba ou outro programa não
     * pode ter a janela do Meet puxada de volta por uma gravação que vai sair
     * pela página, que nunca precisou de foco. Se nem a página serve, cai no
     * prepare de sempre (com foco), e o resultado é o de antes.
     */
    async prepare(tabId, { gesture = true } = {}) {
      // null = a ponte ainda não foi consultada nesta chamada.
      let alive = null;
      const bridgeAlive = async () => {
        if (alive === null) {
          try {
            alive = (await pingBridge(tabId))?.ok === true;
          } catch {
            alive = false;
          }
        }
        return alive;
      };
      const pagePrep = (message) => {
        console.log("[meet-whisper] capture: tabCapture sem gesto, gravando pela página");
        return { mode: "page", gestureError: message };
      };

      if (!gesture) {
        try {
          const prep = await tab.prepare(tabId, { focus: false });
          return { ...prep, mode: "tab" };
        } catch (err) {
          const message = String(err?.message || err);
          if (NOT_INVOKED_RE.test(message) && (await bridgeAlive())) return pagePrep(message);
        }
      }

      try {
        const prep = await tab.prepare(tabId);
        return { ...prep, mode: "tab" };
      } catch (err) {
        const message = String(err?.message || err);
        if (!NOT_INVOKED_RE.test(message)) throw err;
        // Sem gesto. A página só serve se a ponte está viva nesta aba: numa aba
        // aberta antes de a extensão ser instalada ou recarregada ela não
        // existe, e aí o erro original segue pro aviso que pede o clique.
        if (!(await bridgeAlive())) throw err;
        return pagePrep(message);
      }
    },

    async start(args) {
      const mode = args.prep?.mode === "page" ? "page" : "tab";
      if (mode === "tab") {
        // Nada é esperado antes do tab.start: o caminho da aba segue como era.
        remember("tab", args.sessionId);
        Promise.resolve()
          .then(() => recordMode(args.sessionId, "tab"))
          .catch(() => {});
        return tab.start(args);
      }

      await remember("page", args.sessionId);
      let res;
      try {
        res = await page.start(args);
      } catch (err) {
        res = { ok: false, error: String(err?.message || err) };
      }
      if (!res?.ok) {
        // A página não conseguiu gravar (áudio suspenso sem clique na página,
        // probe mudo, aba que não respondeu). O que o usuário tem a fazer é o
        // mesmo de antes, clicar no ícone, então o erro que sobe é o do
        // tabCapture, que vira aquele aviso. `discard` pede ao background que
        // apague o registro em vez de deixar uma Sessão "falhou" a cada reunião.
        console.warn(`[meet-whisper] capture: a captura pela página não iniciou: ${res?.error || "sem resposta"}`);
        // O início pode ter falhado DEPOIS de o probe começar a gravar (a
        // resposta se perdeu, a escrita no banco falhou). Sem mandar parar, ele
        // seguiria gravando pra uma Sessão que vai ser apagada, e todo início
        // seguinte nesta aba ouviria "já gravando". Com prazo: aba travada não
        // responde, e esta limpeza não pode segurar o início seguinte.
        let timer;
        await Promise.race([
          Promise.resolve()
            .then(() => page.stop(args.tabId))
            .catch(() => {}),
          new Promise((resolve) => {
            timer = setTimeout(resolve, CLEANUP_TIMEOUT_MS);
          }),
        ]);
        clearTimeout(timer);
        await forget();
        return {
          ok: false,
          discard: true,
          error: args.prep?.gestureError || res?.error || "falha ao iniciar captura",
        };
      }
      await Promise.resolve()
        .then(() => recordMode(args.sessionId, "page"))
        .catch(() => {});
      return res;
    },

    async stop(tabId) {
      const mode = await currentMode();
      // O stop da página pode demorar (ela esvazia a fila de chunks antes de
      // responder), e nesse meio tempo outra aba pode começar a gravar. Só
      // esquece o modo se ele ainda é o da gravação que este stop encerrou:
      // apagar o da gravação nova mandaria o stop dela pro lado errado.
      const mine = active;
      try {
        return await (mode === "page" ? page.stop(tabId) : tab.stop(tabId));
      } finally {
        if (active === mine) await forget();
      }
    },

    async setMicMuted(muted, tabId) {
      return (await currentMode()) === "page" ? page.setMicMuted(muted, tabId) : tab.setMicMuted(muted, tabId);
    },

    /** Só existe na página: na captura da aba quem abre o mic é o offscreen, e
     *  não há track do Meet pra plugar de novo. */
    async rearmMic(tabId) {
      if ((await currentMode()) === "page") return page.rearmMic(tabId);
    },

    /** Na página o service worker escreve direto no IndexedDB; na aba segue
     *  indo pelo offscreen, como sempre foi. */
    async appendSpeakers(sessionId, events) {
      return (await currentMode()) === "page"
        ? page.appendSpeakers(sessionId, events)
        : tab.appendSpeakers(sessionId, events);
    },

    /** O service worker renasceu com uma gravação de pé. Na aba não há o que
     *  fazer (o offscreen seguiu gravando sozinho); na página é preciso readotar
     *  a sessão, senão os chunks que chegam ficam sem dono. */
    async resume({ tabId, sessionId }) {
      await restore();
      if (active?.mode !== "page" || active.sessionId !== sessionId) return;
      return page.resume({ tabId, sessionId });
    },

    // O motor mora no offscreen nos dois modos, e ele lê os chunks do IndexedDB
    // sem saber quem os gravou. Estas quatro não dependem do modo.
    transcribe: (sessionId) => tab.transcribe(sessionId),
    saveAudio: (sessionId) => tab.saveAudio(sessionId),
    warm: () => tab.warm(),
    micPermission: () => tab.micPermission(),

    /**
     * O que ficou pela metade (ver lib/recover-sessions.js). No Chrome o motor
     * mora no offscreen, que sobrevive ao service worker: com ele de pé, algo
     * pode estar gravando ou transcrevendo, e retomar duplicaria o trabalho.
     * Nada fecha o offscreen depois de criado, então ausente quer dizer
     * navegador recém-aberto ou extensão recarregada, e aí nada está rodando.
     * Devolve se recuperou.
     */
    async recover(activeId = null) {
      if (await engineAlive()) return false;
      await tab.recover(activeId);
      return true;
    },
  };
}
