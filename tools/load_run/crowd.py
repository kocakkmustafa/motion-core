"""The people of the load run: one thread, one account and one session each.

A person makes calls at fixed times, also when the server is slow, because real
people do not wait for each other. Every call opens its own connection: the
phone closes an idle one after 15 seconds and calls every 20.
"""
from __future__ import annotations

import gzip
import hashlib
import http.client
import json
import random
import socket
import ssl
import threading
import time
import uuid
from typing import Any, Callable
from urllib.parse import urlsplit

from verdict import (MEMBER, READ, REPEAT, SIGN_IN, USAGE, WRITE, OVERLOAD, OVERLOAD_SHARE, Budget,
                     Profile, Sample)

TIMEOUT = 10.0
LESSONS = 20
COURSE = "gtr"


def lesson(number: int) -> str:
    return f"gtr-s1-m{number + 1:02d}-01"


def device(user_id: str) -> str:
    """The person's own phone. A record of somebody else shows by it."""
    return str(uuid.uuid5(uuid.UUID(user_id), "phone"))


def payload(user_id: str, runs: int) -> dict[str, Any]:
    """A practised lesson: five best attempts and three parts, about 700 characters."""
    at = 1_798_000_000_000 + runs
    return {
        "updatedAt": at, "runsBase": 0, "runsByDevice": {device(user_id): runs},
        "bests": [{"criteria": c, "passed": True, "bpm": 60 + c, "correct": 30, "different": 2,
                   "unheard": 1, "at": at} for c in range(1, 6)],
        "parts": [{"index": i, "passed": True, "at": at} for i in range(3)],
        "bestAccuracyMillionths": 937_500, "bestBpm": 65, "lastRunAt": at,
    }


def seeded_tag(user_id: str, lesson_id: str) -> str:
    """The version of a record that the preparation put there."""
    return hashlib.sha256(f"{user_id}/{lesson_id}".encode()).hexdigest()


def post(base: str, path: str, headers: dict[str, str], body: Any,
         timeout: float = TIMEOUT) -> tuple[str, Any, float, float, int, int, int]:
    """(status, answer, ms, ms of the connection, bytes sent, received, and of the open answer)."""
    parts = urlsplit(base)
    raw = json.dumps(body, separators=(",", ":")).encode()
    kind = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
    options = {"context": _TLS} if parts.scheme == "https" else {}
    line = kind(parts.hostname, parts.port, timeout=timeout, **options)
    began = time.monotonic()
    connected, received, opened = 0.0, 0, 0
    status, answer = "no_answer", None
    try:
        line.connect()
        connected = (time.monotonic() - began) * 1000
        line.request("POST", path, raw, {**headers, "Content-Type": "application/json",
                                         "Accept-Encoding": "gzip", "Connection": "close"})
        got = line.getresponse()
        data = got.read()
        received = len(data) + sum(len(k) + len(v) + 4 for k, v in got.getheaders())
        status = str(got.status)
        if got.getheader("Content-Encoding") == "gzip":
            data = gzip.decompress(data)
        opened = len(data)
        answer = json.loads(data) if data else None
    except (TimeoutError, socket.timeout):
        status = "timeout"
    except (OSError, http.client.HTTPException) as error:
        status = f"no_answer:{type(error).__name__}"  # refused, reset or closed
    except ValueError:
        status = f"{status}_not_json"
    finally:
        line.close()
    return status, answer, (time.monotonic() - began) * 1000, connected, len(raw), received, opened


_TLS = ssl.create_default_context()


OVERHEAD = 2_000  # bytes for each call, a careful guess


def stamp_of(record: dict) -> Any:
    body = record["payload"]
    return (json.loads(body) if isinstance(body, str) else body)["updatedAt"]


class Crowd:
    """All people, their samples and what must be true about their records."""

    def __init__(self, profile: Profile, functions_base: Callable[[], str], key: str,
                 users: list[tuple[str, str]], budget: Budget | None = None) -> None:
        # `functions_base` reads and checks the target anew at every call.
        self.profile, self.base, self.key = profile, functions_base, key
        self.users, self.budget = users, budget
        self.samples: list[Sample] = []
        self.planned: dict[str, int] = {}
        self.lost = self.mixed = 0
        self.tags: dict[tuple[str, str], str] = {
            (user, lesson(n)): seeded_tag(user, lesson(n)) for user, _ in users for n in range(LESSONS)}
        self.pending: dict[str, dict] = {}
        # From when to when each person waited for an answer.
        self.waits: list[list[tuple[float, float]]] = [[] for _ in users]
        self.stop = threading.Event()
        self.stopped = ""
        self._lock = threading.Lock()
        self.moved = self.calls = 0

    # ------------------------------------------------------------- one call
    def _call(self, number: int, route: str, due: float, name: str, body: dict,
              good: Callable[[Any], bool]) -> tuple[Any, str]:
        """(the answer, "ok" or a class of error). Every call is recorded."""
        with self._lock:
            if self.budget and (self.calls >= self.budget.calls or self.moved >= self.budget.received):
                self._end("the budget of this run is used up")
            if self.stop.is_set() and due < self.profile.end:
                return None, "not sent"
            self.calls += 1
        token = self.users[number][1]
        headers = {"apikey": self.key}
        if route != USAGE:
            headers["Authorization"] = f"Bearer {token}"
        # A person makes one call at a time, as the app does. What passed since the
        # call was due counts as this computer's delay, except waiting for answers.
        start = time.monotonic()
        waited = 0.0
        for begin, end in reversed(self.waits[number]):
            if end <= self.began + due:
                break
            waited += end - max(begin, self.began + due)
        late = max(0.0, (start - self.began - due - waited) * 1000)
        status, answer, ms, connected, sent, received, opened = post(
            self.base(), f"/functions/v1/{name}", headers, body)
        self.waits[number].append((start, time.monotonic()))
        if status in ("200", "204"):
            try:
                status = "ok" if good(answer) else "wrong_answer"
            except (KeyError, TypeError, IndexError, AttributeError, ValueError):
                status = "wrong_answer"
        with self._lock:
            # The function itself fetched the open answer through the project's own
            # address, and the provider may count that way too. OVERHEAD: the headers
            # and the question who the person is.
            self.moved += sent + received + opened + OVERHEAD
            if due < self.profile.end:  # the last repeats are no load
                self.samples.append(Sample(due, number, route, status, ms, connected,
                                           sent, received, late))
        return answer, status

    def _end(self, why: str) -> None:
        if not self.stopped:
            self.stopped = why
        self.stop.set()

    def end(self, why: str) -> None:
        with self._lock:
            self._end(why)

    # ----------------------------------------------------------- the routes
    def _membership(self, number: int, due: float) -> None:
        self._call(number, MEMBER, due, "motion-check-membership", {"appId": "ostinato"},
                   lambda a: a["active"] is False)

    def _usage(self, number: int, due: float) -> None:
        self._call(number, USAGE, due, "motion-observe", {
            "deviceToken": hashlib.sha256(self.users[number][0].encode()).hexdigest()[:32],
            "appId": "ostinato", "appVersion": "0.0.102", "platform": "ios", "kind": "counter",
            "counterName": self.counter_name, "permission": "adult_usage_v1"}, lambda a: True)

    def _read(self, number: int, due: float) -> None:
        user = self.users[number][0]
        answer, status = self._call(number, READ, due, "motion-ostinato-progress",
                                    {"action": "pull", "expectedUserId": user},
                                    lambda a: all(r["versionTag"] and stamp_of(r) for r in a["records"]))
        if status != "ok":
            return
        missing = {lesson(n) for n in range(LESSONS)}
        for record in answer["records"]:
            name = record.get("lessonId")
            if record.get("deviceId") != device(user) or name not in missing:
                self._count("mixed")
                continue
            missing.remove(name)
            if not self.expected(user, name, record["versionTag"], stamp_of(record)):
                self._count("lost")
        self._count("lost", len(missing))

    def expected(self, user: str, name: str, tag: str, stamp: Any) -> bool:
        """The last confirmed version, or that of the write whose answer never came."""
        waiting = self.pending.get(user)
        return tag == self.tags[user, name] or bool(
            waiting and waiting["lessonId"] == name and str(stamp) == str(waiting["payload"]["updatedAt"]))

    def _count(self, name: str, more: int = 1) -> None:
        with self._lock:
            setattr(self, name, getattr(self, name) + more)

    def _write(self, number: int, due: float, turn: int) -> None:
        user = self.users[number][0]
        # Without an answer the phone sends the SAME operation again.
        again = self.pending.get(user)
        change = again or self._operation(user, turn)
        self.pending[user] = change
        tag = self._push(number, WRITE, due, user, change)
        if tag is None:
            return
        self.tags[user, change["lessonId"]] = tag
        del self.pending[user]
        if (turn + number) % self.profile.repeat_every == 0:
            # As after an answer that got lost on the way: nothing may change.
            self._plan([due])
            second = self._push(number, REPEAT, due, user, change)
            if second not in (None, tag):
                self._count("lost")

    def _plan(self, dues: list[float]) -> None:
        with self._lock:
            for due in dues:
                phase = self.profile.phase(due)
                self.planned[phase] = self.planned.get(phase, 0) + 1

    def _operation(self, user: str, turn: int) -> dict:
        name = lesson(turn % LESSONS)
        return {"operationId": str(uuid.uuid4()), "courseId": COURSE, "lessonId": name,
                "generation": 0, "deleted": False, "format": 2, "deviceId": device(user),
                "baseTag": self.tags[user, name], "payload": payload(user, turn + 2)}

    def _push(self, number: int, route: str, due: float, user: str, change: dict) -> str | None:
        answer, status = self._call(number, route, due, "motion-ostinato-progress",
                                    {"action": "push", "expectedUserId": user, "operations": [change]},
                                    lambda a: a["results"][0]["outcome"] == "applied")
        if status == "ok":
            return answer["results"][0]["versionTag"]
        if status == "wrong_answer":
            # Nobody else writes to this account and the same operation may come twice.
            # A conflict means: what was confirmed before is not there any more.
            self._count("lost")
        return None

    # ----------------------------------------------------------------- time
    def _person(self, number: int) -> None:
        p = self.profile
        come, go = p.stay(number)
        plan = [(come + n * p.member_every, 0, MEMBER) for n in range(9999)
                if come + n * p.member_every < go]
        plan += [(come + 1 + n * p.usage_every, 0, USAGE) for n in range(p.usage_max)
                 if come + 1 + n * p.usage_every < go]
        first = come + 2 + random.Random(number).random() * (p.slot - 2)
        turn = 0
        while first + turn * p.slot < go:
            plan.append((first + turn * p.slot, turn, WRITE if turn % 3 == 1 else READ))
            turn += 1
        self._plan([due for due, *_ in plan])
        for due, turn, route in sorted(plan):
            if self.stop.wait(max(0.0, self.began + due - time.monotonic())):
                return
            if route == MEMBER:
                self._membership(number, due)
            elif route == USAGE:
                self._usage(number, due)
            elif route == READ:
                self._read(number, due)
            else:
                self._write(number, due, turn // 3)

    def _guarded(self, number: int) -> None:
        try:
            self._person(number)
        except BaseException as error:  # a refused target, or a fault of this script
            self.end(f"{type(error).__name__}: {error}")

    def run(self, every_minute: Callable[[int], None], counter_name: str) -> None:
        """Until the end of the profile. `every_minute` may raise to stop all."""
        self.counter_name = counter_name
        threading.stack_size(512 * 1024)
        self.began = time.monotonic() + 1
        people = [threading.Thread(target=self._guarded, args=(n,), daemon=True)
                  for n in range(self.profile.jump_people)]
        for one in people:
            one.start()
        try:
            for minute in range(1, self.profile.end // self.profile.minute + 1):
                if self.stop.wait(max(0.0, self.began + minute * self.profile.minute - time.monotonic())):
                    break
                every_minute(minute)
                self._look_for_overload(minute)
        except BaseException as error:
            self.end(f"{type(error).__name__}: {error}")
            if not isinstance(error, Exception):
                raise
        finally:
            for one in people:
                one.join(self.profile.end + 60)

    def _look_for_overload(self, minute: int) -> None:
        """Three bad minutes one after the other end the run: more would be harm."""
        with self._lock:
            recent = [s for s in self.samples if (minute - 4) * 60 <= s.at < (minute - 1) * 60]
        for n in range(minute - 4, minute - 1):
            found = [s for s in recent if n * 60 <= s.at < (n + 1) * 60]
            if len(found) < 20 or sum(s.status != "ok" for s in found) < OVERLOAD_SHARE * len(found):
                return
        self.end(OVERLOAD)

    def settle(self) -> int:
        """Sends the writes without an answer again; how many stay without one.
        Two minutes at most: a dead server would keep 2,000 repeats for hours."""
        until = time.monotonic() + 120
        numbers = {user: n for n, (user, _) in enumerate(self.users)}
        for _ in range(3):
            for user, change in list(self.pending.items()):
                if time.monotonic() > until:
                    return len(self.pending)
                tag = self._push(numbers[user], REPEAT, float(self.profile.end), user, change)
                if tag:
                    self.tags[user, change["lessonId"]] = tag
                    del self.pending[user]
        return len(self.pending)

    def read_and_wrote(self) -> int:
        did: dict[int, set[str]] = {}
        for s in self.samples:
            if self.profile.phase(s.at) == "steady":
                did.setdefault(s.person, set()).add(s.route)
        return sum({READ, WRITE} <= routes for n, routes in did.items() if n < self.profile.people)


def sign_in(auth_base: Callable[[], str], key: str, emails: list[str], password: str,
            per_minute: int, at_once: int = 8) -> tuple[list[tuple[str, str]], list[float], int]:
    """(user id and token of each, ms of each, errors). One account, one session."""
    found: list[tuple[str, str] | None] = [None] * len(emails)
    times: list[float] = []
    errors = 0
    lock, waiting = threading.Lock(), iter(range(len(emails)))
    began = time.monotonic()

    def worker() -> None:
        nonlocal errors
        while True:
            with lock:
                n = next(waiting, None)
            if n is None:
                return
            time.sleep(max(0.0, began + n * 60 / per_minute - time.monotonic()))
            for _ in range(3):
                status, answer, ms, *_rest = post(
                    auth_base(), "/auth/v1/token?grant_type=password", {"apikey": key},
                    {"email": emails[n], "password": password}, 60)
                with lock:
                    if status == "200":
                        times.append(ms)
                        found[n] = (answer["user"]["id"], answer["access_token"])
                        break
                    errors += 1
    workers = [threading.Thread(target=worker, daemon=True) for _ in range(at_once)]
    for one in workers:
        one.start()
    for one in workers:
        one.join()
    return [one for one in found if one], times, errors


__all__ = ["Crowd", "sign_in", "SIGN_IN"]
