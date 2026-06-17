# Meet Whisper

Extensão do Chrome que grava reuniões do Google Meet e transcreve localmente
com Whisper rodando em WebGPU. Sem servidor, sem API externa, tudo local.

## Features

- Captura áudio da aba do Meet + microfone do sistema, mixados
- Transcrição via `whisper-large-v3-turbo` rodando em WebGPU no próprio browser
- Identifica quem está falando observando o DOM do Meet
- Sessões persistidas em IndexedDB
- Exporta transcrição em `.txt` e áudio em `.webm`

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
├── popup.html, offscreen.html
├── src/
│   ├── background.js       service worker (orquestração)
│   ├── offscreen.js        captura + transcrição
│   ├── content.js          speaker tracking via DOM do Meet
│   ├── popup.js            UI da extensão
│   └── lib/
│       ├── db.js           IndexedDB helpers
│       ├── whisper.js      pipeline transformers.js
│       └── align.js        cruza segments com eventos de speaker
├── dist/                   bundles do esbuild (gerado)
└── icons/
```
