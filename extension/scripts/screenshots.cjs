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
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".woff2": "font/woff2", ".map": "application/json", ".wasm": "application/wasm", ".mjs": "text/javascript" };
const stub = (linked, recording) => `
  const now = Date.now();
  const store = { companion: ${linked} ? { enabled: true, token: "t", port: 47823, pairedAt: 1, lastSeenAt: now,
    state: { version: "0.1.0", save: { enabled: true, folder: "~/Documents/Reuniões", transcript: true, audio: true, format: "md" },
      calendar: { connected: true, account: "voce@exemplo.com", events: [
        { id: "1", title: "Daily do time", start: now + 20*60000, end: now + 50*60000, meetingCode: "abc-defg-hij", meetUrl: "https://meet.google.com/abc-defg-hij" },
        { id: "2", title: "Revisão de roadmap", start: now + 26*3600000, end: now + 27*3600000, meetingCode: "xyz-uvwx-rst", meetUrl: "https://meet.google.com/xyz-uvwx-rst" } ] } } } : undefined };
  window.MW_BROWSER = "chrome";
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
    const req = indexedDB.open("meet-whisper", 2);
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
    ["configuracoes-app", "options.html", 900, 760, "light", true, false, "companion-section"],
    ["microfone", "mic-permission.html", 700, 420, "light", false, false, null],
  ];
  for (const [name, page, w, h, scheme, linked, recording, scroll] of shots.filter((s) => s[0].includes(filter))) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: scheme, deviceScaleFactor: 2 });
    const p = await ctx.newPage();
    p.on("pageerror", (e) => console.log(name, "pageerror:", e.message));
    await p.addInitScript(stub(linked, recording));
    await p.goto(root + "theme.css");
    await p.evaluate(seed);
    await p.goto(root + page);
    await p.waitForTimeout(1200);
    if (scroll && scroll !== "top") await p.evaluate((id) => document.getElementById(id).scrollIntoView({ block: "center" }), scroll);
    await p.screenshot({ path: `${out}${name}.png` });
    console.log(`${out}${name}.png`);
    await ctx.close();
  }
  await browser.close();
  server.close();
})();
