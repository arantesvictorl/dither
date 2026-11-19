# Modelos de transcrição do OpenRouter com a extensão

Testado em 17/11/2026, com a URL `https://openrouter.ai/api/v1`. Cada modelo
recebeu, pelo próprio cliente da extensão (`lib/stt-api.js`), um trecho de 90 s
de reunião com duas pessoas falando. Os dois que separam falantes também foram
medidos em reuniões inteiras. O preço é o da lista do OpenRouter na data.

O que não foi medido: a qualidade do texto. A tabela diz se o modelo funciona e
o que ele devolve, não qual transcreve melhor.

## Dizem quem falou na mesma chamada

Com um destes, só a transcrição precisa ser configurada: a seção "Quem falou"
não é usada. A extensão os reconhece pelo nome.

| Modelo | Preço | Observação |
|---|---|---|
| `microsoft/mai-transcribe-2` | US$ 0,10/h | 98,4% dos nomes certos em 4 reuniões. 23 min de áudio em ~7 s |
| `elevenlabs/scribe-v2` | US$ 0,220/h | 98,3% dos nomes certos em 2 reuniões. Até ~45 min por chamada (66 min estourou o tempo) |
| `elevenlabs/scribe-v2-medical` | US$ 0,220/h | Aceita o pedido, mas no trecho de teste juntou as duas vozes numa só |

Dos 30 modelos de transcrição do OpenRouter, só estes aceitam o pedido de
separar falantes (`diarize=true`). Os outros respondem com erro 400, e a extensão
refaz o pedido sem ele.

## Transcrevem com horário por palavra

Funcionam com qualquer opção de "Quem falou" (modelo local, uma API de
diarização, ou as legendas), e a linha é partida onde muda quem fala.

| Modelo | Preço | Observação |
|---|---|---|
| `nvidia/nemotron-3.5-asr-streaming-multilingual-0.6b` | US$ 0,012/h |  |
| `qwen/qwen3-asr-0.6b` | US$ 0,012/h |  |
| `openai/whisper-large-v3-turbo` | US$ 0,012/h | Entre os mais baratos; o que está em uso hoje, com a diarização à parte |
| `qwen/qwen3-asr-1.7b` | US$ 0,027/h | Lento: 67 s para 90 s de áudio |
| `openai/whisper-large-v3` | US$ 0,027/h | 49 s para 90 s de áudio neste teste |
| `moondream/parakeet-ultra` | US$ 0,060/h |  |
| `nvidia/nemotron-3.5-transcribe` | US$ 0,060/h |  |
| `nvidia/parakeet-tdt-0.6b-v3` | US$ 0,060/h |  |
| `x-ai/grok-stt-2.0` | US$ 0,100/h |  |
| `mistralai/voxtral-mini-transcribe` | US$ 0,180/h |  |
| `deepgram/nova-3` | US$ 0,258/h | A API diz que separa falantes, mas recusa o pedido (`diarize`) |
| `assemblyai/universal-3-6-pro` | US$ 0,300/h |  |
| `assemblyai/universal-3-5-pro` | US$ 0,300/h |  |
| `fish-audio/transcribe-1-pro` | US$ 0,360/h |  |
| `fish-audio/transcribe-1` | US$ 0,360/h |  |
| `openai/whisper-1` | US$ 0,360/h |  |
| `google/gemini-3.5-transcribe` | por token |  |

Vários destes devolvem um trecho único para o áudio todo. A extensão monta as
linhas pelas palavras.

## Transcrevem só com horário por trecho

Recusam o horário por palavra; a extensão refaz o pedido sem ele. Cada linha
fica com um nome só, sem partir no meio.

| Modelo | Preço | Observação |
|---|---|---|
| `mistralai/voxtral-mini-transcribe-3-0` | US$ 0,210/h |  |
| `mistralai/voxtral-small-transcribe-3-0` | US$ 0,240/h |  |

## Só devolvem o texto

Não informam quando cada frase foi dita. A extensão transcreve (refaz o pedido
em `json` simples), mas cada pedaço de ~12 min vira uma linha só, e não dá para
saber quem falou. Não servem para reunião.

| Modelo | Preço | Observação |
|---|---|---|
| `mistralai/voxtral-mini-3b-2507` | US$ 0,060/h |  |
| `meta/muse-voice-transcribe-1.0` | US$ 0,180/h | Só aceita WAV; 42 s para 90 s de áudio e começou o texto em espanhol |
| `mistralai/voxtral-small-24b-2507-stt` | US$ 0,180/h |  |
| `openai/gpt-transcribe` | US$ 0,270/h |  |
| `microsoft/mai-transcribe-1.5` | US$ 0,36/h |  |
| `openai/gpt-4o-mini-transcribe` | por token |  |
| `openai/gpt-4o-transcribe` | por token |  |

## Não funcionam

| Modelo | Preço | Motivo |
|---|---|---|
| `google/chirp-3` | US$ 0,960/h | Recusa áudio com mais de 60 s por chamada |

## Limites do OpenRouter que a extensão respeita

- Upload multipart de no máximo 25 MB. A gravação original tem ~0,67 MB por
  minuto, então só passa até ~37 min. Para os modelos que dizem quem falou, a
  extensão manda o áudio em Opus mono a 24 kbps (~11 MB por hora).
- Tempo de resposta. O Scribe v2 devolveu 45 min em 44 s e estourou (erro 524)
  com 66 min numa chamada. Por isso a reunião vai em pedaços iguais de até
  40 min, e um pedaço que estoura é partido ao meio.
- O preço do `microsoft/mai-transcribe-2` aparece na lista como `0.1`, que é por
  hora, não por segundo como os outros (conferido pelo custo cobrado).
