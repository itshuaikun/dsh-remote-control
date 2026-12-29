#!/usr/bin/env python3
"""Stable /go login redirect for DeepSeek Harness Desktop.

Reads the newest token URL printed by the Desktop Host and redirects to
/?token=... on the same public origin. This lets Cloudflare Access finish its
cross-site email login redirect before DSH's Host/Origin fence sees the request.
"""
from http.server import BaseHTTPRequestHandler, HTTPServer
import os
import re
import urllib.parse

LOG = os.path.expanduser("~/.dsh/logs/dsh-desktop.log")
TOKEN_RE = re.compile(r"dsh web: (https?://[^\s]+)")

def current_token():
    try:
        with open(LOG, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return None
    for line in reversed(lines):
        if "dsh web:" not in line:
            continue
        m = TOKEN_RE.search(line)
        if not m:
            continue
        q = urllib.parse.urlsplit(m.group(1)).query
        tm = urllib.parse.parse_qs(q).get("token")
        if tm and tm[0]:
            return tm[0]
    return None

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path not in ("/go", "/go/"):
            self.send_response(404)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write(b"not found\n")
            return
        token = current_token()
        if not token:
            self.send_response(503)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(b"Desktop token not available; check dsh-desktop.log\n")
            return
        self.send_response(302)
        self.send_header("Location", "/?token=" + token)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def do_HEAD(self):
        self.do_GET()

    def log_message(self, *args):
        pass

if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 3081), Handler).serve_forever()
