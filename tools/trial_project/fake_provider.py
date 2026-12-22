"""A made-up provider on this machine, for the tests and the local run.

It answers the requests the kit makes, on 127.0.0.1 only. The database part is
a function: a stub in the tests, psql on the local stack in the local run.
Functions, settings and sign-in settings are kept in memory.
"""
from __future__ import annotations

import json
import re
import threading
from email.parser import BytesParser
from email.policy import HTTP
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

from target import LOOPBACK_TOKEN


class DatabaseError(Exception):
    pass


class FakeProvider:
    def __init__(self, ref: str, database: Callable[[str], list[dict]] = lambda sql: []) -> None:
        self.ref = ref
        self.projects: Any = [{"id": ref, "ref": ref, "status": "ACTIVE_HEALTHY"}]
        self.projects_status = 200
        self.database = database
        self.functions: dict[str, dict] = {}
        self.uploads: dict[str, dict[str, bytes]] = {}
        self.secrets: dict[str, str] = {}
        self.auth: dict[str, Any] = {"uri_allow_list": "", "password_min_length": 6}
        self.log: list[tuple[str, str]] = []
        self.after_request: Callable[[str, str], None] = lambda method, path: None
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _any(self) -> None:
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                outer.log.append((self.command, self.path))
                if self.headers.get("Authorization") != f"Bearer {LOOPBACK_TOKEN}":
                    status, answer = 401, {"message": "no"}
                else:
                    try:
                        status, answer = outer.answer(self.command, self.path, self.headers, body)
                    except DatabaseError as error:
                        status, answer = 400, {"message": str(error)}
                outer.after_request(self.command, self.path)
                raw = json.dumps(answer).encode()
                self.send_response(status)
                if status == 302:
                    self.send_header("Location", outer.base + "/elsewhere")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            do_GET = do_POST = do_PATCH = do_DELETE = _any

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def __enter__(self) -> "FakeProvider":
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *args: Any) -> None:
        self.server.shutdown()
        self.server.server_close()

    def writes(self) -> list[tuple[str, str]]:
        """Everything but reads; a database request counts as a write."""
        return [(m, p) for m, p in self.log if m != "GET"]

    def answer(self, method: str, path: str, headers: Any, body: bytes) -> tuple[int, Any]:
        if (method, path) == ("GET", "/v1/projects"):
            return self.projects_status, self.projects
        start = f"/v1/projects/{self.ref}"
        if not path.startswith(start + "/"):
            return 404, {"message": "not found"}
        tail, _, query = path[len(start):].partition("?")
        if (method, tail) == ("POST", "/database/query"):
            return 201, self.database(json.loads(body)["query"])
        if (method, tail) == ("GET", "/functions"):
            return 200, list(self.functions.values())
        if (method, tail) == ("POST", "/functions/deploy"):
            return self._deploy(query, headers, body)
        if method == "DELETE" and tail.startswith("/functions/"):
            return (200, {}) if self.functions.pop(tail.split("/")[2], None) else (404, {})
        if tail == "/secrets":
            if method == "GET":
                return 200, [{"name": n, "value": "0" * 64}
                             for n in sorted({*self.secrets, "SUPABASE_URL"})]
            if method == "DELETE" and any(not n.startswith("MOTION_") for n in json.loads(body)):
                return 400, {"message": "not a setting of this family"}
            for item in json.loads(body):
                if method == "POST":
                    self.secrets[item["name"]] = item["value"]
                else:
                    self.secrets.pop(item, None)
            return (201 if method == "POST" else 200), None
        if tail == "/config/auth":
            if method != "GET":  # the token of the guide may not write them
                return 403, {"message": "no", "missing_permissions": ["project_admin_write"]}
            return 200, self.auth
        return 404, {"message": "not found"}

    def _deploy(self, query: str, headers: Any, body: bytes) -> tuple[int, Any]:
        message = BytesParser(policy=HTTP).parsebytes(
            b"Content-Type: " + headers["Content-Type"].encode() + b"\r\n\r\n" + body)
        files, metadata = {}, None
        for part in message.iter_parts():
            content = part.get_payload(decode=True)
            if part.get_param("name", header="content-disposition") == "metadata":
                metadata = json.loads(content)
            else:
                files[part.get_param("filename", header="content-disposition")] = content
        slug = re.fullmatch(r"slug=([a-z-]+)", query)
        if not slug or metadata is None or metadata["entrypoint_path"] not in files:
            return 400, {"message": "bad deploy"}
        self.uploads[slug[1]] = files
        self.functions[slug[1]] = {"slug": slug[1], "name": metadata["name"], "status": "ACTIVE",
                                   "verify_jwt": metadata["verify_jwt"]}
        return 201, self.functions[slug[1]]
