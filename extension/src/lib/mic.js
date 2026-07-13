// A decisão de microfone: qual device abrir, por quê, e o que avisar sobre ele.
//
// Gravar com o mic de um fone Bluetooth força o fone pro perfil HFP (mono,
// qualidade de chamada) e derruba a ESCUTA da reunião inteira — a sua, não a
// transcrição (o Whisper usa 16 kHz de qualquer jeito). Por isso a preferência é
// pelo mic embutido, que mantém o fone em A2DP. Em ambiente barulhento, um mic
// com fio perto da boca isola melhor E preserva a escuta HD.
//
// Quem usa: popup.js (explica a escolha ao user) e offscreen.js (abre o stream).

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

// Ordem de tentativa ao abrir o stream: o escolhido primeiro, o fallback seguro
// depois. Nunca inclui o "default" do sistema — abrir ele é o que força HFP.
export function micCandidates(devices, preferredId = null) {
  const ids = [];
  if (preferredId) ids.push(preferredId);
  const fallback = chooseMic(devices, null);
  if (fallback && fallback !== preferredId) ids.push(fallback);
  return ids;
}

/** O aviso honesto sobre o custo de cada tipo de mic. `warn` só pro que degrada a escuta. */
export function advice(kind) {
  if (kind === "bluetooth") {
    return {
      warn: true,
      text:
        "Mic do fone Bluetooth: enquanto grava, o fone cai pra modo chamada (mono) e o áudio que VOCÊ ouve piora — a reunião inteira. A transcrição não piora (o Whisper usa 16 kHz). Em lugar barulhento, um mic com fio isola melhor e mantém sua escuta em HD.",
    };
  }
  if (kind === "builtin") {
    return {
      warn: false,
      text:
        "Mic embutido: seu fone Bluetooth continua em alta qualidade (A2DP) pra você ouvir. Em ambiente barulhento, um mic com fio perto da boca transcreve melhor.",
    };
  }
  return { warn: false, text: "" };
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
export async function openMic(preferredId = null) {
  const devices = await listMics();
  for (const id of micCandidates(devices, preferredId)) {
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
