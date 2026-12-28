import { test } from "node:test";
import assert from "node:assert/strict";
import { originPattern, requestHostPermissions } from "../src/lib/host-permission.js";

test("o padrão sai sem porta, que o Firefox recusa", () => {
  assert.equal(originPattern("http://mac.ts.net:8787/meetings"), "http://mac.ts.net/*");
  assert.equal(originPattern("https://api.openai.com/v1"), "https://api.openai.com/*");
  assert.equal(originPattern("ftp://x/y"), null);
  assert.equal(originPattern("nada"), null);
});

test("request é chamado no mesmo tick do clique, uma vez, sem repetir host", async () => {
  const calls = [];
  const p = requestHostPermissions(["http://a:1/x", "http://a:2/y", "https://b/z"], {
    request: async (arg) => { calls.push(arg); return true; },
  });
  assert.deepEqual(calls, [{ origins: ["http://a/*", "https://b/*"] }]);
  assert.equal(await p, true);
});

test("sem endereço não pergunta; recusa e erro viram false", async () => {
  assert.equal(await requestHostPermissions([], { request: () => assert.fail() }), true);
  assert.equal(await requestHostPermissions(["http://a/"], { request: async () => false }), false);
  assert.equal(await requestHostPermissions(["http://a/"], { request: () => { throw new Error("x"); } }), false);
});
