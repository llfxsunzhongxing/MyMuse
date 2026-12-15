#!/usr/bin/env python3
"""Authorize one Agent to read primary Google Calendar events."""

import argparse
import base64
import getpass
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.error import URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

SCOPE = "https://www.googleapis.com/auth/calendar.readonly"
TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
CALENDAR_BASE = "https://www.googleapis.com/calendar/v3"
CALLBACK = "/oauth/google-calendar"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def post(url, fields, *, token=None, form=False):
    headers = {"Content-Type": "application/x-www-form-urlencoded" if form else "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = urlencode(fields).encode() if form else json.dumps(fields).encode()
    opener = build_opener(ProxyHandler({}), NoRedirect)
    with opener.open(Request(url, data=data, headers=headers, method="POST"), timeout=12) as response:
        return json.loads(response.read(65536))


def auth_url(client_id, redirect_uri, state, verifier):
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    return "https://accounts.google.com/o/oauth2/v2/auth?" + urlencode(
        {
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": SCOPE,
            "access_type": "offline",
            "prompt": "consent",
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
    )


def get_code(port, client_id, redirect_uri, state, verifier):
    outcome = {}

    class Callback(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            # The query parameters contain the authorization code.
            return

        def do_GET(self):
            callback = urlsplit(self.path)
            supplied = parse_qs(callback.query)
            candidate = supplied.get("state", [""])
            valid = (
                callback.path == CALLBACK
                and len(candidate) == 1
                and hmac.compare_digest(candidate[0].encode(), state.encode())
            )
            code = supplied.get("code", [""])
            if valid:
                outcome["code"] = code[0] if len(code) == 1 and not supplied.get("error") else ""
            self.send_response(200 if valid else 400)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write("请返回授权命令行查看结果。".encode() if valid else b"Invalid callback")

    with HTTPServer(("127.0.0.1", port), Callback) as server:
        server.timeout = 1
        print(auth_url(client_id, redirect_uri, state, verifier), flush=True)
        deadline = time.monotonic() + 300
        while "code" not in outcome and time.monotonic() < deadline:
            server.handle_request()
    if not outcome.get("code"):
        raise ValueError("Google authorization was declined or timed out")
    return outcome["code"]


def server_base(value):
    parsed = urlsplit(value)
    if (
        not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or parsed.path not in ("", "/")
        or (parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname == "127.0.0.1"))
    ):
        raise argparse.ArgumentTypeError("use the MyMuse HTTPS origin or a 127.0.0.1 HTTP origin")
    return value.rstrip("/")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api", type=server_base, default="http://127.0.0.1:8787")
    parser.add_argument("--agent-id", required=True)
    parser.add_argument("--callback-port", type=int, default=8798)
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", args.agent_id) or not 1024 <= args.callback_port <= 65535:
        parser.error("use a registered agent ID and an unprivileged callback port")

    client_id = os.environ.get("MYMUSE_GOOGLE_READONLY_CLIENT_ID") or input("Google OAuth client ID: ").strip()
    client_secret = os.environ.get("MYMUSE_GOOGLE_READONLY_CLIENT_SECRET") or getpass.getpass("Google OAuth client secret: ")
    if not client_id or not client_secret:
        parser.error("Google OAuth client ID and client secret are required")
    session = os.environ.get("MYMUSE_SESSION_TOKEN")
    if not session:
        key = os.environ.get("MYMUSE_ACCESS_KEY") or getpass.getpass("MyMuse access key: ")
        session = post(args.api + "/api/session", {"accessKey": key})["token"]

    verifier = secrets.token_urlsafe(64)
    state = secrets.token_hex(32)
    redirect_uri = f"http://127.0.0.1:{args.callback_port}{CALLBACK}"
    print("在浏览器中打开下面的授权链接。")
    code = get_code(args.callback_port, client_id, redirect_uri, state, verifier)
    exchange = post(
        TOKEN_ENDPOINT,
        {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirect_uri,
            "code_verifier": verifier,
            "client_id": client_id,
            "client_secret": client_secret,
        },
        form=True,
    )
    refresh_token = exchange.get("refresh_token")
    scope = exchange.get("scope")
    if not isinstance(refresh_token, str) or not refresh_token or not isinstance(scope, str) or scope.split() != [SCOPE]:
        raise ValueError("Google did not issue a refresh credential with only Calendar read access")
    saved = post(
        args.api + "/api/security/credentials",
        {
            "agentId": args.agent_id,
            "kind": "google_calendar_readonly",
            "target": CALENDAR_BASE,
            "scopes": [SCOPE],
            "secret": refresh_token,
        },
        token=session,
    )
    identifier = saved.get("id", "")
    if not isinstance(identifier, str) or not re.fullmatch(r"[0-9a-fA-F-]{36}", identifier):
        raise ValueError("MyMuse did not return a credential ID")
    print(json.dumps({"credentialId": identifier, "agentId": args.agent_id}))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, URLError) as error:
        print(f"Authorization could not complete ({type(error).__name__}).", file=sys.stderr)
        sys.exit(1)
