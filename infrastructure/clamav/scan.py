"""Single-purpose scanner behind the MX reverse proxy. No message or request logs."""
import hashlib
import hmac
import json
import os
import socket
import struct
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from socketserver import ThreadingMixIn
from threading import BoundedSemaphore

MAX_BYTES = 24 * 1024 * 1024
slots = BoundedSemaphore(4)


def inspect(data, path="/run/clamav/clamd.ctl"):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(12)
        client.connect(path)
        client.sendall(b"zINSTREAM\0")
        for offset in range(0, len(data), 65536):
            chunk = data[offset:offset+65536]
            client.sendall(struct.pack("!I", len(chunk)) + chunk)
        client.sendall(b"\0\0\0\0")
        reply = b""
        while len(reply) < 4096 and not reply.endswith(b"\0"):
            part = client.recv(1024)
            if not part:
                break
            reply += part
        if reply == b"stream: OK\0":
            return "clean"
        if reply.startswith(b"stream: ") and reply.endswith(b" FOUND\0"):
            return "blocked"
        raise OSError("Scanner unavailable")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def do_POST(self):
        if self.path != "/internal/mail-scan" or not hmac.compare_digest(
                self.headers.get("Authorization", "").encode(), self.server.authorization):
            return self.send_error(403)
        length = self.headers.get("Content-Length", "")
        if (self.headers.get("Transfer-Encoding") or not length.isdecimal()
                or len(length) > 9 or not 0 < int(length) <= MAX_BYTES):
            return self.send_error(413)
        try:
            payload = self.rfile.read(int(length))
            if len(payload) != int(length):
                return self.send_error(400)
            result = {"verdict": inspect(payload), "sha256": hashlib.sha256(payload).hexdigest()}
        except OSError:
            return self.send_error(503)
        body = json.dumps(result).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


class Server(ThreadingMixIn, HTTPServer):
    daemon_threads = True
    def process_request(self, request, address):
        if not slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except Exception:
            slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            slots.release()


if __name__ == "__main__":
    secret = (Path(os.environ["CREDENTIALS_DIRECTORY"])/"scan").read_bytes().strip()
    if len(secret) < 40:
        raise RuntimeError("Missing credential")
    with Server(("172.18.0.1", 8892), Handler) as server:
        server.authorization = b"Bearer " + secret
        server.serve_forever()
