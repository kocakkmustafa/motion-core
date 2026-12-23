"""Offline tests of the load run: made-up people, a made-up server on this machine."""
from __future__ import annotations

import base64
import contextlib
import dataclasses
import hashlib
import io
import json
import os
import signal
import socket
import sys
import tempfile
import threading
import time
import tomllib
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "trial_project")]
import crowd as crowds  # noqa: E402
import load_run  # noqa: E402
import local_run  # noqa: E402
import people  # noqa: E402
from fake_provider import FakeProvider  # noqa: E402
from target import Refusal  # noqa: E402
from verdict import (FULL, MEMBER, OVERLOAD, READ, SHORT, USAGE, WRITE, Facts, Profile, Sample,  # noqa: E402
                     budget, judge, percentile, table)

TRIAL, LIVE, OTHER = "a" * 20, "b" * 20, "c" * 20
TINY = Profile(people=4, jump_people=8, ramp=1, steady=4, jump=2, recovery=3, settle=1, slot=1,
               member_every=3, usage_every=2, repeat_every=2)


def user(number: int) -> str:
    return people.account_id(load_run.ROW, number + 1)


class Server:
    """The two services as the crowd sees them, with faults that can be chosen."""

    def __init__(self) -> None:
        self.rows = {(user(n), crowds.lesson(i)): {
            "lessonId": crowds.lesson(i), "versionTag": crowds.seeded_tag(user(n), crowds.lesson(i)),
            "deviceId": crowds.device(user(n)), "payload": {"updatedAt": 1}} for n in range(TINY.jump_people) for i in range(crowds.LESSONS)}
        self.delay = 0.0
        self.fault = lambda name, who, body: None
        self.lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: object) -> None:
                pass

            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                who = (self.headers.get("Authorization") or "").removeprefix("Bearer ")
                time.sleep(outer.delay)
                status, answer = outer.answer(self.path.rsplit("/", 1)[1], who, body)
                raw = b"" if answer is None else json.dumps(answer).encode()
                with contextlib.suppress(OSError):
                    self.send_response(status)
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)

        class Http(ThreadingHTTPServer):
            request_queue_size = 128
            daemon_threads = True
        self.http = Http(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.http.server_port}"
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def answer(self, name: str, who: str, body: dict) -> tuple[int, object]:
        with self.lock:
            fault = self.fault(name, who, body)
            if fault is not None and fault != "after":
                return fault
            if name == "motion-check-membership":
                return 200, {"active": False}
            if name == "motion-observe":
                return 204, None
            if body["action"] == "pull":
                return 200, {"records": [r for (u, _), r in self.rows.items() if u == who], "next": None}
            change = body["operations"][0]
            row = self.rows[who, change["lessonId"]]
            tag = hashlib.sha256(json.dumps(change).encode()).hexdigest()
            if row["versionTag"] not in (tag, change["baseTag"]):
                return 200, {"results": [{"outcome": "conflict"}]}
            row.update(versionTag=tag, payload=change["payload"])
            if fault == "after":  # stored, but the answer gets lost
                return 503, {"error": "server_unavailable"}
            return 200, {"results": [{"outcome": "applied", "versionTag": tag}]}

    def records(self) -> list[dict]:
        return [{"id": u, "lesson": k, "tag": r["versionTag"], "device": r["deviceId"],
                 "stamp": str(r["payload"]["updatedAt"])}
                for (u, k), r in self.rows.items()]

    def close(self) -> None:
        self.http.shutdown()
        self.http.server_close()


class CrowdTest(unittest.TestCase):
    def setUp(self) -> None:
        self.server = Server()
        self.addCleanup(self.server.close)

    def crowd(self, limits=None, profile: Profile = TINY) -> crowds.Crowd:
        users = [(user(n), user(n)) for n in range(profile.jump_people)]
        return crowds.Crowd(profile, lambda: self.server.base, "key", users, limits)

    def walk(self, crowd: crowds.Crowd) -> tuple[str, list[str]]:
        crowd.run(lambda minute: None, "restore")
        unresolved = crowd.settle()
        lost, mixed = load_run.compare(self.server.records(), crowd)
        return judge(crowd.samples, Facts(
            planned=crowd.planned, stopped=crowd.stopped, lost=crowd.lost + lost, mixed=crowd.mixed + mixed,
            unresolved=unresolved, read_and_wrote=crowd.read_and_wrote(), sign_in=[5.0],
            day_start_ms=[4.0], left_behind={}), crowd.profile)

    def test_a_fast_server_is_green_and_every_person_is_somebody_else(self) -> None:
        crowd = self.crowd()
        self.assertEqual(self.walk(crowd), ("GREEN", []))
        self.assertEqual(len({s.person for s in crowd.samples}), TINY.jump_people)
        self.assertEqual({s.person for s in crowd.samples if TINY.phase(s.at) == "recovered"}, set(range(4)))
        self.assertLessEqual(len(crowd.samples), TINY.calls())

    def test_a_deliberately_slow_function_is_red(self) -> None:
        self.server.delay = 0.6
        verdict, reasons = self.walk(self.crowd())
        self.assertEqual(verdict, "RED", reasons)
        self.assertTrue(any(r.startswith("steady: read p95") for r in reasons), reasons)

    def test_waiting_for_the_answer_before_is_not_the_delay_of_this_computer(self) -> None:
        self.server.delay = 1.5  # longer than a slot: every next call is due before the answer
        crowd = self.crowd()
        crowd.run(lambda minute: None, "restore")
        self.assertLess(percentile([s.late_ms for s in crowd.samples], .95), 250)

    def test_a_lost_answer_is_sent_again_and_nothing_is_lost(self) -> None:
        seen: set[str] = set()

        def fault(name: str, who: str, body: dict):
            if body.get("action") == "push" and who not in seen:
                seen.add(who)
                return "after"
            return None
        self.server.fault = fault
        crowd = self.crowd()
        _, reasons = self.walk(crowd)
        self.assertEqual((crowd.lost, crowd.mixed, crowd.pending), (0, 0, {}))
        self.assertFalse([r for r in reasons if "lost" in r or "person" in r], reasons)
        self.assertEqual(len(seen), sum(s.status == "503" for s in crowd.samples))

    def test_a_write_that_was_confirmed_and_is_gone_is_red(self) -> None:
        crowd = self.crowd()
        crowd.run(lambda minute: None, "restore")
        self.assertEqual(load_run.compare(self.server.records(), crowd), (0, 0))
        records = self.server.records()
        records[0]["tag"] = "0" * 64
        self.assertEqual(load_run.compare(records, crowd), (1, 0))
        self.assertEqual(load_run.compare(records[1:], crowd), (1, 0))
        records[1]["device"] = crowds.device(user(5))
        self.assertEqual(load_run.compare(records, crowd), (1, 1))

    def test_the_records_of_another_person_are_seen_at_once(self) -> None:
        def fault(name: str, who: str, body: dict):
            if body.get("action") == "pull" and who == user(0):
                return 200, {"records": [r for (u, _), r in self.server.rows.items() if u == user(1)]}
            return None
        self.server.fault = fault
        crowd = self.crowd()
        verdict, reasons = self.walk(crowd)
        self.assertGreater(crowd.mixed, 0)
        self.assertEqual(verdict, "RED", reasons)

    def test_one_foreign_or_one_missing_record_is_seen(self) -> None:
        for change, want in ((lambda rows: rows + [self.server.rows[user(1), crowds.lesson(0)]], "mixed"),
                             (lambda rows: rows[1:], "lost")):
            def fault(name: str, who: str, body: dict):
                if body.get("action") == "pull" and who == user(0):
                    return 200, {"records": change([r for (u, _), r in self.server.rows.items() if u == who])}
                return None
            self.server.fault = fault
            crowd = self.crowd()
            verdict, reasons = self.walk(crowd)
            self.assertGreater(getattr(crowd, want), 0)
            self.assertEqual(verdict, "RED", reasons)

    def test_a_record_without_its_fields_is_a_wrong_answer(self) -> None:
        for record in ({}, {"versionTag": "a"}, {"versionTag": "a", "payload": "no json"}, {"versionTag": "a", "payload": 5}):
            crowd = self.crowd()
            crowd.began = time.monotonic()
            with mock.patch.object(crowds, "post", return_value=("200", {"records": [record]}, 1, 1, 1, 1, 1)):
                crowd._read(0, 1.0)
            self.assertEqual(crowd.samples[0].status, "wrong_answer")

    def test_a_confirmed_write_that_is_rolled_back_is_lost(self) -> None:
        undone: dict = {}  # of a write that is not sent twice

        def fault(name: str, who: str, body: dict):
            if body.get("action") == "push" and who == user(1) and not undone:
                row = self.server.rows[who, body["operations"][0]["lessonId"]]
                undone.update(row=row, old=dict(row))
            elif undone.get("old"):
                undone["row"].update(undone.pop("old"))
            return None
        self.server.fault = fault
        crowd = self.crowd()
        self.assertEqual(self.walk(crowd)[0], "RED")
        self.assertGreater(crowd.lost + load_run.compare(self.server.records(), crowd)[0], 0)

    def test_a_repeat_that_ends_in_a_conflict_is_lost(self) -> None:
        seen: set[str] = set()

        def fault(name: str, who: str, body: dict):
            if body.get("action") == "push":
                known = body["operations"][0]["operationId"]
                if known in seen:
                    return 200, {"results": [{"outcome": "conflict"}]}
                seen.add(known)
            return None
        self.server.fault = fault
        crowd = self.crowd()
        self.assertEqual(self.walk(crowd)[0], "RED")
        self.assertGreater(crowd.lost, 0)

    def test_a_route_that_always_fails_is_red(self) -> None:
        for route in ("push", "pull"):
            self.server.fault = lambda name, who, body: (503, {}) if body.get("action") == route else None
            self.assertEqual(self.walk(self.crowd())[0], "RED")

    def test_a_stall_of_this_computer_counts_for_every_call_it_delays(self) -> None:
        crowd = self.crowd()
        crowd.began = time.monotonic() - 60  # all calls are a minute late
        crowd.waits[0].append((crowd.began + 5, crowd.began + 15))  # ten seconds of it the server's
        crowd._read(0, 1.0)
        crowd._read(0, 8.0)
        self.assertEqual([round(s.late_ms / 1000) for s in crowd.samples], [49, 45])

    def test_the_budget_ends_the_run(self) -> None:
        crowd = self.crowd(load_run.Budget(20, 10**9))
        self.assertNotEqual(self.walk(crowd)[0], "GREEN")
        self.assertEqual(len(crowd.samples), 20)
        self.assertIn("budget", crowd.stopped)
        crowd = self.crowd(load_run.Budget(10**6, 5000))
        self.walk(crowd)
        self.assertIn("budget", crowd.stopped)

    def test_a_target_that_changes_ends_the_run(self) -> None:
        crowd = self.crowd()
        answers = iter([self.server.base] * 5)

        def base() -> str:
            try:
                return next(answers)
            except StopIteration:
                raise Refusal("the target changed") from None
        crowd.base = base
        crowd.run(lambda minute: None, "restore")
        self.assertIn("the target changed", crowd.stopped)
        self.assertEqual(len(crowd.samples), 5)

    def test_three_bad_minutes_end_the_run(self) -> None:
        crowd = self.crowd(profile=FULL)
        crowd.samples = [Sample(m * 60 + n, n, READ, "503" if n < 15 else "ok", 1, 1, 1, 1, 0)
                         for m in range(3) for n in range(50)]
        crowd._look_for_overload(3)
        self.assertEqual(crowd.stopped, "")
        crowd._look_for_overload(4)
        self.assertEqual(crowd.stopped, OVERLOAD)

    def test_signing_in_keeps_the_order_and_the_pace(self) -> None:
        def answer(name: str, who: str, body: dict):
            return 200, {"user": {"id": body["email"]}, "access_token": "t-" + body["email"]}
        self.server.fault = answer
        began = time.monotonic()
        users, times, errors = crowds.sign_in(lambda: self.server.base, "key", ["x", "y", "z"], "p", 600)
        self.assertEqual((users, errors, len(times)), ([(n, f"t-{n}") for n in "xyz"], 0, 3))
        self.assertGreater(time.monotonic() - began, 0.19)


def good_samples(profile: Profile) -> list[Sample]:
    """400 of each route in each phase, all good."""
    begin = {"ramp": (0, profile.ramp), "steady": (profile.ramp, profile.steady),
             "jump": (profile.ramp + profile.steady, profile.jump),
             "settling": (profile.end - profile.recovery, profile.settle),
             "recovered": (profile.end - profile.recovery + profile.settle, profile.recovery - profile.settle)}
    return [Sample(start + n % long, n % profile.people, route, "ok", 100, 1, 10, 10, 1)
            for start, long in begin.values() for n in range(400) for route in (READ, WRITE, MEMBER, USAGE)]


PLANNED = dict.fromkeys(("ramp", "steady", "jump", "settling", "recovered"), 1600)


class VerdictTest(unittest.TestCase):
    def facts(self, **change) -> Facts:
        values = {"planned": PLANNED, "read_and_wrote": SHORT.people, "sign_in": [100.0], "day_start_ms": [4.0],
                  "left_behind": {}}
        return Facts(**{**values, **change})

    def judged(self, samples=None, **change) -> str:
        return judge(samples or good_samples(SHORT), self.facts(**change), SHORT)[0]

    def spoiled(self, phase: str, count: int, route: str = "", **change) -> list[Sample]:
        """The good samples; the first `count` of the phase (and route) changed."""
        samples = good_samples(SHORT)
        found = [i for i, s in enumerate(samples) if SHORT.phase(s.at) == phase and s.route == (route or s.route)]
        for i in found[:count]:
            samples[i] = samples[i]._replace(**change)
        return samples

    def test_the_plan_is_that_of_the_road_map(self) -> None:
        self.assertEqual((FULL.people, FULL.jump_people), (1000, 2000))
        self.assertEqual((FULL.ramp, FULL.steady, FULL.jump, FULL.recovery), (300, 1800, 120, 600))
        # Two reads and a write a minute; membership at most 6 an hour.
        self.assertEqual((FULL.slot, FULL.member_every), (20, 600))
        self.assertEqual([FULL.phase(x) for x in (0, 299, 300, 2099, 2100, 2219, 2220, 2519, 2520)],
                         ["ramp"] * 2 + ["steady"] * 2 + ["jump"] * 2 + ["settling"] * 2 + ["recovered"])
        # The second thousand is there within 20 seconds and leaves together.
        self.assertEqual([FULL.stay(n) for n in (0, 999, 1000, 1500)],
                         [(0.0, 2820.0), (299.7, 2820.0), (2100.0, 2220.0), (2110.0, 2220.0)])

    def test_each_limit_is_red_alone(self) -> None:
        self.assertEqual(self.judged(), "GREEN")
        for change in ({"lost": 1}, {"mixed": 1}, {"unresolved": 1}, {"left_behind": {"x": 1}},
                       {"left_behind": None}, {"sign_in": [1501.0]}, {"sign_in": []}, {"sign_in_errors": 1},
                       {"day_start_ms": [51.0]}, {"stopped": OVERLOAD}):
            self.assertEqual(self.judged(**change), "RED", change)
        for route, limit in ((READ, 500), (WRITE, 1000), (MEMBER, 500), (USAGE, 1000)):
            for ms, want in ((limit, "GREEN"), (limit + 1, "RED")):
                samples = [s._replace(ms=ms) if s.route == route else s for s in good_samples(SHORT)]
                self.assertEqual(self.judged(samples), want, (route, ms))

    def test_one_percent_of_errors_is_red_and_a_refusal_for_the_rate_counts(self) -> None:
        for phase in ("ramp", "steady", "recovered"):
            for count, want in ((3, "GREEN"), (4, "RED")):  # of the 400 of one route
                self.assertEqual(self.judged(self.spoiled(phase, count, WRITE, status="429", ms=1)), want, phase)

    def test_an_outage_in_the_jump_is_red(self) -> None:
        for count, want in ((19, "GREEN"), (20, "RED"), (400, "RED")):
            self.assertEqual(self.judged(self.spoiled("jump", count, READ, status="503")), want, count)
        self.assertEqual(self.judged(self.spoiled("jump", 1600, status="no_answer:ConnectionResetError")), "RED")

    def test_without_the_load_nothing_is_green(self) -> None:
        for change in ({"planned": {}}, {"read_and_wrote": SHORT.people - 1}, {"day_start_ms": None},
                       *({"planned": {**PLANNED, phase: 1617}} for phase in PLANNED)):
            self.assertEqual(self.judged(**change), "NOT_A_MEASUREMENT", change)
        for phase in PLANNED:
            self.assertEqual(self.judged(self.spoiled(phase, 100, late_ms=300)), "NOT_A_MEASUREMENT", phase)
        no_reads = [s for s in good_samples(SHORT) if s.route != READ]
        self.assertEqual(self.judged(no_reads, planned=dict.fromkeys(PLANNED, 1200)), "NOT_A_MEASUREMENT")
        self.assertNotEqual(judge([], Facts({}), SHORT)[0], "GREEN")

    def test_a_fault_of_the_server_stays_red_when_the_rest_is_void(self) -> None:
        slow = self.spoiled("steady", 400, READ, ms=9000)
        self.assertEqual(self.judged(slow, day_start_ms=None, stopped="the database"), "RED")
        self.assertEqual(self.judged(slow, planned={**PLANNED, "recovered": 9999}), "RED")
        # In a phase that this computer did not serve, the time says nothing.
        self.assertEqual(self.judged(slow, planned={**PLANNED, "steady": 9999}), "NOT_A_MEASUREMENT")
        self.assertEqual(self.judged(failed="Failure: x"), "RED")

    def test_a_fast_refusal_does_not_make_the_time_better(self) -> None:
        samples = [Sample(1, 0, READ, "429", 1, 1, 1, 1, 0)] * 9 + [Sample(1, 0, READ, "ok", 900, 1, 1, 1, 0)]
        line, = table(samples, SHORT)
        self.assertEqual((line["p50"], line["errors"]), (900, {"429": 9}))
        self.assertEqual(percentile(range(1, 101), .95), 95)

    def test_the_budget_looks_at_the_whole_organization(self) -> None:
        self.assertEqual(budget(FULL, 0, 0, 3000).calls, FULL.calls())
        self.assertLess(FULL.calls(), 200_000)
        for used, mb, own in ((400_000 - FULL.calls() + 1, 0, 3000), (0, 1001, 3000), (-1, 0, 3000), (0, 0, 0), (0, 0, 2000)):
            with self.assertRaises(ValueError):
                budget(FULL, used, mb, own)


class TrialTest(unittest.TestCase):
    def setUp(self) -> None:
        self.provider = FakeProvider(TRIAL, lambda sql: [{"is_ours": True}])
        self.provider.projects[0]["name"] = "trial"
        self.enterContext(self.provider)
        self.env = {"MOTION_TRIAL_REF": TRIAL, "MOTION_TRIAL_EXPECTED_REF": TRIAL,
                    "MOTION_TRIAL_FORBIDDEN_REF": LIVE, "MOTION_TRIAL_API": self.provider.base,
                    load_run.NAME_ENV: "The Live One", load_run.KEY_ENV: "sb_publishable_" + "x" * 8}

    def place(self) -> load_run.TrialPlace:
        return load_run.TrialPlace(self.env, None, 28)

    def writes(self) -> list:
        return [path for method, path in self.provider.log if path.endswith("/database/query")]

    def test_the_live_project_is_refused_by_ref_and_by_name(self) -> None:
        self.env["MOTION_TRIAL_REF"] = LIVE
        with self.assertRaises(Refusal):
            self.place()
        self.assertEqual(self.provider.log, [])
        self.env["MOTION_TRIAL_REF"] = TRIAL
        for name in ("the live one", " The Live One ", "", None):
            self.provider.projects[0]["name"] = name
            with self.assertRaises(Refusal):
                self.place().execute("delete from x")
        self.assertEqual(self.writes(), [])

    def test_the_target_is_read_before_every_request(self) -> None:
        place = self.place()
        self.assertEqual(place.base(), f"https://{TRIAL}.supabase.co")
        for change in ({"MOTION_TRIAL_REF": LIVE}, {"MOTION_TRIAL_REF": OTHER}, {"MOTION_TRIAL_REF": ""}):
            with mock.patch.dict(self.env, change), self.assertRaises(Refusal):
                place.base()
            with mock.patch.dict(self.env, change), self.assertRaises(Refusal):
                place.execute("delete from x")
        self.assertEqual(self.provider.log, [])

    def test_a_token_that_reaches_more_later_stops_it(self) -> None:
        place = self.place()
        place.prove()
        self.provider.projects.append({"id": OTHER, "ref": OTHER, "status": "ACTIVE_HEALTHY", "name": "x"})
        with self.assertRaises(Refusal):
            place.execute("delete from x")
        self.assertEqual(self.writes(), [])

    def test_a_secret_key_or_a_missing_name_is_refused(self) -> None:
        for name, value in ((load_run.KEY_ENV, "sb_secret_x"), (load_run.KEY_ENV, ""), (load_run.NAME_ENV, " ")):
            with mock.patch.dict(self.env, {name: value}), self.assertRaises(Refusal):
                self.place()

    def test_the_command_refuses_before_it_makes_anything(self) -> None:
        del self.env["MOTION_TRIAL_API"]
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, self.env, clear=True), \
                mock.patch.object(load_run, "BOOK", Path(folder) / "used.jsonl"):
            out = Path(folder) / "out"
            for used, want in (("450000", "80 %"), ("0", "forbidden (live)")):
                with contextlib.redirect_stderr(io.StringIO()) as said, \
                        mock.patch.dict(os.environ, {"MOTION_TRIAL_REF": LIVE}):
                    code = load_run.main(["trial", "--out-dir", str(out), "--used-calls", used,
                                          "--used-mb", "0", "--own-mb", "3000", "--period-began", "2026-12-01"])
                self.assertEqual(code, 2)
                self.assertIn(want, said.getvalue())
                self.assertFalse(out.exists())
        self.assertEqual(self.provider.log, [])

    def test_a_foreign_entry_for_the_checks_is_refused(self) -> None:
        for words in (["clean-trial"], ["trial", "--out-dir", "/nowhere/x", "--used-calls", "0", "--used-mb", "0",
                                        "--own-mb", "1", "--period-began", "2026-12-01"]):
            with mock.patch.dict(os.environ, self.env), contextlib.redirect_stderr(io.StringIO()) as said:
                self.assertEqual(load_run.main(words), 2)
            self.assertIn("MOTION_TRIAL_API", said.getvalue())
        self.assertEqual(self.provider.log, [])

    def test_what_was_used_here_counts_from_the_first_day_of_the_period(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            book = Path(folder) / "a/used.jsonl"
            self.assertEqual(load_run.used_here(book, "2026-12-01"), (0, 0))
            load_run.book_in(book, 161_005, 3_000_000)
            load_run.book_in(book, 5, 1_000_000)
            self.assertEqual(load_run.used_here(book, "2026-12-01"), (161_010, 4))
            self.assertEqual(load_run.used_here(book, "9999-01-01"), (0, 0))

    def test_a_run_that_the_page_does_not_show_yet_is_added(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            book, now = Path(folder) / "used.jsonl", time.time()
            load_run.book_in(book, 161_005, 3_000_000)
            for later, expected in ((0, (391_005, 503)), (5 * 86_400, (230_000, 500))):
                self.assertEqual(load_run.used(book, "2026-12-01", 230_000, 500, now + later), expected)
            self.assertEqual(load_run.used(book, "2026-12-01", 0, 0, now + 5 * 86_400), (161_005, 3))
            with self.assertRaises(ValueError):
                load_run.used(book, "9999-01-01", 0, 0, now)


class MadeUpPlace(load_run.Place):
    """The made-up server, and a database that can fail at chosen statements."""
    name, key = "made-up place", "key"

    def __init__(self, server: Server) -> None:
        self.server, self.broken, self.left, self.cleaned = server, {}, 0, 0

    def base(self) -> str:
        return self.server.base

    def prove(self) -> None:
        pass

    def fail(self, sql: str) -> None:
        for part, times in self.broken.items():
            if part in sql and times:
                self.broken[part] -= 1
                raise load_run.Failure("the provider did not answer")

    def execute(self, sql: str) -> None:
        self.fail(sql)
        self.cleaned += "delete from auth.users" in sql

    def rows(self, sql: str) -> list[dict]:
        self.fail(sql)
        if sql == load_run.OUR_ROWS:
            return [{"users": self.left if self.cleaned else 0}]
        return {load_run.ROWS: [], load_run.RECORDS: self.server.records(), load_run.QUERIES: [],
                load_run.DATABASE: [{"mb": 1}], load_run.DAY_START: [{"result": "ok", "ms": 3}]}.get(sql, [{}])


class RunTest(unittest.TestCase):
    """The whole way: accounts, load, comparison, tidying up, report."""

    def walk(self, **broken) -> tuple[object, str, MadeUpPlace, str]:
        server = Server()
        self.addCleanup(server.close)
        token = lambda who: "x." + base64.urlsafe_b64encode(json.dumps({"exp": 9e9, "sub": who}).encode()).decode()

        def fault(name: str, who: str, body: dict):
            if "email" in body:
                number = int(body["email"].split("-")[-1][:4]) - 1
                return 200, {"user": {"id": user(number)}, "access_token": token(user(number))}
            return None
        server.fault = fault
        plain = server.answer
        server.answer = lambda name, who, body: plain(
            name, json.loads(base64.urlsafe_b64decode(who[2:]))["sub"] if who else "", body)
        place = MadeUpPlace(server)
        place.left = broken.pop("left", 0)
        place.broken = broken.pop("broken", {})
        said: list[str] = []
        profile = dataclasses.replace(TINY, minute=2)
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(load_run.signal, "signal"):
            try:
                end: object = load_run.run(place, profile, Path(folder), said.append, 0.01)
            except (Exception, SystemExit) as error:
                end = type(error).__name__
            report = Path(folder) / "report.md"
            return end, report.read_text() if report.exists() else "", place, "\n".join(said)

    def test_from_the_accounts_to_the_report(self) -> None:
        end, report, place, said = self.walk()
        self.assertEqual(end, 0, said)
        self.assertIn("# Load run: GREEN (NOT the full plan", report)
        self.assertIn("test data left: nothing", said)
        # The provider hiccups twice while tidying up; the third attempt does it.
        end, report, place, said = self.walk(broken={"delete from auth.users": 2, "as stamp": 1})
        self.assertEqual((end, place.cleaned), ("Failure", 1), said)
        self.assertIn("# Load run: RED", report)
        self.assertIn("the run itself failed", report)

    def test_data_that_may_be_left_is_never_a_harmless_end(self) -> None:
        for how, want in (({"broken": {"delete from auth.users": 99}}, "TEST DATA MAY BE LEFT"),
                          ({"left": 3}, "test data left: {'auth.users': 3}")):
            end, report, _, said = self.walk(**how)
            self.assertEqual(end, "DataLeft")
            self.assertIn(want, said)
            self.assertIn("# Load run: RED", report)

    def test_a_run_stopped_from_outside_cleans_and_says_what_is_left(self) -> None:
        for left, want in ((0, "SystemExit"), (3, "DataLeft")):
            with mock.patch.object(crowds.Crowd, "run", side_effect=SystemExit(143)):
                end, _, place, _ = self.walk(left=left)
            self.assertEqual(end, want)
            self.assertGreater(place.cleaned, 0)


class TreeTest(unittest.TestCase):
    def test_cleaning_goes_on_without_a_terminal_and_gives_the_signals_back(self) -> None:
        def closed(_: str) -> None:
            raise OSError("closed")
        handler, answers = signal.getsignal(signal.SIGTERM), [load_run.Failure("x"), {}]
        with mock.patch.object(load_run, "left_behind", side_effect=answers):
            self.assertEqual(load_run.tidy(mock.Mock(clean="", name="x"), {}, closed, 0), {})
        self.assertIs(signal.getsignal(signal.SIGTERM), handler)

    def test_accounts_and_cleaning_wait_for_each_other(self) -> None:
        for sql in (load_run.seed_sql("x" * 12, 2), load_run.CLEAN, load_run.LocalPlace.clean):
            self.assertTrue(sql.startswith(load_run.ONE_AT_A_TIME))

    def test_the_local_copy_is_switched_on_and_can_be_made_slow(self) -> None:
        path = local_run.source.ROOT / "supabase/functions/motion-ostinato-progress/index.ts"
        before = path.read_bytes()
        with tempfile.TemporaryDirectory() as folder:
            load_run.local_tree(Path(folder), "k" * 32, 1500)
            copy = Path(folder) / "supabase"
            self.assertIn("setTimeout(go, 1500)", (copy / "functions/motion-ostinato-progress/index.ts").read_text())
            settings = tomllib.loads((copy / "config.toml").read_text())
            self.assertEqual(settings["db"]["settings"]["max_connections"], 400)
            self.assertEqual(settings["auth"]["rate_limit"]["sign_in_sign_ups"], 100000)
            self.assertIn("MOTION_OSTINATO_PROGRESS_MODE=on\n", (copy / "functions/.env").read_text())
        self.assertEqual(path.read_bytes(), before)

    def test_a_mail_after_a_sign_in_is_taken(self) -> None:
        with load_run.mail_sink(0) as mails, socket.create_connection(mails.address, timeout=10) as line:
            talk = line.makefile("rwb")
            for say, want in (("", b"220"), ("EHLO x", b"250"), ("AUTH PLAIN eA==", b"235"), ("MAIL FROM:<a@b.c>", b"250"),
                              ("RCPT TO:<a@b.c>", b"250"), ("DATA", b"354"),
                              ("Subject: =?UTF-8?B?ecO8aw==?=\r\n\r\nSubject: no\r\n.", b"250"), ("QUIT", b"221")):
                if say:
                    talk.write(say.encode() + b"\r\n")
                    talk.flush()
                self.assertEqual(talk.readline()[:3], want, say)
        self.assertEqual(mails, ["yük"])

    def test_only_accounts_of_this_row_are_removed(self) -> None:
        self.assertIn("like '0a220000-0102-%'", load_run.CLEAN)
        self.assertIn(people.MADE_UP, load_run.CLEAN)
        self.assertEqual(load_run.OURS, user(0)[:14] + "%")
        # Without a word of a person clean-trial leaves the nameless counters alone.
        self.assertNotIn("counters", load_run.CLEAN)
        self.assertIn("not like 'n:%'", load_run.TrialPlace.clean)


if __name__ == "__main__":
    unittest.main()
