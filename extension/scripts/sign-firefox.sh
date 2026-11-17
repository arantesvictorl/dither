#!/usr/bin/env bash
# Build + assina a extensão do Firefox no AMO (canal unlisted) e deixa o .xpi
# pronto para instalar em about:addons.
#
#   ./scripts/sign-firefox.sh              # versão de dev: 0.3.0.<N>, N sempre crescente
#   ./scripts/sign-firefox.sh --release    # usa a version do manifest.json como está
#
# O AMO recusa reenviar uma versão já publicada, por isso o modo dev acrescenta
# um 4º componente derivado do relógio. O manifest.json versionado não é tocado:
# o patch acontece só em dist-firefox/manifest.json, que é regerado a cada build.

set -euo pipefail

cd "$(dirname "$0")/.."

RELEASE=0
[ "${1:-}" = "--release" ] && RELEASE=1

if [ ! -f .env.amo ]; then
  echo "erro: .env.amo não encontrado. Crie com WEB_EXT_API_KEY e WEB_EXT_API_SECRET" >&2
  echo "      (gere as chaves em https://addons.mozilla.org/developers/addon/api/key/)" >&2
  exit 1
fi
set -a; . ./.env.amo; set +a

echo "==> build firefox"
npm run --silent build:firefox

BASE=$(node -p "require('./manifest.json').version")
if [ "$RELEASE" = "1" ]; then
  VERSION="$BASE"
else
  # minutos desde 2024-01-01: monotônico, cabe em int32, não precisa de contador em disco
  VERSION="$BASE.$(( ($(date +%s) - 1704067200) / 60 ))"
  node -e '
    const fs = require("fs"), p = "dist-firefox/manifest.json";
    const m = JSON.parse(fs.readFileSync(p, "utf8"));
    m.version = process.argv[1];
    fs.writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
  ' "$VERSION"
fi
echo "==> assinando $VERSION (unlisted)"

OUT=$(npx --yes web-ext@8 sign \
  --source-dir=dist-firefox \
  --channel=unlisted \
  --no-input \
  2>&1 | tee /dev/stderr)

XPI=$(printf '%s\n' "$OUT" | sed -n 's/^Signed xpi downloaded: //p' | tail -1)
if [ -z "$XPI" ] || [ ! -f "$XPI" ]; then
  echo "erro: assinatura não produziu um .xpi (veja o log acima)" >&2
  exit 1
fi

LATEST="$PWD/meet-whisper-firefox-latest.xpi"
cp -f "$XPI" "$LATEST"

echo
echo "==> pronto: $LATEST  (v$VERSION)"
echo "    about:addons -> engrenagem -> Instalar add-on de arquivo -> escolha o arquivo acima"
