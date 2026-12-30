# Configuração e compatibilidade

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

**Arquivos.** Com **Baixar ao terminar a reunião** ligado, os arquivos saem numa
subpasta de Downloads: o áudio (`.webm`) quando a gravação para e a transcrição
(`.txt`) quando ela fica pronta. **Dados de quem falou** acrescenta um
`.alignment.json` com as legendas, as vozes e os trechos usados para dar nome às
falas. Ele vem desligado, repete o texto da reunião e serve para investigar nome
trocado: `npm run -s replay` refaz a atribuição a partir dele (ver
[CONTEXT.md](../CONTEXT.md)).

**Envio.** Com **Enviar a transcrição a um servidor** ligado, o texto vai por HTTP
para o endereço configurado assim que a transcrição fica pronta, sem passar pela
pasta de Downloads. O áudio não vai. O Chrome pede permissão para o endereço ao
salvar. Prefira `https://`: em `http://`, o texto e a chave vão sem criptografia.

O pedido é um `POST` com `Content-Type: application/json` e, se houver chave de
acesso, `Authorization: Bearer <chave>`:

```json
{
  "format": "dither-transcript",
  "version": 1,
  "id": "id da gravação",
  "name": "Planejamento",
  "startedAt": "2026-12-30T17:30:00.000Z",
  "durationSec": 1800,
  "filename": "2026-12-30_14h30_Planejamento.txt",
  "text": "Reunião: Planejamento\nInício: …\n\n[00:00 a 00:04] Ana: …"
}
```

`filename` e `text` são os mesmos do `.txt` exportado. `name` é `null` em reunião
sem título. Para quem recebe:

- O `id` se repete quando a transcrição é refeita ou quando o envio é tentado de
  novo. Atualize a reunião em vez de criar outra.
- Qualquer resposta 2xx conta como entregue. Responda em até 20 s e processe depois.
- Sem resposta, 408, 429 e 5xx: o envio fica pendente e é tentado de novo a cada
  5 min com o navegador aberto, e também ao reabri-lo.
- Outras respostas, inclusive redirecionamento, contam como recusa. O popup mostra
  "Envio falhou" e o botão de enviar de novo.
- O pedido chega com `Origin: chrome-extension://<id da extensão>`. Um servidor que
  confere a origem precisa aceitá-la.

O botão de enviar também aparece nas reuniões gravadas antes de o envio ser ligado.

A API key fica em `chrome.storage.local`, fora da sincronização da conta Google.
Quem tem acesso ao seu perfil do Chrome consegue lê-la — use uma chave com escopo
restrito.

