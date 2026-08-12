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

export async function autoSaveSession(session, transcript, saveFile) {
  if (!session || typeof saveFile !== "function") return;

  let cfg;
  try {
    cfg = (await getSettings()).autoSave;
  } catch (err) {
    console.error("[meet-whisper] auto-save: não deu pra ler as configurações:", err);
    return;
  }
  if (!cfg.enabled) return;

  const saved = [];
  if (cfg.transcript) {
    // `formatTranscript` lê `session.transcript` — que na sessão salva não mora
    // mais (mudou pra store própria na v2 do banco), então vem por parâmetro.
    const text = formatTranscript({ ...session, transcript });
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    if (await write(saveFile, blob, downloadPath(cfg.folder, filenameFor(session, "txt")))) saved.push("txt");
  }

  if (cfg.audio) {
    const blobs = await getChunkBlobs(session.id).catch(() => []);
    if (blobs.length === 0) {
      console.warn("[meet-whisper] auto-save: sem áudio pra salvar");
    } else {
      const blob = new Blob(blobs, { type: blobs[0].type || "audio/webm" });
      if (await write(saveFile, blob, downloadPath(cfg.folder, filenameFor(session, "webm")))) saved.push("webm");
    }
  }

  if (saved.length) console.log(`[meet-whisper] auto-save: ${saved.join(" + ")} → ${cfg.folder || "(Downloads)"}`);
}

async function write(saveFile, blob, path) {
  try {
    await saveFile(blob, path);
    return true;
  } catch (err) {
    console.error(`[meet-whisper] auto-save: falhou ao salvar ${path}:`, err);
    return false;
  }
}
