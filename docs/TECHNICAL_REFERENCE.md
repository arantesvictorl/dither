# Dither

Extensão do Chrome que grava reuniões do Google Meet e do Microsoft Teams (no
navegador) e transcreve localmente
com Whisper rodando em WebGPU. Sem servidor, sem API externa, tudo local — e,
se você preferir, apontando pra uma API de transcrição da sua escolha.

## Features

- Funciona no Google Meet e no Microsoft Teams aberto no navegador (ver
  [Sites](#sites))
- Captura áudio da aba da reunião + microfone, mixados
- Painel ao lado da reunião: quando a call começa, uma coluna aparece sozinha
  na borda direita e a interface do Meet ou do Teams passa a ocupar só a
  largura que sobra, sem nada da call coberto. Mostra o estado, o relógio, um
  botão (Gravar, Parar, Ver transcrição) e quem já falou. Recolhe para uma
  pílula, que devolve a largura toda ao site. É sempre uma barra lateral, nunca
  um cartão por cima da call. Em Configurações dá para desligar
- Grava sozinha ao entrar na reunião (ligado por padrão, desliga nas
  Configurações). Há dois modos de captura: com um gesto na extensão
  (popup, clique no ícone, atalho) grava pelo `tabCapture`, como sempre; sem
  gesto, que é o caso do início automático, grava de dentro da página do Meet.
  Numa aba do Meet aberta antes de instalar ou recarregar a
  extensão o modo sem gesto não existe, e a notificação pede o clique no ícone
- Seletor de microfone (por padrão prefere o mic embutido — usar o mic de um
  fone Bluetooth derruba o fone pra qualidade de chamada mono no sistema todo)
- Para sozinha quando a reunião termina (ou quando a aba fecha/navega). Se a
  barra da call some sem a tela de fim (reconexão, troca de layout), espera 45 s
  antes de parar, para que uma queda curta não parta a reunião em vários arquivos
- Avisa quando a gravação pela página fica muda com a reunião de pé: se as
  legendas mostram você falando e o mic não chega no arquivo, religa o mic e
  avisa; se mostram os outros falando e o som deles não chega, avisa
- Retoma sozinha, ao abrir o navegador, a gravação ou a transcrição
  interrompida (navegador fechado ou travado no meio), se ela começou nas
  últimas 24 h; as mais antigas ficam como "falhou", com o botão de tentar de
  novo
- Transcrição via `whisper-large-v3-turbo` rodando em WebGPU no próprio browser
- Tela de configurações: troca o modelo do Hugging Face ou manda transcrever
  numa API (OpenAI, Groq, Together, Azure, ou um servidor seu)
- Identifica quem está falando com o **NVIDIA Nemotron 3 Diarization**, um
  modelo que ouve o áudio gravado e separa até 8 vozes. Os nomes vêm das
  legendas do Meet, quando existem; senão, as vozes viram "Pessoa 1, 2…".
  Cada trecho sai com um nome só e, quando a API devolve horário por palavra, é
  partido onde quem fala muda. Num benchmark contra as transcrições do Gemini,
  97,9% das palavras saíram com o nome certo, contra 87% antes (ver
  [CONTEXT.md](../CONTEXT.md))
- Sessões persistidas em IndexedDB, com página de leitura + player de áudio
- Exporta transcrição em `.txt` e áudio em `.webm`
- "Transcrever de novo" refaz a transcrição de uma reunião já pronta (depois de
  trocar de modelo ou de API) e substitui o `.txt`; se a refeita falhar, a
  transcrição anterior continua valendo
- Atalho de teclado pra iniciar/parar (padrão `Alt+Shift+R`, configurável em
  `chrome://extensions/shortcuts`)

## Sites

| Site | Endereços | Situação |
|---|---|---|
| Google Meet | `meet.google.com` | Em uso diário |
| Microsoft Teams (web) | `teams.microsoft.com`, `teams.cloud.microsoft`, `teams.live.com` | Novo, ainda sem teste numa reunião de verdade |

O Teams é só o do navegador. O aplicativo de desktop fica fora do alcance de uma
extensão: ao abrir um convite, escolha continuar no navegador.

O suporte ao Teams foi escrito a partir da estrutura da página descrita no
código de outros projetos públicos que leem o Teams, e não foi conferido numa
reunião real. O que se espera:

- Gravar pelo clique no ícone ou pelo atalho é o caminho mais
  seguro: o `tabCapture` grava o som da aba, seja qual for o site.
- O início automático sai de dentro da página, e depende de o Teams entregar o áudio do jeito que essas fontes
  descrevem.
- Os nomes vêm das legendas ao vivo do Teams. A extensão tenta ligá-las ao
  gravar e desligá-las ao parar. Se não conseguir (menu diferente, legendas
  bloqueadas pela organização), a gravação segue e as vozes saem como
  "Pessoa 1, 2…"; ligando as legendas na mão, os nomes voltam.
- O fim da gravação vem do botão de desligar sumir da tela. Pode levar 45 s.
- Sala de espera: a gravação só deve começar depois de você ser admitido. O
  sinal conhecido da espera é um texto em inglês; em português não foi visto.
- Sair do palco da reunião para o chat ou o calendário, com a call numa
  miniatura: a gravação deve seguir, segurada pela conexão de áudio da página.
  Nenhuma fonte descreve essa tela.

Tudo que o Teams tem de próprio está em `extension/src/lib/teams.js`. Se algo
não funcionar numa reunião, é lá que se conserta.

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
"Pessoa N". Se a diarização falhar, a transcrição não se perde: volta para as
legendas.

Dá pra combinar à vontade — Whisper local + diarização na API, API + modelo local.
Se transcrição e diarização apontarem pro **mesmo serviço e modelo** (ex.: OpenAI
`gpt-4o-transcribe-diarize` nas duas), o áudio vai **uma vez só** e a resposta traz
texto e vozes juntos. Em envios longos (o áudio é dividido em pedaços de ~13 min),
as vozes de um pedaço são casadas com as do anterior pelo trecho de 5 s que eles
têm em comum.

Com qualquer uma das duas numa API, o selo do popup passa de `LOCAL` para `API`.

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
proxy da sua empresa.

O áudio vai em pedaços de no máximo **Tamanho por envio** (WAV 16 kHz mono, cerca
de 1,9 MB por minuto). Se o serviço recusar um pedaço por tamanho (HTTP 413), a
extensão parte o pedaço ao meio e segue com o resto nesse tamanho novo, até o
mínimo de 60 s. Isso acontece mesmo abaixo do limite configurado em roteadores
como o OpenRouter, que mandam cada pedido para um provedor com um teto
diferente. Um envio sem resposta em 10 min é tentado de novo. O botão **Testar conexão** manda meio segundo de áudio e
prova, de uma vez, que a URL existe, que a key vale e que o modelo é aceito.

**Modelos que já dizem quem falou.** Alguns modelos de transcrição devolvem o
falante de cada palavra na mesma chamada. Com um deles, basta configurar a
transcrição: a seção "Quem falou" não é usada.

| Modelo (no OpenRouter, `https://openrouter.ai/api/v1`) | Custo aprox. | Quem falou |
|---|---|---|
| `openai/whisper-large-v3-turbo` | US$ 0,012/h | Não: vem da seção "Quem falou" |
| `microsoft/mai-transcribe-2` | US$ 0,10/h | Sim, na mesma chamada |
| `elevenlabs/scribe-v2` | US$ 0,22/h | Sim, na mesma chamada |

A extensão reconhece esses modelos pelo nome (`scribe`, `mai-transcribe`,
`diarize`); para outro modelo que também devolva os falantes, escolha "Sim" em
**Este modelo já diz quem falou?**. Nesse modo o áudio vai comprimido (Opus mono
a 24 kbps, ~11 MB por hora), a reunião inteira numa chamada quando tem até
40 min, e em pedaços iguais de até 40 min quando é mais longa. O limite é o
tempo de resposta do serviço: no OpenRouter, o Scribe v2 devolveu 45 min em 44 s
e estourou com 66 min numa chamada. Se um pedaço não couber ou não der tempo,
ele é partido ao meio. Os nomes continuam vindo das legendas do Meet. Se a
resposta vier sem os falantes, vale o que estiver em "Quem falou".

Modelo que não aceita parte do pedido (separar falantes, horário por palavra, ou
o formato com horários) responde com erro 400 dizendo o quê; a extensão refaz o
pedido sem essa parte em vez de falhar. O que cada um dos 30 modelos de
transcrição do OpenRouter devolve está em
[docs/modelos-openrouter.md](modelos-openrouter.md).

Medido em nov/2026 contra as transcrições do Gemini (palavras com o nome
certo): MAI Transcribe 2, 98,4% em 4 reuniões; Scribe v2, 98,3% em 2; Whisper +
Nemotron local, 98,2% nas mesmas 4.

Dois avisos que a tela dá e valem repetir aqui:

- **Usar uma API manda o áudio da reunião pra fora** — inclusive a parte em que as
  outras pessoas falam, que não escolheram isso. O selo do popup deixa de dizer
  `LOCAL` e passa a dizer `API`.
- **Na OpenAI, só o `whisper-1` devolve timestamp por trecho.** Os
  `gpt-4o-transcribe` respondem só com o texto corrido, e sem timestamp a extensão
  não consegue dizer quem falou o quê.

A API key fica em `chrome.storage.local`, fora da sincronização da conta Google.
Quem tem acesso ao seu perfil do Chrome consegue lê-la — use uma chave com escopo
restrito.

## Como usar

1. Entre numa reunião do Meet ou do Teams (no navegador)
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

Gera `extension/dither-v<versao>.zip` pronto pra instalar via "Load
unpacked" em `chrome://extensions/`.

## Instalar localmente (dev)

1. `npm install && npm run build` em `extension/`
2. `chrome://extensions/` → Modo desenvolvedor → Load unpacked
3. Aponta pra pasta `extension/`

O `manifest.json` tem uma chave pública (`key`), então o ID da extensão é sempre
`gdmhnfdnaoejegingmmeepmblbammhfc`, em qualquer pasta. O Chrome guarda as
gravações, as configurações e as permissões pelo ID; sem a chave, o ID sairia
do caminho da pasta, e mover ou clonar de novo o repositório esconderia tudo o
que já foi gravado. A chave privada que corresponde a ela fica com os
mantenedores, fora do repositório; só é necessária para assinar um pacote `.crx`.

Uma instalação carregada de um manifest sem essa chave tinha o ID do caminho da
pasta. Ao recarregar com a chave, a extensão passa a usar o ID fixo, e as
gravações feitas com o ID antigo deixam de aparecer nela: baixe antes o que
precisar. Como todo checkout tem o mesmo ID, teste outras branches num perfil
separado do Chrome (`--user-data-dir`), para não mexer na instalação do dia a dia.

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
│   ├── content.js          heartbeat, painel na página, repasse das falas
│   ├── panel.js            o desenho do painel (Shadow DOM fechado)
│   ├── capture-probe.js    captura na página do Meet (MAIN world): mix do WebRTC em chunks
│   ├── capture-bridge.js   leva os chunks do probe ao background, com ack
│   ├── capture/            a captura: chrome.js (tabCapture) com router.js (escolhe
│   │                       entre aba e página) e page.js (a captura pela página)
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
