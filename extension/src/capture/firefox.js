// O backend de captura do FIREFOX: sem tabCapture e sem documento offscreen.
//
// A captura acontece DENTRO da página do Meet e os chunks chegam por port: esse
// transporte mora em capture/page.js, que o Chrome também usa. Aqui fica só o
// que é do Firefox. Este contexto é uma event page (não service worker): tem
// DOM, então o motor de transcrição compartilhado (lib/engine.js) roda direto
// aqui, o papel que o offscreen faz no Chrome. E por rodar aqui ele precisa de
// duas coisas que o Chrome dispensa: o pulso que mantém a event page acordada e
// a recuperação do que um background anterior deixou pela metade.

import { updateSession, listSessions, getSession, appendCaptureEvent } from "../lib/db.js";
import { markStopped, markFailed, markRetranscribeFailed } from "../lib/session.js";
import { planRecovery } from "../lib/recovery.js";
import { getSettings } from "../lib/settings.js";
import { createEngine } from "../lib/engine.js";
import { downloadBlob, savedPathOf } from "../lib/download.js";
import { createPageCapture } from "./page.js";

let handlers = {};

// Os eventos do motor, que no Chrome viajam por mensagem a partir do offscreen,
// viram chamadas diretas nos handlers do background: mesmo vocabulário, sem seam.
const emit = (type, payload = {}) => {
  switch (type) {
    case "modelProgress":
      handlers.onModelProgress?.(payload.progress);
      break;
    case "transcriptionDone":
      handlers.onTranscriptionDone?.(payload.id);
      break;
    case "transcriptionFailed":
      handlers.onTranscriptionFailed?.(payload.error, payload.id);
      break;
  }
};

// Aqui o background TEM DOM (event page), então o download sai daqui mesmo —
// sem a ida e volta que o Chrome precisa fazer a partir do offscreen. Devolve o
// caminho em que o arquivo ficou (ver autosave.js).
const engine = createEngine({
  emit,
  saveFile: async (blob, path, opts) => savedPathOf(await downloadBlob(blob, path, opts), path),
});

// === Acordado enquanto trabalha ===
// O Firefox encerra a event page depois de 30 s sem atividade de extensão
// (`extensions.background.idle.timeout`), e "atividade" é evento recebido ou
// chamada de API que vai ao processo pai. Rede, IndexedDB, decodificar áudio e
// rodar modelo NÃO contam. Um envio de 24 MB mais o tempo do serviço, ou a
// decodificação de uma reunião longa, passam fácil de 30 s — e a página morria
// no meio da transcrição, deixando a Sessão "transcrevendo" para sempre (foi o
// que travou a maioria das sessões sem .txt). Durante a gravação o port dos
// chunks já segura a página; durante o trabalho do motor, é este pulso.
const KEEP_AWAKE_MS = 10_000;
let awakeHolds = 0;
let awakeTimer = null;

function keepAwake() {
  if (awakeHolds++ === 0) {
    const pulse = () => chrome.runtime.getPlatformInfo().catch(() => {});
    pulse();
    awakeTimer = setInterval(pulse, KEEP_AWAKE_MS);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--awakeHolds === 0) {
      clearInterval(awakeTimer);
      awakeTimer = null;
    }
  };
}

const page = createPageCapture({ engine, keepAwake });

export default {
  ...page,

  init(h) {
    handlers = h;
    page.init(h);
  },

  /**
   * O que um background anterior deixou pela metade (ver lib/recovery.js).
   * Aqui o motor mora neste mesmo contexto, então nada está rodando: transcrição
   * interrompida volta a rodar, gravação órfã vira arquivo e transcrição.
   */
  async recover(activeId = null) {
    let sessions = [];
    try {
      sessions = await listSessions();
    } catch (err) {
      console.error("[meet-whisper] recuperação: não deu pra listar as sessões:", err);
      return;
    }
    const plan = planRecovery(sessions, activeId);
    if (plan.length === 0) return;
    console.warn(`[meet-whisper] recuperação: ${plan.length} sessão(ões) interrompida(s)`, plan);
    const { autoTranscribe } = await getSettings().catch(() => ({ autoTranscribe: true }));
    const release = keepAwake();
    try {
      await this.runRecovery(plan, autoTranscribe);
    } finally {
      release();
    }
  },

  async runRecovery(plan, autoTranscribe) {
    for (const item of plan) {
      try {
        await appendCaptureEvent(item.id, { type: "recovered", action: item.action });
        if (item.action === "giveUp") {
          const why = "A transcrição foi interrompida antes de terminar. Tente de novo pelo ícone da extensão.";
          // Era uma transcrição refeita: a anterior continua valendo.
          if (item.hadTranscript) await markRetranscribeFailed(item.id, why);
          else await markFailed(item.id, why);
          continue;
        }
        if (item.action === "closeRecording") {
          await markStopped(item.id, "auto", "A gravação foi interrompida (o navegador ou a extensão reiniciou)");
          continue;
        }
        if (item.action === "finishRecording") {
          const s = await getSession(item.id);
          await updateSession(item.id, { resumes: item.resumes + 1 });
          await markStopped(item.id, "auto", "A gravação foi interrompida (o navegador ou a extensão reiniciou)");
          await engine.saveAudio(item.id).catch((e) => console.error("[meet-whisper] recuperação: áudio não salvou:", e));
          // Uma por vez: decodificar várias reuniões longas juntas estoura a memória.
          if (autoTranscribe && s) await engine.runTranscription(item.id);
          continue;
        }
        await updateSession(item.id, { resumes: item.resumes + 1 });
        await engine.runTranscription(item.id);
      } catch (err) {
        console.error(`[meet-whisper] recuperação da sessão ${item.id} falhou:`, err);
      }
    }
  },
};
