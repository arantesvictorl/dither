import test from "node:test";
import assert from "node:assert/strict";
import { oggCrc, muxOggOpus } from "../src/lib/opus-ogg.js";

// A primeira página (OpusHead) de um arquivo gerado pelo ffmpeg/libopus: o CRC
// que está nela é a referência pro nosso cálculo.
const FFMPEG_HEAD_PAGE = "4f676753000200000000000000006ce426880000000016ef194801134f7075734865616401013801803e0000000000";
const hex = (s) => new Uint8Array(s.match(/../g).map((b) => parseInt(b, 16)));

// Lê as páginas de volta: é o que um decodificador faz.
function parse(bytes) {
  const pages = [];
  let at = 0;
  while (at + 27 <= bytes.length) {
    assert.equal(String.fromCharCode(...bytes.subarray(at, at + 4)), "OggS");
    const view = new DataView(bytes.buffer, bytes.byteOffset + at);
    const nseg = bytes[at + 26];
    const lacing = [...bytes.subarray(at + 27, at + 27 + nseg)];
    const len = 27 + nseg + lacing.reduce((a, b) => a + b, 0);
    const copy = bytes.slice(at, at + len);
    const stored = view.getUint32(22, true);
    copy.fill(0, 22, 26);
    const packets = [];
    let p = at + 27 + nseg;
    let cur = [];
    for (const l of lacing) {
      cur.push(...bytes.subarray(p, p + l));
      p += l;
      if (l < 255) {
        packets.push(new Uint8Array(cur));
        cur = [];
      }
    }
    pages.push({ flags: bytes[at + 5], granule: view.getUint32(6, true), sequence: view.getUint32(18, true), crcOk: oggCrc(copy) === stored, packets });
    at += len;
  }
  assert.equal(at, bytes.length, "sobrou lixo depois da última página");
  return pages;
}

test("oggCrc bate com o CRC de uma página gerada pelo libopus", () => {
  const page = hex(FFMPEG_HEAD_PAGE);
  const stored = new DataView(page.buffer).getUint32(22, true);
  page.fill(0, 22, 26);
  assert.equal(oggCrc(page), stored);
});

test("muxOggOpus monta cabeçalhos, páginas e posições que um decodificador aceita", () => {
  // 120 quadros de 20 ms (960 amostras a 48 kHz) = 2,4 s; tamanhos variados, com
  // um pacote de exatamente 255 bytes e um maior (os casos chatos da tabela de segmentos).
  const packets = Array.from({ length: 120 }, (_, i) => ({
    data: new Uint8Array(i === 7 ? 255 : i === 9 ? 600 : 40 + (i % 30)).fill(i % 251),
    samples: 960,
  }));
  const pages = parse(muxOggOpus(packets, { preSkip: 312, inputSampleRate: 16000 }));

  assert.ok(pages.every((p) => p.crcOk), "toda página com CRC certo");
  assert.deepEqual(pages.map((p) => p.sequence), pages.map((_, i) => i));
  assert.equal(pages[0].flags, 0x02); // início do fluxo
  assert.equal(String.fromCharCode(...pages[0].packets[0].subarray(0, 8)), "OpusHead");
  assert.equal(pages[0].packets[0][9], 1); // mono
  assert.equal(new DataView(pages[0].packets[0].buffer).getUint16(10, true), 312);
  assert.equal(String.fromCharCode(...pages[1].packets[0].subarray(0, 8)), "OpusTags");
  assert.equal(pages.at(-1).flags, 0x04); // fim do fluxo
  assert.equal(pages.at(-1).granule, 312 + 120 * 960);

  const audio = pages.slice(2).flatMap((p) => p.packets);
  assert.equal(audio.length, 120);
  audio.forEach((d, i) => assert.deepEqual(d, packets[i].data));
});
