// O salvamento automático: quando a transcrição fica pronta, os arquivos saem
// pra uma subpasta da pasta de Downloads do navegador.
//
// Por que Downloads e não uma pasta qualquer do sistema: `downloads.download` é
// a API de escrita em disco que uma extensão tem sem pedir nada a cada vez, e
// ela só aceita caminho relativo à pasta de Downloads. Um helper nativo pra
// escrever em qualquer lugar seria um binário instalado à parte, por sistema
// operacional.
//
// Quem escreve de fato é `saveFile`, injetado por quem cria o motor: o contexto
// com DOM monta o Blob, e o download acontece onde a API existe (ver engine.js).
// Falha aqui NUNCA derruba a transcrição — ela já está salva no IndexedDB, e o
// arquivo é cópia. Só registra no console.

import { getChunkBlobs } from "./db.js";
import { formatTranscript, filenameFor } from "./transcript.js";
import { getSettings, downloadPath } from "./settings.js";

// Os dois arquivos saem em momentos DIFERENTES, e é de propósito: o áudio
// existe quando a gravação para, o texto só quando a transcrição termina.
// Amarrar os dois ao fim da transcrição fazia o áudio nunca ser salvo com a
// transcrição automática desligada — e ainda segurava o arquivo por minutos
// enquanto o modelo rodava.

// `deps` injetáveis, mesmo padrão do createRecordingState: em produção ninguém
// passa nada; num teste entram fakes de settings e de chunks.

/** O áudio da reunião, assim que a gravação para. */
export async function autoSaveAudio(session, saveFile, deps = {}) {
  const { loadSettings = getSettings, loadChunks = getChunkBlobs } = deps;
  const cfg = await config(saveFile, session, loadSettings);
  if (!cfg?.audio) return;

  const blobs = await loadChunks(session.id).catch(() => []);
  if (blobs.length === 0) {
    console.warn("[dither] auto-save: sem áudio pra salvar");
    return;
  }
  const blob = new Blob(blobs, { type: blobs[0].type || "audio/webm" });
  await save(saveFile, blob, downloadPath(cfg.folder, filenameFor(session, "webm")));
}

/**
 * A transcrição, quando o motor termina (automático ou pedido à mão). Devolve o
 * caminho em que o arquivo ficou (relativo a Downloads), true se foi escrito mas
 * o navegador não disse onde, ou false se não foi.
 *
 * Uma sessão que já tem um .txt salvo (`transcriptFile`, o caminho que o
 * primeiro salvamento devolveu) e é transcrita de novo SOBRESCREVE esse arquivo:
 * é a mesma reunião, e "nome (1).txt" ao lado do antigo só confunde. O nome
 * calculado não serve pra isso: duas sessões começadas no mesmo minuto, com o
 * mesmo título, têm o mesmo nome, e a segunda foi salva como "nome (1).txt".
 * Sem `transcriptFile` (primeiro salvamento, ou sessão salva antes desse campo),
 * nada é sobrescrito.
 */
export async function autoSaveTranscript(session, transcript, saveFile, deps = {}) {
  const { loadSettings = getSettings } = deps;
  const cfg = await config(saveFile, session, loadSettings);
  if (!cfg?.transcript) return false;

  // `formatTranscript` lê `session.transcript` — que na sessão salva não mora
  // mais (mudou pra store própria na v2 do banco), então vem por parâmetro.
  const text = formatTranscript({ ...session, transcript });
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const target = session.transcriptFile || downloadPath(cfg.folder, filenameFor(session, "txt"));
  return save(saveFile, blob, target, { replace: Boolean(session.transcriptFile) });
}

/**
 * O registro do alinhamento (.json), quando pedido nas Configurações. Mesma regra
 * do .txt: transcrever de novo sobrescreve o arquivo salvo antes (`alignmentFile`).
 */
export async function autoSaveAlignment(session, record, saveFile, deps = {}) {
  const { loadSettings = getSettings } = deps;
  const cfg = await config(saveFile, session, loadSettings);
  if (!cfg?.alignment) return false;

  const blob = new Blob([JSON.stringify(record)], { type: "application/json" });
  const target = session.alignmentFile || downloadPath(cfg.folder, filenameFor(session, "alignment.json"));
  return save(saveFile, blob, target, { replace: Boolean(session.alignmentFile) });
}

async function config(saveFile, session, loadSettings) {
  if (!session || typeof saveFile !== "function") return null;
  try {
    const cfg = (await loadSettings()).autoSave;
    return cfg.enabled ? cfg : null;
  } catch (err) {
    console.error("[dither] auto-save: não deu pra ler as configurações:", err);
    return null;
  }
}

// Devolve o caminho em que o arquivo ficou, se quem salvou disse; senão true.
async function save(saveFile, blob, path, opts = {}) {
  try {
    const saved = await saveFile(blob, path, opts);
    console.log(`[dither] auto-save: ${saved || path}${opts.replace ? " (substituindo)" : ""}`);
    return typeof saved === "string" && saved ? saved : true;
  } catch (err) {
    console.error(`[dither] auto-save: falhou ao salvar ${path}:`, err);
    return false;
  }
}

