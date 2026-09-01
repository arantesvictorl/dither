// O salvamento automático: quando a transcrição fica pronta, os arquivos saem
// pra uma subpasta da pasta de Downloads do navegador.
//
// Por que Downloads e não uma pasta qualquer do sistema: `downloads.download` é
// a única API de escrita em disco que os DOIS navegadores têm, e ela só aceita
// caminho relativo à pasta de Downloads. A File System Access API (que abriria
// um seletor de pasta de verdade) não existe no Firefox, e um helper nativo pra
// escrever em qualquer lugar seria um binário instalado à parte, por sistema
// operacional. Subpasta de Downloads é o que funciona nos dois sem nada disso.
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
    console.warn("[meet-whisper] auto-save: sem áudio pra salvar");
    return;
  }
  const blob = new Blob(blobs, { type: blobs[0].type || "audio/webm" });
  await save(saveFile, blob, cfg, filenameFor(session, "webm"));
}

/** A transcrição, quando o motor termina (automático ou pedido à mão). */
export async function autoSaveTranscript(session, transcript, saveFile, deps = {}) {
  const { loadSettings = getSettings } = deps;
  const cfg = await config(saveFile, session, loadSettings);
  if (!cfg?.transcript) return;

  // `formatTranscript` lê `session.transcript` — que na sessão salva não mora
  // mais (mudou pra store própria na v2 do banco), então vem por parâmetro.
  const text = formatTranscript({ ...session, transcript });
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  await save(saveFile, blob, cfg, filenameFor(session, "txt"));
}

async function config(saveFile, session, loadSettings) {
  if (!session || typeof saveFile !== "function") return null;
  try {
    const cfg = (await loadSettings()).autoSave;
    return cfg.enabled ? cfg : null;
  } catch (err) {
    console.error("[meet-whisper] auto-save: não deu pra ler as configurações:", err);
    return null;
  }
}

async function save(saveFile, blob, cfg, filename) {
  const path = downloadPath(cfg.folder, filename);
  try {
    await saveFile(blob, path);
    console.log(`[meet-whisper] auto-save: ${path}`);
  } catch (err) {
    console.error(`[meet-whisper] auto-save: falhou ao salvar ${path}:`, err);
  }
}

