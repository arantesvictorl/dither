// O que sobrou de um contexto que morreu no meio do caminho.
//
// O motor de transcrição e a gravação vivem no background. Quando ele morre
// (navegador fechado logo depois da reunião, processo de extensões derrubado,
// atualização da extensão), o registro fica onde estava:
//
//   transcribing — a transcrição foi interrompida e ninguém volta a ela; a
//                  sessão fica "transcrevendo" pra sempre e o .txt nunca sai.
//   recording    — a gravação perdeu quem a parasse; os chunks estão salvos,
//                  mas a sessão não vira arquivo nem transcrição.
//
// Isto decide o que fazer com cada uma. Só pode rodar onde o motor mora no
// MESMO contexto que acabou de nascer (Firefox: a event page): ali, nascer de
// novo prova que nada está rodando. No Chrome o motor vive no offscreen, que
// sobrevive ao service worker — retomar dali duplicaria a transcrição.

import { STATUS } from "./session.js";

// Uma sessão que derruba o contexto toda vez (memória, por exemplo) não pode
// virar um laço de morre-e-retoma: na terceira, vira falha e espera o usuário.
export const MAX_RESUMES = 2;

// Só retoma sozinho o que é recente. Uma sessão parada há dias não deve, numa
// atualização da extensão, disparar de surpresa uma leva de envios pagos pra
// API: ela vira "falhou" (ou "parada") e o usuário manda transcrever se quiser.
export const RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * @param sessions todas as sessões do banco.
 * @param activeId a sessão que está gravando agora (restaurada), se houver.
 * @returns [{ id, action, resumes, hadTranscript? }], action ∈
 *   "transcribe"       — retoma a transcrição;
 *   "finishRecording"  — encerra a gravação órfã, salva o áudio e transcreve;
 *   "closeRecording"   — encerra a gravação órfã antiga, sem salvar nem transcrever;
 *   "giveUp"           — marca como falha (retomada demais, ou antiga demais).
 */
export function planRecovery(sessions, activeId = null, { now = Date.now(), maxAgeMs = RESUME_MAX_AGE_MS } = {}) {
  const plan = [];
  for (const s of sessions || []) {
    if (!s?.id || s.id === activeId) continue;
    const resumes = s.resumes || 0;
    const recent = now - (s.stoppedAt || s.lastAckAt || s.startedAt || 0) <= maxAgeMs;
    if (s.status === STATUS.TRANSCRIBING) {
      // Recente é a TRANSCRIÇÃO, não a reunião: refazer hoje a transcrição de uma
      // reunião antiga e ser interrompido no meio também se retoma.
      const fresh = now - (s.transcribeStartedAt || s.stoppedAt || s.startedAt || 0) <= maxAgeMs;
      plan.push({ id: s.id, action: resumes >= MAX_RESUMES || !fresh ? "giveUp" : "transcribe", resumes, hadTranscript: Boolean(s.finishedAt) });
    } else if (s.status === STATUS.RECORDING) {
      plan.push({ id: s.id, action: recent ? "finishRecording" : "closeRecording", resumes });
    }
  }
  return plan;
}
