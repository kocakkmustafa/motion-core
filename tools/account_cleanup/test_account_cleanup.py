"""O2-054: the operator tool, with a stand-in for the database. The rules in the
database have their own test (supabase/tests/motion_unconsented_accounts.sql);
tool and real database together: supabase/tests/unconsented_accounts_local.py.

    python3 -I -m unittest discover -s tools/account_cleanup -p 'test_*.py' -v
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location(
    "account_cleanup", Path(__file__).resolve().parent / "account_cleanup.py")
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)
tool.KEY_ROUNDS = "1000"  # the real number only costs time here

NOW = datetime(2027, 3, 10, 9, 0, tzinfo=timezone.utc)
URL = "postgresql://postgres:postgres@127.0.0.1:55322/postgres"
A, B, C, D = ("a" * 64, "b" * 64, "c" * 64, "d" * 64)


class FakeDatabase:
    """Answers like the database; `accounts` are the candidates."""

    def __init__(self, url):
        tool.connection(url)
        self.accounts = [A, B, C]
        self.receipts: list[tuple[str, str]] = []
        self.calls: list[str] = []
        self.fail_on = None
        self.lost = False  # when it fails, the connection is gone for good
        self.no_receipt = False
        self.also = {}
        self.sum_off = 0
        self.identity = "111"
        self.lives = [["t", "f"]]  # for void: account there, receipt gone
        self.found = [["0", "0", "0"]]  # for a replay: living, paid, held
        self.log_sent = None
        self.gone = False  # the connection is lost

    def __call__(self, url):
        tool.connection(url)
        return self

    def rows(self, statement, params=(), read_only=False):
        assert not re.search(r"[0-9a-f]{64}", statement), "a digest in the statement"
        if self.gone:
            raise tool.Stop("database: psql is missing or did not answer")
        if "pg_control_system" in statement:
            return [[self.identity]]
        if "from auth.users u where" in statement:
            assert read_only
            return self.lives if "receipts" in statement else self.found
        name = re.search(r"motion_\w+", statement)[0]
        self.calls.append(name)
        writes = ("motion_unconsented_list", "motion_cleanup_begin", "motion_cleanup_stop",
                  "motion_cleanup_delete_one", "motion_cleanup_approve")
        assert read_only != (name in writes), (name, read_only)
        if name == "motion_unconsented_count":
            n = {"01": 5, "09": 1, "18": len(self.accounts), **self.also}
            total = sum(n.values()) + self.sum_off
            return [[c, str(v), "x"] for c, v in {**n, "all": total}.items()]
        if name == "motion_deleted_account_receipts":
            return [list(r) for r in self.receipts]
        if name == "motion_idle_count":
            return [["i01", "4", "x"], ["i11", str(2 + self.sum_off), "x"], ["all", "6", "x"]]
        if name == "motion_cleanup_begin":
            self.log_sent = params[3].strip("{}").split(",")
        if name in ("motion_unconsented_list", "motion_cleanup_plan", "motion_cleanup_begin"):
            return [[a] for a in self.accounts]
        if name == "motion_cleanup_stops":
            return [["no_count_of_last_month"]]
        if name == "motion_cleanup_delete_one":
            digest = params[2]
            if digest == self.fail_on:
                self.gone = self.lost
                raise tool.Stop("database: ERROR: something")
            self.accounts.remove(digest)
            if not self.no_receipt:
                self.receipts.append((digest, "2027-03-10"))
            return [["deleted"]]
        if name == "motion_cleanup_approve":
            return [["7"]]
        return [[""]]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.folder, self.key = root / "log", root / "key"
        self.folder.mkdir(mode=0o700)
        self.key.write_text("k" * 40)
        self.key.chmod(0o600)
        self.env = {"PATH": os.environ["PATH"], "MOTION_CLEANUP_DB_URL": URL,
                    "MOTION_CLEANUP_LOG_DIR": str(self.folder),
                    "MOTION_CLEANUP_KEY_FILE": str(self.key)}
        self.db = FakeDatabase(URL)

    def go(self, *argv, now=NOW, **env):
        out = io.StringIO()
        with mock.patch.dict(os.environ, {**self.env, **env}, clear=True):
            code = tool.main(list(argv), out=out, database=self.db, now=now)
        return code, out.getvalue()

    def store(self):
        return tool.Store(str(self.folder), str(self.key))

    def digests(self, living="0"):
        code, out = self.go("log-digests", "--living", living)
        self.assertEqual(code, 0)
        return out.split()

    def lists(self):
        self.go("list", now=NOW - timedelta(days=8))
        self.go("list")
        self.db.calls.clear()

    def run_it(self, *more, **env):
        return self.go("run", "--run", "7", "--backup-at", "2027-03-10T06:30:00+00:00",
                       *more, **env)


class Count(Base):
    def test_the_default_counts_and_only_reads(self):
        code, out = self.go()
        self.assertEqual(code, 0)
        self.assertEqual(set(self.db.calls), {"motion_unconsented_count"})
        self.assertIn("18       3", out)
        self.assertNotRegex(out, r"[0-9a-f]{64}|@")

    def test_classes_that_do_not_add_up_stop(self):
        self.db.sum_off = 1
        self.assertEqual(self.go()[0], 2)

    def test_the_idle_count_shows_numbers_only(self):
        code, out = self.go("idle")
        self.assertEqual((code, self.db.calls), (0, ["motion_idle_count"]))
        self.assertIn("i11       2", out)
        self.db.sum_off = 1
        self.assertEqual(self.go("idle")[0], 2)

    def test_check_shows_the_reasons(self):
        code, out = self.go("check")
        self.assertEqual(code, 1)
        self.assertIn("STOP no_count_of_last_month", out)


class Connection(Base):
    def test_only_this_machine_and_no_options(self):
        for bad in ("postgresql://postgres:x@db.example.com:5432/postgres",
                    "postgresql://postgres:x@localhost:55322/postgres",
                    "postgresql://postgres:x@127.0.0.1:5432/postgres",
                    "postgresql://postgres:x@127.0.0.1/postgres",
                    "postgresql://postgres:x@[::1]:55322/postgres",
                    "postgresql://postgres:x@127.0.0.1.example.com/postgres",
                    URL + "?host=db.example.com", URL + "?hostaddr=192.0.2.1", URL + "#x",
                    "postgresql://127.0.0.1/postgres", "https://u@127.0.0.1/postgres",
                    "postgresql://postgres:x@127.0.0.1:55322/", "nonsense", ""):
            for command in ("count", "list", "log", "check"):
                self.assertEqual(self.go(command, MOTION_CLEANUP_DB_URL=bad)[0], 2, bad)
        self.assertEqual(self.db.calls, [])

    def test_the_callers_pg_variables_do_not_redirect(self):
        seen = {}

        def fake(cmd, **kw):
            seen.update(kw["env"], argv=" ".join(cmd), input=kw["input"])
            return mock.Mock(returncode=0, stdout="", stderr="")
        with mock.patch.dict(os.environ, {"PGHOSTADDR": "192.0.2.1", "PGSERVICE": "live"}), \
                mock.patch.object(tool.subprocess, "run", fake):
            tool.Database(URL).rows("select $1", ("it's \\",))
        self.assertNotIn("PGHOSTADDR", seen)
        self.assertNotIn("PGSERVICE", seen)
        self.assertEqual(seen["PGHOST"], "127.0.0.1")
        self.assertNotIn("postgres:postgres", seen["argv"])
        self.assertIn("-w", seen["argv"].split())  # never waits for a password
        self.assertIn("begin isolation level read committed read write;\n"
                      "select $1 \\bind 'it''s \\\\' \\g\n", seen["input"])

    def test_a_missing_or_silent_program_is_a_stop(self):
        for error in (FileNotFoundError("psql"), tool.subprocess.TimeoutExpired("psql", 120)):
            with mock.patch.object(tool.subprocess, "run", side_effect=error):
                with self.assertRaises(tool.Stop):
                    tool.Database(URL).rows("select 1")
                with self.assertRaises(tool.Stop):
                    self.store()._openssl(b"x")

    def test_an_error_names_nobody(self):
        text = tool.reason('psql:<stdin>:4: ERROR:  Key (id)=(0a540000-0000-4000-8000-000000000001)'
                           f' of kid@motion.test and {A} failed')
        self.assertNotRegex(text, r"0a540000|kid@|a{64}")
        self.assertIn("failed", text)


class Folder(Base):
    def test_without_a_place_for_the_log_nothing_is_deleted(self):
        self.lists()
        for env in ({"MOTION_CLEANUP_LOG_DIR": ""}, {"MOTION_CLEANUP_KEY_FILE": ""},
                    {"MOTION_CLEANUP_LOG_DIR": str(self.folder / "missing")},
                    {"MOTION_CLEANUP_KEY_FILE": str(self.folder / "missing")}):
            self.assertEqual(self.run_it("--delete", **env)[0], 2)
        self.folder.chmod(0o500)
        self.assertEqual(self.run_it("--delete")[0], 2)
        self.folder.chmod(0o700)
        self.assertEqual(self.db.calls, [])
        self.assertEqual(len(self.db.accounts), 3)

    def test_a_disk_that_does_not_write_deletes_nothing(self):
        self.lists()
        self.db.receipts = [(D, "2027-03-01")]
        with mock.patch.object(tool.os, "fsync", side_effect=OSError(28, "No space left")):
            self.assertEqual(self.run_it("--delete")[0], 2)
        self.assertNotIn("motion_cleanup_begin", self.db.calls)

    def test_open_rights_a_short_key_and_a_key_beside_the_log_are_refused(self):
        self.key.chmod(0o644)
        self.assertEqual(self.go("list")[0], 2)
        self.key.chmod(0o600)
        self.folder.chmod(0o750)
        self.assertEqual(self.go("list")[0], 2)
        self.folder.chmod(0o700)
        # openssl takes the first line only: a file with more is not what it seems
        for text in ("short", "", "\n" + "k" * 40, "k\n" + "k" * 40, "k" * 40 + "\n\n",
                     "k" * 20 + " " + "k" * 20, "k" * 513, "ü" * 40):
            self.key.write_text(text)
            self.assertEqual(self.go("list")[0], 2, text[:5])
        inside = self.folder / "key"
        inside.write_text("k" * 40)
        inside.chmod(0o600)
        self.assertEqual(self.go("list", MOTION_CLEANUP_KEY_FILE=str(inside))[0], 2)
        self.assertEqual(self.db.calls, [])

    def test_everything_in_the_folder_is_encrypted(self):
        self.lists()
        self.assertEqual(self.run_it("--delete")[0], 0)
        files = list(self.folder.iterdir())
        self.assertGreaterEqual(len(files), 4)
        for f in files:
            data = f.read_bytes()
            self.assertTrue(data.startswith(b"Salted__"), f.name)
            self.assertNotIn(b"a" * 20, data)
            self.assertEqual(f.stat().st_mode & 0o077, 0)


class Lists(Base):
    def test_two_lists_seven_days_apart(self):
        self.go("list", now=NOW - timedelta(days=6, hours=23))
        self.go("list")
        self.assertEqual(self.go("plan")[0], 2)
        self.go("list", now=NOW - timedelta(days=7))
        code, out = self.go("plan")
        self.assertEqual(code, 0)
        self.assertIn(f"3 account(s), fingerprint {tool.list_hash([A, B, C])}", out)

    def test_yesterdays_list_is_not_todays(self):
        self.go("list", now=NOW - timedelta(days=8))
        self.go("list", now=NOW - timedelta(hours=10))
        self.assertEqual(self.go("plan")[0], 2)

    def test_a_new_list_replaces_none_younger_than_45_days(self):
        for days in (46, 44, 8, 0):
            self.go("list", now=NOW - timedelta(days=days))
        ages = [(NOW - w).days for w, _ in tool.dated_files(self.store(), "list-*.enc")]
        self.assertEqual(ages, [44, 8, 0])

    def test_no_file_that_names_accounts_is_older_than_45_days(self):
        self.lists()
        self.db.fail_on = B
        self.run_it("--delete")
        names = [len(list(self.folder.glob(x))) for x in ("list-*", "plan-*")]
        self.assertEqual(names, [2, 1])
        self.go("log", now=NOW + timedelta(days=44))
        self.assertEqual(len(list(self.folder.glob("plan-*"))), 1)
        self.go("log", now=NOW + timedelta(days=46))  # any command that opens the folder
        self.assertEqual(sorted(x.name for x in self.folder.iterdir()),
                         ["deletions.log", "totals.log"])


class DeletionLog(Base):
    def setUp(self):
        super().setUp()
        self.db.receipts = [(A, "2027-03-01"), (B, "2027-03-02"), (C, "2027-03-02")]
        self.go("log")

    def change(self, edit, totals=False):
        store = self.store()
        name = "totals.log" if totals else "deletions.log"
        store.write(name, edit(store.read(name)))

    def test_a_line_holds_five_fields_and_no_more(self):
        lines = self.store().read("deletions.log").splitlines()
        self.assertEqual(len(lines), 3)
        before = "0" * 64
        for i, (line, d) in enumerate(zip(lines, (A, B, C)), 1):
            self.assertEqual(line, f"1 {i} 2027-03-0{min(i, 2)} {d} {before}")
            before = tool.line_hash(line)

    def test_a_second_export_adds_nothing(self):
        self.assertIn("0 new line(s), 3 in all", self.go("log")[1])

    def test_changed_logs_are_noticed(self):
        def lines(f):
            return lambda t: "".join(x + "\n" for x in f(t.splitlines()))
        cases = {
            "first removed": lines(lambda x: x[1:]),
            "middle removed": lines(lambda x: [x[0], x[2]]),
            "last removed": lines(lambda x: x[:2]),
            "all removed": lambda t: "",
            "swapped": lines(lambda x: [x[1], x[0], x[2]]),
            "doubled": lines(lambda x: [x[0], x[1], x[1], x[2]]),
            "digest changed": lambda t: t.replace(B, D),
            "day changed": lambda t: t.replace("2027-03-01", "2027-02-01"),
            "last line changed": lambda t: t.replace(C, D),
            "extra field": lambda t: t.replace(C, C + " paid"),
            "not a date": lambda t: t.replace("2027-03-01", "2027-99-01"),
        }
        good = self.store().read("deletions.log")
        for name, edit in cases.items():
            with self.subTest(name):
                self.assertNotEqual(edit(good), good)
                self.change(edit)
                self.assertEqual(self.go("log")[0], 2)
                self.assertEqual(self.go("log-digests", "--living", "0")[0], 2)
                self.change(lambda _: good)
                self.assertEqual(self.go("log")[0], 0)
        self.change(lambda _: "", totals=True)
        self.assertEqual(self.go("log")[0], 2)

    def test_a_break_between_the_two_files_is_not_a_changed_log(self):
        self.db.receipts.append((D, "2027-03-03"))
        real, done = tool.Store.write, []

        def breaks(store, name, text):
            if len(done) == self.stop_after:
                raise tool.Stop("broken off")
            done.append(name)
            real(store, name, text)
        for self.stop_after in (0, 1, 2):
            done.clear()
            with mock.patch.object(tool.Store, "write", breaks):
                self.assertEqual(self.go("log")[0], 2)
        self.assertEqual(self.go("log")[0], 0)
        self.assertEqual(self.digests(), [A, B, C, D])

    def test_a_log_that_knows_more_than_the_database_stops(self):
        self.lists()
        self.db.receipts.pop()
        code, out = self.run_it("--delete")
        self.assertEqual(code, 2)
        self.assertIn("Never replay without knowing", out)
        self.assertNotIn("motion_cleanup_begin", self.db.calls)

    def void(self, digest):
        path = Path(self.tmp.name) / "digest"
        path.write_text(digest + "\n")
        return self.go("void", "--digest-file", str(path))[0]

    def test_a_repaired_account_is_never_replayed(self):
        # the receipt of B was removed and the account brought back
        self.db.receipts = [x for x in self.db.receipts if x[0] != B]
        self.assertEqual(self.go("log")[0], 2)
        for lives in ([["f", "f"]], [["t", "t"]], [["f", "t"]]):
            self.db.lives = lives
            self.assertEqual(self.void(B), 2, lives)
        self.db.lives = [["t", "f"]]
        self.assertEqual(self.void(D), 2)  # the log does not name it
        self.assertEqual(self.void(B), 0)
        self.assertEqual(self.void(B), 2)
        self.assertEqual(self.digests(), [A, C])
        self.assertEqual(self.go("log")[0], 0)
        self.assertRegex(self.store().read("deletions.log").splitlines()[-1],
                         f"^void 4 2027-03-10 {B} ")
        # deleted again, for good this time
        self.db.receipts.append((B, "2027-03-11"))
        self.assertIn("1 new line(s), 5 in all", self.go("log")[1])
        self.assertEqual(sorted(self.digests()), [A, B, C])

    def test_a_replay_needs_the_number_of_living_accounts(self):
        self.db.found = [["2", "1", "1"]]
        code, out = self.go("replay-check")
        self.assertEqual(code, 0)
        self.assertIn("2 living account(s)", out)
        self.assertIn("1 with a purchase or trial, 1 with a hold", out)
        self.assertNotRegex(out, r"[0-9a-f]{64}")
        self.assertEqual(self.go("log-digests", "--living", "1")[0], 2)
        self.assertEqual(self.digests("2"), [A, B, C])
        with self.assertRaises(SystemExit), mock.patch("sys.stderr", io.StringIO()):
            self.go("log-digests")

    def test_a_log_belongs_to_one_database(self):
        good = self.store().read("deletions.log")
        self.db.identity = "222"
        self.db.receipts.append((D, "2027-03-03"))
        self.assertEqual(self.go("log")[0], 2)
        self.assertEqual(self.void(A), 2)
        self.assertEqual(self.store().read("deletions.log"), good)
        self.assertIn("written for another database", self.go("replay-check")[1])
        self.assertEqual(self.go("log-digests", "--living", "0")[0], 2)
        self.assertEqual(self.go("log-digests", "--living", "0", "--other-database")[0], 0)
        # moved on purpose, but the receipts are not back yet: refused as well
        receipts, self.db.receipts = self.db.receipts, []
        self.assertEqual(self.go("log", "--new-database")[0], 2)
        self.db.identity = "111"
        self.db.receipts = receipts[:3]
        self.assertEqual(self.go("log")[0], 0)
        self.db.identity, self.db.receipts = "222", receipts
        self.assertEqual(self.go("log", "--new-database")[0], 0)
        self.assertEqual(self.go("log")[0], 0)
        self.assertEqual(self.store().read("totals.log").count("db "), 1)

    def test_lines_stay_three_years(self):
        def kept(days, receipts):
            self.db.receipts = receipts
            self.go("log", now=NOW + timedelta(days=days))
            return self.digests()
        # receipts are there: everything stays, whatever the age
        self.assertEqual(kept(1300, [(A, "2027-03-01"), (B, "2027-03-02"), (C, "2027-03-02")]),
                         [A, B, C])
        # the receipt is gone, the line is not yet older than three years
        self.assertEqual(kept(3 * 365 - 9, [(B, "2027-03-02"), (C, "2027-03-02")]), [A, B, C])
        self.assertEqual(kept(3 * 365 + 5, [(B, "2027-03-02"), (C, "2027-03-02")]), [B, C])
        # the shortened log is still a good one
        self.assertEqual(self.go("log-digests", "--living", "0")[0], 0)


class Approve(Base):
    def test_six_filled_lines(self):
        good = {k: "x" for k in tool.STATEMENT}
        path = Path(self.tmp.name) / "s.json"

        def go(data):
            path.write_text(json.dumps(data))
            return self.go("approve", "--number", "3", "--fingerprint", A, "--statement", str(path))
        self.assertEqual(go(good), (0, "run 7\n"))
        for k in good:
            self.assertEqual(go({**good, k: " "})[0], 2)
            self.assertEqual(go({x: "x" for x in good if x != k})[0], 2)
        self.assertEqual(go({**good, "name": "x"})[0], 2)
        self.assertEqual(self.db.calls, ["motion_cleanup_approve"])

    def test_text_cannot_leave_its_quotes(self):
        self.assertEqual(tool.quoted("a'; \\g"), "'a''; \\\\g'")
        with self.assertRaises(tool.Stop):
            tool.quoted("a\n")
        with self.assertRaises(tool.Stop):
            tool.text_list([A, "x'; drop"])


class Run(Base):
    def setUp(self):
        super().setUp()
        self.lists()

    def test_without_the_switch_nothing_is_deleted(self):
        code, out = self.run_it()
        self.assertEqual(code, 0)
        self.assertIn("nothing was deleted", out)
        self.assertEqual(self.db.calls, ["motion_cleanup_plan"])
        self.assertEqual(self.go("run", "--run", "7", "--backup-at", "x")[0], 0)
        with self.assertRaises(SystemExit), mock.patch("sys.stderr", io.StringIO()):
            self.run_it("--del")  # no abbreviation switches it on

    def test_order_log_plan_delete_log(self):
        seen = []
        real = tool.Store.write

        def write(store, name, text):
            seen.append(name.split("-")[0].split(".")[0])
            self.db.calls.append("write " + seen[-1])
            real(store, name, text)
        self.db.receipts = [(D, "2027-03-01")]
        with mock.patch.object(tool.Store, "write", write):
            self.assertEqual(self.run_it("--delete")[0], 0)
        calls = self.db.calls
        first, last = calls.index("motion_cleanup_delete_one"), \
            len(calls) - calls[::-1].index("motion_cleanup_delete_one")
        self.assertLess(calls.index("write deletions"), calls.index("motion_cleanup_begin"))
        self.assertLess(calls.index("write plan"), first)
        self.assertIn("write deletions", calls[last:])
        # after the run: all in the log, the plan erased, numbers only in the totals
        self.assertEqual(self.digests(), [D, A, B, C])
        self.assertEqual(list(self.folder.glob("plan-*")), [])
        totals = self.store().read("totals.log")
        self.assertIn("run 7 2027-03-10 deleted=3 kept=0 gone=0 done", totals)
        self.assertNotIn(A, totals)

    def test_a_time_of_the_backup_is_needed(self):
        for bad in ("", "yesterday", "2027-03-10T06:30:00"):
            self.assertEqual(self.go("run", "--run", "7", "--backup-at", bad, "--delete")[0], 2)
        self.assertNotIn("motion_cleanup_begin", self.db.calls)

    def test_an_error_stops_the_rest_and_the_plan_is_never_replayed(self):
        self.db.fail_on = B
        code, out = self.run_it("--delete")
        self.assertEqual(code, 2)
        self.assertEqual(self.db.accounts, [B, C])
        self.assertIn("motion_cleanup_stop", self.db.calls)
        self.assertIn("deleted=1", out)
        self.assertNotRegex(out, r"[0-9a-f]{64}(?<!" + tool.list_hash([A, B, C]) + ")")
        # the plan names three, the log for a replay only the one that is gone
        self.assertEqual(self.store().read("plan-7-20270310T090000Z.enc").split(), [A, B, C])
        self.assertEqual(self.digests(), [A])

    def test_a_lost_connection_is_not_silent(self):
        self.db.fail_on, self.db.lost = B, True
        code, out = self.run_it("--delete")
        self.assertEqual(code, 2)
        self.assertIn("1 or more account(s) may be deleted and NOT in the log", out)
        self.assertIn("Run `log` before anything else", out)
        self.db.gone = False
        self.assertIn("1 new line(s), 1 in all", self.go("log")[1])

    def test_an_interrupted_run_still_writes_the_log(self):
        real = self.db.rows

        def rows(statement, params=(), read_only=False):
            if "delete_one" in statement and params[2] == B:
                raise KeyboardInterrupt
            return real(statement, params, read_only)
        self.db.rows = rows
        self.assertEqual(self.run_it("--delete")[0], 2)
        self.assertIn("motion_cleanup_stop", self.db.calls)
        self.assertEqual(self.digests(), [A])

    def test_an_old_deletion_with_a_new_receipt_goes_along(self):
        # a replay gave the deletion of four years ago a receipt of today
        self.db.receipts = [(D, "2023-03-01")]
        self.assertEqual(self.run_it("--delete")[0], 0)
        self.assertEqual(self.db.log_sent, [D])

    def test_a_plan_that_cannot_be_written_deletes_nobody(self):
        real = tool.Store.write

        def write(store, name, text):
            if name.startswith("plan"):
                raise tool.Stop("cannot write")
            real(store, name, text)
        with mock.patch.object(tool.Store, "write", write):
            self.assertEqual(self.run_it("--delete")[0], 2)
        self.assertEqual(len(self.db.accounts), 3)
        self.assertIn("motion_cleanup_stop", self.db.calls)

    def test_a_deletion_that_is_missing_in_the_log_is_reported(self):
        self.db.no_receipt = True
        code, out = self.run_it("--delete")
        self.assertEqual(code, 2)
        self.assertIn("missing in the log", out)

    def test_other_numbers_that_change_are_reported(self):
        real = self.db.rows

        def rows(statement, params=(), read_only=False):
            if "delete_one" in statement:
                self.db.also = {"09": 0}  # a protected account went as well
            return real(statement, params, read_only)
        self.db.rows = rows
        code, out = self.run_it("--delete")
        self.assertEqual(code, 1)
        self.assertIn("LOOK: other numbers changed during the run: 09", out)


if __name__ == "__main__":
    unittest.main()
