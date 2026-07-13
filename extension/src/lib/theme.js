// Toggle de tema compartilhado (popup + viewer).
// Ciclo: sistema → claro → escuro. Default = sistema (segue prefers-color-scheme
// via CSS; nenhum data-theme é setado). A preferência fica em chrome.storage.local
// e é sincronizada entre as páginas abertas.

const KEY = "theme";
const ORDER = ["system", "light", "dark"];
const LABEL = { system: "Tema: automático", light: "Tema: claro", dark: "Tema: escuro" };

const ICON = {
  sun: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`,
  moon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>`,
  auto: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/></svg>`,
};
const GLYPH = { system: ICON.auto, light: ICON.sun, dark: ICON.moon };

function apply(mode) {
  const root = document.documentElement;
  if (mode === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", mode);
}

function render(btn, mode) {
  btn.innerHTML = GLYPH[mode];
  btn.title = LABEL[mode];
  btn.setAttribute("aria-label", LABEL[mode]);
}

export async function initThemeToggle(btn) {
  let mode = "system";
  try {
    mode = (await chrome.storage.local.get(KEY))[KEY] || "system";
  } catch {}
  if (!ORDER.includes(mode)) mode = "system";
  apply(mode);
  render(btn, mode);

  btn.addEventListener("click", () => {
    mode = ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
    apply(mode);
    render(btn, mode);
    try {
      chrome.storage.local.set({ [KEY]: mode });
    } catch {}
  });

  // Mantém popup e viewer em sincronia se ambos estiverem abertos.
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes[KEY]) return;
      mode = changes[KEY].newValue || "system";
      if (!ORDER.includes(mode)) mode = "system";
      apply(mode);
      render(btn, mode);
    });
  } catch {}
}
