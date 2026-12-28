#!/usr/bin/env python3
"""
Servidor HTTP simples (stdlib Python 3, sem dependências externas) para receber
as reuniões enviadas pelo Dither via HTTP POST (multipart/form-data) e salvá-las
em qualquer pasta do disco.

Variáveis de ambiente:
  WEBHOOK_HOST             Endereço de bind (padrão: 127.0.0.1)
  WEBHOOK_PORT             Porta (padrão: 8787)
  WEBHOOK_SAVE_DIR         Pasta base onde salvar os arquivos (padrão: ./meetings)
  WEBHOOK_UNCLASSIFIED_DIR Subpasta (ou caminho absoluto) para reuniões que não
                           casam com WEBHOOK_PROJECT_MAP (padrão: WEBHOOK_SAVE_DIR)
  WEBHOOK_PROJECT_MAP      Arquivo TSV opcional (`padrao<TAB>subpasta`) para
                           rotear reuniões pelo título (`meetName`)
  WEBHOOK_TOKEN            Token Bearer opcional; se definido, exige
                           `Authorization: Bearer <token>`
  WEBHOOK_ALLOWED_ORIGINS  Origens web extras permitidas em CORS (separadas por vírgula)
"""

from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import os
import re
import socketserver
import time

HOST = os.environ.get("WEBHOOK_HOST", "127.0.0.1").strip()
PORT = int(os.environ.get("WEBHOOK_PORT", "8787"))
SAVE_DIR = Path(os.environ.get("WEBHOOK_SAVE_DIR", "./meetings")).expanduser().resolve()
UNCLASSIFIED_RAW = os.environ.get("WEBHOOK_UNCLASSIFIED_DIR", "").strip()
UNCLASSIFIED_DIR = (
    (Path(UNCLASSIFIED_RAW).expanduser() if Path(UNCLASSIFIED_RAW).is_absolute() else SAVE_DIR / UNCLASSIFIED_RAW).resolve()
    if UNCLASSIFIED_RAW
    else SAVE_DIR
)
PROJECT_MAP_PATH = os.environ.get("WEBHOOK_PROJECT_MAP", "").strip()
TOKEN = os.environ.get("WEBHOOK_TOKEN", "").strip()
ALLOWED_ORIGINS = [o.strip() for o in os.environ.get("WEBHOOK_ALLOWED_ORIGINS", "").split(",") if o.strip()]
EXTENSION_ORIGIN = re.compile(r"^(moz|chrome)-extension://[^/]+$")

FILE_FIELDS = ("transcript", "audio", "alignment")


def log(msg):
    print(f"[dither-webhook] {time.strftime('%H:%M:%S')} {msg}", flush=True)


def sanitize_filename(name, fallback):
    raw = Path(str(name or fallback)).name
    clean = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", raw).strip(" .")
    return clean or fallback


def load_project_rules():
    if not PROJECT_MAP_PATH:
        return []
    path = Path(PROJECT_MAP_PATH).expanduser()
    if not path.is_file():
        return []
    rules = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "\t" not in line:
            continue
        pattern, target = line.split("\t", 1)
        pattern, target = pattern.strip(), target.strip()
        if pattern and target:
            rules.append((pattern, target))
    return rules


def resolve_target_dir(metadata):
    meet_name = str((metadata or {}).get("meetName") or "").strip()
    if meet_name:
        for pattern, target in load_project_rules():
            try:
                matched = re.search(pattern, meet_name, re.IGNORECASE) is not None
            except re.error:
                matched = pattern.lower() in meet_name.lower()
            if matched:
                dest = Path(target).expanduser()
                if not dest.is_absolute():
                    dest = (SAVE_DIR / dest).resolve()
                return dest
    return UNCLASSIFIED_DIR


def parse_multipart(content_type, body):
    header = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8")
    msg = BytesParser(policy=email_policy).parsebytes(header + body)
    if not msg.is_multipart():
        raise ValueError("esperado multipart/form-data")
    fields = {}
    files = {}
    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        filename = part.get_filename()
        payload = part.get_payload(decode=True) or b""
        if filename is not None:
            files[name] = (filename, payload)
        else:
            fields[name] = payload.decode("utf-8", errors="replace")
    return fields, files


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        log(f"{self.address_string()} {fmt % args}")

    def _origin_allowed(self):
        origin = self.headers.get("Origin")
        if origin is None:
            return True
        return origin in ALLOWED_ORIGINS or EXTENSION_ORIGIN.match(origin) is not None

    def _send_cors(self):
        origin = self.headers.get("Origin")
        if origin and self._origin_allowed():
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Dither-Test")

    def _send_json(self, code, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._send_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _check_auth(self):
        if not TOKEN:
            return True
        auth = (self.headers.get("Authorization") or "").strip()
        return auth == f"Bearer {TOKEN}"

    def do_OPTIONS(self):
        if not self._origin_allowed():
            return self._send_json(403, {"detail": "origem recusada"})
        self.send_response(204)
        self._send_cors()
        self.end_headers()

    def do_GET(self):
        if not self._origin_allowed():
            return self._send_json(403, {"detail": "origem recusada"})
        if self.path.rstrip("/") in ("", "/health"):
            return self._send_json(200, {"ok": True, "saveDir": str(SAVE_DIR)})
        return self._send_json(404, {"detail": "não encontrado"})

    def do_POST(self):
        if not self._origin_allowed():
            return self._send_json(403, {"detail": "origem recusada"})
        if not self._check_auth():
            return self._send_json(401, {"detail": "token inválido ou ausente"})

        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            return self._send_json(400, {"detail": "Content-Length inválido"})

        body = self.rfile.read(length) if length > 0 else b""
        content_type = self.headers.get("Content-Type") or ""
        try:
            fields, files = parse_multipart(content_type, body)
        except Exception as err:
            return self._send_json(400, {"detail": str(err)})

        metadata = {}
        if "metadata" in fields:
            try:
                metadata = json.loads(fields["metadata"])
            except json.JSONDecodeError:
                return self._send_json(400, {"detail": "metadata JSON inválido"})

        if self.headers.get("X-Dither-Test") == "1" or metadata.get("test") or metadata.get("event") == "test":
            return self._send_json(200, {"ok": True, "test": True})

        target_dir = resolve_target_dir(metadata)
        target_dir.mkdir(parents=True, exist_ok=True)
        base = sanitize_filename(metadata.get("filenameBase") or metadata.get("sessionId") or "reuniao", "reuniao")

        saved = []
        defaults = {"transcript": f"{base}.txt", "audio": f"{base}.webm", "alignment": f"{base}.alignment.json"}
        for key in FILE_FIELDS:
            if key not in files:
                continue
            orig_name, payload = files[key]
            fname = sanitize_filename(orig_name, defaults[key])
            dest = target_dir / fname
            dest.write_bytes(payload)
            saved.append(str(dest))
            log(f"salvo {dest} ({len(payload)} bytes)")

        return self._send_json(200, {"ok": True, "dir": str(target_dir), "saved": saved})


class FastThreadingHTTPServer(ThreadingHTTPServer):
    # Evita socket.getfqdn() no server_bind (pode travar segundos no macOS/.local).
    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


def main():
    SAVE_DIR.mkdir(parents=True, exist_ok=True)
    UNCLASSIFIED_DIR.mkdir(parents=True, exist_ok=True)
    server = FastThreadingHTTPServer((HOST, PORT), Handler)
    log(f"escutando em http://{HOST}:{PORT} → {SAVE_DIR} (desclassificadas: {UNCLASSIFIED_DIR})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
