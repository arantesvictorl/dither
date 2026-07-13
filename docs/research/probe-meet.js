// Probe pra responder três coisas que só uma call real responde:
//   1. qual microfone o Meet abriu (o `label` — o deviceId não serve, é por origem)
//   2. como o Meet muta: `track.enabled = false`? `replaceTrack(null)`? um GainNode interno?
//   3. o Meet fecha o device ao mutar (o que devolveria o fone pro A2DP)?
//
// Cole no console da aba do Meet ANTES de entrar na call (tela de espera).
// Depois entre, aperte mute/unmute umas 3 vezes, e rode `__probe.dump()`.
//
// Nota: o Meet blinda `window.RTCPeerConnection` (a propriedade não é gravável, e
// atribuir nela falha em silêncio). Por isso não trocamos o construtor — hookamos
// os métodos do prototype, que é onde a chamada realmente passa.
(() => {
  const log = (...a) => console.log("%c[probe]", "color:#35c4d0;font-weight:bold", ...a);
  const pcs = new Set();
  const gumStreams = [];
  const events = [];
  const record = (what, detail) => {
    events.push({ t: new Date().toISOString().slice(11, 23), what, detail });
    log(what, detail);
  };

  const patch = (obj, name, wrap) => {
    const original = obj[name];
    if (typeof original !== "function") return log(`⚠️ ${name} não existe — pulando`);
    try {
      Object.defineProperty(obj, name, {
        value: wrap(original),
        writable: true,
        configurable: true,
      });
    } catch (e) {
      log(`⚠️ não consegui hookar ${name}:`, e.message);
    }
  };

  // --- de onde saem as tracks que o Meet TRANSMITE ---
  patch(RTCPeerConnection.prototype, "addTrack", (orig) =>
    function (track, ...streams) {
      pcs.add(this);
      if (track?.kind === "audio") record("addTrack (áudio)", { id: track.id, label: track.label });
      return orig.call(this, track, ...streams);
    }
  );

  patch(RTCPeerConnection.prototype, "addTransceiver", (orig) =>
    function (trackOrKind, init) {
      pcs.add(this);
      const t = typeof trackOrKind === "object" ? trackOrKind : null;
      if (trackOrKind === "audio" || t?.kind === "audio") {
        record("addTransceiver (áudio)", t ? { id: t.id, label: t.label } : "kind=audio");
      }
      return orig.call(this, trackOrKind, init);
    }
  );

  // --- como o Meet muta, hipótese A: troca a track do sender ---
  patch(RTCRtpSender.prototype, "replaceTrack", (orig) =>
    function (track) {
      record("replaceTrack", track ? { kind: track.kind, id: track.id, enabled: track.enabled } : "null (track removida)");
      return orig.call(this, track);
    }
  );

  // --- como o Meet muta, hipótese B: desliga a track ---
  const enabled = Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, "enabled");
  try {
    Object.defineProperty(MediaStreamTrack.prototype, "enabled", {
      configurable: true,
      enumerable: enabled.enumerable,
      get: enabled.get,
      set(v) {
        if (this.kind === "audio") record(`track.enabled = ${v}`, { id: this.id, label: this.label });
        return enabled.set.call(this, v);
      },
    });
  } catch (e) {
    log("⚠️ não consegui hookar track.enabled:", e.message);
  }

  // --- o Meet fecha o device ao mutar? (se fechar, o fone volta pro A2DP) ---
  patch(MediaStreamTrack.prototype, "stop", (orig) =>
    function () {
      if (this.kind === "audio") record("track.stop() — device FECHADO", { id: this.id, label: this.label });
      return orig.call(this);
    }
  );

  // --- qual mic o Meet abriu ---
  patch(MediaDevices.prototype, "getUserMedia", (orig) =>
    function (constraints) {
      return orig.call(this, constraints).then((stream) => {
        gumStreams.push(stream);
        for (const t of stream.getAudioTracks()) {
          record("getUserMedia → mic aberto", { id: t.id, label: t.label, settings: t.getSettings() });
        }
        return stream;
      });
    }
  );

  window.__probe = {
    events,
    dump() {
      const senders = [...pcs].flatMap((pc) => pc.getSenders()).filter((s) => s.track?.kind === "audio");
      console.table(
        senders.map((s) => ({
          origem: "sender (o que a reunião ouve)",
          id: s.track.id,
          label: s.track.label,
          enabled: s.track.enabled,
          muted: s.track.muted,
        }))
      );
      console.table(
        gumStreams
          .flatMap((s) => s.getAudioTracks())
          .map((t) => ({
            origem: "getUserMedia (o mic cru)",
            id: t.id,
            label: t.label,
            enabled: t.enabled,
            readyState: t.readyState,
          }))
      );
      console.log("Linha do tempo:");
      console.table(events);
      return {
        micLabel: gumStreams.flatMap((s) => s.getAudioTracks())[0]?.label ?? null,
        senderTrackIds: senders.map((s) => s.track.id),
        gumTrackIds: gumStreams.flatMap((s) => s.getAudioTracks()).map((t) => t.id),
        houveEnabledFalse: events.some((e) => e.what === "track.enabled = false"),
        houveReplaceTrackNull: events.some((e) => e.what === "replaceTrack" && e.detail === "null (track removida)"),
        houveStop: events.some((e) => e.what.includes("device FECHADO")),
      };
    },
  };

  log("instalado. Entre na call, aperte mute/unmute 3x, depois rode: __probe.dump()");
})();
