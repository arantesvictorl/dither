// Fotografa as telas da extensão com dados de exemplo, sem precisar instalá-la:
// serve esta pasta por HTTP, põe um `chrome.*` de mentira na página e semeia o
// IndexedDB. Precisa de `npm run build` antes e do Playwright disponível.
//
//   node scripts/screenshots.cjs [filtro] [pasta-de-saída]
//
// `filtro` escolhe as fotos cujo nome contém o texto (ex.: popup). A saída
// padrão é docs/.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const ROOT = path.join(__dirname, "..");
const filter = process.argv[2] || "";
const out = path.resolve(process.argv[3] || path.join(ROOT, "docs")) + path.sep;
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".map": "application/json", ".wasm": "application/wasm", ".mjs": "text/javascript" };
const stub = (recording) => `
  const now = Date.now();
  const store = {};
  window.DITHER_BROWSER = "chrome";
  const status = ${recording} ? { recording: true, sessionId: "live", startedAt: now - 754000, lastAck: now - 2000, activeSpeakers: ["Carla Nogueira"],
    knownSpeakers: [{ name: "Ana Ribeiro", lastSeen: now }, { name: "Carla Nogueira", lastSeen: now }, { name: "Bruno Tavares", lastSeen: now }], modelProgress: { status: "ready" } }
    : { recording: false, modelProgress: { status: "ready" } };
  const tab = { id: 1, url: "https://meet.google.com/qwe-rtyu-iop", active: true };
  window.chrome = {
    runtime: { id: "x", getManifest: () => ({ version: "0.4.0" }),
      sendMessage: async (m) => m.type === "status" ? status : m.type === "findMeetTab" ? (${recording} ? tab : null) : null,
      onMessage: { addListener() {} }, openOptionsPage() {}, getURL: (u) => u },
    storage: { local: { get: async (k) => { const keys = typeof k === "string" ? [k] : Array.isArray(k) ? k : Object.keys(store); const o = {}; for (const x of keys) if (store[x] !== undefined) o[x] = store[x]; return o; }, set: async (p) => Object.assign(store, p), remove: async () => {} },
      session: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
    permissions: { contains: async () => true, request: async () => true },
    commands: { getAll: async () => [{ name: "toggle-recording", shortcut: "Alt+Shift+R" }] }, tabs: { query: async () => [], create() {} },
    downloads: { download: async () => 1, onChanged: { addListener() {} } },
  };`;
const seed = async () => {
  const H = 3600000, now = Date.now();
  const segs = [
    [0, 9, "Bom dia, pessoal. Vamos começar pelo que ficou pendente da semana passada: a migração do banco e o novo fluxo de cadastro.", "Ana Ribeiro"],
    [11, 24, "A migração terminou na quinta. Rodamos as duas bases em paralelo por dois dias e não apareceu nenhuma diferença nos relatórios.", "Bruno Tavares"],
    [25, 33, "Ótimo. Então podemos desligar a base antiga na sexta, depois do fechamento?", "Ana Ribeiro"],
    [34, 47, "Podemos. Só preciso que alguém confirme com o financeiro que eles não usam mais a exportação antiga.", "Bruno Tavares"],
    [48, 61, "Eu falo com eles hoje à tarde. Sobre o cadastro: o protótipo está pronto e os primeiros testes com clientes começam na terça.", "Carla Nogueira"],
    [63, 72, "Perfeito. Me mandem o roteiro dos testes antes, quero acompanhar pelo menos duas sessões.", "Ana Ribeiro"],
    [74, 88, "Posso cuidar do roteiro. Mando até amanhã cedo, junto com a lista de quem topou participar.", "Daniel Prado"],
  ].map(([start, end, text, who]) => ({ start, end, text, speakers: [who] }));
  const sessions = [
    { id: "s1", meetName: "Planejamento semanal", meetUrl: "https://meet.google.com/abc-defg-hij", startedAt: now - 3 * H, status: "done", finishedAt: now - 2 * H, audioDurationSec: 2520, segmentCount: 7, engine: "local", engineModel: "onnx-community/whisper-large-v3-turbo", uniqueSpeakerCount: 4 },
    { id: "s2", meetName: "1:1 Ana e Bruno", meetUrl: "https://meet.google.com/xyz-uvwx-rst", startedAt: now - 26 * H, status: "done", finishedAt: now - 25 * H, audioDurationSec: 1680, segmentCount: 7, engine: "local", engineModel: "onnx-community/whisper-large-v3-turbo" },
    { id: "s3", meetName: "Entrevista com cliente", meetUrl: "https://meet.google.com/jkl-mnop-qrs", startedAt: now - 50 * H, status: "transcribing", audioDurationSec: 3300 },
  ];
  await new Promise((resolve, reject) => {
    const req = indexedDB.open("dither", 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore("sessions", { keyPath: "id" });
      db.createObjectStore("chunks", { keyPath: ["sessionId", "index"] }).createIndex("by_session", "sessionId");
      db.createObjectStore("speakers", { keyPath: "id", autoIncrement: true }).createIndex("by_session", "sessionId");
      db.createObjectStore("transcripts", { keyPath: "sessionId" });
    };
    req.onsuccess = () => {
      const t = req.result.transaction(["sessions", "transcripts"], "readwrite");
      for (const s of sessions) t.objectStore("sessions").put(s);
      for (const id of ["s1", "s2"]) t.objectStore("transcripts").put({ sessionId: id, transcript: { text: "", segments: segs } });
      t.oncomplete = () => { req.result.close(); resolve(); };
      t.onerror = () => reject(t.error);
    };
    req.onerror = () => reject(req.error);
  });
};
// === O painel na página da reunião ===
// O content script só acorda num site de reunião, então a página de mentira é
// servida no endereço do Meet (interceptado pelo Playwright, nada sai para a
// rede). Ela imita o que se sabe do layout do Meet, para o painel ao lado ser
// empurrado de verdade nas fotos: a raiz #yDmH0d recebe por JS a largura da
// janela em pixels, os quadros são posicionados por JS dentro do palco, a barra
// de controles é absoluta e há elementos position: fixed (o relógio e o
// contador de pessoas). Com `byWindow`, a conta dos quadros usa a largura da
// janela e não a do palco: nenhuma técnica passa na medição.
const CALL_URL = "https://meet.google.com/qwe-rtyu-iop";
const PEOPLE = [["Ana Ribeiro", "#7b61ff"], ["Bruno Tavares", "#0b8043"], ["Carla Nogueira", "#d93025"], ["Daniel Prado", "#f29900"]];
const callPage = (ended, byWindow) => `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Meet - Planejamento semanal</title><style>
  html, body { height: 100%; margin: 0; background: #202124; color: #e8eaed; font: 14px system-ui, sans-serif; }
  body { overflow: hidden; }
  #yDmH0d { position: absolute; top: 0; left: 0; overflow: hidden; }
  c-wiz, .T4LgNb, .kFwPee, .crqnQb { position: absolute; inset: 0; display: block; }
  .area { position: absolute; }
  .tile { position: absolute; box-sizing: border-box; border-radius: 12px; background: #3c4043; display: grid; place-items: center; }
  .tile i { width: 96px; height: 96px; border-radius: 50%; display: grid; place-items: center; font: 500 40px system-ui; font-style: normal; color: #fff; }
  .tile span { position: absolute; left: 14px; bottom: 12px; font-size: 13px; }
  .bar { position: absolute; left: 0; right: 0; bottom: 0; height: 80px; display: flex; align-items: center; justify-content: center; gap: 12px; }
  .bar b { width: 48px; height: 48px; border-radius: 50%; background: #3c4043; }
  .bar .leave { width: 72px; border-radius: 24px; background: #ea4335; }
  .bar .side { position: absolute; right: 24px; display: flex; gap: 12px; }
  .clock { position: fixed; left: 24px; bottom: 30px; font-size: 15px; }
  .count { position: fixed; right: 28px; top: 28px; padding: 6px 12px; border-radius: 999px; background: rgba(32, 33, 36, 0.8); font-size: 13px; }
  .end { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: 20px; }
  .end h1 { font: 400 34px system-ui; margin: 0; }
  .end u { text-decoration: none; padding: 10px 24px; border-radius: 999px; background: #8ab4f8; color: #202124; font-weight: 500; }
  .cc { position: absolute; left: 0; bottom: 96px; }
  #chat { position: absolute; top: 16px; right: 16px; bottom: 96px; width: 360px; border-radius: 16px; background: #fff; color: #202124; box-sizing: border-box; padding: 20px; font-size: 18px; }
  #chat[hidden] { display: none; }
</style></head><body><div id="yDmH0d"><c-wiz><div class="T4LgNb"><div class="kFwPee"><div class="crqnQb" jsname="RFn3Rd">${ended ? `<div class="end"><h1>Você saiu da reunião</h1><u>Voltar à tela inicial</u></div>` : `
  <div class="area" id="area">${PEOPLE.map(([name, color], i) => `<div class="tile" data-participant-id="p${i}"><i style="background:${color}">${name[0]}</i><span>${name}</span></div>`).join("")}</div>
  <div class="cc"><div role="region" tabindex="0" id="captions"></div></div>
  <div id="chat" hidden>Mensagens na chamada</div>
  <div class="bar"><b></b><b></b><b></b><b></b><b class="leave" aria-label="Sair da chamada"></b><div class="side"><b></b><b></b></div></div>
  <div class="clock">10:42 | Planejamento semanal</div><div class="count">4</div>`}
  </div></div></div></c-wiz></div>
  <script>
    const root = document.getElementById("yDmH0d"), stage = document.querySelector(".crqnQb"), area = document.getElementById("area");
    function layout() {
      root.style.cssText = "bottom: auto; right: auto; width: " + innerWidth + "px; height: " + innerHeight + "px;";
      if (!area) return;
      // Com o chat do site aberto, o palco cede o lugar dele (como no Meet).
      area.style.inset = window.__chat ? "16px 392px 96px 16px" : "16px 16px 96px";
      const chat = document.getElementById("chat");
      if (chat) chat.hidden = !window.__chat;
      const gap = 12, w = ${byWindow ? "innerWidth - 32" : "area.clientWidth"}, h = area.clientHeight;
      const tw = (w - gap) / 2, th = (h - gap) / 2;
      [...area.children].forEach((tile, i) => {
        tile.style.cssText = "left: " + (i % 2) * (tw + gap) + "px; top: " + Math.floor(i / 2) * (th + gap) + "px; width: " + tw + "px; height: " + th + "px;";
      });
    }
    addEventListener("resize", layout);
    window.__openChat = () => { window.__chat = true; layout(); };
    ${byWindow ? "" : "if (area) new ResizeObserver(layout).observe(area);"}
    layout();
  </script>
  <script src="/dist/content.js"></script></body></html>`;
// O chrome.* que o content script enxerga: o port do sinal de vida responde
// com o estado da foto, e as mensagens ao background não fazem nada.
const callStub = (state) => `
  const now = Date.now();
  let beats = 0;
  const states = ({ pronto: { recording: false, session: null },
    gravando: { recording: true, startedAt: now - 754000, session: { id: "live", status: "recording" } },
    pronta: { recording: false, session: { id: "s1", status: "done" } } });
  // O painel só mostra a Sessão que a página viu ser gravada: a foto "pronta"
  // passa primeiro por um sinal de vida gravando.
  const reply = () => ${JSON.stringify(state)} === "pronta" && beats++ === 0 ? { recording: true, startedAt: now, session: { id: "s1", status: "recording" } } : states[${JSON.stringify(state)}];
  window.chrome = {
    runtime: { id: "x", getURL: (u) => "/" + u, sendMessage: async () => ({ ok: true }), onMessage: { addListener() {} },
      connect: () => { const ls = []; return { onMessage: { addListener: (f) => ls.push(f) }, onDisconnect: { addListener() {} },
        postMessage: () => { const r = reply(); setTimeout(() => ls.forEach((f) => f({ panel: true, panelMode: "side", anyRecording: r.recording, autoStartPending: false, startedAt: null, ...r })), 0); } }; } },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };`;
// Legendas de mentira no layout que lib/meet.js lê: três pessoas falam, e só a
// última segue com o texto crescendo, que é o que a marca como falando agora.
const speak = () => {
  const region = document.getElementById("captions");
  const line = (name) => {
    const block = document.createElement("div"), who = document.createElement("div"), text = document.createElement("div");
    block.className = "nMcdL"; who.className = "NWpY1d"; text.className = "ygicle";
    who.textContent = name; text.textContent = "Bom dia";
    block.append(who, text); region.append(block);
    return text;
  };
  line("Ana Ribeiro"); line("Bruno Tavares");
  const live = line("Carla Nogueira");
  setInterval(() => (live.textContent += " e"), 400);
};

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const server = http.createServer((req, res) => {
    const file = path.join(ROOT, decodeURIComponent(req.url.split("?")[0]));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  const shots = [
    ["popup-gravando", "popup.html", 380, 760, "light", true, true, null],
    ["popup", "popup.html", 380, 760, "light", true, false, null],
    ["popup-escuro", "popup.html", 380, 760, "dark", true, false, null],
    ["transcricao", "viewer.html?sid=s1", 1180, 760, "light", false, false, null],
    ["transcricao-escuro", "viewer.html?sid=s1", 1180, 760, "dark", false, false, null],
    ["configuracoes", "options.html", 900, 1180, "light", true, false, "top"],
    ["configuracoes-escuro", "options.html", 900, 1180, "dark", true, false, "top"],
    ["microfone", "mic-permission.html", 700, 420, "light", false, false, null],
  ];
  for (const [name, page, w, h, scheme, linked, recording, scroll] of shots.filter((s) => s[0].includes(filter))) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: scheme, deviceScaleFactor: 2 });
    const p = await ctx.newPage();
    p.on("pageerror", (e) => console.log(name, "pageerror:", e.message));
    await p.addInitScript(stub(recording));
    await p.goto(root + "theme.css");
    await p.evaluate(seed);
    await p.goto(root + page);
    await p.waitForTimeout(1200);
    if (scroll && scroll !== "top") await p.evaluate((id) => document.getElementById(id).scrollIntoView({ block: "center" }), scroll);
    await p.screenshot({ path: `${out}${name}.png` });
    console.log(`${out}${name}.png`);
    await ctx.close();
  }
  const panelShots = [
    ["painel-pronto", "pronto", "dark", false],
    ["painel-gravando", "gravando", "dark", false],
    // O chat do site aberto ao mesmo tempo: os dois painéis, lado a lado.
    ["painel-chat", "gravando", "dark", false],
    ["painel-pronta", "pronta", "dark", false],
  ];
  for (const [name, state, scheme, byWindow] of panelShots.filter((s) => s[0].includes(filter))) {
    // Sem animação: o ponto de "Gravando" sai na cor cheia, não no meio do pulso.
    const ctx = await browser.newContext({ viewport: { width: 1180, height: 700 }, colorScheme: scheme, deviceScaleFactor: 2, reducedMotion: "reduce" });
    const p = await ctx.newPage();
    p.on("pageerror", (e) => console.log(name, "pageerror:", e.message));
    await p.route("https://meet.google.com/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.href === CALL_URL) return route.fulfill({ contentType: "text/html", body: callPage(state === "pronta", byWindow) });
      const file = path.join(ROOT, decodeURIComponent(url.pathname));
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.fulfill({ status: 404, body: "" });
      return route.fulfill({ contentType: TYPES[path.extname(file)] || "application/octet-stream", body: fs.readFileSync(file) });
    });
    await p.addInitScript(callStub(state));
    await p.goto(CALL_URL);
    if (state === "gravando") await p.evaluate(speak);
    // O bastante para as duas primeiras falas fecharem (2,5 s sem texto novo).
    await p.waitForTimeout(state === "gravando" ? 4500 : 2500);
    if (name === "painel-chat") {
      await p.evaluate(() => window.__openChat());
      await p.waitForTimeout(1200);
    }
    // Nas fotos do painel ao lado, nenhum quadro pode ficar atrás dele.
    const under = byWindow ? 0 : await p.evaluate(() => {
      const edge = document.getElementById("dither-panel").getBoundingClientRect().left;
      // A barra de baixo e o relógio ficam inteiros: só os quadros têm de sair de trás do painel.
      return [...document.querySelectorAll(".tile")].filter((el) => el.getBoundingClientRect().right > edge + 1).length;
    });
    if (under) console.log(name, `ATENÇÃO: ${under} elemento(s) da call atrás do painel`);
    await p.screenshot({ path: `${out}${name}.png` });
    console.log(`${out}${name}.png`);
    await ctx.close();
  }
  // O cabeçalho do README: o símbolo e o nome sobre o fundo claro em blocos.
  if ("banner".includes(filter)) {
    const ctx = await browser.newContext({ viewport: { width: 880, height: 240 }, deviceScaleFactor: 2 });
    const p = await ctx.newPage();
    p.on("pageerror", (e) => console.log("banner pageerror:", e.message));
    await p.goto(root + "theme.css");
    await p.setContent(`<!doctype html><html><head><link rel="stylesheet" href="${root}theme.css"><style>
      html, body { margin: 0; height: 100%; }
      body { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; background: #eeeee3; }
      img { width: 96px; height: 96px; }
      h1 { margin: 0; font: 700 44px/1 var(--font-display); color: #202124; }
    </style></head><body><img src="${root}icons/symbol.svg" alt=""><h1>Dither</h1>
      <script type="module">
        import { mountDitherBackground } from "${root}src/lib/dither-bg.js";
        mountDitherBackground(document.body, { theme: () => "light" });
      </script></body></html>`);
    await p.evaluate(() => document.fonts.ready);
    await p.waitForTimeout(800);
    await p.screenshot({ path: `${out}banner.png` });
    console.log(`${out}banner.png`);
    await ctx.close();
  }
  await browser.close();
  server.close();
})();
