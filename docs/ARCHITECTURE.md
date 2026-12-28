# Arquitetura e desenvolvimento

## Stack

- Manifest V3 (Chrome com offscreen document; Firefox com event page e captura na página)
- `@huggingface/transformers` v3 + ONNX Runtime WebGPU
- esbuild pra bundling
- IndexedDB pra storage

## Estrutura

Os quatro contextos da extensão (background, offscreen, content, popup/viewer)
são adapters: eles falam com o Chrome e com o DOM. As regras moram em `lib/`.

```
extension/
├── manifest.json
├── popup.html, offscreen.html, viewer.html, options.html
├── src/
│   ├── background.js       adapter dos eventos do Chrome (mensagens, atalho, abas, ícone)
│   ├── offscreen.js        captura de áudio + transcrição (escolhe o motor)
│   ├── content.js          heartbeat, painel na página, repasse das falas
│   ├── panel.js            o desenho do painel (Shadow DOM fechado)
│   ├── capture-probe.js    captura na página do Meet (MAIN world): mix do WebRTC em chunks
│   ├── capture-bridge.js   leva os chunks do probe ao background, com ack
│   ├── capture/            o backend de captura por navegador: chrome.js (tabCapture) com
│   │                       router.js (escolhe entre aba e página), firefox.js e page.js
│   ├── popup.js            UI da extensão
│   ├── viewer.js           página de leitura da transcrição
│   ├── options.js          tela de configurações
│   ├── diarize-worker.js   a diarização fora da thread principal (não trava o navegador)
│   └── lib/
│       ├── session.js      a Sessão: transições, watchdog de fim de reunião, estado da gravação
│       ├── silence.js      a Gravação muda: legendas com fala × nível de cada ramo
│       ├── recovery.js     o que retomar quando o navegador reabre
│       ├── settings.js     as Configurações: motor, modelo, credencial, idioma
│       ├── platform.js     escolhe o adapter do site pela URL; o que é uma reunião em cada um
│       ├── meet.js         adapter do DOM do Meet (seletores, nome de participante, falas)
│       ├── teams.js        adapter do Teams web (seletores, legendas, mix de áudio)
│       ├── dock.js         o painel ao lado: empurra o site, mede se deu certo e desfaz
│       ├── mic.js          qual microfone abrir e por quê (Bluetooth = HFP = escuta mono)
│       ├── bus.js          o seam entre os contextos (serve/call/post)
│       ├── db.js           IndexedDB
│       ├── whisper.js      motor local: pipeline transformers.js em WebGPU
│       ├── stt-api.js      motor remoto: cliente do formato OpenAI (transcrição e diarização)
│       ├── opus-ogg.js     comprime o áudio em Ogg Opus pra mandar a reunião inteira numa chamada
│       ├── sortformer.js   o Nemotron 3 Diarization: mel, cache de falantes, inferência (puro)
│       ├── diarizer.js     baixa o modelo de diarização e roda no ONNX Runtime
│       ├── diarize-client.js  roda a diarização num Web Worker (src/diarize-worker.js)
│       ├── hub.js          busca no Hugging Face e confere os arquivos de um repo
│       ├── align.js        cruza trechos com falas; dá nome às vozes do modelo
│       ├── alignment-record.js  o .alignment.json: as entradas de "quem falou" de uma reunião
│       ├── firefox-manifest.js  deriva o manifest do Firefox a partir de manifest.json
│       ├── webhook.js      envio automático (HTTP POST multipart) para um servidor ao terminar
│       └── transcript.js   rótulo de fala, formatação, nome de arquivo
├── test/                   node --test, sem dependências
├── dist/                   bundles do esbuild (gerado)
└── icons/                  gerados por scripts/gen-icons.mjs a partir de symbol.svg
```

`diarize-server/` é um servidor opcional, em Docker, que faz só a separação de
vozes (pyannote community-1 na placa de vídeo) e responde no formato que a
extensão já usa para "Quem falou → Numa API". Ele só carrega o modelo na GPU
quando chega um pedido e o descarrega depois de 5 min parado. Ver
[diarize-server/README.md](../diarize-server/README.md).

Ver [CONTEXT.md](../CONTEXT.md) pro vocabulário do domínio.

## Testes

```bash
cd extension
npm test
```

Cobrem os módulos de `lib/` (a Sessão, o microfone, o alinhamento, os adapters
do Meet e do Teams). Rodam no runner nativo do Node, sem browser e sem dependência.

O CI (`.github/workflows/ci.yml`) roda os testes e o build dos dois navegadores a
cada push fora da `main`.
