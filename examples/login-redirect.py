#!/usr/bin/env python3
"""Stable /go login redirect for DeepSeek Harness Desktop.

Reads the current token URL persisted by the dsh-remote-control plugin (or the
newest valid token in the Desktop log) and redirects to /?token=... on the same
public origin. This lets Cloudflare Access finish its cross-site email login
redirect before DSH's Host/Origin fence sees the request.
"""
from http.server import BaseHTTPRequestHandler, HTTPServer
import os
import re
import urllib.error
import urllib.parse
import urllib.request

LOG = os.path.expanduser("~/.dsh/logs/dsh-desktop.log")
LOGIN_URL_FILE = os.path.expanduser("~/.dsh/remote-login-url")
TOKEN_RE = re.compile(r"dsh web: (https?://[^\s]+)")


def token_valid(token):
    """Probe the local Desktop Host without following redirects."""
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    url = "http://127.0.0.1:3080/?token=" + urllib.parse.quote(token, safe="")
    try:
        op = urllib.request.build_opener(NoRedirect)
        with op.open(url, timeout=2):
            return True
    except urllib.error.HTTPError as e:
        return e.code in (301, 302, 303, 307, 308)
    except Exception:
        return False


def file_token():
    try:
        with open(LOGIN_URL_FILE, "r", encoding="utf-8", errors="replace") as f:
            text = f.read(8192)
    except OSError:
        return None
    m = re.search(r"[?&]token=([A-Za-z0-9._~-]+)", text)
    return m.group(1) if m else None


def log_tokens():
    try:
        with open(LOG, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return []
    tokens = []
    for line in reversed(lines):
        if "dsh web:" not in line:
            continue
        m = TOKEN_RE.search(line)
        if not m:
            continue
        q = urllib.parse.urlsplit(m.group(1)).query
        tm = urllib.parse.parse_qs(q).get("token")
        if tm and tm[0]:
            tokens.append(tm[0])
    return tokens


def current_token():
    seen = set()
    candidates = [file_token()] + log_tokens()
    for token in candidates:
        if not token or token in seen:
            continue
        seen.add(token)
        if token_valid(token):
            return token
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
            # No valid launch token is available. Send the browser to the
            # clean application root; an existing DSH cookie can still work.
            self.send_response(302)
            self.send_header("Location", "/")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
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
