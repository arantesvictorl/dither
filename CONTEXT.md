# Vocabulário do domínio

Os nomes que o código usa. Se um conceito não está aqui, ou ele não é do domínio
ou falta escrevê-lo.

## Reunião

Uma call do Google Meet ou do Microsoft Teams (no navegador). Tem um **nome**,
que pode não existir: aí é `null`.

Estar *numa* reunião não é estar *na URL* dela. Os dois sites são SPAs e mantêm
a URL depois que a call termina. Quem responde "a call está de pé?" é o adapter
do site, olhando o botão de sair.

No **Meet** a reunião é identificada pelo **código** `xxx-yyyy-zzz` na URL, com
ou sem o prefixo `/meet/` que o Meet usa desde out/2026 (`meetingCode` e
`isMeetingUrl`, em `lib/meet.js`). As duas URLs são a mesma reunião: o Meet
alterna entre elas ao entrar na call. Reunião sem título usa o próprio código
como título, e aí o nome é `null`.

No **Teams** a URL quase nunca diz que há reunião: quem entra pelo calendário
fica numa URL qualquer do aplicativo, e ela muda quando a pessoa passa pelo chat
no meio da call. Por isso a reunião de uma aba do Teams é **a própria aba**, do
momento em que o botão de desligar aparece (já fora da sala de espera) até ele
sumir. Se a barra da call sai da tela com a conexão de áudio da página ainda de
pé (a pessoa foi para o chat), a call continua valendo. Qualquer página do
Teams *pode ter* uma call (`canHostCall`), mas só é tratada como reunião a aba
cujo content script diz que há uma de pé (`isRecordableTab`).

Os campos `meetUrl` e `meetName` da Sessão guardam a URL e o nome da reunião
dos dois sites. O nome dos campos é de quando só existia o Meet e não muda,
porque está nas Sessões já gravadas.

## Site

Onde a reunião acontece: Meet ou Teams. Cada um tem um **adapter**, o único
arquivo que sabe como aquele site desenha uma reunião (`lib/meet.js`,
`lib/teams.js`). `lib/platform.js` é o seam: escolhe o adapter pela URL
(`platformFor`) e responde, sem DOM, o que o background e o popup precisam.

- `isMeetingUrl`: a URL, sozinha, já é de uma reunião.
- `canHostCall`: a página pode ter uma call. No Meet é a mesma resposta; no
  Teams é qualquer página dele.
- `isRecordableTab(url, inCall)`: dá para gravar esta aba.
- `meetingKey`: a identidade da reunião que a URL mostra. Serve para separar
  "a mesma reunião com outra URL" de "saiu da reunião". No Meet é o código; no
  Teams é fixa por aba, e o fim da call vem do content script.
- `pickMeetingTab`: a aba que o popup trata como "a reunião".

O content script, o background e o popup não comparam hostname: perguntam ao
seam. Um site novo é um adapter novo, uma linha em `PLATFORMS` e os endereços
no `manifest.json` (um teste confere que os dois não se afastam).

O adapter do Teams **não foi conferido numa reunião de verdade**. Os seletores
vieram do código de outros projetos, cada leitura tem mais de um candidato e
nenhuma estoura quando não acha nada. O pior caso é a gravação sair sem os
nomes.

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

`markStopped` guarda dois campos: `stopReason` (`manual`/`auto`) e
`stopDetail`, o gatilho em texto ("a aba saiu da call (tela de fim da
reunião)", "o content script da aba morreu…", "watchdog: …"). Uma gravação que
parou no meio da reunião precisa contar qual gatilho disparou.

**Diário da captura** (`captureEvents` na Sessão, `appendCaptureEvent`): o que
aconteceu com a captura durante a gravação. São eventos raros, com no máximo 200 por Sessão:
`micSwitched` (a gravação passou a seguir outro track do Meet), `micLost`,
`silence`/`silenceWarned` (ver Gravação muda), `backgroundRestarted`,
`recovered`.

**Recuperação** (`lib/recovery.js` decide, `lib/recover-sessions.js` executa,
onde o motor mora). Quando o background renasce (navegador fechado logo depois
da reunião ou no meio dela, processo de extensões derrubado, extensão
atualizada), o que ficou pela metade é retomado: Sessão em `transcribing` volta a transcrever, e
Sessão em `recording` que não é a gravação atual é encerrada, salva e
transcrita. Duas regras impedem surpresas. Com mais de 24 h, a Sessão vira
`failed` ou `stopped` e só é transcrita se o usuário pedir, porque uma
atualização da extensão não pode disparar uma leva de envios pagos. E na
terceira retomada vira `failed`, para não entrar num laço de morre-e-retoma. No
Chrome o motor vive no offscreen, que sobrevive ao service worker: a recuperação
só roda quando o offscreen NÃO existe (navegador recém-aberto ou extensão
recarregada, porque nada o fecha depois de criado), e roda dentro dele. Com ele
de pé, algo pode estar gravando ou transcrevendo, e retomar duplicaria o
trabalho.

Uma Sessão pronta pode ser **transcrita de novo** ("Transcrever de novo" no
popup). Se a refeita falhar, a Sessão volta a `done` com a transcrição que já
tinha (`markRetranscribeFailed`), e o erro fica em `error`.

Na Recuperação de uma transcrição, "recente" é medido por `transcribeStartedAt`
(quando a transcrição começou), não pela data da reunião.

O motor roda **uma transcrição por Sessão de cada vez**: dois pedidos juntos
(automático + clique, recuperação + clique) seriam dois envios pagos e dois
`.txt` ("nome (1).txt"). Uma Sessão transcrita de novo sobrescreve o `.txt`
que ela mesma salvou: o caminho em que o navegador gravou fica em
`transcriptFile`, porque o nome calculado pode ser o de outra Sessão do mesmo
minuto e título (aí esta foi salva como "nome (1).txt"). Sem `transcriptFile`,
nada é sobrescrito.

**Modo de captura** (`captureMode` na Sessão). A extensão grava de dois jeitos, e quem escolhe a cada gravação é o roteador (`capture/router.js`):

- `tab`: `tabCapture` + offscreen. É o caminho de sempre, usado toda vez que
  existe um gesto na extensão (botão do popup, clique no ícone, atalho). O
  Chrome só entrega o áudio da aba depois desse gesto.
- `page`: a captura de dentro da página do Meet (`capture/page.js`, com
  `capture-probe.js` e `capture-bridge.js`). Entra quando o
  `tabCapture` é recusado por falta de gesto, que é o caso de gravar sozinho ao
  entrar na reunião. Os chunks chegam ao service worker por port e vão para o
  IndexedDB. O motor continua no offscreen, que lê do mesmo banco.

O modo `page` só é escolhido se a ponte responde naquela aba. Numa aba aberta
antes de a extensão ser instalada ou recarregada ela não existe, e aí aparece o
aviso de sempre pedindo o clique. Se a página não consegue gravar, o registro é
apagado e o mesmo aviso aparece: uma tentativa sem gesto nunca deixa uma Sessão
`failed` para trás. No modo `page` o Microfone é o track que o Meet transmite,
e vale a Gravação muda (o probe mede os ramos).

O início automático avisa a captura que não houve gesto. Nesse caso o
`tabCapture` é sondado sem trazer a aba do Meet para a frente: quem entrou na
reunião e foi para outra aba não tem a janela puxada de volta por uma gravação
que vai sair pela página. O foco só é pedido quando há gesto, ou quando a ponte
não responde e resta tentar o caminho de sempre. Os scripts injetados na página
do Meet saem do build como IIFE, porque os de um mesmo mundo dividem o escopo
global e, sem o invólucro, um sobrescreve as funções do outro.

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
"fala" enquanto surge texto novo nos blocos dele. A mesma pessoa pode ter vários
blocos na tela ("Pode passar" acima da fala anterior), e os que só continuam
visíveis não contam: senão ela "falaria" por cima de quem fala depois dela.
`parseCaptions` tenta dois layouts
de seletor (Recall.ai e TranscripTonic) porque as classes ofuscadas mudam.

No **Teams** a fonte é a mesma, as legendas ao vivo, lidas por `lib/teams.js`.
Duas diferenças. O Teams mostra uma lista de linhas, várias da mesma pessoa, e
não um bloco por pessoa: `createCaptionReader` entrega ao `lib/captions.js` só
a última linha de cada um. E ligar as legendas não é um clique: o controle pode
estar na barra, no menu "Mais" ou em "Mais" e depois "Idioma e fala", então
`turnOnCaptions` faz poucas tentativas espaçadas (duas seguidas, depois uma por
minuto) e desiste em silêncio. Um controle que não diz se está ligado só é
clicado depois de 30 s sem painel de legendas na tela. O painel só é escondido
quando fomos nós que ligamos. A reserva lá é o anel que acende em
volta de quem fala.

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
  `lib/diarizer.js`), rodando num **Web Worker** (`src/diarize-worker.js`,
  chamado por `lib/diarize-client.js`). O modelo prende a thread em que roda do
  começo ao fim: rodando na thread do offscreen, ela travaria a gravação e as
  mensagens da extensão enquanto a transcrição durasse (medido quando a
  extensão ainda rodava no Firefox, numa thread compartilhada: segundos para
  responder; no worker, 6 ms). Padrão: o **Nemotron 3 Diarization** da NVIDIA, até 8 vozes.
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
  `diarize-server/` é um servidor próprio nesse formato (dialeto Together):
  pyannote community-1 na GPU da máquina, sem transcrever. Como a extensão manda
  janelas de 24 MB, as vozes de janelas diferentes saem com números diferentes,
  e é o nome por turno que as junta (98,0% no benchmark, contra 97,9% do local).
- **meet** — só as legendas, como antes.
  O valor guardado é `meet` também para uma reunião do Teams: quer dizer "as
  legendas do site".

Antes dessas três vale a **transcrição que já diz quem falou**
(`builtInSpeakers`, em `lib/settings.js`): modelos como o Scribe v2 e o MAI
Transcribe devolvem o falante de cada palavra (`words[].speaker`). Aí a reunião
vai comprimida em Ogg Opus (`lib/opus-ogg.js`, WebCodecs), inteira ou em pedaços
iguais de até 40 min (`planPieces`, em `lib/stt-api.js`), e as vozes saem da
própria resposta: a Sessão registra `diarization: "transcription"`. O método
escolhido em "Quem falou" só entra se a resposta vier sem as vozes. Os pedaços
se sobrepõem 30 s, cada um fica com as palavras que começam no seu lado do meio da
sobreposição (sem horário por palavra, com as linhas), e as vozes de um pedaço são casadas com as do outro por
`linkWindowVoices`. O Scribe devolve um segmento único para o áudio todo, então
as linhas são montadas pelas palavras (`linesFromWords`): fecham quando muda
quem fala, numa pausa de 1,2 s, no fim de uma frase com mais de 4 s, ou aos 30 s.

O pedido à API é negociado (`postNegotiated`): ele sai completo (`verbose_json`,
horário por palavra, `diarize=true` quando é o caso), e um erro 400 que diga o
que o modelo não aceita faz o pedido ser refeito sem essa parte, valendo para o
resto da transcrição. Sem horário por palavra, um nome por Trecho; só com texto,
um Trecho por pedaço. O que cada modelo do OpenRouter aceita está em
`docs/modelos-openrouter.md`.

Uma voz é anônima. Quem dá o nome é `nameVoices` (`lib/align.js`): cruza os
intervalos de cada voz com os das legendas e fica com o nome que mais coincide
(1:1, guloso). Antes, descobre o **atraso da legenda**, testando uma grade de
0 a 2,5 s e escolhendo o que mais casa. Voz sem nome vira "Pessoa N";
voz que o modelo partiu em duas herda o nome da pessoa que cobre a maior parte
dela.

Por cima do nome da voz vale o nome do **turno** (`turnIntervals`): um turno
(intervalo contínuo de uma voz) fica com o nome da legenda que cobre pelo menos
metade dele. Isso conserta o caso em que o modelo junta duas pessoas numa voz
só, o que acontece em reunião com muita gente.

**Cada Trecho sai com um nome só.** Com diarização e horário por palavra
(`words` nos trechos, pedidos à API com `timestamp_granularities[]=word`), o
Trecho é partido onde quem fala muda: cada palavra fica com o turno que a
contém, ou com o mais perto até 2 s. Sem horário por palavra (motor local), o
nome é o do turno que mais cobre o Trecho. Só com legendas, sem diarização,
também vale um nome por Trecho, sem partir por palavra, porque o horário das
legendas é impreciso demais para isso.

Medido em nov/2026 contra as transcrições do Gemini do próprio Meet: 4
reuniões, ~30 mil palavras com o nome de quem falou, alinhadas ao áudio.

| Atribuição | Palavras com o nome certo |
|---|---|
| Antes: todo mundo que se sobrepõe ao Trecho ("Ana + Bruno") | 86,5–87,5% |
| Só legendas, um nome por Trecho | 94,7% |
| Nemotron + nome por turno, sem horário por palavra | 94,9% |
| Nemotron + nome por turno + partido por palavra | 97,9% |

Até 23/10/2026 a leitura do DOM do Meet estava quebrada: em reunião de grupo,
60–98% dos inícios de fala chegavam em rajada, com todo mundo "começando a
falar" no mesmo instante. Era de lá que vinham as linhas com 3 a 7 nomes.
Gravações dessa época não têm nome confiável por nenhum método.

O resultado substitui os intervalos das legendas em `attachSpeakers`. Se a
diarização falhar (ou não devolver nenhuma voz), a Sessão registra o erro (`diarizationError`) e o alinhamento volta a usar
só as legendas. A transcrição nunca se perde por causa da diarização.

Um Trecho sem voz do modelo sobre ele herda, ao ser exibido, o nome do vizinho
mais próximo do mesmo turno (`resolveSpeakers`, em `lib/transcript.js`). Se o
turno inteiro ficou sem voz, não há de quem herdar, e o Trecho sairia "Não
identificado", mesmo com a legenda dizendo quem falava; uma apresentação inteira
pode sair assim. Para esses Trechos, as legendas, com o atraso descontado, são a
reserva (`fallbackIntervals`).

Antes da reserva, o horário do Trecho é conferido. O motor local às vezes devolve
um Trecho com o horário espremido (dezenas de palavras com início e fim no mesmo
segundo), e esse instante pode cair num silêncio entre turnos. Com mais de 6
palavras por segundo, o horário é reconstruído a 3 palavras por segundo, sobre o
silêncio seguinte e depois o anterior (`speakingSpan`).

As duas regras só valem para o Trecho que sairia "Não identificado". Todo Trecho
que já saía com um nome, próprio ou herdado do turno, continua com ele, e o
benchmark acima continua valendo.

O caminho por **áudio WebRTC** (`src/meet-probe.js` + `lib/diarize.js`) foi
investigado e implementado, mas é **plano B**: as legendas o tornaram desnecessário
(dão o nome certo e já resolvem o segundo plano). Ficou no repo, fora do build. Ver
[[meet-whisper-constraints]] e `docs/research/microfone-meet.md`.

### Registro do alinhamento

As entradas de "quem falou" de uma transcrição formam o **registro do
alinhamento** (`lib/alignment-record.js`): os eventos de fala das legendas, as
vozes do modelo e os trechos crus do motor. A extensão dá nome aos Trechos a
partir dele (`alignRecord`). Com **Arquivos → Dados de quem falou** ligado, ele é
salvo como `.alignment.json` ao lado do `.txt`. Fica desligado por padrão porque
repete o texto e os nomes da reunião e só serve para investigar nome trocado; o
`.gitignore` ignora esses arquivos para que não entrem no repositório por engano.

`npm run -s replay -- reuniao.alignment.json --out reuniao.txt` refaz a
transcrição com o `align.js` do checkout, pela mesma `alignRecord`, sem navegador
e sem rodar modelo. Sem mudança no código, a saída é igual ao `.txt` salvo,
inclusive o horário de início, que usa o fuso guardado no registro. Com uma
mudança, a diferença entre os dois mostra o efeito dela naquela reunião.

## Entrega

O envio da transcrição pronta a um servidor do usuário (`lib/delivery.js`). Só o
texto vai, nunca o áudio. É desligada por padrão. O contrato do pedido está em
[docs/CONFIGURATION.md](docs/CONFIGURATION.md).

Roda no service worker, que tem as configurações, o banco e a rede. O estado fica
em `delivery` na Sessão, separado do `status` dela: uma entrega que falha não muda
uma Sessão pronta.

```
pending → sent
        ↘ failed
```

O pedido é gravado como `pending` antes de sair, e um alarme tenta de novo enquanto
houver algum. `failed` é a recusa que não passa sozinha (chave ou endereço errado):
só volta a `pending` pelo botão do popup ou por uma transcrição refeita. As
entregas vão uma por vez, para que uma transcrição refeita durante o envio da
anterior não seja dada por entregue com o texto velho.

## Trecho

Um pedaço da transcrição com início, fim, texto e quem fala nele
(`speakers: string[]`). Desde nov/2026 a lista tem um nome só (ver Vozes).
Sessões antigas guardaram vários nomes, e `lib/transcript.js` ainda os escreve
como `"Ana + Bruno"`. O motor remoto pode trazer `words` (horário por palavra),
que só servem para partir o Trecho e não são salvos.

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

Escolher `api` desmente o "LOCAL" estampado no popup. O selo então passa a dizer
"API" — se a garantia deixou de valer, a interface tem que parar de prometê-la.

## Configurações

O que o usuário escolhe e o sistema obedece (`lib/settings.js`): o Motor, o modelo,
a credencial e o idioma. Ficam em `chrome.storage.local`, nunca em `sync` — uma API
key sincronizada subiria pra conta Google e desceria em toda máquina onde ele logar.

O offscreen, onde a transcrição e o salvamento automático rodam, só tem
`chrome.runtime`. Lá, `getSettings` pede as configurações ao service worker
(mensagem `getSettings`), que só as entrega a páginas da extensão. Essa checagem é
uma camada a mais: os content scripts leem o `chrome.storage.local` direto, então a
API key continua ao alcance deles. Se o pedido falhar, ou se o service worker não
conseguir ler o storage, a leitura falha: cair no padrão faria a transcrição
ignorar, sem aviso, o Motor, o modelo e o salvamento automático escolhidos.

O idioma é um campo só, com duas traduções: o transformers.js quer o nome por
extenso (`portuguese`), a API quer ISO-639-1 (`pt`) e responde 400 se receber o nome.

## Gravação muda

Uma gravação pode perder uma fonte com a reunião de pé. Os outros seguem
ouvindo você, mas o arquivo não. A testemunha são as **legendas**: o Google só
legenda o áudio que recebeu, então "a legenda diz que fulano falou" prova que
havia voz. `lib/silence.js` cruza isso com o nível de cada ramo da gravação,
medido pelo probe uma vez por segundo:

- sua fala (legenda com o seu nome, `selfName`) e o ramo do **mic** em silêncio
  por 20 s → o background manda o probe religar o mic e, se continuar, avisa
  "Sua voz não está sendo gravada";
- fala dos outros e o ramo **remoto** em silêncio → avisa "O som da reunião não
  está sendo gravado".

Silêncio aqui é abaixo de -60 dBFS. Fala de verdade passa de -45, e o chão de
ruído de um mic vivo fica perto de -85. São precisos 3 inícios de fala na janela,
e o aviso só sai depois de 3 checagens seguidas, com uma a cada ~5 s. Só na
gravação pela página (modo `page`), onde o probe mede os ramos.

## Microfone

A escolha de qual mic gravar é de domínio, não de UI, porque tem um custo real:
usar o mic de um fone **Bluetooth** força o fone pro perfil HFP (mono, qualidade
de chamada) e derruba a *sua escuta* da reunião inteira. A transcrição não sofre
— o Whisper trabalha em 16 kHz de qualquer jeito.

Por isso a preferência (`lib/mic.js`) é: o que o user escolheu → o **embutido**
(mantém o fone em A2DP) → qualquer um que não seja Bluetooth. Nunca o alias
`default` do sistema, que pode ser justamente o fone.

Na **gravação pela página** (modo `page`) não há escolha: o ramo do mic é o próprio track que o Meet
transmite (`capture-probe.js`), sem clone, e ele **segue o sender**. O Meet troca
o track quando o device muda (escolhido na reunião, ou porque o padrão do
sistema mudou), ao reconectar ou ao soltar o mic. A versão anterior clonava o
track uma vez, no começo, e ficava presa nele. Em 09/11/2026 a reunião inteira
saiu sem a voz de quem gravava (16 min de fala), enquanto o Meet seguia
transmitindo. O mudo vem no próprio track: desabilitado pelo Meet, ele soa como
silêncio. Sem track de envio no começo, cai num `getUserMedia` próprio e troca
pro track do Meet assim que ele aparecer. Um track que segue vivo mas que o Meet parou de
transmitir sai do ramo: a gravação não pega o que a reunião não ouve.

No **Teams** o probe é o mesmo, com uma regra a mais para o som dos outros. O
Teams entrega a reunião num mix só, num track cujo id (ou o do stream) começa
com `mainAudio`, e manda junto outro track que já está dentro desse mix. Somar
os dois dobraria cada palavra, então, existindo o mix principal, só ele entra
na gravação. Os outros ficam sendo medidos: se o principal ficar calado por 20 s
enquanto eles têm som, entram todos. O mudo vale também pelo botão do microfone
(`micMuted`), porque não se sabe como o Teams muta o track.

## Painel

A telinha da extensão dentro da página da reunião, nos dois sites. Aparece
sozinha quando a call fica de pé (o mesmo sinal do heartbeat) e substitui os
avisos cinzas que pediam o clique no ícone. Em Configurações, "Painel na
reunião" (`panelMode`) liga (`side`, o padrão) ou desliga (`off`) o painel. A
chave antiga `inCallPanel` migra sozinha: `false` vira `off`, o resto vira
`side`, inclusive o `float` de uma versão que teve cartão flutuante.

**Ao lado** é uma coluna de 320 px na borda direita, da altura da janela, com
o site **empurrado** para a largura que sobra. É a única forma do painel
aberto.

Empurrar o site (`lib/dock.js`) é a parte frágil, porque é mexer no layout de
uma SPA de terceiros. Três regras a contêm:

- O que cada site precisa mora no adapter dele (`DOCK` em `lib/meet.js` e
  `lib/teams.js`): os seletores do palco e dos quadros e a lista ordenada de
  **técnicas**, cada uma um punhado de regras CSS. Uma lista genérica de
  reserva fica no `dock.js`. A primeira técnica dos dois sites é "a caixa": o
  `body` vira o bloco de referência de tudo (`contain: layout`), já na largura
  reduzida, e a raiz que o site dimensiona por JS (`#yDmH0d` no Meet, `#app` no
  Teams) passa a seguir o body.
- Tudo que entra na página é **uma** folha de estilo marcada
  (`data-dither-dock`), seguida de um evento `resize` para o site refazer
  as contas. Tirar a folha desfaz tudo. Ela sai quando o painel é recolhido ou
  fechado, quando ele some com o fim da call, quando a opção muda, em tela
  cheia e quando a extensão é recarregada.
- Cada técnica é **conferida medindo** (`measurePage` e `judge`), dois quadros
  e 250 ms depois de aplicada: nenhum elemento do site em pontos da faixa da
  coluna, o documento sem rolagem lateral, o palco, os vídeos e os quadros
  terminando antes da coluna, e nenhum quadro passando a sobrar do próprio pai
  (o sinal de um site que calcula os quadros pela janela). Reprovou, desfaz e
  tenta a próxima. Sem nenhuma que passe, a primeira fica aplicada assim
  mesmo e a coluna aparece do mesmo jeito: o painel é sempre a barra lateral,
  e uma medida que reprova pode ser só a medida errando. Aí parte da call pode
  ficar por baixo da coluna, e recolher resolve. Na primeira tentativa a coluna
  espera a medida escondida. A conferência se repete um segundo depois, a cada
  mudança de tamanho da janela e quando o palco muda de largura (o site abriu
  o chat ou a lista de pessoas).

Não fica ao lado: em tela cheia (some, e volta depois) e recolhido (a
pílula). `presentation` decide.

Mostra um estado e um botão por vez: "Pronto" e Gravar, "Gravando" com o relógio
e Parar, "Transcrevendo" com a barra quando o progresso é conhecido, "Pronta" e
Ver transcrição, "Falhou" e Tentar de novo, "Gravada" e Transcrever (transcrição
automática desligada). Gravando, lista quem já falou, com quem fala agora em
destaque e na frente da lista. Recolhe para uma pílula (a marca, o ponto do
estado e o relógio, ou "Pronta" e "Falhou"). A pílula é arrastada na vertical,
colada à borda direita ou à esquerda; a coluna não se move. Tudo fica em
`chrome.storage.local` (`panelUi`).

O "Gravar" parado sempre diz o motivo na linha de estado: "Iniciando" (o clique
ou o início automático a caminho), "Outra aba gravando". Quando o navegador
recusa gravar sem o clique no ícone, o botão sai e fica "Use o ícone" até uma
gravação começar na aba. Se a gravação for sair pelo tabCapture sem a permissão
de microfone da extensão, o painel não grava e abre a aba de permissão, como o
clique no ícone.

A página só mostra a Sessão que ela mesma viu ser gravada: o background nem
sempre fica sabendo que a página morreu, e uma aba recarregada não herda a
"Pronta" de uma reunião antiga.

Depois que a call termina, o painel só fica enquanto há o que mostrar da Sessão
recém-gravada naquela aba, e o usuário pode fechá-lo. Sem gravação, some com a
call. Quando outra call começa na mesma aba, a Sessão da anterior sai dele.

São quatro peças. `lib/panel-model.js` decide, sem DOM, o que mostrar.
`lib/dock.js` decide a apresentação e empurra o site. `src/panel.js`
desenha, num Shadow DOM fechado pendurado no `<html>`, sem `innerHTML` (os dois
sites exigem Trusted Types) e com as fontes da extensão pela FontFace API. O
background conta à aba o que ela precisa (`tabStatus`): gravando ou não, desde
quando, a última Sessão gravada ali, o estado e o progresso dela. Isso vai na
resposta do heartbeat e num aviso `panelState` a cada mudança, porque o
heartbeat se cala fora de call. É memória, espelhada em `storage.session`; o
IndexedDB só é lido quando uma transcrição termina.

O clique em Gravar não é um gesto para o `tabCapture`: o pedido vai com
`gesture: false` e o roteador grava pela página (modo `page`). Se nem isso dá,
a linha de estado mostra o erro curto por alguns segundos ("Use o ícone").

O painel **não foi conferido numa reunião de verdade** do Meet nem do Teams, só
na página de mentira de `scripts/screenshots.cjs`, que imita o que se sabe do
layout do Meet (raiz com largura em pixels escrita por JS, quadros posicionados
por JS, elementos `position: fixed`). Isso vale em dobro para o empurrão: as
técnicas vêm do código de outras extensões e de um retrato do DOM, e não se
sabe se o Meet calcula os quadros pela largura do palco ou pela da janela, nem
como é o palco de uma call no Teams. Se o empurrão não servir num dos sites, o
que se vê lá é a coluna por cima da borda direita da call, e o console da
página diz qual medida reprovou cada técnica (`[dither] painel ao lado:`).

## Seam

A fronteira entre os quatro contextos da extensão (background, offscreen,
content, popup/viewer). Eles não compartilham memória: conversam por mensagens
`{ target, type, ... }` através de `lib/bus.js`.

Falha de entrega é normal aqui — o service worker dorme, o offscreen ainda não
existe, a aba fechou. Por isso o bus devolve `null` em vez de estourar, e avisa
no console.
