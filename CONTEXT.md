# Vocabulário do domínio

Os nomes que o código usa. Se um conceito não está aqui, ou ele não é do domínio
ou falta escrevê-lo.

## Reunião

Uma call do Google Meet. Identificada pela URL no formato `xxx-yyyy-zzz`
(`isMeetingUrl`, em `lib/meet.js`). Tem um **nome** — o título que o Meet mostra
— que pode não existir: quando a reunião não foi batizada, o Meet usa o próprio
código, e aí o nome é `null`.

Estar *numa* reunião não é estar *na URL* dela: o Meet é uma SPA e mantém a URL
depois que a call termina. Quem responde "a call está de pé?" é o adapter,
olhando o botão de sair.

## Sessão

Uma gravação, do primeiro chunk de áudio à transcrição pronta. É o registro que
fica no IndexedDB, e o único agregado do sistema.

O ciclo de vida (`lib/session.js`) é fechado:

```
recording → stopped → transcribing → done
                                   ↘ failed
```

Nenhum contexto escreve `status` na mão — as transições são funções nomeadas
(`beginRecord`, `markStopped`, `markTranscribing`, `markTranscribed`,
`markFailed`).

**Gravação viva** é a parte da Sessão que só existe enquanto se grava: a aba, o
relógio, as falas ativas e o watchdog. Não é persistida além do mínimo que
precisa sobreviver ao service worker dormindo.

A Sessão tem **dois relógios**, e confundi-los desalinha a transcrição inteira:

- `startedAt` — o clique. Quando o usuário mandou gravar.
- `audioStartedAt` — o t=0 do **áudio**. Entre um e outro acontecem a criação do
  documento offscreen, o `tabCapture` e a abertura do microfone: de ~100 ms a
  vários segundos.

Os timestamps dos **Trechos** são relativos ao áudio; as **Falas** vêm em relógio
de parede. É contra o `audioStartedAt` que os dois se cruzam.

## Fala

Um intervalo em que uma pessoa está falando: **eventos de fala**
(`{ ts_ms, speaker, type }`) que o content script produz e repassa. O texto da
transcrição é do Whisper; a Fala diz só **quem** falou **quando**, e o `align.js`
cruza os dois.

A fonte primária são as **legendas** do Meet (`observeCaptions` + `lib/captions.js`).
Elas vêm dos servidores do Google, que sabem qual voz é de quem, então trazem o
**nome certo** — e o DOM delas atualiza pela rede, **mesmo com a aba em segundo
plano** (é por isso que transcritores como o Tactiq continuam quando você sai da
aba). Ligamos as legendas ao gravar (`turnOnCaptions`, clica no botão por você) e
escondemos o painel com `opacity:0` (o "Hidden Captions" do Tactiq: o DOM segue
vivo e legível, mas a tela fica limpa). Lemos os blocos que aparecem; um falante
"fala" enquanto o texto da legenda dele cresce. `parseCaptions` tenta dois layouts
de seletor (Recall.ai e TranscripTonic) porque as classes ofuscadas mudam.

O **indicador de microfone** (`observeSpeakers`) fica como reserva: só contribui
enquanto as legendas ainda não produziram nada (desligadas, ou seletor mudou). Ele é
mais frágil — congela em segundo plano e erra o nome com eco.

Quem está mutado (sem falar) não gera legenda nem indicador, então não aparece.

### Vozes (diarização pelo áudio)

O DOM erra o *quando*: a legenda aparece de 0,5 a 2 s depois da fala, pisca nas
pausas e some quando o seletor muda. Por isso, depois da transcrição, alguém ouve o
áudio gravado e separa as **vozes**: intervalos `{ start, end, voice }` em segundos
do áudio, com `voice` = 0, 1, 2… por ordem de chegada. Quem ouve é escolhido nas
Configurações, à parte do Motor de transcrição:

- **local** — um modelo do Hugging Face no ONNX Runtime (`lib/sortformer.js` +
  `lib/diarizer.js`). Padrão: o **Nemotron 3 Diarization** da NVIDIA, até 8 vozes.
  O repo é escolhível, mas precisa do layout de arquivos `SORTFORMER_FILES` — cada
  conversão do Nemotron no Hub tem um layout diferente, e `lib/hub.js` confere
  antes de salvar.
- **api** — um serviço no formato OpenAI que devolve quem falou (`diarizeViaApi`
  em `lib/stt-api.js`). Dois dialetos: `diarized_json` (OpenAI,
  `segments[].speaker`) e `diarize=true` (Together/WhisperX,
  `speaker_segments[].speaker_id`). Como o áudio vai em janelas e o serviço
  renumera os rótulos a cada uma, `linkWindowVoices` casa as vozes de janelas
  vizinhas pelo trecho sobreposto. Mesmo serviço e modelo da transcrição =
  uma chamada só (`diarizesInTranscription`). Manda o áudio pra fora, e o selo
  do popup diz isso (`sendsAudioOut`).
- **meet** — só as legendas, como antes.

Uma voz é anônima. Quem dá o nome é `nameVoices` (`lib/align.js`): cruza os
intervalos de cada voz com os das legendas e fica com o nome que mais coincide
(1:1, guloso). Antes, descobre o **atraso da legenda**, testando uma grade de
0 a 2,5 s e escolhendo o que mais casa. Voz sem nome vira "Interlocutor N";
voz que o modelo partiu em duas herda o nome da pessoa que cobre a maior parte
dela.

O resultado substitui os intervalos das legendas em `attachSpeakers`. Se a
diarização falhar (ou não devolver nenhuma voz), a Sessão registra o erro (`diarizationError`) e o alinhamento volta a usar
só as legendas. A transcrição nunca se perde por causa da diarização.

O caminho por **áudio WebRTC** (`src/meet-probe.js` + `lib/diarize.js`) foi
investigado e implementado, mas é **plano B**: as legendas o tornaram desnecessário
(dão o nome certo e já resolvem o segundo plano). Ficou no repo, fora do build. Ver
[[meet-whisper-constraints]] e `docs/research/microfone-meet.md`.

## Trecho

Um pedaço da transcrição com início, fim, texto e as vozes que falam nele
(`speakers: string[]`, da que mais fala pra que menos). Vozes sobrepostas são
uma lista, não um rótulo: escrever `"Ana + Bruno"` é apresentação, e só
`lib/transcript.js` faz isso.

## Motor de transcrição

Quem transforma áudio em texto. São dois, e a diferença entre eles não é de
implementação — é de contrato:

- **local** — Whisper em WebGPU, dentro do browser (`lib/whisper.js`). O áudio não
  sai da máquina. Custa GPU e o download do modelo.
- **api** — um serviço remoto que fala o formato da OpenAI
  (`POST {base}/audio/transcriptions`, em `lib/stt-api.js`). Custa dinheiro e
  **manda o áudio da reunião pra fora**.

Os dois devolvem o **mesmo shape** (`{ text, chunks: [{ timestamp, text }] }`). É
isso que faz `align.js` cruzar Trechos com Falas sem saber quem transcreveu, e o
resto do sistema não perceber a troca.

Não existe "integração com o provedor X": existe *um formato*, que Groq, Together,
Azure, LM Studio, whisper.cpp e vLLM falam. Por isso as Configurações pedem só URL,
key e modelo — e por isso o Azure, que exige `?api-version=` e a chave num header
próprio, é o único caso especial no código.

Escolher `api` desmente o "NO-CLOUD" estampado no popup. O selo então passa a dizer
"VIA API" — se a garantia deixou de valer, a interface tem que parar de prometê-la.

## Configurações

O que o usuário escolhe e o sistema obedece (`lib/settings.js`): o Motor, o modelo,
a credencial e o idioma. Ficam em `chrome.storage.local`, nunca em `sync` — uma API
key sincronizada subiria pra conta Google e desceria em toda máquina onde ele logar.

O idioma é um campo só, com duas traduções: o transformers.js quer o nome por
extenso (`portuguese`), a API quer ISO-639-1 (`pt`) e responde 400 se receber o nome.

## Microfone

A escolha de qual mic gravar é de domínio, não de UI, porque tem um custo real:
usar o mic de um fone **Bluetooth** força o fone pro perfil HFP (mono, qualidade
de chamada) e derruba a *sua escuta* da reunião inteira. A transcrição não sofre
— o Whisper trabalha em 16 kHz de qualquer jeito.

Por isso a preferência (`lib/mic.js`) é: o que o user escolheu → o **embutido**
(mantém o fone em A2DP) → qualquer um que não seja Bluetooth. Nunca o alias
`default` do sistema, que pode ser justamente o fone.

## Seam

A fronteira entre os quatro contextos da extensão (background, offscreen,
content, popup/viewer). Eles não compartilham memória: conversam por mensagens
`{ target, type, ... }` através de `lib/bus.js`.

Falha de entrega é normal aqui — o service worker dorme, o offscreen ainda não
existe, a aba fechou. Por isso o bus devolve `null` em vez de estourar, e avisa
no console.
