# API de diarização do Meet Whisper

Um servidor que só diz **quem falou quando** (não transcreve), para a extensão
usar no lugar do modelo que roda dentro do navegador. Usa o
[pyannote community-1](https://huggingface.co/pyannote/speaker-diarization-community-1)
na placa de vídeo da máquina.

Fala o formato que a extensão já conhece ("Together / WhisperX"), então não
precisa de nada novo nela.

## Como se comporta

- **Parado, não usa a placa de vídeo.** O container fica sempre no ar com um
  processo que só atende HTTP (~40 MB de RAM, 0 de VRAM).
- **O modelo sobe no primeiro pedido** (~5 s) e fica carregado enquanto chegam
  pedidos (~2,4 GB de VRAM).
- **Depois de 5 minutos sem pedidos, o processo do modelo é encerrado** e a VRAM
  volta inteira. O próximo pedido sobe de novo. O tempo é `IDLE_UNLOAD_SECONDS`.
- Um pedido por vez; os outros esperam na fila.
- Se a placa estiver sem memória (outro programa ocupando), o pedido é refeito
  na CPU: mais lento, mas termina.

Medido numa RTX 3070 Ti: 3,4 min de áudio em 3,6 s com o modelo carregado
(8,9 s contando a carga); uma reunião de 1 h leva cerca de 1 min.

## Subir

```bash
cd diarize-server
docker compose up -d --build
curl http://127.0.0.1:8765/health
```

Precisa do Docker com o runtime da NVIDIA (`nvidia-container-toolkit`). O modelo
é baixado do Hugging Face na primeira vez e fica no cache da máquina
(`~/.cache/huggingface`, montado no container). Ele é "gated": para o primeiro
download, aceite os termos na página do modelo e passe um token:

```bash
HF_TOKEN=hf_... docker compose up -d
```

Com o modelo já no cache, o token não é necessário.

## Ligar na extensão

Configurações → **Quem falou** → **Numa API**:

| Campo | Valor |
|---|---|
| Serviço | Outro (URL própria) |
| URL da API | `http://127.0.0.1:8765/v1` |
| Modelo | `pyannote/speaker-diarization-community-1` |
| Formato | Igual à Together / WhisperX (`diarize=true`) |
| Chave | vazio (ou a `DIARIZE_API_KEY`, se você definiu) |

"Testar conexão" manda meio segundo de áudio e já carrega o modelo.

No benchmark da extensão (4 reuniões, ~30 mil palavras com o nome de quem falou
vindo do Gemini), este servidor chamado pelo cliente da própria extensão deu
98,0% de palavras com o nome certo; o modelo local (Nemotron) dá 97,9%.

Se o servidor estiver fora do ar, a extensão não falha a transcrição: usa só as
legendas do Meet para os nomes.

## API

`POST /v1/audio/transcriptions` (ou `/audio/transcriptions`), `multipart/form-data`:

| Campo | |
|---|---|
| `file` | O áudio, em qualquer formato que o ffmpeg leia |
| `num_speakers`, `min_speakers`, `max_speakers` | Opcionais: quantas pessoas falam |
| `model`, `language`, `diarize`, `response_format`, `timestamp_granularities[]` | Aceitos e ignorados |

Resposta:

```json
{
  "task": "diarize",
  "text": "",
  "duration": 205.694,
  "segments": [],
  "speaker_segments": [
    { "id": 0, "speaker_id": "SPEAKER_00", "start": 0.031, "end": 0.892, "text": "" }
  ]
}
```

Os turnos não se sobrepõem (`exclusive_speaker_diarization` do pyannote) e as
vozes são numeradas pela ordem em que aparecem.

Erros: `401` chave recusada, `422` áudio ilegível ou vazio, `503` o modelo não
subiu, `500` o resto.

`GET /health`: `model_loaded`, `device` (`cuda`/`cpu`), `busy`, `idle_seconds`,
`unload_after_seconds`, `jobs_done`, `model_loads`.

## Configuração (variáveis do compose)

| Variável | Padrão | |
|---|---|---|
| `IDLE_UNLOAD_SECONDS` | `300` | Tempo ocioso até descarregar o modelo. `0` nunca descarrega |
| `HF_TOKEN` | vazio | Só para o primeiro download do modelo |
| `HF_CACHE_DIR` | `~/.cache/huggingface` | Onde o modelo fica guardado |
| `DIARIZE_API_KEY` | vazio | Se definida, exige `Authorization: Bearer <chave>` |
| `DIARIZE_ALLOWED_ORIGINS` | vazio | Páginas web que podem chamar a API, separadas por vírgula |
| `DIARIZE_UID`, `DIARIZE_GID` | `1000` | Usuário do processo (dono do cache) |

A porta só escuta em `127.0.0.1`. Para outra máquina usar, troque o mapeamento
em `compose.yaml` e defina `DIARIZE_API_KEY`: a API não tem outra proteção.

Escutar só em `127.0.0.1` não impede que um site aberto no navegador mande um
pedido para cá. Por isso pedido com `Origin` de página web é recusado (403)
antes de o áudio ser lido. Passam a extensão (`moz-extension://`,
`chrome-extension://`), quem não manda `Origin` (curl, scripts) e as origens de
`DIARIZE_ALLOWED_ORIGINS`.

Log: `docker logs -f meet-whisper-diarize` (carga, cada pedido, descarga).
