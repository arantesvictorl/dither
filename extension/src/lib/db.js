const DB_NAME = "meet-whisper";
const DB_VERSION = 2;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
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
      if (!db.objectStoreNames.contains("transcripts")) {
        db.createObjectStore("transcripts", { keyPath: "sessionId" });
      }

      // v1 → v2: o transcript morava DENTRO do registro da sessão, então o
      // getAll() do popup (que roda a cada refresh) carregava todas as
      // transcrições inteiras na memória. Move cada uma pra store própria e
      // deixa na sessão só o segmentCount, que é o que a lista mostra.
      if (e.oldVersion > 0 && e.oldVersion < 2) {
        const sessions = req.transaction.objectStore("sessions");
        const transcripts = req.transaction.objectStore("transcripts");
        sessions.openCursor().onsuccess = (ev) => {
          const cursor = ev.target.result;
          if (!cursor) return;
          const s = cursor.value;
          if (s.transcript) {
            transcripts.put({ sessionId: s.id, transcript: s.transcript });
            s.segmentCount = s.transcript.segments?.length ?? 0;
            delete s.transcript;
            cursor.update(s);
          }
          cursor.continue();
        };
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

// O diário da captura numa sessão: trocas de mic, alarmes de silêncio, retomadas.
// Pouco volume (eventos raros) e limitado, porque mora no registro que o popup
// lê inteiro. Serve pra responder depois "o que aconteceu nessa gravação?".
const MAX_CAPTURE_EVENTS = 200;

export async function appendCaptureEvent(id, event) {
  const db = await openDB();
  const t = tx(db, ["sessions"], "readwrite");
  const store = t.objectStore("sessions");
  const current = await asPromise(store.get(id));
  if (!current) return null;
  const events = [...(current.captureEvents || []), { ts: Date.now(), ...event }].slice(-MAX_CAPTURE_EVENTS);
  await asPromise(store.put({ ...current, captureEvents: events }));
  return events;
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
  const t = tx(db, ["sessions", "chunks", "speakers", "transcripts"], "readwrite");
  await asPromise(t.objectStore("sessions").clear());
  await asPromise(t.objectStore("chunks").clear());
  await asPromise(t.objectStore("speakers").clear());
  await asPromise(t.objectStore("transcripts").clear());
}

export async function getStorageUsage() {
  if (!navigator.storage?.estimate) return null;
  const e = await navigator.storage.estimate();
  return { usage: e.usage || 0, quota: e.quota || 0 };
}

export async function deleteSession(id) {
  const db = await openDB();
  const t = tx(db, ["sessions", "chunks", "speakers", "transcripts"], "readwrite");
  await asPromise(t.objectStore("sessions").delete(id));
  await asPromise(t.objectStore("transcripts").delete(id));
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

// A transcrição mora em store própria (desde a v2) pra que listar sessões seja
// barato. Quem precisa do texto (viewer, download) busca pelo id, uma por vez.
export async function saveTranscript(sessionId, transcript) {
  const db = await openDB();
  await asPromise(
    tx(db, ["transcripts"], "readwrite").objectStore("transcripts").put({ sessionId, transcript })
  );
}

export async function getTranscript(sessionId) {
  const db = await openDB();
  const row = await asPromise(tx(db, ["transcripts"]).objectStore("transcripts").get(sessionId));
  if (row) return row.transcript;
  // Sessão v1 que escapou da migração: o transcript ainda pode estar embutido.
  return (await getSession(sessionId))?.transcript ?? null;
}
