#!/usr/bin/env python3
"""Stands in for the two things of Mailcow's that the throwaway one leaves out: its
dockerapi, which would need the host's Docker socket, and its resolver."""
import http.server
import json
import socket
import ssl
import struct
import sys
import threading

CERT, KEY, PROJECT = sys.argv[1:4]


class API(http.server.BaseHTTPRequestHandler):
    def answer(self, body):
        raw = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        labels = lambda s: {"com.docker.compose.service": s, "com.docker.compose.project": PROJECT}
        self.answer({n: {"Id": n.encode().hex(), "Config": {"Labels": labels(f"{n}-mailcow")}} for n in ("mysql", "postfix", "dovecot")})

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.answer({"type": "success", "msg": "mysql_upgrade: already upgraded", "text": "ok"})

    def log_message(self, *a):
        pass


def dns():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("", 53))
    while True:
        q, who = s.recvfrom(512)
        end = 12
        while q[end]:
            end += q[end] + 1
        question, qtype = q[12 : end + 5], struct.unpack("!H", q[end + 1 : end + 3])[0]
        # Every name has the same address, and nothing else.
        rr = b"\xc0\x0c\x00\x01\x00\x01\x00\x00\x00\x3c\x00\x04\xc0\x00\x02\x01" if qtype == 1 else b""
        s.sendto(q[:2] + b"\x81\x80\x00\x01" + struct.pack("!H", bool(rr)) + b"\x00\x00\x00\x00" + question + rr, who)


threading.Thread(target=dns, daemon=True).start()
srv = http.server.ThreadingHTTPServer(("", 443), API)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(CERT, KEY)
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
srv.serve_forever()
