# Meet Whisper

Extensão do Chrome que grava reuniões do Google Meet e transcreve localmente
com Whisper rodando em WebGPU. Sem servidor, sem API externa, tudo local.

## Features

- Captura áudio da aba do Meet + microfone, mixados
- Seletor de microfone (por padrão prefere o mic embutido — usar o mic de um
  fone Bluetooth derruba o fone pra qualidade de chamada mono no sistema todo)
- Para sozinha quando a reunião termina (ou quando a aba fecha/navega)
- Transcrição via `whisper-large-v3-turbo` rodando em WebGPU no próprio browser
- Identifica quem está falando observando o DOM do Meet
- Sessões persistidas em IndexedDB, com página de leitura + player de áudio
- Exporta transcrição em `.txt` e áudio em `.webm`
- Atalho de teclado pra iniciar/parar (padrão `Alt+Shift+R`, configurável em
  `chrome://extensions/shortcuts`)

## Como usar

1. Entre numa reunião do Meet
2. Clique no ícone da extensão → "Iniciar gravação" (ou use o atalho)
3. No fim da reunião a gravação para sozinha e a transcrição roda local

> Por que precisa de um clique? O `chrome.tabCapture` só funciona depois que
> o usuário "invoca" a extensão naquela aba (clique no ícone ou atalho de
> teclado) — é uma regra de privacidade do Chrome, não tem como automatizar.

## Stack

- Manifest V3, offscreen documents pra captura de áudio
- `@huggingface/transformers` v3 + ONNX Runtime WebGPU
- esbuild pra bundling
- IndexedDB pra storage

## Requisitos

- Chrome 127+ (pra `chrome.action.openPopup` e WebGPU estável)
- Mac com Apple Silicon recomendado (large-v3-turbo em WebGPU pesa)
- Node 22+ pra build

## Build

```bash
cd extension
npm install
npm run build
```

Arquivos bundleados ficam em `extension/dist/`.

## Empacotar pra distribuir

```bash
cd extension
npm run package
```

Gera `extension/meet-whisper-v<versao>.zip` pronto pra instalar via "Load
unpacked" em `chrome://extensions/`.

## Instalar localmente (dev)

1. `npm install && npm run build` em `extension/`
2. `chrome://extensions/` → Modo desenvolvedor → Load unpacked
3. Aponta pra pasta `extension/`

## Instalar (colega)

1. Baixa o zip da release
2. Extrai
3. `chrome://extensions/` → Modo desenvolvedor → Load unpacked
4. Aponta pra pasta extraída

## Estrutura

```
extension/
├── manifest.json
├── popup.html, offscreen.html, viewer.html
├── src/
│   ├── background.js       service worker (orquestração, watchdog de fim de reunião)
│   ├── offscreen.js        captura + transcrição
│   ├── content.js          heartbeat de call ativa + speaker tracking via DOM do Meet
│   ├── popup.js            UI da extensão
│   ├── viewer.js           página de leitura da transcrição
│   └── lib/
│       ├── db.js           IndexedDB helpers
│       ├── whisper.js      pipeline transformers.js
│       ├── align.js        cruza segments com eventos de speaker
│       └── transcript.js   formatação de transcrição/nome de arquivo
├── dist/                   bundles do esbuild (gerado)
└── icons/                  gerados por scripts/gen-icons.mjs a partir de source.png
```
