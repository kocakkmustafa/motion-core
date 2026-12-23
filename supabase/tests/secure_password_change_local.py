#!/usr/bin/env python3
"""O2-060 (OST-093) on the real local stack: a password change needs a recent
sign-in (`[auth.email] secure_password_change = true` in config.toml).

What the apps do and what they get back: a change right after a sign-in or from
the reset link works, one in a session older than 24 hours is refused with a
code the app can recognise, the old password stays, and a new sign-in or a new
link opens the way again. Everything is synthetic; two accounts are made and
deleted. A session cannot be aged through the API, hence psql.

    tools/local_supabase/run_local_suite.sh up
    python3 supabase/tests/secure_password_change_local.py
    tools/local_supabase/run_local_suite.sh down

It leaves traces behind: run `reset` before `test`, or one SQL file is red.
Not part of CI (like unconsented_accounts_local.py). Exit code 0 = all passed.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
API = "http://127.0.0.1:55321"
DB = re.compile(r"postgresql://postgres:[^@/]+@127\.0\.0\.1:55322/postgres")
UUID = re.compile(r"[0-9a-f-]{36}")
FIRST, SECOND, THIRD = (f"Local-{n}-{'a1B!' * 4}" for n in (1, 2, 3))
failed = 0
# No proxy sees the local keys.
direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def check(name: str, good: bool, detail: object = "") -> None:
    global failed
    failed += not good
    print(("PASS  " if good else "FAIL  ") + name + (f"  ({detail})" if detail != "" else ""),
          flush=True)


def cli(*args: str) -> str:
    env = {k: v for k, v in os.environ.items() if not re.match(r"PG|SUPABASE_", k)}
    done = subprocess.run(["supabase", *args], cwd=ROOT, capture_output=True, text=True, env=env)
    if done.returncode != 0:
        sys.exit("supabase status failed: is the local stack running?")
    return done.stdout


def age_session(user_id: str, hours: int) -> None:
    if not UUID.fullmatch(user_id):
        sys.exit("not an account id")
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    done = subprocess.run(
        ["psql", url, "-XAtq", "-v", "ON_ERROR_STOP=1"], text=True, env=env, capture_output=True,
        input=f"with aged as (update auth.sessions set created_at = now() - interval '{hours} hours'"
              f" where user_id = '{user_id}' returning 1) select count(*) from aged")
    if done.returncode != 0 or int(done.stdout or 0) < 1:
        sys.exit(f"the session could not be aged: {done.stderr[-200:]}")


def call(method: str, path: str, body: object = None, token: str | None = None,
         key: str | None = None, version: str | None = "2024-01-01") -> tuple[int, dict]:
    headers = {"apikey": key or anon, "Authorization": f"Bearer {token or key or anon}",
               "Content-Type": "application/json"}
    if version:
        headers["X-Supabase-Api-Version"] = version
    request = urllib.request.Request(f"{API}/auth/v1/{path}", method=method, headers=headers,
                                     data=None if body is None else json.dumps(body).encode())
    try:
        with direct.open(request, timeout=20) as reply:
            text, status = reply.read(), reply.status
    except urllib.error.HTTPError as error:
        text, status = error.read(), error.code
    return status, json.loads(text) if text else {}


def account() -> tuple[str, str]:
    email = f"password-{uuid.uuid4().hex[:12]}@example.invalid"
    status, made = call("POST", "admin/users", {"email": email, "password": FIRST,
                                                "email_confirm": True}, key=service)
    if status != 200:
        sys.exit(f"the test account could not be made: HTTP {status}")
    return email, made["id"]


def sign_in(email: str, password: str) -> dict | None:
    status, session = call("POST", "token?grant_type=password",
                           {"email": email, "password": password})
    return session if status == 200 else None


def change(session: dict, password: str, version: str | None = "2024-01-01") -> tuple[int, dict]:
    return call("PUT", "user", {"password": password}, token=session["access_token"],
                version=version)


def reset_link(email: str) -> dict:
    status, link = call("POST", "admin/generate_link", {"type": "recovery", "email": email},
                        key=service)
    if status != 200:
        sys.exit(f"no reset link: HTTP {status}")
    status, session = call("POST", "verify", {"type": "recovery",
                                              "token_hash": link["hashed_token"]})
    if status != 200:
        sys.exit(f"the reset link did not open: HTTP {status}")
    return session


def recent(email: str, user_id: str) -> None:
    session = sign_in(email, FIRST)
    check("right after a sign-in the password changes", change(session, SECOND)[0] == 200)
    check("the new password signs in, the old one does not",
          sign_in(email, SECOND) is not None and sign_in(email, FIRST) is None)
    age_session(user_id, 23)
    session = sign_in(email, SECOND)
    age_session(user_id, 23)
    check("a session of 23 hours still may", change(session, THIRD)[0] == 200)


def old(email: str, user_id: str) -> None:
    session = sign_in(email, FIRST)
    age_session(user_id, 25)
    status, answer = change(session, SECOND)
    check("a session of 25 hours is refused, with the code the app knows",
          400 <= status < 500 and answer.get("code") == "reauthentication_needed",
          f"HTTP {status} {answer.get('code')}")
    status, answer = change(session, SECOND, version=None)
    check("a client that sends no API version gets the same code under another name",
          400 <= status < 500 and answer.get("error_code") == "reauthentication_needed",
          f"HTTP {status}")
    check("the old password stays and the new one was not set",
          sign_in(email, SECOND) is None and sign_in(email, FIRST) is not None)
    status, renewed = call("POST", "token?grant_type=refresh_token",
                           {"refresh_token": session["refresh_token"]})
    check("the refused session lives on", status == 200)
    check("a renewed token does not make the session recent",
          change(renewed, SECOND)[1].get("code") == "reauthentication_needed")
    status, _ = call("PUT", "user", {"data": {"note": "x"}}, token=renewed["access_token"])
    check("other changes to the account do not ask for it", status == 200)

    link = reset_link(email)
    check("the reset link is a recent sign-in, also with an old session elsewhere",
          change(link, SECOND)[0] == 200)
    check("the password of the link signs in", sign_in(email, SECOND) is not None)
    link = reset_link(email)
    age_session(user_id, 25)
    check("a reset form left open for more than a day is refused",
          change(link, THIRD)[1].get("code") == "reauthentication_needed")
    check("a new sign-in opens the way again", change(sign_in(email, SECOND), THIRD)[0] == 200)


status_text = cli("status", "-o", "env")
values = dict(re.findall(r'^([A-Z_]+)="(.*)"$', status_text, re.M))
url, anon, service = (values.get(k, "") for k in ("DB_URL", "ANON_KEY", "SERVICE_ROLE_KEY"))
if not DB.fullmatch(url) or not anon or not service:
    sys.exit("REJECT: only the running local stack on 127.0.0.1:55322 is accepted")
for run in (recent, old):
    address, person = account()
    try:
        run(address, person)
    finally:
        call("DELETE", f"admin/users/{person}", key=service)
print("ALL PASS" if not failed else f"{failed} FAILED")
sys.exit(1 if failed else 0)
