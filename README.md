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

**Modelo local, escolhido no Hub.** Além dos Whisper da lista, "Outro modelo do
Hugging Face…" abre um campo que **busca no Hub enquanto você digita** (modelos de
reconhecimento de fala com transformers.js) e **confere o repo antes de salvar**:
se ele não tem o encoder/decoder ONNX na precisão escolhida, ou exige login, a tela
diz qual arquivo falta e não salva. Sem internet, salva assim mesmo.

**Quem falou.** Escolhido à parte do motor de transcrição, em três opções:

| Opção | O que faz | Áudio sai? |
|---|---|---|
| **No seu computador** (padrão) | Um modelo do Hugging Face separa as vozes depois da transcrição. Padrão: [Nemotron 3 Diarization](https://huggingface.co/nvidia/Nemotron-3-Diarization) (NVIDIA, 8 vozes) via [`NealCaren/Nemotron-3-Diarization-ONNX`](https://huggingface.co/NealCaren/Nemotron-3-Diarization-ONNX): ~400 MB em fp32 na GPU ou ~100 MB em int8 no processador. Dá pra apontar outro repo do Hub — com busca e conferência, igual à transcrição — desde que siga o mesmo layout de arquivos. | Não |
| **Numa API** | Um serviço que devolve quem falou: OpenAI (`gpt-4o-transcribe-diarize`, `diarized_json`), Together (`whisper-large-v3` com `diarize=true`) ou um servidor seu em qualquer um dos dois formatos. Key vazia = usa a da transcrição, se for o mesmo serviço. | **Sim** |
| **Legendas do Meet** | O método antigo: lê as legendas pelo DOM. | Não |

Nas duas primeiras, as vozes saem anônimas e **as legendas do Meet dão os nomes**:
cada voz fica com o nome da legenda com que mais coincide, já descontando o atraso
das legendas (descoberto sozinho, de 0 a 2,5 s). Voz sem legenda vira
"Interlocutor N". Se a diarização falhar, a transcrição não se perde: volta para as
legendas.

Dá pra combinar à vontade — Whisper local + diarização na API, API + modelo local.
Se transcrição e diarização apontarem pro **mesmo serviço e modelo** (ex.: OpenAI
`gpt-4o-transcribe-diarize` nas duas), o áudio vai **uma vez só** e a resposta traz
texto e vozes juntos. Em envios longos (o áudio é dividido em pedaços de ~13 min),
as vozes de um pedaço são casadas com as do anterior pelo trecho de 5 s que eles
têm em comum.

Com qualquer uma das duas numa API, o selo do popup passa a dizer `VIA API`.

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
│       ├── stt-api.js      motor remoto: cliente do formato OpenAI (transcrição e diarização)
│       ├── sortformer.js   o Nemotron 3 Diarization: mel, cache de falantes, inferência (puro)
│       ├── diarizer.js     baixa o modelo de diarização e roda no ONNX Runtime
│       ├── hub.js          busca no Hugging Face e confere os arquivos de um repo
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
