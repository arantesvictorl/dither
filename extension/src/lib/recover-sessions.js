// Executa a recuperação planejada em lib/recovery.js: transcrição interrompida
// volta a rodar, gravação órfã vira arquivo e transcrição. Roda onde o motor
// mora (a event page no Firefox, o offscreen no Chrome), porque as
// transcrições vão uma por vez: decodificar várias reuniões longas juntas
// estoura a memória.
//
// `autoTranscribe` vem de quem chama: o offscreen do Chrome não tem
// chrome.storage para ler as configurações.

import { updateSession, listSessions, getSession, appendCaptureEvent } from "./db.js";
import { markStopped, markFailed, markRetranscribeFailed } from "./session.js";
import { planRecovery } from "./recovery.js";

const INTERRUPTED = "A gravação foi interrompida (o navegador ou a extensão reiniciou)";

/** `engine`: { saveAudio(id), runTranscription(id) }. Devolve o plano executado. */
export async function recoverSessions({ engine, activeId = null, autoTranscribe = true }) {
  let sessions = [];
  try {
    sessions = await listSessions();
  } catch (err) {
    console.error("[meet-whisper] recuperação: não deu pra listar as sessões:", err);
    return [];
  }
  const plan = planRecovery(sessions, activeId);
  if (plan.length === 0) return plan;
  console.warn(`[meet-whisper] recuperação: ${plan.length} sessão(ões) interrompida(s)`, plan);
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
        await markStopped(item.id, "auto", INTERRUPTED);
        continue;
      }
      if (item.action === "finishRecording") {
        const s = await getSession(item.id);
        await updateSession(item.id, { resumes: item.resumes + 1 });
        await markStopped(item.id, "auto", INTERRUPTED);
        await engine.saveAudio(item.id).catch((e) => console.error("[meet-whisper] recuperação: áudio não salvou:", e));
        if (autoTranscribe && s) await engine.runTranscription(item.id);
        continue;
      }
      await updateSession(item.id, { resumes: item.resumes + 1 });
      await engine.runTranscription(item.id);
    } catch (err) {
      console.error(`[meet-whisper] recuperação da sessão ${item.id} falhou:`, err);
    }
  }
  return plan;
}
