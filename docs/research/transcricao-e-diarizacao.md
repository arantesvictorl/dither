# Transcrição e atribuição de locutor: o que está certo, o que está errado

Pesquisa contra fontes primárias (código do `@huggingface/transformers` instalado em
`extension/node_modules`, paper do Whisper, model cards, specs W3C/IETF, código do Chromium).
Tudo que não consegui confirmar está marcado como tal.

---

## Resumo executivo

**O que está certo hoje:**

- Usar `chunk_length_s: 30` + `stride_length_s: 5` é a única opção que o transformers.js
  oferece para áudio longo — ele **não implementa** o algoritmo sequencial da OpenAI. Não há
  escolha errada aqui, há uma limitação da biblioteca. O custo de acurácia é conhecido e pequeno
  (≈0,5 pp de WER, pelo model card do large-v3).
- A restrição de timestamp inicial (`max_initial_timestamp_index`) — uma das heurísticas do
  paper — **está ativa**, porque vem do `generation_config.json` do modelo (valor 50 = 1,0 s).
- Usar o indicador de mic do DOM em vez de diarização por áudio é uma decisão defensável: dá
  **nomes reais**, o que nenhum diarizador dá.
- `dtype: { encoder_model: "fp16", decoder_model_merged: "q4" }` + WebGPU é a configuração que
  os próprios exemplos do transformers.js usam.

**O que está errado:**

1. **Quatro dos parâmetros anti-alucinação não fazem absolutamente nada.**
   `no_speech_threshold`, `logprob_threshold`, `compression_ratio_threshold` e
   `condition_on_previous_text` **não existem no transformers.js** — são aceitos, jogados num
   objeto e descartados silenciosamente por um `pick()`. Verificado no código-fonte. Zero
   ocorrências dessas strings em todo o `src/`. `temperature: 0` também é no-op (só é lida quando
   `do_sample: true`) e `callback_function` não existe mais na v3.
2. **Deriva de relógio real e sistemática.** `startedAt` é capturado em `background.js:83`,
   *antes* de criar o offscreen, do `getUserMedia` da aba e do `openMic()` (que pode tentar
   vários devices em sequência). O áudio só começa a existir dezenas de ms a **vários segundos**
   depois. Como `align.js` usa exatamente esse `startedAt` como origem do relógio do áudio, todas
   as falas ficam deslocadas por esse Δ.
3. **Jogamos fora a informação mais confiável que temos.** Somar aba + mic num único destino
   estéreo destrói a separação "eu" vs "os outros" — separação que é *perfeita na origem* e que
   o AEC do mic (`echoCancellation: true`, `mic.js:14`) já limpa pra gente.
4. **`return_timestamps: "word"` sequer roda no modelo que usamos** — provei baixando o ONNX:
   `onnx-community/whisper-large-v3-turbo` não exporta `cross_attentions`, e ainda tem
   `alignment_heads` **errados** (copiados do large-v3 de 32 camadas; o turbo tem 4).
5. O último trecho de cada transcrição (e qualquer trecho com `timestamp[1] === null`) **perde o
   locutor** por um edge case em `align.js:106`.

**Recomendação em uma frase:** gravar aba e mic em **canais separados** (`ChannelMergerNode` →
WebM estéreo, ou dois `AudioEncoder` do WebCodecs), ancorar o relógio no primeiro chunk de áudio
em vez de no `Date.now()` do background, e apagar os parâmetros que não fazem nada — nessa ordem;
word-level timestamps (trocando pro modelo `_timestamped`) vêm depois, e diarização por áudio não
vem.

---

## (A) Chunking e parâmetros de transcrição

### A.1 Qual é o algoritmo, de fato

Existem dois algoritmos de long-form para o Whisper, e o model card do large-v3 define os dois
([README.md, seção "Chunked Long-Form"](https://huggingface.co/openai/whisper-large-v3/blob/main/README.md)):

> 1. **Sequential:** uses a "sliding window" for buffered inference, transcribing 30-second slices one after the other
> 2. **Chunked:** splits long audio files into shorter ones (with a small overlap between segments), transcribes each segment independently, and stitches the resulting transcriptions at the boundaries

E a recomendação:

> The sequential long-form algorithm should be used in either of the following scenarios:
> 1. Transcription accuracy is the most important factor, and speed is less of a consideration
> 2. You are transcribing **batches** of long audio files, in which case the latency of sequential is comparable to chunked, **while being up to 0.5% WER more accurate**

**Nós usamos o chunked — e não temos alternativa.** O `@huggingface/transformers@3.8.1` implementa
*apenas* o chunked. Prova, em `extension/node_modules/@huggingface/transformers/src/pipelines.js:1804-1906`
(`_call_whisper`):

```js
const window = sampling_rate * chunk_length_s;   // 30 s
const stride = sampling_rate * stride_length_s;  // 5 s
const jump   = window - 2 * stride;              // 20 s
// ...
chunks.push({ stride: [subarr.length, is_first ? 0 : stride, is_last ? 0 : stride], ... })
```

Cada janela tem 30 s e avança 20 s: 5 s de contexto à esquerda + 5 s à direita, descartados na
hora de montar os timestamps. A costura é feita por `findLongestCommonSequence` em
`tokenizers.js:3928` (o mesmo algoritmo do `_decode_asr` do Python). Não existe `return_segments`,
não existe `_retrieve_segment`, não existe condicionamento entre janelas — um `grep -rn
"return_segments\|_retrieve_segment"` no `src/` inteiro devolve zero.

**Trade-offs concretos:**

- **Custo de compute:** janela 30 s / salto 20 s = **1,5× de overhead** (cada segundo de áudio é
  encodado 1,5 vez em média). Com `stride_length_s: 2` cairia pra 1,15×, mas as costuras ficam
  piores. 5 s é o valor que a doc do transformers.js usa no exemplo de long-form
  (`pipelines.js:1728`).
- **Timestamps:** os do chunked são derivados dos *timestamp tokens* que o modelo emite dentro de
  cada janela, corrigidos pelo offset acumulado (`tokenizers.js:3690-3712`). Ou seja: são
  timestamps de **trecho** (granularidade de 0,02 s no papel, mas na prática o Whisper emite em
  passos grosseiros e um trecho pode ter 20-30 s). É exatamente por isso que um trecho pode
  misturar duas pessoas.
- **Acurácia:** as heurísticas do paper (§4.5) que o sequencial usa — e que o chunked não usa —
  valem ~1 ponto de WER absoluto em long-form (ver A.4).

Fontes: [`pipelines.js` (código instalado)](../../extension/node_modules/@huggingface/transformers/src/pipelines.js),
[model card do large-v3](https://huggingface.co/openai/whisper-large-v3).

### A.2 O que o large-v3-turbo é, e o que isso custa

[Model card do `openai/whisper-large-v3-turbo`](https://huggingface.co/openai/whisper-large-v3-turbo), verbatim:

> Whisper large-v3-turbo is a finetuned version of a pruned Whisper large-v3. In other words, it's
> the exact same model, except that **the number of decoding layers have reduced from 32 to 4**.
> As a result, the model is way faster, **at the expense of a minor quality degradation**.

Confirmei no `config.json` do repo ONNX que usamos: `decoder_layers: 4`, `encoder_layers: 32`,
`decoder_attention_heads: 20`, `median_filter_width: 7`.

Sobre timestamps, o model card diz explicitamente que suporta os dois níveis (`return_timestamps=True`
e `return_timestamps="word"`) — **mas isso é sobre o modelo PyTorch**, não sobre o export ONNX que
usamos. Ver A.5, que é onde mora o problema.

Sobre alucinação, o model card só repete o aviso genérico do Whisper:

> the predictions may include texts that are not actually spoken in the audio input (i.e. hallucination)

**Não encontrei nenhuma fonte primária** medindo se o turbo alucina mais ou menos que o large-v3 em
long-form, nem se os 4 decoder layers degradam especificamente os timestamps. Marcado em
"não consegui confirmar".

### A.3 Os parâmetros que não fazem nada — provado no código

`extension/src/lib/whisper.js:47-59` passa:

```js
no_speech_threshold: 0.6,
logprob_threshold: -1.0,
compression_ratio_threshold: 2.0,
condition_on_previous_text: false,
temperature: 0,
callback_function: onChunk,
```

**Os quatro primeiros não existem no transformers.js.** Rodei, no pacote instalado:

```
$ grep -rn "no_speech_threshold\|logprob_threshold\|compression_ratio_threshold\|condition_on_previous_text" src/ types/
(nenhuma saída)
```

E o caminho que os engole é este:

1. `pipelines.js:1810` — `const generation_config = { ...kwargs }` (copia tudo, inclusive lixo).
2. `pipelines.js:1881` — `this.model.generate({ inputs, ...generation_config })`.
3. `models.js:1478-1503` (`_prepare_generation_config`) — a última linha é
   `Object.assign(gen_config, pick(kwargs, Object.getOwnPropertyNames(gen_config)))`.
4. `utils/core.js:224` (`pick`) — só copia chaves que **já são own properties** do
   `WhisperGenerationConfig`.
5. `models/whisper/generation_whisper.js` — o `WhisperGenerationConfig` declara exatamente:
   `return_timestamps`, `return_token_timestamps`, `num_frames`, `alignment_heads`, `task`,
   `language`, `no_timestamps_token_id`, `prompt_ids`, `is_multilingual`, `lang_to_id`,
   `task_to_id`, `max_initial_timestamp_index`. **Nada de thresholds.**

Ou seja: descartados sem um único warning.

Detalhe extra: mesmo no `transformers` **Python** o nome certo é `condition_on_prev_tokens`, não
`condition_on_previous_text` (esse é o nome do CLI do `openai/whisper`). Então o parâmetro estaria
errado de qualquer jeito.
Fonte: [`generation_whisper.py`](https://github.com/huggingface/transformers/blob/main/src/transformers/models/whisper/generation_whisper.py) —
e a doc do HF é categórica sobre onde eles valem:

> **condition_on_prev_tokens** — *Only relevant for long-form transcription.*
> **compression_ratio_threshold** — *Only relevant for long-form transcription.* [...] temperature fallback is activated
> **logprob_threshold** — *Only relevant for long-form transcription.*
> **no_speech_threshold** — *Only relevant for long-form transcription.*

"Long-form" ali significa o algoritmo **sequencial**. Como o transformers.js não o implementa,
esses parâmetros não teriam onde agir nem se existissem.

**`temperature: 0`** é aceito (existe no `GenerationConfig` base, `configuration_utils.js:106`) mas
é **inerte**: `models.js:1445-1450` só instala o `TemperatureLogitsWarper` se `do_sample` for true,
e o default é `do_sample: false` (greedy). Então `temperature: 0` não muda nada — a decodificação já
era greedy. Não é um bug, é ruído.

**`callback_function`** também não existe mais: na v3 o streaming é via `streamer`
(`generation/streamers.js`). Um `grep` mostra que `callback_function` só aparece **dentro** da classe
`TextStreamer`, nunca como kwarg de `generate`. O `onChunk` de `whisper.js:45` é código morto (hoje
`offscreen.js:144` nem passa `onChunk`, mas a API mente).

### A.4 O que perdemos sem fallback de temperatura

O paper do Whisper, §4.5 ("Strategies for Reliable Long-form Transcription"),
[Radford et al., 2022](https://cdn.openai.com/papers/whisper.pdf), verbatim:

> First, we use **beam search with 5 beams** using the log probability as the score function, to
> reduce repetition looping which happens more frequently in greedy decoding. We start with
> temperature 0, i.e. always selecting the tokens with the highest probability, and **increase the
> temperature by 0.2 up to 1.0 when either the average log probability over the generated tokens is
> lower than −1 or the generated text has a gzip compression rate higher than 2.4**. Providing the
> transcribed text from the preceding window as previous-text conditioning when the applied
> temperature is below 0.5 further improves the performance. We found that **the probability of the
> `<|nospeech|>` token alone is not sufficient** to distinguish a segment with no speech, but
> combining the no-speech probability threshold of 0.6 and the average log-probability threshold of
> −1 makes the voice activity detection of Whisper more reliable. Finally, to avoid a failure mode
> where the model ignores the first few words in the input, we constrained the initial timestamp
> token to be between 0.0 and 1.0 second.

E o próprio paper fecha com:

> These heuristics serve as a **workaround for the noisy predictions of the model**, and more
> research would be needed to further improve the reliability of long-form decoding.

**Tabela 7 do paper** (WER médio em 7 datasets long-form, ablação incremental):

| Estratégia (cumulativa)          | WER médio |
| -------------------------------- | --------- |
| Greedy decoding only             | **11,0**  |
| + Beam search                    | 10,6      |
| + Temperature fallback           | 10,6      |
| + Voice activity detection       | 10,2      |
| + Previous text conditioning     | 10,0      |
| + Initial timestamp constraint   | 10,0      |

Traduzindo pro nosso caso: **estamos na primeira linha** (greedy, sem fallback, sem beam) —
exceto pela última heurística, que ganhamos de graça. O `max_initial_timestamp_index: 50` vem do
`generation_config.json` do `onnx-community/whisper-large-v3-turbo` (50 × 0,02 s = 1,0 s, exatamente
o que o paper pede) e o `WhisperTimeStampLogitsProcessor` é instalado sempre que
`return_timestamps` é true (`models.js:3482-3488`). O resto (~1 ponto de WER) a gente não tem.

**O que dá pra recuperar hoje:** `num_beams` **existe** e funciona no transformers.js
(`generation/logits_sampler.js:109` → `BeamSearchSampler`). Beam search sozinho vale 0,4 pp na
Tabela 7 e é a heurística que ataca justamente o *repetition looping*. Custo: ~N× o compute do
decoder (que no turbo é a parte barata — 4 camadas). **Vale medir com `num_beams: 5`.**

O fallback de temperatura, esse, é impossível sem reimplementar o loop sequencial na mão.

### A.5 `return_timestamps: true` vs `"word"` — e por que "word" está bloqueado hoje

Como o transformers.js gera word-level timestamps (`models.js:3495-3527`):

- exige `generation_config.alignment_heads`, senão **lança** ("Model generation config has no
  `alignment_heads`");
- liga `output_attentions = true` e `return_dict_in_generate = true`;
- chama `_extract_token_timestamps`, que faz **DTW sobre as cross-attentions** (mediana móvel +
  normalização + dynamic time warping), exatamente como o `openai/whisper`;
- se o output do modelo não tiver `cross_attentions`, **lança**: *"Model outputs must contain cross
  attentions to extract timestamps. This is most likely because the model was not exported with
  `output_attentions=True`."*

**Dois bloqueios reais no nosso modelo, os dois verificados baixando os arquivos:**

1. **O ONNX não exporta cross-attentions.** Baixei os últimos 300 KB de
   `onnx/decoder_model_merged_q4.onnx` dos dois repos e listei os nomes de saída do grafo:

   | repo | saídas de atenção no grafo |
   | --- | --- |
   | `onnx-community/whisper-large-v3-turbo` (o nosso) | **nenhuma** |
   | `onnx-community/whisper-large-v3-turbo_timestamped` | `cross_attentions.0` … `cross_attentions.3` |

   (Os arquivos diferem em ~60 KB — só os outputs extras, os pesos são os mesmos.)

2. **Os `alignment_heads` do nosso repo estão errados.** Comparando os `generation_config.json`:

   | repo | `alignment_heads` |
   | --- | --- |
   | [`openai/whisper-large-v3-turbo`](https://huggingface.co/openai/whisper-large-v3-turbo/blob/main/generation_config.json) | `[[2,4],[2,11],[3,3],[3,6],[3,11],[3,14]]` |
   | [`onnx-community/whisper-large-v3-turbo`](https://huggingface.co/onnx-community/whisper-large-v3-turbo/blob/main/generation_config.json) | `[[9,19],[11,2],[11,4],[11,17],[22,7],[22,11],[22,17],[23,2],[23,15]]` ← **do large-v3, 32 camadas** |
   | [`onnx-community/whisper-large-v3-turbo_timestamped`](https://huggingface.co/onnx-community/whisper-large-v3-turbo_timestamped/blob/main/generation_config.json) | `[[2,4],[2,11],[3,3],[3,6],[3,11],[3,14]]` ✅ |

   O turbo tem 4 decoder layers. Índice de camada 9, 11, 22, 23 → `_extract_token_timestamps`
   lançaria `Layer index 9 is out of bounds for cross attentions (length 4)` (`models.js:3575`).

**Conclusão:** `return_timestamps: "word"` no modelo atual **não degrada — ele quebra**. Para usar
word-level timestamps é obrigatório trocar `MODEL_ID` (`whisper.js:13`) para
`onnx-community/whisper-large-v3-turbo_timestamped`. É o mesmo padrão do exemplo oficial: o
[`whisper-word-timestamps` do transformers.js-examples](https://github.com/huggingface/transformers.js-examples/blob/main/whisper-word-timestamps/src/worker.js)
usa `onnx-community/whisper-base_timestamped`, `device: "webgpu"`, `return_timestamps: "word"`,
`chunk_length_s: 30`.

**Precisão e custo:**

- Precisão: os timestamps vêm de DTW sobre cross-attention, com `time_precision = 0.02 s`
  (`pipelines.js:1823`: `chunk_length / max_source_positions` = 30/1500). É a mesma técnica do
  `openai/whisper --word_timestamps` e a base do que o WhisperX chama de alternativa inferior ao
  forced alignment fonético
  ([WhisperX, Bain et al. 2023](https://arxiv.org/abs/2303.00747) — usa alinhamento forçado com um
  modelo de fonemas porque os timestamps do Whisper são grosseiros; isso não existe no browser).
- Custo: `output_attentions = true` força o decoder a devolver, **por token gerado**, um tensor de
  `[1, 20 heads, 1, 1500]` por camada × 4 camadas ≈ 480 KB/token em fp32. Numa WebGPU isso vira
  readback GPU→CPU a cada passo de decode. Depois vem o DTW em JS puro. **Não medi** — é o principal
  risco de performance dessa mudança e precisa de benchmark.
- **Muda o formato do output:** com `return_timestamps: "word"`, `result.chunks` deixa de ser uma
  lista de trechos e passa a ser uma lista de **palavras** (`tokenizers.js:3908-3916` — ele achata
  `chunk.words` em `new_chunks`). Ou seja, `align.js:100` e `transcript.js` teriam que reagrupar
  palavras em trechos. Não é drop-in.
- **Bug upstream que encontrei de brinde:** o Python faz `weights[..., : num_frames // 2]`
  ([`generation_whisper.py:317`](https://github.com/huggingface/transformers/blob/main/src/transformers/models/whisper/generation_whisper.py)),
  o transformers.js faz `slice(..., [0, num_frames])` **sem o `// 2`** (`models.js:3579`). Como
  `num_frames = samples/hop_length` (frames de mel) e o eixo de cross-attention tem
  `samples/hop_length/2` (frames do encoder), o corte fica 2× frouxo. Numa janela cheia de 30 s isso
  é inofensivo (o `slice` satura em 1500 — testei), mas **na última janela curta** os word
  timestamps podem escorregar pra dentro do padding. Impacto: pequeno; vale saber.

### A.6 VAD antes do Whisper

O paper já diz (§4.5) que o Whisper sozinho é um VAD ruim: *"the probability of the `<|nospeech|>`
token alone is not sufficient to distinguish a segment with no speech"*. E o WhisperX
([arXiv:2303.00747](https://arxiv.org/abs/2303.00747)) foi construído em cima exatamente disso:
abstract fala em *"prone to drifting, hallucination & repetition"* e propõe *"VAD Cut & Merge"* como
pré-segmentação. `faster-whisper` e `WhisperX` usam Silero VAD.

**No browser é viável?** Sim.
[`@ricky0123/vad-web`](https://github.com/ricky0123/vad) roda **Silero VAD** (tem tanto
`silero_vad_legacy.onnx` quanto `silero_vad_v5.onnx` no repo) via **onnxruntime-web + AudioWorklet**.

**Mas cuidado com o MV3:** o quick-start dele carrega o ORT e os assets de `cdn.jsdelivr.net` —
o que a CSP da extensão bloqueia (é o mesmo problema que `whisper.js:7-10` já resolve para o ORT do
transformers.js). Dá pra apontar `onnxWASMBasePath` e `baseAssetPath` pra `chrome.runtime.getURL(...)`,
mas é trabalho de bundling. **Alternativa mais barata:** já temos onnxruntime-web no bundle (vem com
o transformers.js) — dá pra rodar o `silero_vad_v5.onnx` direto, sem a dependência.

**Vale a pena?** Sim, mas **não é a prioridade**. Numa reunião, silêncio longo existe (gente
pensando, mudo), e é exatamente aí que o Whisper alucina. Mas: (a) o ganho da Tabela 7 pra VAD é
0,4 pp; (b) o ganho maior de um VAD aqui seria **cortar compute** (não encodar 30 s de silêncio); e
(c) hoje a gente já tem um sinal de VAD **de graça e melhor que qualquer modelo**: o indicador de
fala do Meet + (se separarmos os canais) a energia do canal do mic. Um VAD ONNX é redundante com
isso — a não ser pra pegar quem fala mutado no Meet.

---

## (B) Atribuição de quem falou

### B.1 Onde o DOM erra hoje

A fonte é `meet.js:34-35` — `.DYfzY.cYKTje` é o indicador de mic, e a ausência da classe `gjg47c`
significa "falando" (`meet.js:143`). Erros reais:

1. **Pessoa mutada no Meet não emite indicador.** Já documentado em `CONTEXT.md`. E o caso é
   *comum e crítico*: **você mesmo**. Se o user fica mudo no Meet mas o mic local está sendo gravado
   (que é o caso: `offscreen.js:34` abre o mic direto), a voz dele **entra no áudio** e **não tem
   dono**. `offscreen.js:155-157` até loga um warning sobre isso, mas não conserta.
2. **Latência/histerese do indicador.** O indicador do Meet é derivado do VAD do próprio Meet e tem
   attack/release próprios (não medi). Ele acende depois do início da fala e apaga depois do fim.
   Falas curtas ("uhum") podem nem acender.
3. **Sobreposição.** `align.js:33-48` lida bem (devolve lista ordenada por overlap), mas depende de
   os intervalos serem precisos — e eles não são (ponto 2).
4. **Tiles não renderizados.** `meet.js:166` itera `[data-participant-id]` **no DOM**. Numa reunião
   grande com layout de spotlight, participantes fora da tela podem não ter tile — logo, nenhum
   `micEl`, logo, nenhum evento. Não confirmei em que layouts isso acontece.
5. **Fragilidade.** Classes ofuscadas do Meet mudam sem aviso. `meet.js:197-202` detecta e loga,
   mas quando quebra, **a transcrição inteira fica sem locutor**.

### B.2 A pista forte: duas trilhas separadas

Hoje, `offscreen.js:42-56`:

```js
const dest = audioContext.createMediaStreamDestination();
dest.channelCount = 2;
tabSrc.connect(dest);            // aba (estéreo) → dest
micHighpass.connect(dest);       // mic (mono)   → dest
```

Pela [Web Audio API](https://www.w3.org/TR/webaudio-1.0/#MediaStreamAudioDestinationNode), o
`MediaStreamAudioDestinationNode` tem `channelCount: 2`, `channelCountMode: "explicit"`,
`channelInterpretation: "speakers"`. Duas conexões no **mesmo input** são **somadas**, e o mic mono
é *up-mixed* pra estéreo (L=R) antes da soma. Resultado: **L = tab_L + mic, R = tab_R + mic**. A
informação de quem é quem foi destruída no grafo, antes de qualquer codec.

**Isso é reversível com ~8 linhas.** O `ChannelMergerNode` é feito exatamente pra isso — spec,
verbatim:

> To merge multiple inputs into one stream, **each input gets downmixed into one channel (mono)**
> based on the specified mixing rule. An unconnected input still counts as one silent channel in the
> output. [...] There is a single output whose audio stream has a number of channels equal to the
> number of inputs.
>
> — [Web Audio API 1.0, §1.14 ChannelMergerNode](https://www.w3.org/TR/webaudio-1.0/#ChannelMergerNode)
> (`channelCount: 1`, `channelCountMode: "explicit"`)

Ou seja: a aba (estéreo) é **automaticamente** downmixada pra mono ao entrar no input 0, o mic entra
no input 1, a saída tem 2 canais, e o `MediaStreamAudioDestinationNode` (channelCount 2) recebe 2
canais → **sem up/downmix, sem soma**. Canal 0 = os outros. Canal 1 = eu.

E o AEC ajuda: `mic.js:14` já usa `echoCancellation: true`, então o áudio da reunião que vaza do
alto-falante pro mic é cancelado. O canal do mic tende a ser **só você**.

#### O MediaRecorder preserva 2 canais em Opus/WebM?

**Sim, o Chrome encoda estéreo de verdade** — não há downmix forçado pra mono. Fonte primária: o
encoder do Chromium,
[`third_party/blink/renderer/modules/mediarecorder/audio_track_opus_encoder.cc`](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/modules/mediarecorder/audio_track_opus_encoder.cc):

```cpp
// third_party/libopus supports up to 2 channels (see implementation of
// opus_encoder_create()): force |converted_params_| to at most those.
converted_params_ = media::AudioParameters(
    media::AudioParameters::AUDIO_PCM_LOW_LATENCY,
    media::ChannelLayoutConfig::Guess(std::min(input_params_.channels(), 2)),
    kOpusPreferredSamplingRate, kOpusPreferredFramesPerBuffer);
// ...
opus_encoder_ = opus_encoder_create(converted_params_.sample_rate(),
                                    converted_params_.channels(),
                                    OPUS_APPLICATION_AUDIO, &opus_result);
// ...
const opus_int32 bitrate = (bits_per_second_ > 0) ? ... : OPUS_AUTO;
opus_encoder_ctl(opus_encoder_.get(), OPUS_SET_BITRATE(bitrate));
```

Dois canais entram, dois canais são encodados, e o `audioBitsPerSecond: 96_000` de
`offscreen.js:60` vira `OPUS_SET_BITRATE(96000)`.

#### E o *coupled stereo* do Opus — há vazamento entre canais?

Aqui é onde é preciso ser preciso. [RFC 6716](https://www.rfc-editor.org/rfc/rfc6716.txt) diz que o
CELT tem **três** modos de estéreo (§5.1.5... texto em "When coding a stereo signal"):

> - **mid-side stereo**: encodes the mean and the difference of the left and right channels,
> - **intensity stereo**: only encodes the mean of the left and right channels (**discards the difference**),
> - **dual stereo**: encodes the left and right channels separately.

O modo perigoso é o **intensity stereo** — ele literalmente joga fora a diferença entre os canais,
o que colapsaria "eu" e "os outros" num só. **Mas ele só é usado a partir de uma banda de frequência
que depende do bitrate.** RFC 6716, §5.3.5, Tabela 66 ("Thresholds for Intensity Stereo"):

| bitrate (kbit/s) | primeira banda com intensity stereo |
| --- | --- |
| < 35 | 8 |
| 35-50 | 12 |
| 50-68 | 16 |
| 84-102 | **19** |
| 102-130 | 20 |
| > 130 | **disabled** |

A 96 kbps (o nosso), intensity stereo só entra a partir da **banda 19** — as bandas mais altas do
CELT, bem acima dos 8 kHz que importam (o Whisper trabalha em 16 kHz → Nyquist 8 kHz, e
`whisper.js:65` já decodifica a 16 kHz). Abaixo disso o codec usa **mid-side** ou **dual**, e o RFC
é explícito sobre o mid-side:

> Because CELT applies mid-side stereo coupling **in the normalized domain**, it does not suffer from
> important stereo image problems **even when the two channels are completely uncorrelated**. For this
> reason, it is always safe to use stereo coupling on any audio frame.

Mid-side é uma transformada invertível: o que "vaza" é **ruído de quantização**, não o sinal do outro
canal. A 96 kbps, isso deve estar dezenas de dB abaixo — mas **não achei um número medido em fonte
primária**, então: *a decisão "qual canal tem mais energia" com margem (ex.: 6-10 dB) deve ser
robusta, mas isso precisa de um teste empírico antes de virar produção.*

**Um risco extra, este documentado:** RFC 6716 §2.1.2 —

> In some cases, it is desirable to encode a stereo input stream in mono (e.g., because the bitrate is
> too low to encode stereo with sufficient quality). The number of channels encoded can be selected in
> real-time, but **by default the reference encoder attempts to make the best decision possible given
> the current bitrate**.

Ou seja: **em bitrate baixo o encoder pode decidir colapsar pra mono sozinho.** A 96 kbps isso é
improvável, mas é mais uma razão pra fixar `audioBitsPerSecond` explicitamente (já fazemos) e
**verificar `AudioBuffer.numberOfChannels === 2` no decode** antes de confiar na separação.

#### As alternativas, em ordem de robustez

| Abordagem | Sincronia | Risco |
| --- | --- | --- |
| **1. `ChannelMergerNode` → 1 MediaRecorder estéreo** (WebM/Opus) | **Perfeita por construção** — um único encoder, um único timeline, mesmos frames | Acoplamento estéreo do Opus (baixo a 96 kbps, mas não zero). Mudança mínima: ~8 linhas em `offscreen.js` + ler os 2 canais em `blobToMonoFloat32` |
| **2. Dois MediaRecorders independentes** (um por `MediaStreamAudioDestinationNode`) | **Ruim.** Não há relógio comum exposto. `recorderA.start()` e `recorderB.start()` acontecem em ticks diferentes; o Opus do Chrome ainda faz `converter_->PrimeWithSilence()` por encoder. Offset de dezenas de ms, sem jeito de medir | Codec 100% independente (zero vazamento), mas troca um risco por outro pior |
| **3. WebCodecs: `MediaStreamTrackProcessor` + 2× `AudioEncoder`** | **Boa.** Cada `AudioData` carrega *"the presentation timestamp, **in microseconds**"* ([WebCodecs, §AudioData.timestamp](https://www.w3.org/TR/webcodecs/#dom-audiodata-timestamp)) — dá pra alinhar as duas trilhas explicitamente | Só Chrome/Edge (`MediaStreamTrackProcessor`, [W3C mediacapture-transform](https://www.w3.org/TR/mediacapture-transform/)) — mas somos uma extensão do Chrome, então tanto faz. Mais código |
| **4. Um `AudioWorkletNode` com 2 inputs → PCM cru** | **Perfeita e explícita.** `AudioWorkletNodeOptions.numberOfInputs` é configurável ([Web Audio §AudioWorkletNode](https://www.w3.org/TR/webaudio-1.0/#AudioWorkletNode)); `process(inputs, ...)` entrega os dois inputs **no mesmo render quantum**, sample-aligned por definição | Volume: PCM 16 kHz Int16 × 2 canais ≈ 64 KB/s → ~230 MB/h no IndexedDB. Exige resample no worklet. Sem codec = zero vazamento |

**Minha recomendação:** comece pela **1** (custo quase zero, resolve o problema em 99% dos casos) e
valide empiricamente o vazamento com um teste: toque um tom só no canal da aba, meça a energia no
canal do mic depois do round-trip MediaRecorder → `decodeAudioData`. Se o isolamento for > 20 dB,
está resolvido. Se não, vá pra **3** ou **4**.

**O que isso te dá, combinado com o DOM:**

- canal do mic = **eu**, com certeza absoluta, **inclusive quando estou mudo no Meet** (o furo #1 de
  B.1, que hoje é insolúvel);
- canal da aba = **os outros**, e aí o DOM decide *qual* — que é o único trabalho que o DOM sabe
  fazer bem;
- e, de quebra, um **VAD grátis**: a energia por canal por janela de 20 ms já diz onde há fala, sem
  ONNX nenhum (útil pra A.6).

### B.3 Diarização por áudio 100% no browser: o que é real

**transformers.js: não existe.** As tasks suportadas estão em `pipelines.js:3097-3379` — não há
`speaker-diarization`, não há `audio-xvector`, não há pipeline de embedding de locutor. Fim.

**`sherpa-onnx`: existe, de verdade, e roda em WASM.** Confirmei no source tree do
[k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/tree/master/wasm/speaker-diarization):
a pasta `wasm/speaker-diarization/` tem `index.html`, `app-speaker-diarization.js`,
`sherpa-onnx-wasm-main-speaker-diarization.cc` e um `assets/README.md` que manda baixar:

- **segmentação:** `sherpa-onnx-pyannote-segmentation-3-0` (port ONNX do `pyannote/segmentation-3.0`)
- **embeddings:** `3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx` (ou NeMo)

O pipeline é o clássico: segmentação → embeddings → **clustering**. E aqui está a pegadinha, no
próprio código do demo (`app-speaker-diarization.js:72-106`):

```js
config.clustering = { numClusters: numClusters, threshold: threshold };
// "Please provide numClusters. Use -1 if you are not sure how many speakers are there"
```

**Você tem que saber quantas pessoas falam**, ou chutar um threshold de distância cosseno. Numa
reunião, o número de participantes você até sabe (do DOM!) — mas quantos *falam* não.

**Custos reais:**

- **Não há pacote npm pronto** pro WASM de diarização (o `sherpa-onnx` do npm é o binding Node com
  binários nativos). Você teria que **compilar com Emscripten** e versionar o `.wasm` na extensão.
- Roda em **CPU/WASM**, sem WebGPU. Uma reunião de 1 h em WASM single-thread (e a `whisper.js:10` já
  força `numThreads = 1` por causa do MV3) seria **muito** lento. Não medi, mas a ordem de grandeza é
  proibitiva.
- E o resultado são rótulos **`speaker_00`, `speaker_01`** — **sem nome**. Você ainda precisaria do
  DOM pra mapear cluster → pessoa. Ou seja: **não substitui o DOM, só soma custo.**

**Veredito:** diarização por áudio no browser é *real* mas *não faz sentido para este projeto*. Ela
resolve um problema que a separação de canais + DOM já resolve melhor, mais barato e com nomes.

(Se um dia o requisito de "sem servidor" caísse: `WhisperX` ou `pyannote` + `faster-whisper` em
Python seriam **muito** superiores — forced alignment fonético para word timestamps e diarização de
verdade. Mas isso viola o requisito de privacidade do projeto, então fica registrado só como
contraste.)

### B.4 A deriva de relógio — é bug real, sim

Os eventos de fala são **relógio de parede** (`meet.js:133`: `now = () => Date.now()`), e os
timestamps do Whisper são **relativos ao áudio decodificado**. `align.js:7` faz a ponte:

```js
const ts = (ev.ts_ms - sessionStartMs) / 1000;
```

com `sessionStartMs = session.startedAt` (`offscreen.js:147`). **E `startedAt` não é o instante em
que o áudio começou.** Olha a ordem em `background.js`:

```
83:  const startedAt = Date.now();            // ← t=0 do alinhamento
84:  await beginRecord({...})                 // escrita no IndexedDB
87:  await ensureOffscreen();                 // pode CRIAR o documento offscreen (centenas de ms)
88:  const res = await call(OFFSCREEN, "start", {...});
       └─ offscreen.js:27  getUserMedia(tab)  (permissão, setup)
       └─ offscreen.js:34  openMic()          ← mic.js:105-117 tenta N devices em SEQUÊNCIA,
                                                cada falha com um getUserMedia inteiro.
                                                Bluetooth → troca de perfil HFP: segundos.
       └─ offscreen.js:38  new AudioContext({sampleRate: 48000})
       └─ offscreen.js:67  mediaRecorder.start(CHUNK_MS)   ← o áudio REALMENTE começa aqui
```

**Δ = (linha 67 do offscreen) − (linha 83 do background)** vai de ~100 ms (offscreen já quente,
mic já autorizado) a **vários segundos** (offscreen frio + fallback de mic + Bluetooth). E como
`align.js` subtrai `startedAt`, **todos os intervalos de fala ficam Δ segundos adiantados** em
relação ao áudio. Com segmentos do Whisper de 5-30 s, um Δ de 2 s já muda quem ganha o overlap nas
bordas.

**Como consertar (fonte de verdade que já existe):**

1. **Âncora no primeiro chunk.** `db.js:110` já grava `ts: Date.now()` em cada chunk. O primeiro
   `ondataavailable` chega ~`CHUNK_MS` depois do `start()`, então
   `audioStartedAt ≈ chunk[0].ts − CHUNK_MS`. Melhor ainda: gravar `audioStartedAt = Date.now()`
   dentro do `startCapture`, **logo depois** de `mediaRecorder.start()` (`offscreen.js:67`), e
   persistir na sessão. Erro residual: latência do encoder (o Chromium ainda faz
   `converter_->PrimeWithSilence()`) — dezenas de ms. Aceitável.
2. **Corrigir a deriva do relógio de áudio.** O clock do dispositivo de áudio não é o
   `Date.now()`. Um desvio típico de 10-100 ppm dá **0,04 a 0,36 s por hora** — pequeno, mas
   acumulativo e fácil de eliminar: no fim da gravação você **já sabe** a duração real do áudio
   (`offscreen.js:127` → `durationSec`) e a duração de parede (`stoppedAt − audioStartedAt`).
   Mapear linearmente:

   ```
   t_audio = (t_wall − audioStartedAt) × (durationSec / wallDurationSec)
   ```

   Isso corrige simultaneamente a deriva de clock **e** eventuais chunks perdidos distribuídos.
   (Se houver um gap grande e localizado, o rescale linear espalha o erro — mas os `ts` por chunk
   em `db.js:110` permitem um mapeamento **por partes**, que é o certo se algum dia importar.)
3. **`AudioContext.currentTime`** é o relógio certo pra medir o lado do áudio; guardar
   `(Date.now(), audioContext.currentTime)` no start e no stop dá as duas pontas do mapeamento sem
   depender do decode.

**Não confirmei** o que o Chrome faz exatamente quando o `MediaRecorder` engasga: se ele insere
silêncio (mantendo o timeline) ou **descarta** samples (comprimindo o tempo). O grafo do Web Audio é
dirigido pelo clock do device, o que sugere que gaps viram silêncio — mas não achei isso escrito
numa spec.

`RTCRtpReceiver.getSynchronizationSources()` **não se aplica**: só existe em `RTCPeerConnection`, e
nós não temos uma (o áudio da aba vem de `tabCapture`, não de WebRTC). Descartado.

### Tabela comparativa — opções de atribuição de locutor

| Opção | Precisão | Custo | Viabilidade no browser | Robustez a mudanças do Meet |
| --- | --- | --- | --- | --- |
| **DOM do Meet (hoje)** | Média. Dá **nomes reais**, mas erra em: mutado no Meet (inclusive **eu**), latência/histerese do indicador, tiles não renderizados, falas curtas. Granularidade limitada pelo trecho de 30 s | **Zero** (já existe) | Total | **Baixa.** Depende de `.DYfzY.cYKTje` / `gjg47c` (`meet.js:34-35`). Quebra sem aviso → transcrição sem locutor |
| **Trilhas separadas (mic ⊥ aba)** | **Perfeita para "eu vs. os outros"** (é a origem física do sinal + AEC). Não distingue os outros entre si — para isso ainda precisa do DOM | **Muito baixo.** ~8 linhas (`ChannelMergerNode`) + ler 2 canais no decode | **Total.** Web Audio + MediaRecorder já suportam ([spec](https://www.w3.org/TR/webaudio-1.0/#ChannelMergerNode) + [Chromium encoder](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/modules/mediarecorder/audio_track_opus_encoder.cc)). Fallback: WebCodecs | **Total.** Zero dependência do DOM para a parte "eu" |
| **Diarização por áudio (sherpa-onnx WASM)** | Média-alta em segmentação; **sem nomes** (`speaker_00`…). Exige saber `numClusters` ou chutar threshold | **Alto:** build Emscripten próprio, +modelos ONNX no bundle, CPU/WASM single-thread (`whisper.js:10`) — provavelmente inviável para 1 h de áudio | Real, mas [só via build próprio](https://github.com/k2-fsa/sherpa-onnx/tree/master/wasm/speaker-diarization). Sem npm pronto pro browser | **Total** (não olha o DOM) — mas ainda precisa do DOM para dar nome aos clusters |
| **Word-level timestamps** | Não atribui locutor **sozinho** — mas **multiplica a resolução** de qualquer fonte de atribuição (trecho de 30 s → palavra de 0,3 s). É o que faltava pra sobreposição de falas | **Médio-alto.** Trocar pro modelo `_timestamped`; `output_attentions` = readback GPU→CPU por token + DTW em JS. **Não medido** | **Sim, mas só com `onnx-community/whisper-large-v3-turbo_timestamped`.** No modelo atual **lança exceção** (sem `cross_attentions`, `alignment_heads` errados) | N/A (independe do Meet) |

**Leitura da tabela:** as opções não competem — **compõem**. Trilhas separadas resolvem *eu*, o DOM
resolve *quais dos outros*, word timestamps aumentam a **resolução** de ambos. Diarização por áudio é
a única que não vale o preço.

---

## Bugs concretos que encontrei no código atual

### 1. Quatro parâmetros de transcrição são silenciosamente ignorados
`extension/src/lib/whisper.js:53-56`
```js
no_speech_threshold: 0.6,
logprob_threshold: -1.0,
compression_ratio_threshold: 2.0,
condition_on_previous_text: false,
```
Nenhum existe no `@huggingface/transformers@3.8.1`. São descartados por
`pick()` em `models.js:1503` + `utils/core.js:224`. **Não protegem contra alucinação nenhuma.**
Dão uma falsa sensação de segurança — é pior do que não ter.

### 2. `temperature: 0` é inerte, `callback_function` não existe
`extension/src/lib/whisper.js:57-58`. `temperature` só é lida se `do_sample: true`
(`models.js:1445`), e o default é greedy. `callback_function` foi substituído por `streamer` na v3
(`generation/streamers.js`) — o parâmetro `onChunk` de `whisper.js:45` **nunca é chamado**.

### 3. Deriva de relógio entre eventos de fala e áudio
`extension/src/background.js:83` (`const startedAt = Date.now()`) →
`extension/src/offscreen.js:147` (`const startMs = session?.startedAt`) →
`extension/src/lib/align.js:7` (`(ev.ts_ms - sessionStartMs) / 1000`).

`startedAt` é capturado **antes** de `ensureOffscreen()` (`background.js:87`), do `getUserMedia` da
aba (`offscreen.js:27`), do `openMic()` (`offscreen.js:34` → `mic.js:105-125`, que tenta N devices em
sequência) e do `mediaRecorder.start()` (`offscreen.js:67`). O t=0 do alinhamento é anterior ao t=0
do áudio por Δ ∈ [~100 ms, vários segundos]. **Todos os intervalos de fala ficam adiantados por Δ.**

O dado pra consertar já existe e não é usado: `db.js:110` grava `ts: Date.now()` em cada chunk.

### 4. O último trecho perde o locutor
`extension/src/lib/align.js:102-106`
```js
const [start, end] = c.timestamp || [0, 0];
// ...
speakers: assignSpeakers(start ?? 0, end ?? start ?? 0, intervals),
```
O `_decode_asr` do transformers.js emite o chunk final com `timestamp: [start, null]` — `new_chunk()`
inicializa `timestamp: [null, null]` (`tokenizers.js:3660`) e o bloco "Flushing previous tokens
(FINAL)" (`tokenizers.js:3884-3891`) empurra o chunk **sem preencher `timestamp[1]`** quando o
Whisper não emitiu o timestamp de fechamento (e `force_full_sequences` é `false` por default no
pipeline, `pipelines.js:1807` — então não lança, só entrega null).

Com `end = null`: `end ?? start` → `segEnd === segStart` → em `assignSpeakers` (`align.js:36`) todo
overlap é `0` → `totals.size === 0` → **`speakers: []`**. E se `timestamp[0]` também for null, o
trecho vai parar em `[0, 0]` — texto do fim da reunião com timestamp do começo.

**Fix:** clampar `end` para `start + duração_estimada` ou para o fim do áudio
(`session.audioDurationSec`, que `offscreen.js:141` já persiste).

### 5. `dedupAdjacent` roda depois de atribuir locutor, e estende o `end` sem reatribuir
`extension/src/lib/align.js:110` chama `dedupAdjacent` **depois** do `.map()` que já computou
`speakers` (linha 106). Quando funde dois trechos (`align.js:89`: `last.end = Math.max(last.end, seg.end)`),
o intervalo cresce mas `last.speakers` continua sendo o do trecho **original, mais curto**. Pouco
impacto, mas é logicamente errado: `speakers` deveria ser recomputado sobre o novo `[start, end]`.

### 6. Fala já em curso no início da gravação é descartada
`extension/src/lib/align.js:8`: `if (ts < 0) continue;`. Se o evento `start` de alguém tem
`ts_ms < sessionStartMs` (perfeitamente possível — ver bug #3, o Δ é positivo!), ele é **pulado**.
Aí o `stop` correspondente chega com `ts > 0`, não acha `opens.get(speaker)`, e o intervalo inteiro é
**jogado fora** (`align.js:12-16`). A pessoa que já estava falando quando a gravação começou some até
parar e recomeçar. **Fix:** clampar em 0 em vez de descartar.

### 7. O downmix destrutivo
`extension/src/offscreen.js:42-56`. Ver B.2. Não é um "bug" no sentido de crash — é o descarte
gratuito da melhor informação de locutor que o sistema tem acesso.

### 8. (menor) `blobToMonoFloat32` usa um `AudioContext` real, não `OfflineAudioContext`
`extension/src/lib/whisper.js:65`: `new AudioContext({ sampleRate: 16000 })` só pra chamar
`decodeAudioData`. Abre um device de áudio de verdade a 16 kHz. `OfflineAudioContext` faria o mesmo
sem tocar em hardware. Também: para 1 h de reunião, o `Float32Array` resultante tem 57,6 M samples =
**230 MB**, e o `prepareAudios` do pipeline pode copiar. Risco de OOM em reuniões longas — não medi.

### 9. (menor, upstream) `num_frames` sem `// 2` no transformers.js
`models.js:3579` faz `slice(..., [0, num_frames])`; o Python faz `[..., : num_frames // 2]`.
Só afeta word-level timestamps (que hoje nem rodam). Registrado pra quando rodar.

---

## O que não consegui confirmar

- **Se o turbo (4 decoder layers) degrada especificamente os timestamps ou alucina mais em
  long-form.** O model card só fala em "minor quality degradation" genérica. Não achei ablação
  pública turbo-vs-large-v3 focada em timestamp/alucinação.
- **Quanto vaza, em dB, entre os canais L e R depois do round-trip Opus 96 kbps → WebM →
  `decodeAudioData`.** A RFC me dá o mecanismo (mid-side abaixo da banda 19 a 96 kbps, intensity só
  acima) e a garantia de que mid-side "does not suffer from important stereo image problems", mas
  **nenhum número**. **Isso precisa de um teste empírico** antes de virar produção.
- **Se o Chrome, quando o `MediaRecorder` engasga, insere silêncio (preservando o timeline) ou
  descarta samples (comprimindo o tempo).** Não achei isso numa spec nem no source que li. É a
  diferença entre "a deriva é um offset constante" e "a deriva é imprevisível".
- **O custo real (ms/áudio-segundo) de `return_timestamps: "word"` com WebGPU no turbo.** O readback
  de cross-attention por token é o gargalo esperado, mas não benchmarkei.
- **Se o `sherpa-onnx` WASM de diarização é utilizável em tempo aceitável para 1 h de áudio.** Não
  encontrei benchmark; o build é single-thread WASM, o que sugere fortemente que não.
- **Em quais layouts do Meet os participantes deixam de ter tile `[data-participant-id]`** (e
  portanto somem dos eventos de fala). Precisa de teste no produto real.
- **A latência/histerese do indicador de mic do Meet** (quanto tempo entre a voz e a classe mudar).
  Mensurável com um teste, mas não fiz.

---

## Recomendação final, priorizada

### P0 — faça primeiro (custo baixo, ganho alto, verificável)

1. **Separar os canais.** `extension/src/offscreen.js:42-56`: trocar as duas conexões diretas por um
   `ChannelMergerNode(2)` — input 0 = `tabSrc` (o merger já downmixa pra mono), input 1 = `micHighpass`.
   `extension/src/lib/whisper.js:63-82`: `blobToMonoFloat32` passa a devolver **também** os dois canais
   (`{ audio, tabCh, micCh }`), mantendo o mix mono para o Whisper (só corrigir o ganho: com o merger,
   o mix vira metade da amplitude de hoje — cuidado com o check `rms < 0.005` em `offscreen.js:137`).
   **Valide com um teste de isolamento** (tom só num canal, medir vazamento no outro) antes de confiar.
   Se o vazamento for alto, migre pra WebCodecs (`MediaStreamTrackProcessor` + 2× `AudioEncoder`).

2. **Usar o canal do mic como fonte de verdade para "eu"** em `extension/src/lib/align.js`. A regra
   fica: para cada trecho, se a energia do canal do mic domina → o locutor sou **eu** (nome vem do
   `data-self-name` que `meet.js:110-122` já sabe extrair), **independente do DOM**. Isso mata o furo
   documentado no `CONTEXT.md` ("se a pessoa fica mutada na reunião inteira... ela não aparece na
   transcrição") — que é o furo mais provável de acontecer com o próprio usuário. Se o mic **não**
   domina, a atribuição segue pelo DOM, como hoje.

3. **Ancorar o relógio no áudio.** Gravar `audioStartedAt = Date.now()` em `offscreen.js`, logo após
   `mediaRecorder.start(CHUNK_MS)` (linha 67), persistir na sessão, e usar **isso** (não
   `session.startedAt`) em `offscreen.js:147` como `startMs`. Aplicar também o rescale linear
   `durationSec / wallDurationSec` em `align.js:7`. Corrige os bugs #3 e (em parte) #6.

4. **Apagar o teatro.** Remover `no_speech_threshold`, `logprob_threshold`,
   `compression_ratio_threshold`, `condition_on_previous_text`, `temperature`, `callback_function` de
   `whisper.js:53-58`. Eles não fazem nada e escondem o fato de que **não temos** proteção
   anti-alucinação. Um comentário explicando por quê (com link pra este doc) vale mais que os
   parâmetros.

5. **Consertar os edge cases de `align.js`**: bug #4 (trecho final sem locutor — clampar `end` para
   `session.audioDurationSec`), #5 (dedup antes de atribuir) e #6 (clampar `ts < 0` em 0 em vez de
   descartar).

### P1 — vale medir, decidir com número na mão

6. **`num_beams: 5`** em `whisper.js:47`. É a única heurística da Tabela 7 do paper que o
   transformers.js suporta de fato (`generation/logits_sampler.js:109`), vale 0,4 pp de WER e ataca
   diretamente o *repetition looping*. O decoder do turbo tem 4 camadas — o custo pode ser aceitável.
   **Medir antes de adotar.**

7. **Word-level timestamps.** Trocar `whisper.js:13` para
   `onnx-community/whisper-large-v3-turbo_timestamped` e `return_timestamps: "word"`. Isso **exige**
   reescrever `align.js:100-113` (o output vira lista de **palavras**, não de trechos) e
   `lib/transcript.js` (reagrupar palavras em trechos por locutor, o que na verdade **simplifica** o
   modelo: o trecho passa a ser "sequência contígua de palavras do mesmo locutor" em vez de "janela
   arbitrária do Whisper"). Benchmarkar o custo do `output_attentions` **antes** de commitar.
   Combinado com P0.1, isso dá atribuição no nível da palavra — o fim da sobreposição mal resolvida.

### P2 — opcional

8. **VAD (Silero ONNX)** para cortar silêncio antes do Whisper. Só depois de P0.1: com os canais
   separados, a energia por canal já é um VAD razoável e grátis. Um Silero ONNX só valeria pra
   detectar fala **de gente mutada no Meet dentro do canal da aba** — caso raro. Se for, use o
   `silero_vad_v5.onnx` direto no onnxruntime-web que já está no bundle (não puxe
   `@ricky0123/vad-web`, que carrega assets de CDN e bate na CSP do MV3).

9. **`OfflineAudioContext`** em `whisper.js:65` no lugar do `AudioContext` — trivial, e evita abrir um
   device de áudio só pra decodificar.

### Não faça

10. **Diarização por áudio no browser.** É real (`sherpa-onnx` WASM), mas: exige build Emscripten
    próprio, roda em CPU single-thread, precisa que você adivinhe `numClusters`, e **não dá nomes** —
    ainda dependeria do DOM. Resolve pior, mais caro, um problema que P0.1 + P0.2 já resolvem.
</content>
</invoke>
