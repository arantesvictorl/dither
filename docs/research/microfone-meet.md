# Microfone, Bluetooth e "gravar o que a reunião ouve"

> Pesquisa contra fontes primárias (specs, docs de fabricante, código do Chromium,
> implementações open source). Data: 2026-07-13.
> Tudo que não consegui confirmar está isolado na seção
> [O que eu não consegui confirmar](#o-que-eu-não-consegui-confirmar) — não infira
> nada a partir do que não está lá.

---

## Resumo executivo

**Questão 1 — dá pra usar o mic do fone Bluetooth sem perder o A2DP?**

**Não, hoje, neste stack (Chrome + macOS + AirPods).** A exclusividade A2DP ⟷ HFP é
uma propriedade do Bluetooth *Classic*, não um bug do macOS nem do Chrome: A2DP é um
perfil **só de saída**, e capturar microfone exige HFP, que é mono e de qualidade de
chamada. Quem resolve isso é o **LE Audio** (LC3), e o Windows 11 já entrega
exatamente isso — mas **não achei nenhuma declaração da Apple de que macOS ou AirPods
falem LE Audio**, e o Chrome não tem alavanca nenhuma sobre perfil Bluetooth no macOS.
A Apple lançou em 2025 um `bluetoothHighQualityRecording` que parece resolver
("high-quality audio for **input and output** routes"), mas ele é **API de
AVAudioSession/AVCaptureSession com disponibilidade declarada só para iOS/iPadOS 26** —
e o Chrome não usa AVAudioSession. Então: **para esta extensão, hoje, o custo do HFP é
inevitável se o mic for o AirPods.**

**Mas a pergunta que importa (item 5) se confirma:** o perfil Bluetooth é função do
**estado de uso do microfone**, não de quantos clientes o usam. Se o Meet já está com o
AirPods aberto como microfone, **o fone já está em HFP** — a escuta do usuário já está
degradada, a call inteira, esteja a extensão gravando ou não. Nossa extensão abrir o
**mesmo device** adiciona **degradação zero**: o custo já foi pago.
→ **Isso torna a regra atual do `lib/mic.js` errada nesse cenário.** O default certo é
"**use o mesmo mic que o Meet está usando**", não "prefira o embutido". Preferir o
embutido quando o Meet já está no AirPods é o pior dos mundos: o usuário paga o HFP
(porque o Meet o forçou) **e** grava com um microfone pior.

**Questão 2 — gravar exatamente o que a reunião ouve:**

O **hook de `RTCPeerConnection` num content script `world: "MAIN"`** é viável no Meet e
é a única opção que resolve os dois problemas de uma vez: pega a track que o Meet
transmite (respeita mute, já vem com a supressão de ruído do Meet) e, por construção,
usa o mesmo device — custo Bluetooth zero. A CSP do Meet **não bloqueia** um content
script MAIN declarado no manifest (ela bloqueia o truque antigo de injetar
`<script src=…>`, por Trusted Types). O preço é que `MediaStreamTrack` não atravessa o
seam, então áudio precisa virar bytes (`MediaRecorder` → Blob, ou
`MediaStreamTrackProcessor` → PCM) e o `chrome.runtime` **serializa em JSON**, não em
structured clone.

**Recomendação:** fazer em duas fases. Fase 1 — um **probe MAIN world que só manda
metadados** (o *label* do mic que o Meet abriu + eventos de mute), mantendo a
arquitetura atual (offscreen abre o mesmo mic, `GainNode` faz o gate). Resolve os dois
problemas do usuário com o menor raio de mudança. Fase 2 (opcional) — mover a captura
do mic para a sender track do Meet, se a supressão de ruído do Meet valer a
complexidade. Detalhes em [Recomendação para este código](#recomendação-para-este-código).

---

## Questão 1 — Bluetooth: o mic do fone sem perder o A2DP?

### 1.1 A restrição é intrínseca ao Bluetooth Classic

Sim. E a fonte mais explícita que achei é a documentação de driver da Microsoft —
que descreve o mecanismo exato, incluindo **o que dispara a troca de perfil**:

> "Bluetooth Classic audio supports stereo audio playback over the Advanced Audio
> Distribution Profile (A2DP) and mono playback and capture over the Hands-Free
> Profile (HFP)."
>
> "**A2DP only supports audio output from the host to the audio device. When audio
> capture (for example, voice capture using the microphone in the audio devices) is
> used, it's necessary to use HFP instead.**"
>
> "**When audio is streamed to the hands-free output, or an application opens the
> hands-free microphone input, regardless of if content is also being streamed to the
> Stereo output, the device switches into HFP mode, and any audio streaming to the
> stereo output is discarded.**"
>
> — [Bluetooth Classic Audio — Windows drivers, Microsoft Learn](https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/bluetooth-classic-audio)

E o HFP tem só dois modos, ambos mono:

| Modo | Sample rate | Codec |
| --- | --- | --- |
| Narrowband speech | 8 kHz | SBC/CVSD |
| Wideband speech (mSBC) | **16 kHz** | mSBC |

— mesma página da Microsoft, tabela "Terminology and prerequisites".

O lado da Apple diz a mesma coisa com outras palavras. Nas opções de categoria do
`AVAudioSession`:

> **`allowBluetoothA2DP`**: "A2DP is a **stereo, output-only profile** intended for
> higher bandwidth audio use cases, such as music playback." … "Audio sessions using
> the `multiRoute` or **`record` categories implicitly clear this option**."
> — [Apple Developer — allowBluetoothA2DP](https://developer.apple.com/documentation/avfaudio/avaudiosession/categoryoptions-swift.struct/allowbluetootha2dp)
>
> **`allowBluetoothHFP`**: "An option that makes Bluetooth **Hands-Free Profile (HFP)**
> devices available for **audio input**." … "You can use this option only with the
> `record` and `playAndRecord` categories."
> — [Apple Developer — allowBluetoothHFP](https://developer.apple.com/documentation/avfaudio/avaudiosession/categoryoptions-swift.struct/allowbluetoothhfp)

Ou seja: a Apple, na própria API, trata "gravar" como algo que **limpa
automaticamente** a possibilidade de A2DP. Não é escolha do app.

⚠️ **Ressalva de fonte:** eu **não li** os PDFs das specs A2DP/HFP nem o Core Spec do
Bluetooth SIG (estão atrás de aceite de licença). A afirmação "A2DP e HFP são
mutuamente exclusivos" **não é uma frase literal das specs de perfil** — é uma
consequência do rádio (o link SCO/eSCO do HFP reserva slots e estrangula o ACL do
A2DP) e de como host e headset implementam. As duas fontes acima são de **fabricantes
de stack** (Microsoft, Apple), não do SIG. Trato isso como confirmado *na prática*, não
*na letra da spec*.

### 1.2 LE Audio + LC3: qual o suporte REAL em 2026

O LE Audio é a resposta certa para o problema — e o Windows já provou:

> "LE Audio replaces A2DP and HFP with flexible new profiles that use a **single profile
> for both media playback and voice**." … "Windows 11 allows Bluetooth Low Energy (LE)
> Audio devices to **play in high quality stereo while using the microphone**."
> — [Bluetooth Low Energy (LE) Audio — Windows drivers, Microsoft Learn](https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/bluetooth-low-energy-audio)

O Bluetooth SIG descreve o LC3 e o Multi-Stream Audio, mas — **importante** — na página
oficial de LE Audio **não achei** nenhuma frase do SIG afirmando explicitamente que o
Classic Audio não consegue fazer áudio de alta qualidade e microfone ao mesmo tempo. O
SIG fala do que o LE Audio *habilita*, não do que o Classic *falha*.
([Bluetooth SIG — LE Audio](https://www.bluetooth.com/learn-about-bluetooth/recent-enhancements/le-audio/))

**Suporte real, por plataforma:**

| Plataforma | LE Audio / LC3 hoje | Fonte |
| --- | --- | --- |
| **Windows 11** | **Sim.** Stereo em alta qualidade **com** o mic ativo. | [MS Learn — LE Audio](https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/bluetooth-low-energy-audio) |
| **macOS** | **Não confirmado — presumo que não.** Não achei **nenhuma** declaração da Apple (docs, newsroom, release notes) de que macOS fale LE Audio. | — |
| **AirPods** | **Não confirmado.** Nenhuma declaração da Apple. O que existe é imprensa e especulação. | — |
| **Chrome/Chromium (macOS)** | **Irrelevante.** O Chrome **não escolhe** perfil Bluetooth no macOS — quem escolhe é o SO, disparado por "um app abriu o input". Não há flag nem constraint. | ver §1.4 |

### 1.3 macOS + AirPods: mSBC, e o que mudou em 2025/2026

Aqui tem uma novidade real, e ela é a coisa mais promissora que encontrei — mas ela
**não chega até nós**.

Em junho/2025 a Apple anunciou "studio-quality audio recording":

> "AirPods 4, AirPods 4 with Active Noise Cancellation (ANC), and AirPods Pro 2" …
> "available this fall as a free firmware update with **iOS 26, iPadOS 26, and macOS
> Tahoe 26**." … "Studio-quality audio recording and improved call quality **work
> across iPhone, iPad, and Mac**, while also supporting the Camera app, Voice Memos,
> dictation in Messages, **video conferencing apps like Webex**, and compatible
> third-party camera apps."
> — [Apple Newsroom, 2025-06-09](https://www.apple.com/newsroom/2025/06/airpods-now-more-versatile-with-studio-quality-audio-recording-and-camera-remote/)

Na WWDC25 a Apple explicou que isso é uma **opção de categoria de audio session**:

> "For the AudioSession, there's a new category option, called
> **`bluetoothHighQualityRecording`**. If your app already uses the `AllowBluetoothHFP`
> option, then, by adding the high quality option, your app will use it as the default."
> … "**BluetoothHFP is a fallback** in case the input route doesn't support bluetooth
> high quality." … "your app uses **a more reliable bluetooth link that is designed
> specifically for AirPods high quality recording**." … "It is supported in both
> AVAudioSession and AVCaptureSession."
> — [WWDC25 — Enhance your app's audio recording capabilities (sessão 251)](https://developer.apple.com/videos/play/wwdc2025/251/)

E a doc da API traz a frase mais importante de toda esta seção:

> "An option that indicates to enable high-quality audio for **input and output
> routes**."
> — [Apple Developer — `bluetoothHighQualityRecording`](https://developer.apple.com/documentation/avfaudio/avaudiosession/categoryoptions-swift.struct/bluetoothhighqualityrecording)

"**input and output**" é exatamente o que o usuário quer: gravar com o mic do AirPods
**sem** derrubar a escuta. **Mas há dois bloqueios:**

1. **Disponibilidade declarada: só iOS 26.0 e iPadOS 26.0.** Puxei os metadados de
   plataforma direto da API JSON da doc da Apple
   (`developer.apple.com/tutorials/data/documentation/…/bluetoothhighqualityrecording.json`):
   `[{"name":"iOS","introducedAt":"26.0"}, {"name":"iPadOS","introducedAt":"26.0"}]`.
   **Sem macOS.** O mesmo vale para
   [`AVCaptureSession.configuresApplicationAudioSessionForBluetoothHighQualityRecording`](https://developer.apple.com/documentation/avfoundation/avcapturesession/configuresapplicationaudiosessionforbluetoothhighqualityrecording)
   (iOS 26.0 / iPadOS 26.0). Isso **contradiz** o newsroom, que diz "work across iPhone,
   iPad, and Mac". Não consegui resolver essa contradição — ver
   [lacunas](#o-que-eu-não-consegui-confirmar).
2. **Mesmo que exista no macOS, é opt-in por app, via AVAudioSession/AVCaptureSession.**
   O Chrome no macOS **não usa** AVAudioSession — usa CoreAudio/AUHAL. Não achei
   nenhum sinal de que o Chromium tenha adotado a flag. Logo, `getUserMedia` no Chrome
   **não** se beneficia disso hoje.

Sobre mSBC/wideband: o macOS usa HFP wideband (mSBC, 16 kHz) com AirPods — e note que
**isso não prejudica a transcrição**: o Whisper trabalha em 16 kHz de qualquer jeito, o
que o `CONTEXT.md` já registra corretamente. O dano é 100% na **escuta** do usuário.

**Existe algum cenário em que o mic do AirPods é usado sem derrubar o playback?**
Não, no Chrome/macOS de hoje. Não achei nenhum. (Em iOS 26 com um app nativo que opte
por `bluetoothHighQualityRecording`, aparentemente sim.)

### 1.4 Flags do Chrome / constraints de getUserMedia

**Não existe nenhuma.** Nem flag, nem constraint de `getUserMedia`, que selecione perfil
Bluetooth no macOS. O perfil é decisão do SO, disparada pelo simples ato de **abrir o
device de entrada** — como a doc da Microsoft descreve ("an application opens the input
(microphone) endpoint").

O que o Chromium faz no macOS é apenas **classificar** o device, nunca controlá-lo. Em
`media/audio/mac/audio_manager_mac.cc` o único tratamento especial de Bluetooth é
casar o device de entrada com o de saída pelo MAC address:

```cpp
// A bluetooth audio input device uniqueID is of the format
// "F3-A2-14-A9-1D-F8:input", while the corresponding output device uniqueID
// is of the format "F3-A2-14-A9-1D-F8:output".
```
— [`media/audio/mac/audio_manager_mac.cc`, `GetRelatedBluetoothDeviceIDs`](https://chromium.googlesource.com/chromium/src/+/main/media/audio/mac/audio_manager_mac.cc)

Nada de perfil. Consequência direta para o nosso código: **o gatilho do HFP somos nós**,
toda vez que `openMic()` (ou `ensurePermission()`, que faz `getUserMedia({audio:true})`)
abre um device Bluetooth. O comentário que já existe em `lib/mic.js` sobre não reabrir o
mic à toa está **certo** e é bem fundamentado.

### 1.5 A pergunta acionável: o custo já foi pago? ✅ **Confirmado**

**Sim.** A afirmação se sustenta, e a evidência mais forte é esta frase — note que ela
fala em **estado de uso do microfone**, não em número de clientes:

> "**Profile selection changes occur automatically based on microphone usage state.**
> For example, if media is playing and the device is in A2DP mode, and then the
> microphone is opened, the device switches to HFP mode. **If media continues playing
> once the microphone is closed, the device switches back to A2DP** momentarily."
>
> "Windows selects HFP instead of A2DP when any of the following scenarios are true:
> **An application opens the input (microphone) endpoint.**"
> — [Bluetooth Classic Audio — Microsoft Learn](https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/bluetooth-classic-audio)

Leia a máquina de estados: o perfil é uma **função booleana** de "o microfone está
aberto (por alguém)?". A volta pro A2DP só acontece "once the microphone is **closed**"
— ou seja, quando *nenhum* cliente o segura. Portanto:

- **Se o Meet está com o AirPods aberto como microfone, o AirPods está em HFP.** A
  escuta do usuário já está em qualidade de chamada, a call inteira.
- **Um segundo cliente abrindo o mesmo device não muda o estado** — ele já é `true`. O
  delta de degradação da nossa extensão nesse cenário é **zero**.
- Isso vale **inclusive quando ele está mutado no Meet**: o Meet não fecha o device ao
  mutar (o indicador de microfone da aba, no Chrome, continua aceso). O device fica
  aberto → HFP fica de pé → a escuta continua degradada. *(Este último ponto — "o Meet
  não fecha o device ao mutar" — é o que o teste abaixo verifica; ver
  [lacunas](#o-que-eu-não-consegui-confirmar).)*

**Corolário desagradável, e é o coração da recomendação:** hoje, quando o usuário
seleciona o AirPods como microfone **dentro do Meet**, o `lib/mic.js` escolhe o
**embutido** para gravar. Resultado: ele paga o HFP (o Meet forçou), a escuta dele já
está ruim, **e ainda por cima a transcrição usa um microfone pior** — perdendo
justamente a supressão de ruído do array de mics do AirPods, que é o motivo pelo qual
ele quer o fone. É o pior dos dois mundos, e a regra atual produz isso ativamente.

⚠️ **Ressalvas honestas:**
- A doc da Microsoft descreve **Windows**. **Não achei documento equivalente da Apple**
  descrevendo a máquina de estados de perfil no macOS/CoreAudio. A restrição física é a
  mesma e o comportamento observado no macOS é idêntico (é o comportamento que o
  próprio `CONTEXT.md` já descreve), mas isto é **inferência forte**, não citação.
- Se o Meet **fechasse** o device ao mutar, o fone voltaria pro A2DP nas pausas, e aí
  a extensão segurando o mesmo device **teria** um custo (impedir a volta ao A2DP).
  Teste abaixo.

**Teste de 30 segundos (roda no console da aba do Meet, dentro de uma call, com o
AirPods selecionado como mic no Meet):**

```js
// 1) Confirme que o Chrome ainda segura o mic quando você muta no Meet:
//    - mute no Meet e olhe o indicador de microfone da ABA (a bolinha no título/tab).
//      Se continuar aceso → o device segue aberto → HFP segue de pé.
// 2) Confirme que o AirPods está em HFP (a escuta cai): toque música em outra aba.
//    Entrou na call com o mic do AirPods → o som fica "de rádio AM". É o HFP.
// 3) Agora abra um SEGUNDO stream do MESMO device e ouça se piora mais:
const s = await navigator.mediaDevices.getUserMedia({ audio: true });
// ... escute a música por 10s ...  Se não mudou nada, o custo já estava pago. ✅
s.getTracks().forEach(t => t.stop());
```

---

## Questão 2 — gravar exatamente o que a reunião ouve

### A CSP real do Meet (medida, não suposta)

```
$ curl -sSI https://meet.google.com/
content-security-policy: script-src 'report-sample' 'nonce-…' 'unsafe-inline'
    'unsafe-eval' 'strict-dynamic' https: http:; object-src 'none'; base-uri 'self'
content-security-policy: script-src 'unsafe-inline' 'unsafe-eval' blob: data: 'self'
    https://apis.google.com https://ssl.gstatic.com …
content-security-policy: require-trusted-types-for 'script'
```

Três coisas importam:

1. **`strict-dynamic`** na primeira política → `'unsafe-inline'` e a allowlist de hosts
   são **ignoradas**. Só passa script com o *nonce* certo, ou script carregado
   dinamicamente por um script já confiável.
2. **`require-trusted-types-for 'script'`** → atribuir uma string a
   `HTMLScriptElement.src` **lança TypeError**. A spec de Trusted Types lista
   explicitamente esse sink:
   > `HTMLScriptElement` | `"src"` | `TrustedScriptURL`
   > — [W3C Trusted Types, tabela de sinks](https://www.w3.org/TR/trusted-types/)
3. Portanto **o truque clássico morreu no Meet**: um content script no mundo isolado
   que faz `document.createElement('script'); s.src = chrome.runtime.getURL(…)` para
   "entrar no MAIN world" **quebra** — em `strict-dynamic` *e* em Trusted Types.

### Opção 1 — Hook de `RTCPeerConnection` no MAIN world ⭐

**A CSP do Meet bloqueia um content script `world: "MAIN"`? Não.**

A doc do Chrome tem uma frase que, lida sozinha, sugere que sim:

> "When a content script is injected into the main world, the CSP of the page applies."
> — [Content scripts — Chrome for Developers](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)

Isso é ambíguo e, na minha leitura, quer dizer "o script **perde os privilégios de
extensão**": o que *ele* fizer depois (chamar `eval`, carregar `<script src>`, fazer
`fetch` cross-origin) passa a ser governado pela política da página, não pela da
extensão. **A injeção em si não é um check de `script-src`.** Confirmei no código do
Chromium: a injeção MAIN world é uma avaliação de script direto do C++, via
`RequestExecuteScript` no `kMainDOMWorldId` — não é um elemento `<script>` nem um
`eval()`, que são os dois pontos onde `script-src` é checado:

```cpp
    case mojom::ExecutionWorld::kMain:
      blink_world_id = blink::kMainDOMWorldId;
      break;
  }

  render_frame_->GetWebFrame()->RequestExecuteScript(
      blink_world_id, sources, injector_->IsUserGesture(), execution_option, …);
```
— [`extensions/renderer/script_injection.cc`](https://chromium.googlesource.com/chromium/src/+/main/extensions/renderer/script_injection.cc)

Configuração ([manifest content_scripts](https://developer.chrome.com/docs/extensions/reference/manifest/content-scripts)):

```json
{ "matches": ["https://meet.google.com/*"],
  "js": ["dist/meet-probe.js"],
  "world": "MAIN",
  "run_at": "document_start" }
```

`run_at: "document_start"` **não é opcional** — o hook precisa existir antes do Meet
construir as `RTCPeerConnection`. A Vexa registra exatamente isso no código deles:

> "**MUST run before the page creates its RTCPeerConnections.**" … "the extension
> installs it at `document_start` in the **MAIN world**."
> — [`Vexa-ai/vexa`, `mixed-capture-core/src/webrtc-audio-hook.ts`](https://github.com/Vexa-ai/vexa/blob/main/core/meetings/modules/mixed-capture-core/src/webrtc-audio-hook.ts)

**Como atravessar MAIN → isolated → extensão.** Você está certo: `MediaStreamTrack` não
é serializável. A spec de Media Capture não define transferência nenhuma para ele; a
transferência existe só na
[mediacapture-extensions](https://w3c.github.io/mediacapture-extensions/) e a
implementação do Chrome é restrita (transferência para *worker*, com uma allowlist de
tipos de source em `IsMediaStreamDeviceTransferrable`). **Não conte com isso.**
Então a track fica no MAIN world e você move **bytes** ou **metadados**:

| Como | Roda onde | Sai o quê | Pega no seam? |
| --- | --- | --- | --- |
| `MediaRecorder` | MAIN world | `Blob` (Opus/WebM) | `window.postMessage` ✅ (Blob é serializável por structured clone) |
| `MediaStreamTrackProcessor` | MAIN world | `AudioData` → PCM `Float32Array` | `postMessage` ✅ (ArrayBuffer é transferível) |
| `AudioWorklet` | MAIN world | PCM | ✅, mas exige `addModule(url)` → passa por `script-src` |

Sobre o `MediaStreamTrackProcessor`: **a spec e o MDN dizem que ele é só de vídeo e só
em worker** —
> "`[Exposed=DedicatedWorker]`" … "There is no WG consensus on whether or not creating a
> MediaStreamTrackProcessor from a MediaStreamTrack of kind 'audio' should be supported."
> — [W3C mediacapture-transform](https://w3c.github.io/mediacapture-transform/)

— **mas o Chromium implementa `Exposed=Window` e suporta áudio.** O IDL real:

```webidl
[ Exposed=Window ]
interface MediaStreamTrackProcessor {
  constructor(MediaStreamTrack track, optional unsigned short bufferSize);
  // This stream returns VideoFrame or AudioFrame objects.
  [CallWith=ScriptState] readonly attribute ReadableStream readable;
};
```
— [`third_party/blink/renderer/modules/breakout_box/media_stream_track_processor.idl`](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/modules/breakout_box/media_stream_track_processor.idl)
(e `media_stream_track_processor.cc` tem um `CreateAudioSourceStream()` explícito).

O **Attendee** usa exatamente isso, dentro da página do Meet:

```js
const processor = new MediaStreamTrackProcessor({ track: this.mixedAudioTrack });
const generator = new MediaStreamTrackGenerator({ kind: 'audio' });
```
— [`attendee-labs/attendee`, `bots/google_meet_bot_adapter/google_meet_chromedriver_payload.js`](https://github.com/attendee-labs/attendee/blob/main/bots/google_meet_bot_adapter/google_meet_chromedriver_payload.js)

**Armadilha do seam (importante, e não óbvia):** mesmo depois de chegar no content
script isolado, **`chrome.runtime` não carrega binário**:

> "In Chrome, the message passing APIs use **JSON serialization**. Notably, this is
> different to other browsers which implement the same APIs with the structured clone
> algorithm." … "a message … can contain any valid `JSON.stringify()` value."
> — [Message passing — Chrome for Developers](https://developer.chrome.com/docs/extensions/develop/concepts/messaging)

Ou seja: `Blob`, `ArrayBuffer` e `TypedArray` **não passam** pelo `lib/bus.js`. Duas
saídas: (a) base64 (com Opus a ~32 kbps isso é ~5 KB/s — irrelevante); ou (b) um
`<iframe>` de um `web_accessible_resource` da extensão dentro da página do Meet — o
`postMessage` para ele **é** structured clone, e lá dentro você tem `chrome.*` e o
IndexedDB da extensão. (A CSP do Meet não tem `frame-src`, então o iframe passa.)

**Riscos:**
- **Mute não encerra a track** — confirmado na spec, e é o que queremos:
  > "whenever `MediaStreamTrack` is muted or disabled (or both) the consumer gets
  > **zero-information-content**, which means **silence for audio** and black frames for
  > video."
  > — [W3C Media Capture and Streams, §4.3.1.1 Media Flow](https://www.w3.org/TR/mediacapture-streams/)

  Então se o Meet muta com `track.enabled = false` **na track que estamos consumindo**,
  nosso `MediaRecorder` grava silêncio — exatamente o comportamento desejado.
  ⚠️ Isso só vale se usarmos **o mesmo objeto track**. `track.clone()` tem `enabled`
  independente — **nunca clonar**.
- **`replaceTrack`**: o Meet pode trocar a track (ex.: ao trocar de mic). Hook em
  `RTCRtpSender.prototype.replaceTrack` resolve.
- **E2EE / Insertable Streams**: não atrapalha. O hook pega a `MediaStreamTrack` **antes**
  do encoder; qualquer transform de frames encodados acontece depois.
- **O Meet mudar de implementação**: é o risco real e permanente. Mitigação: isolar tudo
  em `lib/meet.js` (que já é, por design, "a parte do sistema que quebra sozinha") e
  ter **fallback** para o caminho atual.

**Resolve o Bluetooth?** ✅ Sim, por construção: não abrimos device nenhum.

### Opção 2 — Hook de `getUserMedia` no MAIN world

Pega o stream que o Meet abriu. Duas coisas a saber:

**Resolve o Bluetooth?** ✅ Sim — se reusarmos a track, ou se só lermos qual device o
Meet usou e abrirmos o mesmo (custo já pago, §1.5).

**Resolve o mute?** **Depende, e eu não consegui confirmar.** O Meet aplica supressão de
ruído própria no mic, o que sugere fortemente que existe um grafo Web Audio entre a
track do `getUserMedia` e a track que vai pro `RTCRtpSender` — e o mute pode estar em
qualquer ponto:
- se for `track.enabled = false` **na track do `getUserMedia`** → reusar aquele objeto
  respeita o mute ✅
- se for um `GainNode` dentro do grafo do Meet, ou `enabled=false` só na track do
  sender → reusar a track do `getUserMedia` **grava a voz mesmo mutado** ❌ (ou seja,
  reproduz exatamente o bug de hoje)

**Armadilha crítica se você só ler o `deviceId`:** `deviceId` é **por origem**.

> "It is un-guessable by other applications, and **unique to the origin of the calling
> application**."
> — [MDN — MediaDeviceInfo.deviceId](https://developer.mozilla.org/en-US/docs/Web/API/MediaDeviceInfo/deviceId)

O `deviceId` que o Meet vê (origem `https://meet.google.com`) **não é o mesmo** que o
offscreen document vê (origem `chrome-extension://…`). Passar o `deviceId` pelo seam
**não funciona**. → Passe o **`track.label`** (vem do nome do device no SO, ex.
`"AirPods Pro"`) e case por label no `listMics()` do `lib/mic.js`.

### Opção 3 — Gate pelo estado de mute lido do DOM do Meet

Simples, e é o que a indústria usa de fato. Os seletores **estáveis e independentes de
idioma** (nada de `aria-label`, que muda em pt-BR):

O **StreamDeck-Meet** (mantido pelo Pete LePage, do Google) usa:

```js
#getMicButton() {
  const sel = '[jscontroller=eB6kvd]';
  return document.querySelector(sel)?.querySelector('button[data-is-muted]');
}
#updateMicButton() {
  const newVal = button.dataset?.isMuted == 'true';   // 'true' | 'false'
}
// e observa com:
micObserver.observe(micButton, { attributeFilter: ['data-is-muted'] });
```
— [`petele/StreamDeck-Meet`, `src/MeetWrapper.js`](https://github.com/petele/StreamDeck-Meet/blob/main/src/MeetWrapper.js)
(a câmera é `[jscontroller=bwqwSd]`, mesmo padrão)

O **mutesync** (extensão comercial) usa a forma mais frouxa, `getElement("[data-is-muted]")`
e lê o atributo como `"true"`/`"false"`:
— [`mutesync/mutesync-browser-extension`, `src/js/meeting_clients/google_meet.js`](https://github.com/mutesync/mutesync-browser-extension/blob/main/src/js/meeting_clients/google_meet.js)

E, notavelmente, a **Recall.ai** — que vende isso — escolheu o gate por DOM em vez de
sinais de baixo nível no gravador desktop deles:

> "**Mute detection**: Handled by **executing JavaScript in the Google Meet tab to detect
> UI mute controls**, not by analyzing audio levels." … "I chose that approach because
> the lower-level signals were not enough."
> — [Recall.ai — How I built a botless meeting recorder from scratch](https://www.recall.ai/blog/how-i-built-a-botless-meeting-recorder-from-scratch)

**Resolve o Bluetooth?** ❌ Não, sozinho. Mas combina perfeitamente com "abrir o mesmo
device que o Meet" (§1.5), e aí resolve os dois.

**Limitações:** latência de alguns ms (MutationObserver → `lib/bus.js` → offscreen); e
não reaproveita a supressão de ruído do Meet — usamos a do WebRTC via
`noiseSuppression: true`, que já está em `CONSTRAINTS` no `lib/mic.js`. Vale lembrar que
a supressão que o usuário quer (o array de mics do AirPods) vem **do próprio fone**,
não do Meet — então abrir o mesmo device já entrega a maior parte do benefício.

### Opção 4 — Alternativas

- **AudioWorklet com gate**: equivalente funcional a um `GainNode`, com mais controle
  (ex.: ramp para não estalar). Não adiciona robustez; adiciona um `addModule()` que
  passa pelo `script-src`. **Não vale a pena** — use `GainNode.gain.setTargetAtTime()`.
- **Parar/reabrir o mic no mute**: **ruim**. Cada `stop()`/`getUserMedia()` faz o macOS
  renegociar o perfil (A2DP ↔ HFP) — churn audível para o usuário, e ainda perde os
  primeiros ms ao desmutar. Pior: como o **Meet** mantém o device aberto o tempo todo, o
  fone não voltaria pro A2DP mesmo assim. Ganho zero, custo alto.
- **Dispositivos virtuais (BlackHole / aggregate device)**: **fora de escopo.** Exige
  instalação fora do browser, e **não resolve nada do Bluetooth** — o microfone
  continua sendo o AirPods, e o HFP continua sendo forçado. Só serviria para capturar
  áudio de sistema, que já temos via `tabCapture`.

### Tabela comparativa

| Opção | Viabilidade MV3 | Robustez a mudanças do Meet | Grava só o que a reunião ouviu? | Resolve o Bluetooth? | Custo de implementação |
| --- | --- | --- | --- | --- | --- |
| **1. Hook `RTCPeerConnection` (MAIN)** | ✅ `world:"MAIN"` + `document_start`; CSP do Meet não bloqueia | ⚠️ Média — depende de o Meet usar `addTrack`/`getSenders` (é WebRTC, então sim), mas a forma pode mudar | ✅ **Exato** — é a track transmitida; mute e NS do Meet inclusos | ✅ Total (não abrimos device) | 🔴 Alto — bytes atravessam o seam, `chrome.runtime` é JSON, duas timelines de áudio pra alinhar |
| **2. Hook `getUserMedia` (MAIN)** | ✅ Mesma coisa | ⚠️ Média — `getUserMedia` é API estável, o hook é trivial | ⚠️ **Só se** o mute do Meet for `enabled=false` nessa track — **não confirmado** | ✅ Total | 🟡 Médio (reusar a track) / 🟢 Baixo (só ler o `label`) |
| **3. Gate por DOM (`data-is-muted`)** | ✅ Content script isolado, já temos um | ✅ **Alta** — `data-is-muted` é usado por projetos mantidos há anos, é independente de idioma | ⚠️ Boa aproximação — respeita o mute, mas não a NS do Meet; latência de ms | ❌ Não, sozinho (✅ combinado com "mesmo device") | 🟢 Baixo — `GainNode` no `offscreen.js` |
| **4. Parar/reabrir mic** | ✅ | ✅ | ⚠️ Sim, mas com buracos no ataque | ❌ Piora (churn de perfil) | 🟡 Médio |
| **4b. Device virtual (BlackHole)** | ❌ Fora do browser | ✅ | ❌ | ❌ | 🔴 Alto |

### Implementações reais que encontrei

| Projeto | O que faz **de fato** |
| --- | --- |
| [**Vexa**](https://github.com/Vexa-ai/vexa) (`webrtc-audio-hook.ts`) | Patcha `RTCPeerConnection`, intercepta o evento **`track`** e espelha **cada track de áudio remota** num `<audio>` escondido → captura **por participante**, não um mix. Instalado em `document_start`, MAIN world. É o exemplo canônico do hook. |
| [**Attendee**](https://github.com/attendee-labs/attendee) (`google_meet_chromedriver_payload.js`) | Mixa as tracks de áudio num `AudioContext` e passa a track mixada por **`MediaStreamTrackProcessor`** + `MediaStreamTrackGenerator` para extrair frames PCM e mandar por WebSocket. Confirma que `MediaStreamTrackProcessor` **funciona com áudio, no Window, dentro do Meet**. |
| [**StreamDeck-Meet**](https://github.com/petele/StreamDeck-Meet) | Gate/estado de mute via `[jscontroller=eB6kvd] button[data-is-muted]` + `MutationObserver`. |
| [**mutesync**](https://github.com/mutesync/mutesync-browser-extension) | Idem, `[data-is-muted]`. |
| [**Recall.ai** (gravador botless)](https://www.recall.ai/blog/how-i-built-a-botless-meeting-recorder-from-scratch) | Áudio via `SCStream` (macOS nativo), mas **detecção de mute executando JS na aba do Meet e lendo os controles de UI** — explicitamente porque "os sinais de baixo nível não bastavam". |

⚠️ **Lacuna importante:** **não encontrei nenhum projeto open source que capture a track
de saída (local/sender) do Meet.** Todos os que achei são **bots** — eles entram na call
como participante e por isso só têm interesse nas tracks **remotas**. A Opção 1 aplicada
ao *sender* é, até onde pesquisei, **território não trilhado publicamente**. Isso não a
invalida (a API é a mesma), mas significa **zero prova social** e nenhum código pronto
pra copiar.

---

## O que eu não consegui confirmar

Sendo explícito — nada aqui deve ser tratado como verdade:

1. **A letra das specs do Bluetooth SIG.** Não li os PDFs de A2DP, HFP nem o Core Spec
   (licença/paywall). A exclusividade A2DP/HFP está ancorada em docs da **Microsoft** e
   da **Apple**, não do SIG. Também **não achei** no site do SIG a frase de que o Classic
   não faz áudio HQ + mic simultâneos.
2. **A máquina de estados de perfil Bluetooth no macOS.** Não existe doc da Apple
   equivalente à da Microsoft. O claim central de §1.5 ("segundo cliente = custo zero")
   é **inferência forte** a partir da doc da Microsoft + da física do rádio + do
   comportamento observado. **Rode o teste de §1.5 antes de mudar o default.**
3. **`bluetoothHighQualityRecording` existe no macOS?** O newsroom da Apple diz que a
   feature funciona no Mac; os **metadados de disponibilidade da API dizem iOS 26 /
   iPadOS 26 apenas**. Contradição **não resolvida**.
4. **O Chrome adota `bluetoothHighQualityRecording`?** Não achei nenhuma evidência de
   que sim. Presumo que **não** (o Chrome usa CoreAudio/AUHAL, não AVAudioSession), mas
   não confirmei lendo o código de captura do Chromium no macOS.
5. **LE Audio no macOS / nos AirPods.** **Nenhuma** declaração da Apple, em nenhum
   sentido. Presumo que não, mas é presunção.
6. **Como o Meet implementa o mute** — `track.enabled = false`? `replaceTrack(null)`?
   `GainNode` dentro do grafo de supressão de ruído deles? **Isto é a pergunta que
   decide entre a Opção 1 e a Opção 2**, e não dá pra responder sem entrar numa call
   real. Probe pronto abaixo.
7. **Se o mic local do Meet aparece mesmo como uma track num `RTCRtpSender` alcançável.**
   É quase certo que sim (o Meet é WebRTC), mas **não verifiquei ao vivo**.
8. **Se o Meet fecha o device de áudio ao mutar.** Se fechar, §1.5 muda. (O indicador de
   mic da aba responde isso em 5 segundos.)
9. **Content script MAIN world na CSP do Meet** — argumentei a partir do código do
   Chromium (`script_injection.cc`), **não rodei**. É um teste de 10 minutos: um
   `world:"MAIN"` que faz `console.log` no Meet.
10. **Versão mínima do Chrome para `world` em `content_scripts`.** A página da doc que li
    não declara. (Em `chrome.scripting`, `ExecutionWorld` é Chrome 95+.)
11. **Se `AudioWorklet.addModule(blob:…)` passa na CSP do Meet.** Provavelmente sim
    (`blob:` está na 2ª política; `strict-dynamic` não bloqueia fetch iniciado por
    script), mas **não testei**. Evite — não precisamos dele.

### Probe para fechar as lacunas 6, 7 e 8

Cole **na tela de espera (green room) do Meet, antes de entrar na call** — o hook precisa
existir antes das `RTCPeerConnection`:

```js
(() => {
  const O = window.RTCPeerConnection;
  window.__pcs = [];
  window.RTCPeerConnection = function (...a) {
    const pc = new O(...a);
    window.__pcs.push(pc);
    return pc;
  };
  window.RTCPeerConnection.prototype = O.prototype;
  Object.setPrototypeOf(window.RTCPeerConnection, O);

  // Quem chama track.enabled = ...?  (é aqui que o mute do Meet aparece, se for por track)
  const d = Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, 'enabled');
  Object.defineProperty(MediaStreamTrack.prototype, 'enabled', {
    get: d.get, configurable: true, enumerable: true,
    set(v) { console.log('[probe] enabled =', v, '|', this.kind, this.id, JSON.stringify(this.label)); return d.set.call(this, v); },
  });

  const rt = RTCRtpSender.prototype.replaceTrack;
  RTCRtpSender.prototype.replaceTrack = function (t) {
    console.log('[probe] replaceTrack ->', t ? `${t.kind}/${t.id}` : null);
    return rt.call(this, t);
  };

  const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => {
    const s = await gum(c);
    window.__gum = (window.__gum || []).concat(s);
    console.log('[probe] getUserMedia', JSON.stringify(c),
      s.getAudioTracks().map(t => ({ id: t.id, label: t.label, settings: t.getSettings() })));
    return s;
  };
  console.log('[probe] instalado — agora entre na call e aperte mute/unmute algumas vezes.');
})();
```

Depois de entrar, aperte mute/unmute e rode:

```js
window.__pcs.flatMap(pc => pc.getSenders())
  .filter(s => s.track?.kind === 'audio')
  .map(s => ({ id: s.track.id, label: s.track.label, enabled: s.track.enabled,
               muted: s.track.muted, settings: s.track.getSettings() }));
```

**Como ler o resultado:**
- Log de `enabled = false` no mute, **no mesmo `id` da track do sender** → o mute é
  `track.enabled` → **Opção 1 funciona e é limpa** (grave a sender track; ela fica em
  silêncio sozinha).
- `id` da sender track **≠** `id` da track do `getUserMedia`, e **nenhum** log de
  `enabled` no mute → o Meet muta **dentro do grafo Web Audio dele**. A sender track
  ainda assim **carrega o silêncio** → Opção 1 continua correta; a Opção 2 (reusar a
  track do `getUserMedia`) **não** respeita o mute.
- `replaceTrack(null)` no mute → precisa tratar o caso (a track some), mas ainda dá.
- E o `label` da track do `getUserMedia` é **o que devemos passar pelo seam** para o
  `lib/mic.js` casar o device (lembre: `deviceId` é por origem — §Opção 2).

---

## Recomendação para este código

Na linguagem do [`CONTEXT.md`](../../CONTEXT.md): hoje o **Microfone** é uma decisão que
tomamos **sozinhos**, com uma heurística de rótulo (`classify()`), enquanto o Meet já
tomou a dele. As duas decisões brigam, e o usuário paga as duas contas. A correção de
fundo é: **o Meet é a autoridade sobre o Microfone; nós somos seguidores.**

E a **Fala** ganha um irmão: hoje "fala" vem só do indicador de mic no DOM
(`observeSpeakers`). O **mute local** é o mesmo tipo de fato — vem do DOM do Meet, é um
adapter concern — e pertence ao `lib/meet.js`, não ao `offscreen.js`.

### Fase 1 — resolve os dois problemas, raio de mudança pequeno

**1. `lib/meet.js` — novo observador de mute local** (adapter, junto do `observeSpeakers`):

```js
// [jscontroller=eB6kvd] é o container do botão de mic; data-is-muted é 'true'|'false'
// e independe de idioma (aria-label não serve: muda em pt-BR).
const MIC_BUTTON_SELECTOR = '[jscontroller="eB6kvd"] button[data-is-muted]';

export function observeLocalMute({ onChange, doc = document }) { … }
// emite { muted: boolean } a cada mudança, via MutationObserver
// com { attributeFilter: ['data-is-muted'] }
```

Fonte dos seletores: [StreamDeck-Meet](https://github.com/petele/StreamDeck-Meet/blob/main/src/MeetWrapper.js).
Mesmo tratamento defensivo que o `MIC_INDICATOR_SELECTOR` já tem (warn quando o seletor
não casa).

**2. `content.js` — repassar o mute** pelo `lib/bus.js`, exatamente como já repassa as
falas (`{ target, type }`). É o mesmo seam, mesmo padrão, mesma tolerância a falha.

**3. `offscreen.js` — gate no ramo do mic.** Já existe um `micHighpass` no ramo; ponha um
`GainNode` em série e mude o ganho com rampa:

```js
micGate = audioContext.createGain();
micSrc.connect(micHighpass); micHighpass.connect(micGate); micGate.connect(dest);
// no evento de mute:
micGate.gain.setTargetAtTime(muted ? 0 : 1, audioContext.currentTime, 0.01);
```

Isso mata o bug (b): a **Sessão** passa a conter só o que a reunião ouviu.
Nota: o ramo do `tabSrc` não é tocado — a escuta ao vivo continua intacta, como já é
hoje.

**4. `lib/mic.js` — inverter a preferência.** A regra atual está errada quando o Meet já
está no Bluetooth (§1.5). O novo `chooseMic` deve ser:

```
o que o user escolheu  →  o MESMO QUE O MEET ESTÁ USANDO  →  embutido  →  não-Bluetooth  →  o primeiro
```

E o `advice()` precisa mudar junto — hoje ele avisa `warn: true` para Bluetooth
**incondicionalmente**, o que passou a ser mentira no cenário mais comum:

- Meet **já** está no AirPods → **`warn: false`**: *"Gravando com o mesmo microfone que o
  Meet está usando (AirPods). Sua escuta já está em modo chamada por causa da própria
  reunião — a extensão não piora nada."*
- Meet está no embutido e o user pede o AirPods → **`warn: true`** (o texto de hoje está
  correto **aqui**, e só aqui).

**5. Como saber qual mic o Meet usa** — um content script `world: "MAIN"`,
`run_at: "document_start"`, que faz **só isto**: hooka `navigator.mediaDevices.getUserMedia`,
lê `track.label` do stream que o Meet abriu e manda por `window.postMessage` para o
`content.js` (mundo isolado), que repassa pelo bus.

**Metadado, não áudio** — nenhum byte de mídia atravessa o seam, o `lib/bus.js` continua
JSON e intacto. E lembre da armadilha: **mande o `label`, não o `deviceId`** (`deviceId`
é por origem — o offscreen vê outro valor). O casamento por label acontece em
`lib/mic.js`, ao lado do `classify()` que já existe.

### Fase 2 — opcional, só se a supressão de ruído do Meet valer o preço

Trocar `openMic()` pela **sender track do Meet** (Opção 1). Ganha-se: mute exato (sem
latência de DOM), a NS do Meet, e o custo Bluetooth desaparece de verdade. Paga-se:
`MediaRecorder`/`MediaStreamTrackProcessor` no MAIN world, chunks em base64 (ou um
iframe-bridge) atravessando o seam, e **duas timelines de áudio para alinhar** — o
`blobToMonoFloat32` de hoje assume um blob único e contíguo.

**Não faça a Fase 2 antes do probe.** Se o resultado mostrar que o Meet muta com
`track.enabled` na track do `getUserMedia`, a Fase 2 fica muito mais barata (basta reusar
aquela track). Se mostrar que o mute vive dentro do grafo Web Audio do Meet, a Fase 1 já
entrega 90% do valor e a Fase 2 vira só "NS melhor" — provavelmente não vale.

### O que NÃO fazer

- **Não** injetar `<script src=chrome.runtime.getURL(…)>` no Meet para entrar no MAIN
  world: quebra em `strict-dynamic` **e** em Trusted Types. Use `world: "MAIN"` no
  manifest.
- **Não** clonar a track (`track.clone()`) se for pela Opção 1: o clone tem `enabled`
  independente e você perde o mute.
- **Não** parar/reabrir o mic no mute.
- **Não** passar `deviceId` pelo seam entre a página do Meet e a extensão.
