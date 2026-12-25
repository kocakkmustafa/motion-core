"""Where the trial-project kit may go, and how it gets there.

Every request of the kit leaves through `Api`. Before each write `Api` asks the
provider again which projects the token can reach; the answer must be exactly
the one expected project. No project id, address or token stands in this
repository: ids come from the environment, the token from the Mac's keychain,
and a missing value is a refusal.
"""
from __future__ import annotations

import http.client
import json
import re
import subprocess
import time
import urllib.error
import urllib.request
import uuid
from typing import Any, Callable, Mapping

PROVIDER = "https://api.supabase.com"
# The local run and the tests use a made-up provider on this machine. Only the
# literal loopback address is accepted, and then the keychain is never read.
LOOPBACK = re.compile(r"http://127\.0\.0\.1:[0-9]{2,5}")
LOOPBACK_TOKEN = "made-up-token"
API_ENV = "MOTION_TRIAL_API"

TARGET_ENV = "MOTION_TRIAL_REF"
EXPECTED_ENV = "MOTION_TRIAL_EXPECTED_REF"
FORBIDDEN_ENV = "MOTION_TRIAL_FORBIDDEN_REF"
REF = re.compile(r"[a-z]{20}")

# Fixed on purpose: an entry that can be chosen from outside could be the entry
# of a token that reaches the live project.
KEYCHAIN_SERVICE = "yula-motion-deneme"
KEYCHAIN_ACCOUNT = "motion-deneme"
# The provider's guide on access tokens: limited tokens begin like this. Another
# kind reaches every project of the account, so it is not even sent.
SCOPED_TOKEN = re.compile(r"sbp_fc[!-~]{14,506}")


class Refusal(Exception):
    """Nothing was written by the step that raises this. Exit code 2."""


class Failure(Exception):
    """A step began and did not end as it should. Exit code 1."""


def read_ref(env: Mapping[str, str]) -> str:
    """The target ref, or a refusal. Messages name variables, never a value."""
    values = {}
    for name in (TARGET_ENV, EXPECTED_ENV, FORBIDDEN_ENV):
        value = env.get(name, "")
        if not value:
            raise Refusal(f"{name} is missing")
        if not REF.fullmatch(value):
            raise Refusal(f"{name} is not a project ref")
        values[name] = value
    if values[TARGET_ENV] == values[FORBIDDEN_ENV]:
        raise Refusal(f"{TARGET_ENV} is the forbidden (live) project")
    if values[EXPECTED_ENV] == values[FORBIDDEN_ENV]:
        raise Refusal(f"{EXPECTED_ENV} is the forbidden (live) project")
    if values[TARGET_ENV] != values[EXPECTED_ENV]:
        raise Refusal(f"{TARGET_ENV} is not the expected project")
    return values[TARGET_ENV]


def read_base(env: Mapping[str, str]) -> str:
    base = env.get(API_ENV, "")
    if not base:
        return PROVIDER
    if not LOOPBACK.fullmatch(base):
        raise Refusal(f"{API_ENV} may only be http://127.0.0.1:<port>")
    return base


def keychain_token(run: Callable[..., Any] = subprocess.run,
                   service: str = KEYCHAIN_SERVICE, account: str = KEYCHAIN_ACCOUNT) -> str:
    """The token, kept in this process only: not printed, written or passed on."""
    try:
        done = run(
            ["/usr/bin/security", "find-generic-password", "-s", service,
             "-a", account, "-w"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
            timeout=60, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        raise Refusal("the keychain could not be read") from None
    token = done.stdout.decode("ascii", "replace").strip() if done.returncode == 0 else ""
    if not token:
        raise Refusal("the token is missing in the keychain")
    if not SCOPED_TOKEN.fullmatch(token):
        raise Refusal("the keychain entry is not a token that is limited to chosen projects")
    return token


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the token to another address."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


class Api:
    """The provider's management interface, for one project."""

    def __init__(self, ref: str, base: str, token: str, pause: float = 0.6) -> None:
        self.ref = ref
        self._base = base
        self._token = token
        # The provider allows 120 requests a minute per kind; a write costs two.
        self._pause = 0.0 if base != PROVIDER else pause
        # No proxy from the environment and no redirect ever sees the token.
        self._opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _NoRedirect())

    @classmethod
    def from_environment(cls, env: Mapping[str, str],
                         token: Callable[[], str] = keychain_token) -> "Api":
        ref = read_ref(env)  # first: a wrong target never reads the keychain
        base = read_base(env)
        return cls(ref, base, LOOPBACK_TOKEN if base != PROVIDER else token())

    # ------------------------------------------------------------ transport
    def _send(self, method: str, path: str, body: bytes | None = None,
              kind: str = "application/json") -> Any:
        if self._pause:
            time.sleep(self._pause)
        request = urllib.request.Request(self._base + path, data=body, method=method)
        request.add_header("Authorization", f"Bearer {self._token}")
        request.add_header("Accept", "application/json")
        request.add_header("User-Agent", "trial-project-kit/1")
        if body is not None:
            request.add_header("Content-Type", kind)
        step = f"{method} {path.replace(self.ref, '<ref>').split('?')[0]}"
        try:
            with self._opener.open(request, timeout=180) as answer:
                raw = answer.read()
        except urllib.error.HTTPError as error:
            raise Failure(f"{step}: status {error.code}{self._reason(error)}") from None
        except (urllib.error.URLError, http.client.HTTPException, OSError) as error:
            raise Failure(f"{step}: no answer ({type(error).__name__})") from None
        if not raw:
            return None
        try:
            return json.loads(raw)
        except ValueError:
            raise Failure(f"{step}: the answer is not JSON") from None

    def _reason(self, error: urllib.error.HTTPError) -> str:
        """The provider's own message, short, one line, without token and ref."""
        try:
            answer = json.loads(error.read(4000))
            message = answer.get("message", "")
            if answer.get("missing_permissions"):  # names, on status 403
                message = f"{message} (missing: {json.dumps(answer['missing_permissions'])})"
        except (ValueError, AttributeError, OSError):
            return ""
        if not isinstance(message, str) or not message:
            return ""
        message = " ".join(message.split()).replace(self._token, "<token>")
        return ": " + message.replace(self.ref, "<ref>")[:300]

    # --------------------------------------------------------------- target
    def prove_target(self) -> dict[str, Any]:
        """The project; refuses unless the token reaches it and no other."""
        try:
            projects = self._send("GET", "/v1/projects")
        except Failure as error:
            raise Refusal(f"the projects of the token could not be read ({error})") from None
        if not isinstance(projects, list) or not projects:
            raise Refusal("the token shows no project, so its reach is not proven")
        for project in projects:
            # `id` is the older name of `ref`; when both are there, both count.
            names = [project[key] for key in ("ref", "id") if project.get(key)] \
                if isinstance(project, dict) else []
            if not names or any(name != self.ref for name in names):
                raise Refusal("the token can see a project that is not the expected one")
        if len(projects) != 1:
            raise Refusal("the expected project is listed more than once")
        if projects[0].get("status") != "ACTIVE_HEALTHY":
            raise Refusal("the project is not running (status is not ACTIVE_HEALTHY)")
        return projects[0]

    def _path(self, tail: str) -> str:
        return f"/v1/projects/{self.ref}{tail}"

    def read(self, tail: str) -> Any:
        return self._send("GET", self._path(tail))

    def write(self, method: str, tail: str, body: Any) -> Any:
        self.prove_target()
        data = None if body is None else json.dumps(body).encode()
        return self._send(method, self._path(tail), data)

    # ------------------------------------------------------------- database
    def rows(self, select: str) -> list[dict[str, Any]]:
        """One SELECT. The path is the same as for writes, so it is checked."""
        if not re.match(r"\s*(--[^\n]*\n\s*)*(select|with)\b", select, re.I):
            raise Failure("rows() takes a SELECT only")
        answer = self._send("POST", self._path("/database/query"),
                            json.dumps({"query": select}).encode())
        if not isinstance(answer, list):
            raise Failure("the database answer is not a list of rows")
        return answer

    def execute(self, sql: str) -> None:
        """One transaction: all of it or nothing."""
        self.write("POST", "/database/query", {"query": f"begin;\n{sql}\n;commit;"})

    # ------------------------------------------------------------ functions
    def deploy(self, slug: str, metadata: dict[str, Any], files: Mapping[str, bytes]) -> Any:
        mark = uuid.uuid4().hex
        parts = [f'--{mark}\r\nContent-Disposition: form-data; name="metadata"\r\n'
                 f"Content-Type: application/json\r\n\r\n{json.dumps(metadata)}\r\n".encode()]
        for name, content in files.items():
            parts.append(f'--{mark}\r\nContent-Disposition: form-data; name="file"; '
                         f'filename="{name}"\r\nContent-Type: application/typescript\r\n\r\n'
                         .encode() + content + b"\r\n")
        parts.append(f"--{mark}--\r\n".encode())
        self.prove_target()
        return self._send("POST", self._path(f"/functions/deploy?slug={slug}"),
                          b"".join(parts), f"multipart/form-data; boundary={mark}")
