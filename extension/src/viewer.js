import { getSession, getChunkBlobs } from "./lib/db.js";
import { formatTranscript, filenameFor, fmtClock } from "./lib/transcript.js";
import { initThemeToggle } from "./lib/theme.js";

const $ = (id) => document.getElementById(id);
const sid = new URLSearchParams(location.search).get("sid");

// Paleta de cores por participante (atribuída por ordem de aparição).
const PALETTE = ["#35c4d0", "#6f8bff", "#d98a4a", "#b98cff", "#4ecb8b", "#e0a458", "#ff6060", "#5ac8fa"];

const state = { query: "", speakerFilter: null, activeIdx: -1 };
let SEGS = [];
let TOTAL = 0;
let colorOf = {};
let player = null;

async function main() {
  initThemeToggle($("theme-btn"));
  const session = sid ? await getSession(sid) : null;
  if (!session) {
    $("segments").innerHTML = `<div class="empty">Sessão não encontrada.</div>`;
    return;
  }

  const title = session.meetName || "Transcrição";
  $("title").textContent = title;
  document.title = `Meet Whisper — ${title}`;

  SEGS = session.transcript?.segments || [];
  TOTAL = durationOf(session, SEGS);
  colorOf = buildColorMap(SEGS);

  renderMeta(session);
  renderLegend();
  renderDistribution();
  renderSummary();

  if (SEGS.length === 0) {
    $("segments").innerHTML = `<div class="empty">Transcrição ainda não está pronta.</div>`;
  } else {
    renderSegments();
  }

  wireToolbarActions(session);
  await wireAudio(session);

  $("search").addEventListener("input", (e) => {
    state.query = e.target.value;
    renderSegments();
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

// Um rótulo de fala pode ser uma combinação de vozes sobrepostas
// ("Yasmim + Ricardo"); tratamos cada pessoa individualmente.
function splitSpeakers(label) {
  return String(label)
    .split(/\s*\+\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function speakerColor(label) {
  if (!label) return "var(--text-2)";
  if (colorOf[label]) return colorOf[label];
  return colorOf[splitSpeakers(label)[0]] || "var(--text-2)";
}

function buildColorMap(segs) {
  const map = {};
  let n = 0;
  for (const s of segs) {
    if (!s.speaker) continue;
    for (const name of splitSpeakers(s.speaker)) {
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
    if (!s.speaker) return;
    const d = segDuration(i);
    for (const name of splitSpeakers(s.speaker)) acc[name] = (acc[name] || 0) + d;
  });
  const denom = Object.values(acc).reduce((a, b) => a + b, 0) || 1;
  return Object.keys(acc)
    .map((name) => ({ name, color: colorOf[name], frac: acc[name] / denom, pct: Math.round((acc[name] / denom) * 100) }))
    .sort((a, b) => b.frac - a.frac);
}

// ---------- render ----------

const MONTHS = ["JAN", "FEV", "MAR", "ABR", "MAI", "JUN", "JUL", "AGO", "SET", "OUT", "NOV", "DEZ"];

function renderMeta(session) {
  const d = new Date(session.startedAt);
  const parts = [
    `${String(d.getDate()).padStart(2, "0")} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`,
    d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }),
  ];
  if (TOTAL) parts.push(fmtClock(TOTAL));
  const paxCount = Object.keys(colorOf).length || (session.uniqueSpeakerCount ?? 0);
  if (paxCount) parts.push(`${paxCount} ${paxCount === 1 ? "PARTICIPANTE" : "PARTICIPANTES"}`);

  let html = parts.map((p, i) => (i ? `<span class="sep"></span>` : "") + `<span>${escapeHtml(p)}</span>`).join("");
  if (session.meetUrl) {
    const short = session.meetUrl.replace(/^https:\/\//, "");
    html += `<span class="sep"></span><a href="${escapeHtml(session.meetUrl)}" target="_blank" rel="noreferrer">${escapeHtml(short)}</a>`;
  }
  $("meta").innerHTML = html;
}

function renderLegend() {
  const el = $("legend");
  const shares = speakerShares();
  el.innerHTML = "";
  for (const sp of shares) {
    const chip = document.createElement("span");
    chip.className = "chip";
    applyChipState(chip, sp);
    chip.innerHTML = `<span class="swatch" style="background:${sp.color}"></span>${escapeHtml(sp.name)} <span class="share">${sp.pct}%</span>`;
    chip.addEventListener("click", () => toggleFilter(sp.name));
    el.appendChild(chip);
  }
}

function applyChipState(chip, sp) {
  const on = state.speakerFilter === sp.name;
  chip.style.borderColor = on ? sp.color : "var(--line)";
  chip.style.background = on ? withAlpha(sp.color, 0.14) : "transparent";
}

function toggleFilter(name) {
  state.speakerFilter = state.speakerFilter === name ? null : name;
  renderLegend();
  renderSegments();
}

function renderDistribution() {
  const el = $("dist");
  const shares = speakerShares();
  const label = el.previousElementSibling; // .rail-label "DISTRIBUIÇÃO DA FALA"
  if (shares.length === 0) {
    el.innerHTML = "";
    if (label) label.style.display = "none";
    return;
  }
  if (label) label.style.display = "";

  // Donut: cada fatia é um arco de <circle> com stroke-dasharray; o gap de 2px
  // entre fatias revela a surface (codificação secundária, além da cor).
  const size = 168;
  const stroke = 28;
  const r = (size - stroke) / 2;
  const c = size / 2;
  const C = 2 * Math.PI * r;
  const gap = shares.length > 1 ? 2 : 0;

  let cum = 0;
  const slices = shares
    .map((sp) => {
      const len = sp.frac * C;
      const dash = Math.max(0.001, len - gap);
      const seg = `<circle class="slice" cx="${c}" cy="${c}" r="${r}" fill="none" stroke="${sp.color}" stroke-width="${stroke}" stroke-dasharray="${dash} ${C - dash}" stroke-dashoffset="${-cum}" transform="rotate(-90 ${c} ${c})"><title>${escapeHtml(sp.name)} · ${sp.pct}%</title></circle>`;
      cum += len;
      return seg;
    })
    .join("");

  el.innerHTML = `
    <div class="donut-wrap">
      <svg class="donut" viewBox="0 0 ${size} ${size}" role="img" aria-label="Distribuição da fala por participante">
        ${slices}
        <text class="donut-center-top" x="${c}" y="${c - 7}" text-anchor="middle">VOZES</text>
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
    topEl.textContent = "VOZES";
    mainEl.textContent = String(shares.length);
    mainEl.classList.remove("pct");
  };
  shares.forEach((sp, i) => {
    const enter = () => {
      donut.classList.add("hovering");
      sliceEls.forEach((s, j) => s.classList.toggle("on", j === i));
      legendRows.forEach((r2, j) => r2.classList.toggle("on", j === i));
      topEl.textContent = sp.name.split(" ")[0].toUpperCase();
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
    ["Palavras", words.toLocaleString("pt-BR")],
    ["Trechos", String(SEGS.length)],
    ["Duração", fmtClock(TOTAL)],
  ];
  $("summary").innerHTML = rows
    .map(([k, v]) => `<div class="row"><span class="k">${k}</span><span class="v">${escapeHtml(v)}</span></div>`)
    .join("");
}

function renderSegments() {
  const container = $("segments");
  const q = state.query.trim().toLowerCase();
  const visible = SEGS.map((s, i) => ({ s, i })).filter(
    ({ s }) =>
      (!state.speakerFilter || (s.speaker && splitSpeakers(s.speaker).includes(state.speakerFilter))) &&
      (!q || (s.text || "").toLowerCase().includes(q) || (s.speaker || "").toLowerCase().includes(q))
  );

  if (visible.length === 0) {
    container.innerHTML = `<div class="empty">Nenhum trecho para “${escapeHtml(state.query)}”.</div>`;
    return;
  }

  container.innerHTML = "";
  for (const { s, i } of visible) {
    const color = speakerColor(s.speaker);
    const div = document.createElement("div");
    div.className = "seg" + (i === state.activeIdx ? " active" : "");
    div.dataset.idx = String(i);
    div.style.borderLeftColor = i === state.activeIdx ? color : "transparent";

    const ts = document.createElement("div");
    ts.className = "ts";
    ts.textContent = fmtClock(s.start);
    ts.title = "Tocar a partir daqui";
    ts.addEventListener("click", () => seekTo(s.start || 0));

    const bodyEl = document.createElement("div");
    bodyEl.style.minWidth = "0";
    if (s.speaker) {
      const sp = document.createElement("div");
      sp.className = "speaker";
      sp.style.color = color;
      sp.textContent = s.speaker;
      bodyEl.appendChild(sp);
    }
    const text = document.createElement("div");
    text.className = "text";
    text.innerHTML = highlight(s.text || "", state.query);
    bodyEl.appendChild(text);

    div.append(ts, bodyEl);
    container.appendChild(div);
  }
}

// ---------- áudio / player custom ----------

function wireToolbarActions(session) {
  $("copy").addEventListener("click", async () => {
    await navigator.clipboard.writeText(formatTranscript(session));
    $("copy").textContent = "Copiado!";
    setTimeout(() => ($("copy").textContent = "Copiar"), 1500);
  });
  $("download-txt").addEventListener("click", () => {
    const blob = new Blob([formatTranscript(session)], { type: "text/plain;charset=utf-8" });
    chrome.downloads.download({ url: URL.createObjectURL(blob), filename: filenameFor(session, "txt"), saveAs: false });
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

  $("download-audio").addEventListener("click", () => {
    chrome.downloads.download({ url: player.src, filename: filenameFor(session, "webm"), saveAs: false });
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

  const prev = document.querySelector(`.seg[data-idx="${state.activeIdx}"]`);
  if (prev) {
    prev.classList.remove("active");
    prev.style.borderLeftColor = "transparent";
  }

  state.activeIdx = idx;
  const el = document.querySelector(`.seg[data-idx="${idx}"]`);
  if (el) {
    const seg = SEGS[idx];
    el.classList.add("active");
    el.style.borderLeftColor = seg.speaker ? speakerColor(seg.speaker) : "var(--accent)";
    el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}

// ---------- utils ----------

function highlight(text, query) {
  const escaped = escapeHtml(text);
  const q = query.trim();
  if (!q) return escaped;
  const escQ = escapeHtml(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return escaped.replace(new RegExp(escQ, "gi"), (m) => `<mark>${m}</mark>`);
}

function withAlpha(hex, a) {
  if (!hex || hex[0] !== "#") return hex;
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

main();
