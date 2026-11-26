import { test } from "node:test";
import assert from "node:assert/strict";
import { removeLegacyData, LEGACY_DB, LEGACY_CACHE } from "../src/lib/legacy.js";

function fakeIdb(outcome = "onsuccess") {
  const deleted = [];
  return {
    deleted,
    deleteDatabase(name) {
      deleted.push(name);
      const req = {};
      queueMicrotask(() => req[outcome]?.());
      return req;
    },
  };
}

test("apaga o banco e o cache do nome antigo, e só eles", async () => {
  const idb = fakeIdb();
  const caches = [];
  const removed = await removeLegacyData({ idb, cacheStorage: { delete: async (n) => (caches.push(n), true) } });
  assert.deepEqual(idb.deleted, ["meet-whisper"]);
  assert.deepEqual(caches, ["meet-whisper-diarization"]);
  assert.deepEqual(removed, [LEGACY_DB, LEGACY_CACHE]);
});

test("não trava quando o banco está aberto em outra aba (blocked) nem quando o cache não existe", async () => {
  const removed = await removeLegacyData({ idb: fakeIdb("onblocked"), cacheStorage: { delete: async () => false } });
  assert.deepEqual(removed, [LEGACY_DB]);
});
