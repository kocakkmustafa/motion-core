"""Offline tests of the load run: made-up people, a made-up server on this machine."""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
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
TINY = Profile(people=4, jump_people=8, ramp=1, steady=6, jump=2, recovery=4, settle=1, slot=1,
               member_every=3, usage_every=2, repeat_every=2)


def user(number: int) -> str:
    return people.account_id(load_run.ROW, number + 1)


class Server:
    """The two services as the crowd sees them, with faults that can be chosen."""

    def __init__(self) -> None:
        self.rows = {(user(n), crowds.lesson(i)): {
            "lessonId": crowds.lesson(i), "versionTag": crowds.seeded_tag(user(n), crowds.lesson(i)),
            "deviceId": crowds.device(user(n))} for n in range(TINY.jump_people) for i in range(crowds.LESSONS)}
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
            row["versionTag"] = tag
            if fault == "after":  # stored, but the answer gets lost
                return 503, {"error": "server_unavailable"}
            return 200, {"results": [{"outcome": "applied", "versionTag": tag}]}

    def records(self) -> list[dict]:
        return [{"id": u, "lesson": k, "tag": r["versionTag"], "device": r["deviceId"]}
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
        self.assertNotEqual(verdict, "GREEN")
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
    return [Sample(at, n % profile.people, route, "ok", 100, 1, 10, 10, 1)
            for n in range(400) for route in (READ, WRITE, MEMBER, USAGE)
            for at in (profile.ramp + n % profile.steady, profile.end - 1 - n % 50)]


class VerdictTest(unittest.TestCase):
    def facts(self, **change) -> Facts:
        values = {"planned": 3200, "read_and_wrote": SHORT.people, "sign_in": [100.0], "day_start_ms": [4.0],
                  "left_behind": {}}
        return Facts(**{**values, **change})

    def judged(self, samples=None, **change) -> str:
        return judge(samples or good_samples(SHORT), self.facts(**change), SHORT)[0]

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
        for count, want in ((15, "GREEN"), (16, "RED")):
            samples = good_samples(SHORT)
            steady = [i for i, s in enumerate(samples) if SHORT.phase(s.at) == "steady"][:count]
            for i in steady:
                samples[i] = samples[i]._replace(status="429", ms=1)
            self.assertEqual(self.judged(samples), want)

    def test_without_the_load_nothing_is_green(self) -> None:
        for change in ({"planned": 3300}, {"planned": 0}, {"read_and_wrote": SHORT.people - 1},
                       {"day_start_ms": None}):
            self.assertEqual(self.judged(**change), "NOT_A_MEASUREMENT", change)
        late = [s._replace(late_ms=300) for s in good_samples(SHORT)]
        self.assertEqual(self.judged(late), "NOT_A_MEASUREMENT")
        no_reads = [s for s in good_samples(SHORT) if s.route != READ]
        self.assertEqual(self.judged(no_reads, planned=2400), "NOT_A_MEASUREMENT")
        self.assertNotEqual(judge([], Facts(), SHORT)[0], "GREEN")

    def test_a_fast_refusal_does_not_make_the_time_better(self) -> None:
        samples = [Sample(1, 0, READ, "429", 1, 1, 1, 1, 0)] * 9 + [Sample(1, 0, READ, "ok", 900, 1, 1, 1, 0)]
        line, = table(samples, SHORT)
        self.assertEqual((line["p50"], line["errors"]), (900, {"429": 9}))
        self.assertEqual(percentile(range(1, 101), .95), 95)

    def test_the_budget_looks_at_the_whole_organization(self) -> None:
        self.assertEqual(budget(FULL, 0, 0, 2000).calls, FULL.calls())
        self.assertLess(FULL.calls(), 200_000)
        for used, mb, own in ((400_000 - FULL.calls() + 1, 0, 1), (0, 2001, 2000), (-1, 0, 1), (0, 0, 0)):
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
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, self.env, clear=True):
            out = Path(folder) / "out"
            for used, want in (("450000", "80 %"), ("0", "forbidden (live)")):
                with contextlib.redirect_stderr(io.StringIO()) as said, \
                        mock.patch.dict(os.environ, {"MOTION_TRIAL_REF": LIVE}):
                    code = load_run.main(["trial", "--out-dir", str(out), "--used-calls", used,
                                          "--used-mb", "0", "--own-mb", "1000"])
                self.assertEqual(code, 2)
                self.assertIn(want, said.getvalue())
                self.assertFalse(out.exists())
        self.assertEqual(self.provider.log, [])


class TreeTest(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
