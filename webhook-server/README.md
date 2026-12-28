# Dither Webhook Server

Servidor HTTP mínimo (Python 3 puro, sem dependências externas) para receber os
arquivos enviados pelo Dither ao final de cada reunião e salvá-los em qualquer
pasta do disco — sem depender da pasta `Downloads` do navegador.

## Como rodar

```bash
WEBHOOK_SAVE_DIR=~/Documents/reunioes \
WEBHOOK_TOKEN=um-segredo-opcional \
python3 webhook-server/server.py
```

Depois, nas **Configurações** da extensão (**Arquivos → Enviar para um servidor ao terminar**):

- **URL do endpoint:** `http://127.0.0.1:8787/meetings` (ou o IP/Tailscale da máquina onde o servidor roda)
- **Token (Bearer):** o mesmo valor de `WEBHOOK_TOKEN` (se configurado)
- Clique em **Testar** e depois em **Salvar**

## Variáveis de ambiente

| Variável | Padrão | Descrição |
|---|---|---|
| `WEBHOOK_HOST` | `127.0.0.1` | Endereço de bind (use `0.0.0.0` ou IP da rede local/Tailscale para receber de outra máquina) |
| `WEBHOOK_PORT` | `8787` | Porta HTTP |
| `WEBHOOK_SAVE_DIR` | `./meetings` | Pasta base onde os arquivos são salvos |
| `WEBHOOK_UNCLASSIFIED_DIR` | `WEBHOOK_SAVE_DIR` | Pasta para reuniões cujo título não casa com `WEBHOOK_PROJECT_MAP` |
| `WEBHOOK_PROJECT_MAP` | vazio | Arquivo TSV opcional (`padrao<TAB>subpasta`) para rotear por título da reunião (`meetName`) |
| `WEBHOOK_TOKEN` | vazio | Se definido, exige `Authorization: Bearer <token>` |
| `WEBHOOK_ALLOWED_ORIGINS` | vazio | Origens web extras além de `chrome-extension://` e `moz-extension://` |

## Roteamento por projeto (opcional)

Crie um arquivo TSV com `<regex ou texto><TAB><subpasta ou caminho absoluto>`:

```tsv
# linhas começando com # são ignoradas
projeto-alpha	projects/alpha/reunioes
daily|weekly	projects/time/reunioes
```

Reuniões cujo título (`meetName`) não casa com nenhuma regra vão para
`WEBHOOK_UNCLASSIFIED_DIR` (ou `WEBHOOK_SAVE_DIR` se não definido).

## Formato do POST

O Dither envia `POST <url>` em `multipart/form-data` com:

- `metadata`: JSON com `event` (`"audio"`, `"transcript"` ou `"test"`),
  `sessionId`, `meetName`, `meetUrl`, `startedAt`, `stoppedAt`, `finishedAt`,
  `audioDurationSec`, `engine`, `engineModel`, `diarization`, `speakers` e
  `filenameBase`.
- `transcript`: arquivo `.txt` formatado (quando `event === "transcript"` e habilitado).
- `audio`: arquivo `.webm` (quando `event === "audio"` e habilitado).
- `alignment`: arquivo `.alignment.json` (quando `event === "transcript"` e habilitado).
