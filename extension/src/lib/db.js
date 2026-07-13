const DB_NAME = "meet-whisper";
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("sessions")) {
        db.createObjectStore("sessions", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("chunks")) {
        const store = db.createObjectStore("chunks", { keyPath: ["sessionId", "index"] });
        store.createIndex("by_session", "sessionId", { unique: false });
      }
      if (!db.objectStoreNames.contains("speakers")) {
        const store = db.createObjectStore("speakers", { keyPath: "id", autoIncrement: true });
        store.createIndex("by_session", "sessionId", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(db, stores, mode = "readonly") {
  return db.transaction(stores, mode);
}

function asPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function createSession(session) {
  const db = await openDB();
  await asPromise(tx(db, ["sessions"], "readwrite").objectStore("sessions").put(session));
  return session;
}

export async function updateSession(id, patch) {
  const db = await openDB();
  const t = tx(db, ["sessions"], "readwrite");
  const store = t.objectStore("sessions");
  const current = await asPromise(store.get(id));
  if (!current) return null;
  const next = { ...current, ...patch };
  await asPromise(store.put(next));
  return next;
}

export async function getSession(id) {
  const db = await openDB();
  return asPromise(tx(db, ["sessions"]).objectStore("sessions").get(id));
}

export async function listSessions() {
  const db = await openDB();
  const all = await asPromise(tx(db, ["sessions"]).objectStore("sessions").getAll());
  return all.sort((a, b) => b.startedAt - a.startedAt);
}

export async function deleteAllSessions() {
  const db = await openDB();
  const t = tx(db, ["sessions", "chunks", "speakers"], "readwrite");
  await asPromise(t.objectStore("sessions").clear());
  await asPromise(t.objectStore("chunks").clear());
  await asPromise(t.objectStore("speakers").clear());
}

export async function getStorageUsage() {
  if (!navigator.storage?.estimate) return null;
  const e = await navigator.storage.estimate();
  return { usage: e.usage || 0, quota: e.quota || 0 };
}

export async function deleteSession(id) {
  const db = await openDB();
  const t = tx(db, ["sessions", "chunks", "speakers"], "readwrite");
  await asPromise(t.objectStore("sessions").delete(id));
  const chunks = t.objectStore("chunks");
  const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
  await asPromise(chunks.delete(range));
  const speakerStore = t.objectStore("speakers");
  const idx = speakerStore.index("by_session");
  const cursorReq = idx.openCursor(IDBKeyRange.only(id));
  await new Promise((resolve, reject) => {
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      } else {
        resolve();
      }
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
}

export async function appendChunk(sessionId, index, blob) {
  const db = await openDB();
  await asPromise(
    tx(db, ["chunks"], "readwrite").objectStore("chunks").put({ sessionId, index, blob, ts: Date.now() })
  );
}

// Quando o primeiro chunk foi gravado. Serve de âncora do relógio do áudio para
// Sessões antigas, gravadas antes de `audioStartedAt` existir. Cursor em vez de
// getAll: só queremos o `ts`, não carregar todos os blobs na memória.
export async function getFirstChunkTs(sessionId) {
  const db = await openDB();
  const store = tx(db, ["chunks"]).objectStore("chunks");
  const range = IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]);
  const req = store.openCursor(range);
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result?.value?.ts ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function getChunkBlobs(sessionId) {
  const db = await openDB();
  const store = tx(db, ["chunks"]).objectStore("chunks");
  const range = IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]);
  const all = await asPromise(store.getAll(range));
  return all.sort((a, b) => a.index - b.index).map((c) => c.blob);
}

export async function appendSpeakers(sessionId, events) {
  if (!events.length) return;
  const db = await openDB();
  const t = tx(db, ["speakers"], "readwrite");
  const store = t.objectStore("speakers");
  for (const ev of events) {
    store.put({ sessionId, ...ev });
  }
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export async function getSpeakers(sessionId) {
  const db = await openDB();
  const idx = tx(db, ["speakers"]).objectStore("speakers").index("by_session");
  return asPromise(idx.getAll(IDBKeyRange.only(sessionId)));
}
