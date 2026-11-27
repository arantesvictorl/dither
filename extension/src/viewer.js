import { getSession, getTranscript, getChunkBlobs } from "./lib/db.js";
import { displayUrl } from "./lib/platform.js";
import { formatTranscript, filenameFor, fmtClock, segmentSpeakers, speakerLabel, resolveSpeakers, TURN_GAP_SEC } from "./lib/transcript.js";
import { downloadBlob } from "./lib/download.js";
import { getSettings, downloadPath } from "./lib/settings.js";
import { initThemeToggle } from "./lib/theme.js";
import { mountDitherBackground } from "./lib/dither-bg.js";

const $ = (id) => document.getElementById(id);
const sid = new URLSearchParams(location.search).get("sid");

// Paleta de cores por participante (atribuída por ordem de aparição).
const PALETTE = ["#4f7bff", "#ff5a6e", "#22b96a", "#a56bff", "#ff9a2e", "#18b5c9", "#f255b3", "#b7c21f"];

const state = { query: "", speakerFilter: null, activeIdx: -1 };
let SEGS = [];
let TOTAL = 0;
let colorOf = {};
let player = null;

async function main() {
  initThemeToggle($("theme-btn"));
  mountDitherBackground(document.body);
  const session = sid ? await getSession(sid) : null;
  if (!session) {
    $("app").classList.add("blank");
    $("segments").innerHTML = `<div class="empty">Gravação não encontrada.</div>`;
    return;
  }
  // O texto mora na store de transcripts desde a v2; tudo abaixo (segments,
  // formatTranscript) continua lendo de session.transcript, então hidrata aqui.
  if (!session.transcript) session.transcript = await getTranscript(sid);

  const title = session.meetName || "Transcrição";
  $("title").textContent = title;
  document.title = title;

  // Herda a voz nos trechos que o alinhamento deixou órfãos, para que uma fala
  // contínua não apareça atribuída só no primeiro pedaço. Substituir `speakers`
  // aqui faz a herança valer para tudo abaixo — cor, distribuição, rótulo.
  const rawSegs = session.transcript?.segments || [];
  const eff = resolveSpeakers(rawSegs);
  SEGS = rawSegs.map((s, i) => ({ ...s, speakers: eff[i] }));
  TOTAL = durationOf(session, SEGS);
  colorOf = buildColorMap(SEGS);

  renderMeta(session);
  renderLegend();
  renderDistribution();
  renderSummary();

  if (SEGS.length === 0) {
    $("app").classList.add("no-text");
    $("segments").innerHTML = `<div class="empty">Ainda sem transcrição.</div>`;
  } else {
    renderSegments();
  }

  wireToolbarActions(session);
  await wireAudio(session);

  // Debounce: cada render reconstrói todos os turnos, e numa reunião longa isso
  // custa caro demais pra rodar a cada tecla.
  let searchTimer = null;
  $("search").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = e.target.value;
      renderSegments();
    }, 150);
  });
}

// ---------- dados ----------

function durationOf(session, segs) {
  if (session.audioDurationSec) return session.audioDurationSec;
  const last = segs[segs.length - 1];
  return last ? last.end || last.start || 0 : 0;
}

function segDuration(i) {
  const s = SEGS[i];
  const end = s.end != null ? s.end : SEGS[i + 1]?.start ?? TOTAL;
  return Math.max(0, end - (s.start || 0));
}

// A cor de um trecho é a da voz que mais fala nele.
function segmentColor(seg) {
  const [main] = segmentSpeakers(seg);
  return colorOf[main] || "var(--text-2)";
}

function buildColorMap(segs) {
  const map = {};
  let n = 0;
  for (const s of segs) {
    for (const name of segmentSpeakers(s)) {
      if (!(name in map)) map[name] = PALETTE[n++ % PALETTE.length];
    }
  }
  return map;
}

function speakerShares() {
  // Cada trecho conta por inteiro para cada pessoa que fala nele — em falas
  // sobrepostas, ambas contam. O denominador é a soma desses tempos, então o
  // donut fecha em 100% (part-to-whole da fala atribuída a pessoas reais,
  // nunca combinações como uma "voz" separada).
  const acc = {};
  SEGS.forEach((s, i) => {
    const d = segDuration(i);
    for (const name of segmentSpeakers(s)) acc[name] = (acc[name] || 0) + d;
  });
  const denom = Object.values(acc).reduce((a, b) => a + b, 0) || 1;
  return Object.keys(acc)
    .map((name) => ({ name, color: colorOf[name], frac: acc[name] / denom, pct: Math.round((acc[name] / denom) * 100) }))
    .sort((a, b) => b.frac - a.frac);
}

// ---------- render ----------

const MONTHS = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

function renderMeta(session) {
  const d = new Date(session.startedAt);
  const parts = [
    `${String(d.getDate()).padStart(2, "0")} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`,
    d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }),
  ];
  // Duração e pessoas ficam só no painel lateral; sem áudio nem vozes detectadas
  // (painel vazio), a contagem de pessoas que a sessão guardou aparece aqui.
  const detected = Object.keys(colorOf).length;
  const paxCount = detected ? 0 : session.uniqueSpeakerCount ?? 0;
  if (paxCount) parts.push(`${paxCount} ${paxCount === 1 ? "pessoa" : "pessoas"}`);

  let html = parts.map((p) => `<span>${escapeHtml(p)}</span>`).join("");
  if (session.meetUrl) {
    // Um link do Teams passa de 300 letras; na linha de dados cabe o endereço curto.
    const full = session.meetUrl.replace(/^https:\/\//, "");
    const short = full.length > 100 ? displayUrl(session.meetUrl) : full;
    html += `<a href="${escapeHtml(session.meetUrl)}" target="_blank" rel="noreferrer">${escapeHtml(short)}</a>`;
  }
  $("meta").innerHTML = html;
}

function renderLegend() {
  const el = $("legend");
  const shares = speakerShares();
  el.innerHTML = "";
  for (const sp of shares) {
    // A porcentagem de cada pessoa fica só no painel lateral; aqui o chip é filtro.
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    applyChipState(chip, sp);
    chip.innerHTML = `<span class="swatch" style="background:${sp.color}"></span>${escapeHtml(sp.name)}`;
    chip.addEventListener("click", () => toggleFilter(sp.name));
    el.appendChild(chip);
  }
}

function applyChipState(chip, sp) {
  const on = state.speakerFilter === sp.name;
  chip.classList.toggle("on", on);
  chip.setAttribute("aria-pressed", String(on));
}

function toggleFilter(name) {
  state.speakerFilter = state.speakerFilter === name ? null : name;
  renderLegend();
  renderSegments();
}

function renderDistribution() {
  const el = $("dist");
  const shares = speakerShares();
  const section = el.closest(".rail-sec"); // o bloco "Quem mais falou" inteiro
  if (shares.length === 0) {
    el.innerHTML = "";
    if (section) section.hidden = true;
    return;
  }
  if (section) section.hidden = false;

  // Donut: cada fatia é um arco de <circle> com stroke-dasharray; o gap de 2px
  // entre fatias revela a surface (codificação secundária, além da cor).
  const size = 168;
  const stroke = 28;
  const r = (size - stroke) / 2;
  const c = size / 2;
  const C = 2 * Math.PI * r;
  const gap = shares.length > 1 ? 2 : 0;

  const restLabel = shares.length === 1 ? "Pessoa" : "Pessoas";
  let cum = 0;
  const slices = shares
    .map((sp) => {
      const len = sp.frac * C;
      const dash = Math.max(0.001, len - gap);
      const seg = `<circle class="slice" cx="${c}" cy="${c}" r="${r}" fill="none" stroke="${sp.color}" stroke-width="${stroke}" stroke-dasharray="${dash} ${C - dash}" stroke-dashoffset="${-cum}" transform="rotate(-90 ${c} ${c})"><title>${escapeHtml(sp.name)}: ${sp.pct}%</title></circle>`;
      cum += len;
      return seg;
    })
    .join("");

  el.innerHTML = `
    <div class="donut-wrap">
      <svg class="donut" viewBox="0 0 ${size} ${size}" role="img" aria-label="Quem mais falou">
        ${slices}
        <text class="donut-center-top" x="${c}" y="${c - 7}" text-anchor="middle">${restLabel}</text>
        <text class="donut-center-main" x="${c}" y="${c + 16}" text-anchor="middle">${shares.length}</text>
      </svg>
    </div>
    <div class="donut-legend">
      ${shares
        .map(
          (sp) =>
            `<div class="dist-legend-row"><span class="swatch" style="background:${sp.color}"></span><span class="nm">${escapeHtml(sp.name)}</span><span class="pc">${sp.pct}%</span></div>`
        )
        .join("")}
    </div>`;

  // Hover: destaca a fatia e mostra nome + % no centro do donut.
  const donut = el.querySelector(".donut");
  const topEl = el.querySelector(".donut-center-top");
  const mainEl = el.querySelector(".donut-center-main");
  const sliceEls = [...el.querySelectorAll(".slice")];
  const legendRows = [...el.querySelectorAll(".dist-legend-row")];
  const rest = () => {
    donut.classList.remove("hovering");
    sliceEls.forEach((s) => s.classList.remove("on"));
    legendRows.forEach((r2) => r2.classList.remove("on"));
    topEl.textContent = restLabel;
    mainEl.textContent = String(shares.length);
    mainEl.classList.remove("pct");
  };
  shares.forEach((sp, i) => {
    const enter = () => {
      donut.classList.add("hovering");
      sliceEls.forEach((s, j) => s.classList.toggle("on", j === i));
      legendRows.forEach((r2, j) => r2.classList.toggle("on", j === i));
      topEl.textContent = sp.name.split(" ")[0];
      mainEl.textContent = sp.pct + "%";
      mainEl.classList.add("pct");
    };
    sliceEls[i].addEventListener("mouseenter", enter);
    sliceEls[i].addEventListener("mouseleave", rest);
    legendRows[i].addEventListener("mouseenter", enter);
    legendRows[i].addEventListener("mouseleave", rest);
  });
}

function renderSummary() {
  const words = SEGS.reduce((a, s) => a + (s.text ? s.text.trim().split(/\s+/).filter(Boolean).length : 0), 0);
  const rows = [
    ["Duração", fmtClock(TOTAL)],
    ["Palavras", words.toLocaleString("pt-BR")],
    ["Falas", String(SEGS.length)],
  ];
  $("summary").innerHTML = rows
    .map(([k, v]) => `<div class="row"><span class="k">${k}</span><span class="v">${escapeHtml(v)}</span></div>`)
    .join("");
}

// Um turno de fala: trechos consecutivos do mesmo locutor, sem pausa longa entre
// eles. Um silêncio maior que TURN_GAP_SEC (a pessoa voltou a falar depois de
// parar) começa um turno novo — assim uma frase solta e um monólogo não viram o
// mesmo balão. O gap é medido do fim de um trecho ao início do seguinte.
function groupTurns(visible) {
  const turns = [];
  for (const item of visible) {
    const label = speakerLabel(item.s);
    const cur = turns[turns.length - 1];
    const last = cur?.items[cur.items.length - 1]?.s;
    const gap = last ? (item.s.start || 0) - (last.end ?? last.start ?? 0) : 0;
    if (cur && cur.label === label && gap <= TURN_GAP_SEC) {
      cur.items.push(item);
    } else {
      turns.push({ label, color: segmentColor(item.s), items: [item] });
    }
  }
  return turns;
}

function renderSegments() {
  const container = $("segments");
  const q = state.query.trim().toLowerCase();
  const visible = SEGS.map((s, i) => ({ s, i })).filter(
    ({ s }) =>
      (!state.speakerFilter || segmentSpeakers(s).includes(state.speakerFilter)) &&
      (!q || (s.text || "").toLowerCase().includes(q) || speakerLabel(s).toLowerCase().includes(q))
  );

  if (visible.length === 0) {
    container.innerHTML = `<div class="empty">Nada encontrado.</div>`;
    return;
  }

  container.innerHTML = "";
  // Cada turno é um parágrafo: o nome e o timestamp aparecem uma vez no topo, e os
  // trechos do Whisper fluem como texto corrido em vez de virarem uma linha cada.
  // Cada trecho continua sendo um <span> clicável — o seek e o destaque durante a
  // reprodução acontecem por trecho, dentro do parágrafo.
  for (const turn of groupTurns(visible)) {
    const first = turn.items[0].s;
    const div = document.createElement("div");
    div.className = "seg";

    const ts = document.createElement("div");
    ts.className = "ts";
    ts.textContent = fmtClock(first.start);
    ts.title = "Tocar daqui";
    ts.addEventListener("click", () => seekTo(first.start || 0));

    const bodyEl = document.createElement("div");
    bodyEl.style.minWidth = "0";
    // Todo turno ganha um cabeçalho: o nome real (colorido) ou, quando o Meet não
    // detectou ninguém ali, um rótulo neutro. Melhor assumir "não sei" do que
    // herdar o nome de outro turno e atribuir a fala à pessoa errada.
    const sp = document.createElement("div");
    if (turn.label) {
      sp.className = "speaker";
      sp.style.color = turn.color;
      sp.textContent = turn.label;
    } else {
      sp.className = "speaker unknown";
      sp.textContent = "Não identificado";
    }
    bodyEl.appendChild(sp);

    const text = document.createElement("div");
    text.className = "text";
    turn.items.forEach(({ s, i }, k) => {
      const span = document.createElement("span");
      span.className = "chunk";
      span.dataset.idx = String(i);
      span.title = `Tocar de ${fmtClock(s.start)}`;
      span.innerHTML = highlight(s.text || "", state.query);
      span.addEventListener("click", () => seekTo(s.start || 0));
      text.appendChild(span);
      if (k < turn.items.length - 1) text.appendChild(document.createTextNode(" "));
    });
    bodyEl.appendChild(text);

    div.append(ts, bodyEl);
    container.appendChild(div);
  }

  markActiveChunk(state.activeIdx);
}

// ---------- áudio / player custom ----------

function wireToolbarActions(session) {
  $("copy").addEventListener("click", async () => {
    await navigator.clipboard.writeText(formatTranscript(session));
    $("copy").textContent = "Copiado!";
    setTimeout(() => ($("copy").textContent = "Copiar"), 1500);
  });
  $("download-txt").addEventListener("click", async () => {
    const blob = new Blob([formatTranscript(session)], { type: "text/plain;charset=utf-8" });
    // A pasta das reuniões vale pros downloads manuais também (issue #1).
    const { autoSave } = await getSettings();
    downloadBlob(blob, downloadPath(autoSave.folder, filenameFor(session, "txt"))).catch(() => {}); // já logado
  });
}

async function wireAudio(session) {
  player = $("player");
  const bar = $("player-bar");
  const blobs = await getChunkBlobs(sid);
  if (blobs.length === 0) {
    $("download-audio").disabled = true;
    return;
  }

  const audioBlob = new Blob(blobs, { type: blobs[0].type || "audio/webm" });
  player.src = URL.createObjectURL(audioBlob);
  bar.hidden = false;

  $("download-audio").addEventListener("click", async () => {
    const { autoSave } = await getSettings();
    chrome.downloads.download({
      url: player.src,
      filename: downloadPath(autoSave.folder, filenameFor(session, "webm")),
      saveAs: false,
    });
  });

  $("total").textContent = fmtClock(TOTAL);
  player.addEventListener("loadedmetadata", () => {
    if (isFinite(player.duration)) $("total").textContent = fmtClock(player.duration);
  });

  const playBtn = $("play-btn");
  playBtn.addEventListener("click", () => (player.paused ? player.play() : player.pause()));
  player.addEventListener("play", () => (playBtn.textContent = "❙❙"));
  player.addEventListener("pause", () => (playBtn.textContent = "▶"));

  player.addEventListener("timeupdate", () => {
    const total = isFinite(player.duration) ? player.duration : TOTAL || 1;
    const pct = Math.min(100, (player.currentTime / total) * 100);
    $("scrub-fill").style.width = pct + "%";
    $("scrub-knob").style.left = pct + "%";
    $("playhead").textContent = fmtClock(player.currentTime);
    updateActive(player.currentTime);
  });

  const scrub = $("scrub");
  scrub.addEventListener("click", (e) => {
    const total = isFinite(player.duration) ? player.duration : TOTAL || 0;
    const rect = scrub.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    player.currentTime = ratio * total;
  });
}

function seekTo(sec) {
  if (!player || $("player-bar").hidden) return;
  player.currentTime = sec;
  player.play();
}

function updateActive(currentTime) {
  let idx = -1;
  for (let i = 0; i < SEGS.length; i++) {
    if ((SEGS[i].start || 0) <= currentTime) idx = i;
    else break;
  }
  if (idx === state.activeIdx) return;
  markActiveChunk(idx);
}

// Destaca o trecho que está tocando dentro do seu turno e marca o turno. O trecho
// é um <span>, não mais um bloco — por isso o alvo é `.chunk`, e a borda colorida
// vai no turno que o contém.
function markActiveChunk(idx) {
  document.querySelectorAll(".chunk.active").forEach((e) => e.classList.remove("active"));
  document.querySelectorAll(".seg.active").forEach((e) => {
    e.classList.remove("active");
    e.style.borderLeftColor = "transparent";
  });

  state.activeIdx = idx;
  if (idx < 0) return;
  const span = document.querySelector(`.chunk[data-idx="${idx}"]`);
  if (!span) return;

  span.classList.add("active");
  const block = span.closest(".seg");
  if (block) {
    block.classList.add("active");
    block.style.borderLeftColor = segmentColor(SEGS[idx]) || "var(--accent)";
  }
  span.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

// ---------- utils ----------

function highlight(text, query) {
  const escaped = escapeHtml(text);
  const q = query.trim();
  if (!q) return escaped;
  const escQ = escapeHtml(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return escaped.replace(new RegExp(escQ, "gi"), (m) => `<mark>${m}</mark>`);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

main();
