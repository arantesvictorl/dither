// Refaz "quem falou" de uma reunião a partir do .alignment.json que o Dither
// salva (Configurações → Arquivos → Dados de quem falou), com o align.js deste
// checkout. Serve para medir uma mudança no alinhamento numa reunião real.
//
//   npm run -s replay -- <reuniao.alignment.json> [--out reuniao.txt]
//
// Caminhos relativos partem da pasta em que o comando foi digitado.

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { alignRecord, assertAlignmentRecord } from "../src/lib/alignment-record.js";
import { formatTranscript } from "../src/lib/transcript.js";

const USAGE = "uso: npm run -s replay -- <reuniao.alignment.json> [--out reuniao.txt]";

const [input, flag, output] = process.argv.slice(2);
if (!input || (flag && (flag !== "--out" || !output))) {
  console.error(USAGE);
  process.exit(1);
}

// `npm run` troca a pasta para extension/; INIT_CWD é onde o comando foi digitado.
const fromCaller = (path) => resolve(process.env.INIT_CWD ?? process.cwd(), path);

const record = assertAlignmentRecord(JSON.parse(readFileSync(fromCaller(input), "utf8")));
const { meeting } = record;
// O cabeçalho do .txt mostra o início no fuso de quem gravou.
if (meeting.timeZone) process.env.TZ = meeting.timeZone;
const text = formatTranscript({
  meetName: meeting.name,
  meetUrl: meeting.url,
  startedAt: meeting.startedAt,
  audioDurationSec: meeting.durationSec,
  transcript: alignRecord(record).transcript,
});

if (output) writeFileSync(fromCaller(output), text);
else process.stdout.write(text);
