import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { firefoxManifest, FIREFOX_ADDON_ID, FIREFOX_MIN_VERSION } from "../src/lib/firefox-manifest.js";
import { createPageCapture } from "../src/capture/page.js";

test("firefoxManifest deriva o manifest do Firefox sem mutar o do Chrome", async () => {
  const chrome = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  const snapshot = structuredClone(chrome);
  const ff = firefoxManifest(chrome);

  assert.deepEqual(chrome, snapshot, "não muta o manifest de entrada");
  assert.equal(ff.manifest_version, 3);
  assert.equal(ff.version, chrome.version);
  assert.ok(!ff.permissions.includes("tabCapture"));
  assert.ok(!ff.permissions.includes("offscreen"));
  for (const p of ["storage", "notifications", "activeTab", "downloads", "alarms"]) {
    assert.ok(ff.permissions.includes(p), `mantém permissão ${p}`);
  }
  assert.deepEqual(ff.background, { page: "background.html" });
  assert.equal(ff.browser_specific_settings.gecko.id, FIREFOX_ADDON_ID);
  assert.equal(ff.browser_specific_settings.gecko.strict_min_version, FIREFOX_MIN_VERSION);
  assert.deepEqual(ff.browser_specific_settings.gecko.data_collection_permissions, { required: ["none"] });
  assert.deepEqual(ff.host_permissions, chrome.host_permissions);
  assert.deepEqual(ff.optional_host_permissions, chrome.optional_host_permissions);
  assert.deepEqual(ff.content_scripts, chrome.content_scripts);
  assert.deepEqual(ff.web_accessible_resources, chrome.web_accessible_resources);
});

test("createPageCapture solta keepAwake mesmo quando saveAudio falha", async () => {
  let holds = 0;
  let released = 0;
  const page = createPageCapture({
    engine: {
      runTranscription: async () => {},
      saveAudio: async () => {
        throw new Error("falhou");
      },
      warmModel: async () => {},
    },
    keepAwake: () => {
      holds++;
      return () => released++;
    },
  });

  await assert.rejects(() => page.saveAudio("s1"), /falhou/);
  assert.equal(holds, 1);
  assert.equal(released, 1);
});

test("diarize-server aceita origens chrome-extension:// e moz-extension://", async () => {
  const py = await readFile(new URL("../../diarize-server/server.py", import.meta.url), "utf8");
  const m = py.match(/EXTENSION_ORIGIN\s*=\s*r"([^"]+)"/);
  assert.ok(m, "EXTENSION_ORIGIN encontrado em diarize-server/server.py");
  const re = new RegExp(m[1]);
  assert.ok(re.test("chrome-extension://abcdefghijklmnopabcdefghijklmnop"));
  assert.ok(re.test("moz-extension://12345678-1234-1234-1234-123456789abc"));
  assert.ok(!re.test("https://example.com"));
  assert.ok(!re.test("http://localhost:3000"));
});
