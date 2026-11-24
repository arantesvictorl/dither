#!/bin/bash
# Monta build/MeetWhisper.app a partir do pacote Swift. Não precisa do Xcode, só
# das Command Line Tools (xcode-select --install).
set -euo pipefail
cd "$(dirname "$0")/.."

swift build -c release
APP="build/MeetWhisper.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp .build/release/MeetWhisper "$APP/Contents/MacOS/MeetWhisper"
cp Resources/Info.plist "$APP/Contents/Info.plist"

# A credencial do Google (ver README, "Google Agenda"). O arquivo não vai para o
# git; sem ele o app é montado do mesmo jeito, só sem o botão da agenda funcionar.
CREDENTIAL="${MEETWHISPER_GOOGLE_OAUTH:-Resources/google-oauth.json}"
if [[ -f "$CREDENTIAL" ]]; then
  cp "$CREDENTIAL" "$APP/Contents/Resources/google-oauth.json"
  echo "Credencial do Google embutida."
else
  echo "Aviso: sem $CREDENTIAL, o app sai sem a conexão com o Google Agenda."
fi

# O ícone vem de Resources/AppIcon.png (gerado por `npm run icons` na extensão,
# do mesmo desenho dos ícones dela) e é empacotado nos tamanhos que o macOS pede.
ICONSET="build/MeetWhisper.iconset"
rm -rf "$ICONSET" && mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" Resources/AppIcon.png --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  sips -z "$((size * 2))" "$((size * 2))" Resources/AppIcon.png --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/MeetWhisper.icns"

# Assinatura: com uma identidade estável (MEETWHISPER_SIGN_IDENTITY) o macOS não
# volta a perguntar pelo acesso às Chaves a cada build; sem ela, ad-hoc.
IDENTITY="${MEETWHISPER_SIGN_IDENTITY:-}"
if [[ -n "$IDENTITY" ]] && security find-identity -p codesigning | grep -q "\"$IDENTITY\""; then
  codesign --force --sign "$IDENTITY" "$APP"
else
  codesign --force --sign - "$APP"
fi
echo "Pronto: $APP"
