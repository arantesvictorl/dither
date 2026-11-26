// O que sobrou do nome antigo (Meet Whisper). O banco e o cache do modelo de
// diarização mudaram de nome com a troca para Dither; os antigos ficariam
// ocupando espaço para sempre (o banco guardava o áudio das gravações). Roda
// a cada início do background: apagar o que não existe não faz nada.

export const LEGACY_DB = "meet-whisper";
export const LEGACY_CACHE = "meet-whisper-diarization";

/** `idb`: o indexedDB; `cacheStorage`: o caches. Devolve o que foi pedido para apagar. */
export async function removeLegacyData({ idb = globalThis.indexedDB, cacheStorage = globalThis.caches } = {}) {
  const removed = [];
  if (idb) {
    await new Promise((resolve) => {
      const req = idb.deleteDatabase(LEGACY_DB);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
    removed.push(LEGACY_DB);
  }
  if (cacheStorage && (await cacheStorage.delete(LEGACY_CACHE).catch(() => false))) removed.push(LEGACY_CACHE);
  return removed;
}
