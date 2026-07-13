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

Um intervalo em que uma pessoa está falando. Vem do indicador de microfone no
DOM do Meet, não do áudio: são **eventos de fala** (`{ ts_ms, speaker, type }`)
que o content script observa e repassa.

Falas são a única fonte de "quem falou" — se a pessoa fica mutada na reunião
inteira, o Meet não emite indicador e ela não aparece na transcrição.

## Trecho

Um pedaço da transcrição com início, fim, texto e as vozes que falam nele
(`speakers: string[]`, da que mais fala pra que menos). Vozes sobrepostas são
uma lista, não um rótulo: escrever `"Ana + Bruno"` é apresentação, e só
`lib/transcript.js` faz isso.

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
