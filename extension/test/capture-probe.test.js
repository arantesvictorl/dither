import { test } from "node:test";
import assert from "node:assert/strict";
import { CONTROL_TAG, EVENT_TAG } from "../src/capture/protocol.js";

// O probe roda na página: aqui ele ganha um WebRTC e um Web Audio de mentira, só
// o bastante para dizer quais tracks remotos foram ligados à gravação.

const audioTrack = (id) => ({ id, kind: "audio", readyState: "live", addEventListener() {} });

test("dois tracks remotos com o mesmo id, de conexões diferentes, entram na gravação", async (t) => {
  const mixed = [];
  const node = () => ({ connect() {}, disconnect() {} });
  let onMessage;
  let started;
  const ready = new Promise((resolve) => (started = resolve));
  const win = {
    RTCPeerConnection: class {
      connectionState = "connected";
      getSenders() { return []; }
      getReceivers() { return [{ track: this.track }]; }
    },
    addEventListener: (_type, fn) => (onMessage = fn),
    postMessage: (msg) => msg.__dither === EVENT_TAG && msg.type === "started" && started(msg),
  };
  const fakes = {
    window: win,
    location: { href: "https://meet.google.com/abc-defg-hij" },
    MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
    Audio: class {},
    AudioContext: class {
      state = "running";
      async resume() {}
      createMediaStreamDestination() { return { ...node(), stream: {} }; }
      createAnalyser() { return node(); }
      createMediaStreamSource(stream) { mixed.push(stream.tracks[0]); return node(); }
    },
    MediaRecorder: class { static isTypeSupported() { return true; } start() {} },
  };
  for (const [name, value] of Object.entries(fakes)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name]));
  }
  t.mock.timers.enable({ apis: ["setInterval"] });

  await import("../src/capture-probe.js");
  const tracks = [audioTrack("fixo"), audioTrack("fixo")];
  for (const track of tracks) new win.RTCPeerConnection().track = track;

  onMessage({ source: win, data: { __dither: CONTROL_TAG, action: "start", reqId: 1, captureMic: false } });
  assert.equal((await ready).ok, true);
  assert.deepEqual(mixed.map((m) => tracks.indexOf(m)), [0, 1]);
});
