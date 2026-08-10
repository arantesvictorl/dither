// A decisão de microfone: qual device abrir, por quê, e o que avisar sobre ele.
//
// A referência é o MEET: sem escolha explícita do usuário, grava-se do mesmo
// device que o Meet transmite (identificado pelo LABEL — deviceId é escopado por
// origem e não atravessa de meet.google.com pra extensão). Gravar do device do
// Meet nunca piora o Bluetooth: se o Meet transmite do fone, o HFP já está ativo
// de qualquer jeito — foi o Meet quem abriu o mic.
//
// O heurístico antigo (embutido > não-Bluetooth > qualquer um) vira o fallback,
// pra quando o probe não viu o mic do Meet: abrir um fone Bluetooth que o Meet
// NÃO usa forçaria HFP (mono, qualidade de chamada) e derrubaria a sua escuta.
//
// Quem usa: popup.js (lista os devices) e offscreen.js (abre o stream).

const BUILTIN_RE = /built-?in|internal|interno|embutido|macbook|imac|mac (mini|studio|pro)/i;
const BLUETOOTH_RE = /airpods|bluetooth|hands-?free|buds|headset|\bWH-|\bWF-/i;

const CONSTRAINTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

/** builtin | bluetooth | other (com fio, USB, virtual — indistinguíveis pelo rótulo). */
export function classify(label) {
  const l = label || "";
  if (BLUETOOTH_RE.test(l)) return "bluetooth";
  if (BUILTIN_RE.test(l)) return "builtin";
  return "other";
}

// "default" e "communications" são aliases do sistema, não devices: podem
// apontar pro fone Bluetooth. Só devices reais entram na escolha.
export function realInputs(devices) {
  return (devices || []).filter(
    (d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications"
  );
}

// Preferência: o que o user escolheu (se ainda existe) → embutido → qualquer um
// que não seja Bluetooth → o primeiro que houver.
export function chooseMic(devices, preferredId = null) {
  const inputs = realInputs(devices);
  if (preferredId && inputs.some((d) => d.deviceId === preferredId)) return preferredId;
  const builtin = inputs.find((d) => classify(d.label) === "builtin");
  const nonBluetooth = inputs.find((d) => classify(d.label) !== "bluetooth");
  return (builtin || nonBluetooth || inputs[0])?.deviceId ?? null;
}

// O device que o Meet transmite, achado pelo rótulo (a única identidade que
// atravessa origens). Null quando o probe não viu nada ou o device sumiu.
export function chooseMicByLabel(devices, label) {
  if (!label) return null;
  return realInputs(devices).find((d) => d.label === label)?.deviceId ?? null;
}

// Ordem de tentativa ao abrir o stream: a escolha explícita do usuário, o mic
// que o Meet usa, o fallback seguro. Nunca inclui o "default" do sistema —
// abrir ele é o que força HFP num fone que o Meet não está usando.
export function micCandidates(devices, preferredId = null, meetLabel = null) {
  const ids = [];
  const push = (id) => {
    if (id && !ids.includes(id)) ids.push(id);
  };
  push(preferredId);
  push(chooseMicByLabel(devices, meetLabel));
  push(chooseMic(devices, null));
  return ids;
}

// === Efeitos (tocam navigator.mediaDevices) ===

export async function permissionState() {
  try {
    return (await navigator.permissions.query({ name: "microphone" })).state;
  } catch {
    return "prompt";
  }
}

// Não reabre o mic se a permissão já existe — abrir o mic default à toa faz fone
// Bluetooth cair pra HFP por alguns segundos.
export async function ensurePermission() {
  if ((await permissionState()) === "granted") return { ok: true };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    return { ok: true };
  } catch (e) {
    if (e.name === "NotAllowedError") return { ok: false, error: "blocked" };
    return { ok: false, error: String(e) };
  }
}

export async function listMics() {
  try {
    return realInputs(await navigator.mediaDevices.enumerateDevices());
  } catch {
    return [];
  }
}

// Abre o mic escolhido; se ele sumiu (fone desconectado, device ocupado), tenta o
// fallback seguro. Falha de mic não aborta a gravação — a aba ainda é capturada.
export async function openMic(preferredId = null, meetLabel = null) {
  const devices = await listMics();
  for (const id of micCandidates(devices, preferredId, meetLabel)) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...CONSTRAINTS, deviceId: { exact: id } },
        video: false,
      });
    } catch (e) {
      const which = id === preferredId ? `deviceId=${id}` : `deviceId=${id} (fallback)`;
      console.warn(`[meet-whisper] mic capture failed for ${which}:`, e);
    }
  }

  // Último recurso: sem deviceId. Só chega aqui quando não há device nomeado —
  // ex.: permissão concedida sem exposição dos rótulos.
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: CONSTRAINTS, video: false });
  } catch (e) {
    console.warn("[meet-whisper] mic capture failed (default do sistema):", e);
    return null;
  }
}
