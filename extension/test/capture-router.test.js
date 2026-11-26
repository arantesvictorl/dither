import test from "node:test";
import assert from "node:assert/strict";
import { createChromeCapture, NOT_INVOKED_RE } from "../src/capture/router.js";
import { createPageCapture } from "../src/capture/page.js";

// O texto que o Chrome devolve quando falta o gesto. O background decide o
// aviso por esta frase, então os testes usam a de verdade.
const NOT_INVOKED = "Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.";
// A regex que o background.js aplica no erro do início automático.
const NUDGE_RE = /has not been invoked|invoked for the current page/i;

// Fakes no padrão da suíte: gravam o que aconteceu, falham quando mandados.
function fakeStorage(data = {}) {
  return {
    data,
    get: async (key) => data[key],
    set: async (key, value) => {
      data[key] = value;
    },
    remove: async (key) => {
      delete data[key];
    },
  };
}

function harness({
  prepareError = null,
  bridge = { ok: true },
  pageStart = { ok: true, micOk: true },
  pageStop = null, // promise que segura o page.stop, pra testar corrida
  storage = fakeStorage(),
  engineAlive = true,
} = {}) {
  const calls = []; // "lado.metodo", na ordem
  const seen = {}; // argumentos da última chamada de cada método
  const note = (name, args) => {
    calls.push(name);
    seen[name] = args;
  };
  const modes = []; // [sessionId, modo] anotados na Sessão
  const prepares = []; // argumentos de cada tab.prepare, na ordem

  const tab = {
    init: (...a) => note("tab.init", a),
    prepare: async (...a) => {
      note("tab.prepare", a);
      prepares.push(a);
      // Função: o erro depende de como o prepare foi chamado (com ou sem foco).
      const error = typeof prepareError === "function" ? prepareError(...a) : prepareError;
      if (error) throw error;
      return { streamId: "stream-1" };
    },
    start: async (...a) => (note("tab.start", a), { ok: true, micOk: true }),
    stop: async (...a) => (note("tab.stop", a), { ok: true }),
    setMicMuted: async (...a) => (note("tab.setMicMuted", a), { ok: true }),
    appendSpeakers: async (...a) => (note("tab.appendSpeakers", a), { ok: true }),
    transcribe: async (...a) => note("tab.transcribe", a),
    saveAudio: async (...a) => (note("tab.saveAudio", a), "audio.webm"),
    warm: async (...a) => note("tab.warm", a),
    micPermission: async (...a) => (note("tab.micPermission", a), "granted"),
    recover: async (...a) => note("tab.recover", a),
  };
  const page = {
    init: (...a) => note("page.init", a),
    start: async (...a) => {
      note("page.start", a);
      if (pageStart instanceof Error) throw pageStart;
      return pageStart;
    },
    stop: async (...a) => {
      note("page.stop", a);
      if (pageStop) await pageStop;
      return { ok: true };
    },
    setMicMuted: async (...a) => (note("page.setMicMuted", a), { ok: true }),
    rearmMic: async (...a) => (note("page.rearmMic", a), { ok: true }),
    appendSpeakers: async (...a) => (note("page.appendSpeakers", a), { ok: true }),
    resume: (...a) => note("page.resume", a),
  };
  const make = () =>
    createChromeCapture({
      tab,
      page,
      storage,
      pingBridge: async (tabId) => {
        note("pingBridge", [tabId]);
        if (bridge instanceof Error) throw bridge;
        return bridge;
      },
      recordMode: async (sessionId, mode) => {
        modes.push([sessionId, mode]);
      },
      engineAlive: async () => engineAlive,
    });
  return { capture: make(), restart: make, calls, seen, modes, prepares, storage };
}

// O warn do "não iniciou pela página" é esperado nos testes de falha.
function quietly(fn) {
  const { warn, log } = console;
  console.warn = () => {};
  console.log = () => {};
  return Promise.resolve()
    .then(fn)
    .finally(() => Object.assign(console, { warn, log }));
}

const notInvoked = () => new Error(NOT_INVOKED);

async function startPage(h, sessionId = "s1", tabId = 7) {
  const prep = await h.capture.prepare(tabId);
  const res = await h.capture.start({ prep, tabId, sessionId, captureMic: true, meetMic: null });
  return { prep, res };
}

test("a regex do roteador é a mesma frase que o background usa pro aviso", () => {
  assert.equal(NOT_INVOKED_RE.source, NUDGE_RE.source);
  assert.equal(NOT_INVOKED_RE.flags, NUDGE_RE.flags);
});

test("com gesto, o prepare devolve o modo tab com o streamId", async () => {
  const h = harness();
  const prep = await h.capture.prepare(7);
  assert.deepEqual(prep, { mode: "tab", streamId: "stream-1" });
  assert.deepEqual(h.calls, ["tab.prepare"]); // a ponte nem é consultada
});

test("sem gesto e com a ponte viva, o prepare escolhe a página", () =>
  quietly(async () => {
    const h = harness({ prepareError: notInvoked() });
    const prep = await h.capture.prepare(7);
    assert.equal(prep.mode, "page");
    assert.deepEqual(h.seen.pingBridge, [7]);
  }));

test("sem gesto e sem ponte, sobe o erro ORIGINAL, que ainda casa com o aviso", async () => {
  for (const bridge of [null, {}, { ok: false }, new Error("Receiving end does not exist")]) {
    const original = notInvoked();
    const h = harness({ prepareError: original, bridge });
    await assert.rejects(
      () => h.capture.prepare(7),
      (err) => {
        assert.equal(err, original);
        assert.match(String(err?.message || err), NUDGE_RE);
        return true;
      }
    );
  }
});

test("outros erros do prepare sobem direto, sem consultar a ponte", async () => {
  const original = new Error("No tab with id: 7");
  const h = harness({ prepareError: original });
  await assert.rejects(() => h.capture.prepare(7), (err) => err === original);
  assert.deepEqual(h.calls, ["tab.prepare"]);
});

test("gravação em modo tab: tudo vai pro lado da aba", async () => {
  const h = harness();
  const prep = await h.capture.prepare(7);
  const args = { prep, tabId: 7, sessionId: "s1", captureMic: true, micDeviceId: "d", meetMic: null };
  assert.deepEqual(await h.capture.start(args), { ok: true, micOk: true });
  assert.deepEqual(h.seen["tab.start"], [args]); // o prep volta inteiro, com o streamId
  await h.capture.setMicMuted(true, 7);
  await h.capture.appendSpeakers("s1", [{ ts_ms: 1 }]);
  await h.capture.rearmMic(7);
  await h.capture.stop(7);
  assert.deepEqual(
    h.calls.filter((c) => c !== "tab.prepare"),
    ["tab.start", "tab.setMicMuted", "tab.appendSpeakers", "tab.stop"]
  );
  assert.deepEqual(h.modes, [["s1", "tab"]]);
});

test("gravação em modo page: tudo vai pro lado da página", () =>
  quietly(async () => {
    const h = harness({ prepareError: notInvoked() });
    const { res } = await startPage(h);
    assert.deepEqual(res, { ok: true, micOk: true });
    await h.capture.setMicMuted(true, 7);
    await h.capture.appendSpeakers("s1", [{ ts_ms: 1 }]);
    await h.capture.rearmMic(7);
    await h.capture.stop(7);
    assert.deepEqual(
      h.calls.filter((c) => c.startsWith("page.") || c.startsWith("tab.s") || c.startsWith("tab.a")),
      ["page.start", "page.setMicMuted", "page.appendSpeakers", "page.rearmMic", "page.stop"]
    );
    assert.deepEqual(h.seen["page.setMicMuted"], [true, 7]);
    assert.deepEqual(h.seen["page.stop"], [7]);
    assert.deepEqual(h.modes, [["s1", "page"]]);
  }));

test("depois do stop, a gravação seguinte não herda o modo da anterior", () =>
  quietly(async () => {
    const h = harness({ prepareError: notInvoked() });
    await startPage(h);
    await h.capture.stop(7);
    assert.deepEqual(h.storage.data, {});
    await h.capture.setMicMuted(false, 7);
    assert.equal(h.calls.at(-1), "tab.setMicMuted");
  }));

test("a página não iniciou: devolve o erro do tabCapture e pede o descarte da Sessão", () =>
  quietly(async () => {
    for (const pageStart of [{ ok: false, error: "o navegador só libera o áudio..." }, null, new Error("boom")]) {
      const h = harness({ prepareError: notInvoked(), pageStart });
      const { res } = await startPage(h);
      assert.equal(res.ok, false);
      assert.equal(res.discard, true);
      assert.match(res.error, NUDGE_RE); // o background mostra o aviso do clique
      assert.deepEqual(h.storage.data, {}); // e nada fica marcado como gravando
      assert.deepEqual(h.modes, []);
      // O probe pode ter começado a gravar antes de a falha aparecer: a página
      // é mandada parar, senão o próximo início ali ouviria "já gravando".
      assert.deepEqual(h.seen["page.stop"], [7]);
    }
  }));

test("a página não iniciou e a limpeza falha: o descarte sai do mesmo jeito", () =>
  quietly(async () => {
    const h = harness({ prepareError: notInvoked(), pageStart: new Error("boom"), pageStop: Promise.reject(new Error("aba sumiu")) });
    const { res } = await startPage(h);
    assert.equal(res.discard, true);
    assert.deepEqual(h.storage.data, {});
  }));

// === Início automático: sem gesto, sem puxar a aba pra frente ===

test("início automático sem gesto: sonda o tabCapture sem foco e grava pela página", () =>
  quietly(async () => {
    const h = harness({ prepareError: notInvoked() });
    const prep = await h.capture.prepare(7, { gesture: false });
    assert.equal(prep.mode, "page");
    // Uma tentativa só, e ela não pede foco: a aba do Meet fica onde está.
    assert.deepEqual(h.prepares, [[7, { focus: false }]]);
  }));

test("início automático com a invocação ainda valendo: grava pela aba, sem foco", async () => {
  const h = harness();
  const prep = await h.capture.prepare(7, { gesture: false });
  assert.deepEqual(prep, { mode: "tab", streamId: "stream-1" });
  assert.deepEqual(h.prepares, [[7, { focus: false }]]);
});

test("início automático sem ponte: cai no prepare de sempre e sobe o erro original", async () => {
  const original = notInvoked();
  const h = harness({ prepareError: original, bridge: null });
  await assert.rejects(() => h.capture.prepare(7, { gesture: false }), (err) => err === original);
  assert.deepEqual(h.prepares, [[7, { focus: false }], [7]]);
  // A ponte é consultada uma vez só, não uma por tentativa.
  assert.equal(h.calls.filter((c) => c === "pingBridge").length, 1);
});

test("início automático: se só o prepare com foco funciona, ele ainda é tentado", async () => {
  const h = harness({ prepareError: (tabId, opts) => (opts?.focus === false ? new Error("Tab is not active") : null) });
  const prep = await h.capture.prepare(7, { gesture: false });
  assert.deepEqual(prep, { mode: "tab", streamId: "stream-1" });
  assert.ok(!h.calls.includes("pingBridge"));
});

test("com gesto, o prepare não muda: uma chamada, sem opções", async () => {
  const h = harness();
  await h.capture.prepare(7);
  assert.deepEqual(h.prepares, [[7]]);
});

// === Stop lento, gravação nova no meio ===

test("um stop que demora não apaga o modo da gravação que começou no meio", () =>
  quietly(async () => {
    let release;
    const pageStop = new Promise((r) => (release = r));
    const h = harness({ prepareError: notInvoked(), pageStop });
    await startPage(h, "s1", 7);
    const stopping = h.capture.stop(7); // preso esperando a página
    await new Promise((r) => setTimeout(r, 0));
    await startPage(h, "s2", 9); // outra aba começa a gravar
    release();
    await stopping;

    assert.deepEqual(h.storage.data.captureMode, { mode: "page", sessionId: "s2" });
    await h.capture.setMicMuted(true, 9);
    assert.equal(h.calls.at(-1), "page.setMicMuted");
    await h.capture.stop(9);
    assert.equal(h.calls.at(-1), "page.stop");
    assert.deepEqual(h.storage.data, {});
  }));

test("o modo sobrevive ao service worker reiniciar: stop e resume chegam na página", () =>
  quietly(async () => {
    const h = harness({ prepareError: notInvoked() });
    await startPage(h, "s1", 7);

    const reborn = h.restart(); // mesma storage, memória zerada
    await reborn.resume({ tabId: 7, sessionId: "s1" });
    assert.deepEqual(h.seen["page.resume"], [{ tabId: 7, sessionId: "s1" }]);
    await reborn.appendSpeakers("s1", []);
    assert.equal(h.calls.at(-1), "page.appendSpeakers");
    await reborn.stop(7);
    assert.equal(h.calls.at(-1), "page.stop");
    assert.ok(!h.calls.includes("tab.stop"));
  }));

test("reinício com gravação em modo tab: o resume não toca na página", async () => {
  const h = harness();
  const prep = await h.capture.prepare(7);
  await h.capture.start({ prep, tabId: 7, sessionId: "s1" });

  const reborn = h.restart();
  await reborn.resume({ tabId: 7, sessionId: "s1" });
  await reborn.stop(7);
  assert.ok(!h.calls.some((c) => c.startsWith("page.")));
  assert.equal(h.calls.at(-1), "tab.stop");
});

test("resume de outra sessão que não a guardada não readota nada", () =>
  quietly(async () => {
    const h = harness({ prepareError: notInvoked() });
    await startPage(h, "s1", 7);
    await h.restart().resume({ tabId: 7, sessionId: "outra" });
    assert.ok(!h.calls.includes("page.resume"));
  }));

test("storage quebrado não derruba a gravação: cai no modo tab", async () => {
  const broken = {
    get: async () => {
      throw new Error("storage indisponível");
    },
    set: async () => {
      throw new Error("storage indisponível");
    },
    remove: async () => {
      throw new Error("storage indisponível");
    },
  };
  const h = harness({ storage: broken });
  const prep = await h.capture.prepare(7);
  assert.deepEqual(await h.capture.start({ prep, tabId: 7, sessionId: "s1" }), { ok: true, micOk: true });
  assert.deepEqual(await h.capture.stop(7), { ok: true });
});

test("transcribe, saveAudio, warm e micPermission não dependem do modo", () =>
  quietly(async () => {
    const h = harness({ prepareError: notInvoked() });
    await startPage(h);
    await h.capture.transcribe("s1");
    assert.equal(await h.capture.saveAudio("s1"), "audio.webm");
    await h.capture.warm();
    assert.equal(await h.capture.micPermission(), "granted");
    assert.deepEqual(h.calls.slice(-4), ["tab.transcribe", "tab.saveAudio", "tab.warm", "tab.micPermission"]);
  }));

test("init liga os dois lados com os mesmos handlers", () => {
  const h = harness();
  const handlers = { onChunkAck() {} };
  h.capture.init(handlers);
  assert.deepEqual(h.seen["page.init"], [handlers]);
  assert.deepEqual(h.seen["tab.init"], [handlers]);
});

test("recover: com o offscreen de pé não mexe em nada (algo pode estar rodando)", async () => {
  const h = harness({ engineAlive: true });
  assert.equal(await h.capture.recover("s-ativa"), false);
  assert.equal(h.calls.includes("tab.recover"), false);
});

test("recover: sem offscreen (navegador recém-aberto) manda recuperar, poupando a gravação ativa", async () => {
  const h = harness({ engineAlive: false });
  assert.equal(await h.capture.recover("s-ativa"), true);
  assert.deepEqual(h.seen["tab.recover"], ["s-ativa"]);
});

test("recover: sem saber do offscreen, o padrão é não recuperar", async () => {
  const capture = createChromeCapture({ tab: { recover: async () => assert.fail("não devia recuperar") }, page: {}, storage: fakeStorage(), pingBridge: async () => ({ ok: true }) });
  assert.equal(await capture.recover(null), false);
});

// === A captura na página, com o motor injetado ===

test("createPageCapture delega transcribe, saveAudio e warm ao motor injetado", async () => {
  const calls = [];
  let holds = 0;
  let released = 0;
  const page = createPageCapture({
    engine: {
      runTranscription: async (id) => void calls.push(["runTranscription", id]),
      saveAudio: async (id) => (calls.push(["saveAudio", id]), "caminho/audio.webm"),
      warmModel: async () => (calls.push(["warmModel"]), "quente"),
    },
    keepAwake: () => {
      holds++;
      return () => released++;
    },
  });

  assert.equal(page.transcribe("s1"), undefined); // roda solto
  assert.equal(await page.saveAudio("s1"), "caminho/audio.webm");
  assert.equal(await page.warm(), "quente");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls, [["runTranscription", "s1"], ["saveAudio", "s1"], ["warmModel"]]);
  // O trabalho do motor segura o background acordado e solta no fim; o warm não.
  assert.equal(holds, 2);
  assert.equal(released, 2);
});

test("createPageCapture funciona sem keepAwake (o Chrome não precisa do pulso)", async () => {
  const page = createPageCapture({
    engine: { runTranscription: async () => {}, saveAudio: async () => "ok", warmModel: async () => {} },
  });
  assert.equal(await page.saveAudio("s1"), "ok");
  assert.equal(await page.micPermission(), "granted");
  assert.deepEqual(await page.prepare(), {});
  assert.equal(page.recover, undefined);
});
