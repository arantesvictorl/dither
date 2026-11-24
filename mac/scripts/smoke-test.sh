#!/bin/bash
# Sobe o app montado e conversa com ele como a extensão faria: é o que prova que o
# socket, a ponte e a tela se entendem de verdade, e não só nos testes de unidade.
set -euo pipefail
cd "$(dirname "$0")/.."

PORT=47823
BASE="http://127.0.0.1:$PORT"
ORIGIN="chrome-extension://smoketest"

build/MeetWhisper.app/Contents/MacOS/MeetWhisper &
APP_PID=$!
trap 'kill "$APP_PID" 2>/dev/null || true' EXIT

for _ in $(seq 1 40); do
  if curl -fsS "$BASE/v1/ping" >/dev/null 2>&1; then break; fi
  sleep 0.5
done

echo "ping:"
curl -fsS "$BASE/v1/ping"
echo

fail() { echo "FALHOU: $1" >&2; exit 1; }

code=$(curl -s -o /dev/null -w '%{http_code}' -H "Origin: $ORIGIN" "$BASE/v1/state")
[ "$code" = "401" ] || fail "sem token deveria dar 401, deu $code"

code=$(curl -s -o /dev/null -w '%{http_code}' -H "Origin: https://exemplo.com" "$BASE/v1/ping")
[ "$code" = "403" ] || fail "um site deveria levar 403, levou $code"

code=$(curl -s -o /dev/null -w '%{http_code}' -H "Host: exemplo.com" "$BASE/v1/ping")
[ "$code" = "403" ] || fail "Host de fora deveria levar 403, levou $code"

preflight=$(curl -s -D - -o /dev/null -X OPTIONS -H "Origin: $ORIGIN" -H "Access-Control-Request-Method: PUT" "$BASE/v1/status")
echo "$preflight" | grep -qi "access-control-allow-origin: $ORIGIN" || fail "o preflight não liberou a extensão"

pair=$(curl -fsS -X POST -H "Origin: $ORIGIN" -H "Content-Type: application/json" -d '{"client":"Chrome"}' "$BASE/v1/pair")
echo "pair: $pair"
id=$(echo "$pair" | sed -E 's/.*"requestId":"([^"]+)".*/\1/')
status=$(curl -fsS -H "Origin: $ORIGIN" "$BASE/v1/pair/$id")
echo "$status" | grep -q '"status":"pending"' || fail "o pedido deveria estar pendente: $status"
echo "$status" | grep -q '"token"' && fail "o token não pode sair antes da aprovação"

kill -0 "$APP_PID" || fail "o app morreu durante o teste"
echo "ok: o app atende e as travas funcionam"
