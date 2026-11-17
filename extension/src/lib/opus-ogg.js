// Áudio comprimido pra mandar uma reunião inteira numa chamada só.
//
// O motor remoto manda WAV em janelas de ~12 min porque WAV é o único formato
// que dá pra fatiar sem reencodar — mas 1 h de WAV são 115 MB, e os serviços
// limitam o upload (25 MB no OpenRouter). Pra quem transcreve E diz quem falou na
// mesma chamada, janela curta é ruim: os rótulos de voz recomeçam a cada janela.
// Opus mono a 24 kbps são ~11 MB por hora: a reunião cabe inteira (ou em poucos
// pedaços grandes), e 24 kbps é mais do que fala precisa.
//
// Duas metades:
//   - `muxOggOpus`: pura. Recebe os pacotes Opus e monta o arquivo Ogg (RFC 3533 +
//     RFC 7845). Testável sem navegador.
//   - `encodeOggOpus`: usa o AudioEncoder do WebCodecs (Firefox 130+, Chrome 94+)
//     pra gerar os pacotes. Sem ele, `oggOpusAvailable()` é false e quem chama
//     fica no WAV de sempre.

const OPUS_RATE = 48000; // o relógio do Ogg Opus é sempre 48 kHz, qualquer que seja a entrada
// Amostras (a 48 kHz) que o decodificador descarta no começo. É o lookahead do
// libopus; errar por alguns ms só desloca o áudio por esse tanto.
const DEFAULT_PRE_SKIP = 312;
const MAX_PAGE_PACKETS = 50; // ~1 s por página com quadros de 20 ms

// CRC-32 do Ogg: polinômio 0x04c11db7, sem reflexão, inicial 0, sem xor final.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

export function oggCrc(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  return crc >>> 0;
}

// Uma página Ogg com pacotes inteiros (nenhum pacote atravessa páginas: cada um
// tem dezenas de bytes, e a tabela de segmentos comporta 255).
function page({ packets, granule, serial, sequence, first = false, last = false }) {
  const lacing = [];
  for (const p of packets) {
    let left = p.length;
    while (left >= 255) {
      lacing.push(255);
      left -= 255;
    }
    lacing.push(left); // < 255 fecha o pacote (0 se o tamanho é múltiplo de 255)
  }
  if (lacing.length > 255) throw new Error("página Ogg com segmentos demais");
  const bodyLen = packets.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(27 + lacing.length + bodyLen);
  const view = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53]); // "OggS"
  out[4] = 0; // versão
  out[5] = (first ? 0x02 : 0) | (last ? 0x04 : 0);
  view.setUint32(6, granule % 0x100000000, true);
  view.setUint32(10, Math.floor(granule / 0x100000000), true);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  view.setUint32(22, 0, true); // CRC entra depois, calculado com este campo zerado
  out[26] = lacing.length;
  out.set(lacing, 27);
  let at = 27 + lacing.length;
  for (const p of packets) {
    out.set(p, at);
    at += p.length;
  }
  view.setUint32(22, oggCrc(out), true);
  return out;
}

function opusHead({ channels, preSkip, inputSampleRate }) {
  const b = new Uint8Array(19);
  const v = new DataView(b.buffer);
  b.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]); // "OpusHead"
  b[8] = 1; // versão
  b[9] = channels;
  v.setUint16(10, preSkip, true);
  v.setUint32(12, inputSampleRate, true); // informativo
  v.setInt16(16, 0, true); // ganho
  b[18] = 0; // mapeamento 0: mono ou estéreo
  return b;
}

function opusTags() {
  const vendor = new TextEncoder().encode("meet-whisper");
  const b = new Uint8Array(8 + 4 + vendor.length + 4);
  const v = new DataView(b.buffer);
  b.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73]); // "OpusTags"
  v.setUint32(8, vendor.length, true);
  b.set(vendor, 12);
  v.setUint32(12 + vendor.length, 0, true); // nenhum comentário
  return b;
}

/**
 * Monta um arquivo Ogg Opus.
 *
 * @param packets `[{ data: Uint8Array, samples }]` — `samples` é a duração do
 *        pacote em amostras de 48 kHz (960 pra um quadro de 20 ms).
 * @returns Uint8Array com o arquivo inteiro.
 */
export function muxOggOpus(packets, { channels = 1, preSkip = DEFAULT_PRE_SKIP, inputSampleRate = 16000, serial = 0x6d776873 } = {}) {
  const pages = [
    page({ packets: [opusHead({ channels, preSkip, inputSampleRate })], granule: 0, serial, sequence: 0, first: true }),
    page({ packets: [opusTags()], granule: 0, serial, sequence: 1 }),
  ];
  let sequence = 2;
  let granule = preSkip; // posição = amostras decodificadas até o fim da página, com o pre-skip
  for (let i = 0; i < packets.length; i += MAX_PAGE_PACKETS) {
    const group = packets.slice(i, i + MAX_PAGE_PACKETS);
    for (const p of group) granule += p.samples;
    pages.push(
      page({ packets: group.map((p) => p.data), granule, serial, sequence: sequence++, last: i + MAX_PAGE_PACKETS >= packets.length })
    );
  }
  const total = pages.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of pages) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const config = (sampleRate, bitrate) => ({ codec: "opus", sampleRate, numberOfChannels: 1, bitrate });

/** Dá pra comprimir neste navegador? (WebCodecs com Opus na taxa pedida.) */
export async function oggOpusAvailable(sampleRate = 16000, bitrate = 24000) {
  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") return false;
  try {
    return Boolean((await AudioEncoder.isConfigSupported(config(sampleRate, bitrate))).supported);
  } catch {
    return false;
  }
}

/**
 * Comprime áudio mono (Float32Array) em Ogg Opus. Devolve um Blob `audio/ogg`.
 * O t=0 do arquivo é o t=0 das amostras: os timestamps que o serviço devolver
 * valem direto no relógio do áudio.
 */
export async function encodeOggOpus(samples, sampleRate, { bitrate = 24000 } = {}) {
  const packets = [];
  let failure = null;
  const encoder = new AudioEncoder({
    output: (chunk) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      // `duration` vem em microssegundos; quadro sem duração é o de 20 ms do Opus.
      packets.push({ data, samples: Math.round(((chunk.duration || 20000) * OPUS_RATE) / 1e6) });
    },
    error: (err) => {
      failure = err;
    },
  });
  encoder.configure(config(sampleRate, bitrate));

  const FRAME = sampleRate; // 1 s por AudioData; o encoder fatia em quadros de 20 ms
  for (let i = 0; i < samples.length; i += FRAME) {
    if (failure) break;
    const slice = samples.subarray(i, Math.min(i + FRAME, samples.length));
    const frame = new AudioData({
      format: "f32",
      sampleRate,
      numberOfFrames: slice.length,
      numberOfChannels: 1,
      timestamp: Math.round((i / sampleRate) * 1e6),
      data: slice,
    });
    encoder.encode(frame);
    frame.close();
    // Não deixa a fila crescer sem limite numa reunião longa.
    if (encoder.encodeQueueSize > 200) await new Promise((r) => setTimeout(r, 0));
  }
  if (!failure) await encoder.flush();
  try {
    encoder.close();
  } catch {}
  if (failure) throw failure;
  if (packets.length === 0) throw new Error("o codificador Opus não devolveu áudio");
  return new Blob([muxOggOpus(packets, { inputSampleRate: sampleRate })], { type: "audio/ogg" });
}
