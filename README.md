# Meet Whisper

Extensão do Chrome que grava reuniões do Google Meet e transcreve localmente
com Whisper rodando em WebGPU. Sem servidor, sem API externa, tudo local — e,
se você preferir, apontando pra uma API de transcrição da sua escolha.

## Features

- Captura áudio da aba do Meet + microfone, mixados
- Seletor de microfone (por padrão prefere o mic embutido — usar o mic de um
  fone Bluetooth derruba o fone pra qualidade de chamada mono no sistema todo)
- Para sozinha quando a reunião termina (ou quando a aba fecha/navega)
- Transcrição via `whisper-large-v3-turbo` rodando em WebGPU no próprio browser
- Tela de configurações: troca o modelo do Hugging Face ou manda transcrever
  numa API (OpenAI, Groq, Together, Azure, ou um servidor seu)
- Identifica quem está falando com o **NVIDIA Nemotron 3 Diarization**, um
  modelo que ouve o áudio gravado e separa até 8 vozes. Os nomes vêm das
  legendas do Meet, quando existem; senão, as vozes viram "Interlocutor 1, 2…"
- Sessões persistidas em IndexedDB, com página de leitura + player de áudio
- Exporta transcrição em `.txt` e áudio em `.webm`
- Atalho de teclado pra iniciar/parar (padrão `Alt+Shift+R`, configurável em
  `chrome://extensions/shortcuts`)

## Configurações

Botão de engrenagem no popup. Duas escolhas moram lá:

**Modelo local.** O padrão é `onnx-community/whisper-large-v3-turbo` (~800 MB, pede
GPU boa). Dá pra trocar por `whisper-small`, `base` ou `tiny` — ou digitar qualquer
repo do Hugging Face com pesos ONNX. Trocar de modelo baixa o novo na próxima
transcrição; o antigo continua no cache do browser.

**Quem falou.** O padrão é o modelo de diarização
[Nemotron 3 Diarization](https://huggingface.co/nvidia/Nemotron-3-Diarization)
(NVIDIA, set/2026, 100M parâmetros), na conversão ONNX
[`NealCaren/Nemotron-3-Diarization-ONNX`](https://huggingface.co/NealCaren/Nemotron-3-Diarization-ONNX).
Ele roda depois da transcrição, neste computador, mesmo quando a transcrição vai
para uma API:

- Com WebGPU, baixa os pesos em fp32 (~400 MB) e roda na GPU. Sem GPU, ou se você
  escolher "int8", baixa ~100 MB e roda no processador (mais lento).
- O modelo diz *quando* cada voz fala, com precisão de 10 ms, mas não sabe os
  nomes. Eles vêm das legendas do Meet: cada voz fica com o nome da legenda com
  que mais coincide, já descontando o atraso das legendas (descoberto
  automaticamente, de 0 a 2,5 s). Uma voz que não coincide com nenhuma legenda
  vira "Interlocutor N".
- Se o modelo falhar (download bloqueado, falta de memória), a transcrição não
  se perde: ela usa só as legendas, como antes.

Dá para voltar ao método antigo (só as legendas do Meet) nas Configurações.

**Transcrever numa API.** Em vez do WebGPU, manda o áudio pra um serviço que fale o
formato da OpenAI (`POST {base}/audio/transcriptions`). Não é uma integração por
provedor — é um formato só, então basta URL + API key + nome do modelo:

| Serviço | URL | Modelo | Custo aprox. |
|---|---|---|---|
| OpenAI | `https://api.openai.com/v1` | `whisper-1` | ~US$ 0,36/h |
| Groq | `https://api.groq.com/openai/v1` | `whisper-large-v3-turbo` | ~US$ 0,04/h |
| Together | `https://api.together.ai/v1` | `openai/whisper-large-v3` | ~US$ 0,09/h |
| Azure OpenAI | `https://SEU-RECURSO.openai.azure.com/openai/v1?api-version=preview` | seu deployment | — |
| Seu servidor | `http://localhost:8000/v1` | o que ele expuser | — |

Serve pra Speaches, LM Studio, vLLM, whisper.cpp (com `--inference-path`) ou um
proxy da sua empresa. O botão **Testar conexão** manda meio segundo de áudio e
prova, de uma vez, que a URL existe, que a key vale e que o modelo é aceito.

Dois avisos que a tela dá e valem repetir aqui:

- **Usar uma API manda o áudio da reunião pra fora** — inclusive a parte em que as
  outras pessoas falam, que não escolheram isso. O selo do popup deixa de dizer
  `NO-CLOUD` e passa a dizer `VIA API`.
- **Na OpenAI, só o `whisper-1` devolve timestamp por trecho.** Os
  `gpt-4o-transcribe` respondem só com o texto corrido, e sem timestamp a extensão
  não consegue dizer quem falou o quê.

A API key fica em `chrome.storage.local`, fora da sincronização da conta Google.
Quem tem acesso ao seu perfil do Chrome consegue lê-la — use uma chave com escopo
restrito.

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

Os quatro contextos da extensão (background, offscreen, content, popup/viewer)
são adapters: eles falam com o Chrome e com o DOM. As regras moram em `lib/`.

```
extension/
├── manifest.json
├── popup.html, offscreen.html, viewer.html, options.html
├── src/
│   ├── background.js       adapter dos eventos do Chrome (mensagens, atalho, abas, ícone)
│   ├── offscreen.js        captura de áudio + transcrição (escolhe o motor)
│   ├── content.js          heartbeat, aviso "pronto pra gravar", repasse das falas
│   ├── popup.js            UI da extensão
│   ├── viewer.js           página de leitura da transcrição
│   ├── options.js          tela de configurações
│   └── lib/
│       ├── session.js      a Sessão: transições, watchdog de fim de reunião, estado da gravação
│       ├── settings.js     as Configurações: motor, modelo, credencial, idioma
│       ├── meet.js         adapter do DOM do Meet (seletores, nome de participante, falas)
│       ├── mic.js          qual microfone abrir e por quê (Bluetooth = HFP = escuta mono)
│       ├── bus.js          o seam entre os contextos (serve/call/post)
│       ├── db.js           IndexedDB
│       ├── whisper.js      motor local: pipeline transformers.js em WebGPU
│       ├── stt-api.js      motor remoto: cliente do formato OpenAI (mesmo shape de saída)
│       ├── sortformer.js   o Nemotron 3 Diarization: mel, cache de falantes, inferência (puro)
│       ├── diarizer.js     baixa o modelo de diarização e roda no ONNX Runtime
│       ├── align.js        cruza trechos com falas; dá nome às vozes do modelo
│       └── transcript.js   rótulo de fala, formatação, nome de arquivo
├── test/                   node --test, sem dependências
├── dist/                   bundles do esbuild (gerado)
└── icons/                  gerados por scripts/gen-icons.mjs a partir de source.png
```

Ver [CONTEXT.md](CONTEXT.md) pro vocabulário do domínio.

## Testes

```bash
cd extension
npm test
```

Cobrem os módulos de `lib/` (a Sessão, o microfone, o alinhamento, o adapter do
Meet). Rodam no runner nativo do Node — sem browser e sem dependência.
