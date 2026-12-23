"""Offline tests of the last rehearsal (O2-105): no stack, no Flutter, no network.

    python3 -I -m unittest discover -s tools/final_rehearsal -p 'test_*.py' -v
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import final_rehearsal as fr  # noqa: E402


def events(*tests: tuple[str, str], hidden: str = "") -> str:
    lines = ["not json", "[1]", json.dumps({"type": "start"})]
    for number, (name, result) in enumerate(tests):
        lines.append(json.dumps({"type": "testStart", "test": {"id": number, "name": name}}))
        lines.append(json.dumps({"type": "testDone", "testID": number, "hidden": name == hidden,
                                 "skipped": result == "skipped",
                                 "result": "success" if result == "skipped" else result}))
    return "\n".join(lines)


class Judging(unittest.TestCase):
    def verdict(self, *tests, red=()):
        return fr.judge(fr.read_results(events(*tests)), ["a", "b"], list(red))

    def test_all_green(self):
        self.assertEqual(self.verdict(("a", "success"), ("b", "success")), "")

    def test_failure_and_error_are_red(self):
        self.assertEqual(self.verdict(("a", "failure"), ("b", "error")), "red: a\nred: b")

    def test_a_missing_skipped_or_unknown_test_is_red(self):
        self.assertEqual(self.verdict(("a", "success")), "did not run: b")
        self.assertEqual(self.verdict(("a", "success"), ("b", "skipped")), "skipped: b")
        self.assertEqual(self.verdict(("a", "success"), ("b", "success"), ("c", "success")), "unknown: c")
        self.assertIn("did not run", fr.judge({}, ["a"], ["a"]))

    def test_a_control_must_fail_in_its_own_place_only(self):
        self.assertEqual(self.verdict(("a", "failure"), ("b", "success"), red=("a",)), "")
        self.assertEqual(self.verdict(("a", "success"), ("b", "success"), red=("a",)), "green, must be red: a")
        self.assertEqual(self.verdict(("a", "failure"), ("b", "failure"), red=("a",)), "red: b")

    def test_the_loading_step_of_flutter_is_not_a_test(self):
        seen = fr.read_results(events(("loading x", "success"), ("a", "success"), hidden="loading x"))
        self.assertEqual(seen, {"a": "success"})


    def test_a_red_deno_test_is_named_with_its_error(self):
        log = ("good ... ok (1ms)\nbad: one ... FAILED (1ms)\n\n ERRORS \n\n"
               "bad: one => ./x/a_test.ts:2:6\nerror: Error: p95 640 ms\n  at y\n\n"
               " FAILURES \n\nbad: one => ./x/a_test.ts:2:6\n\nFAILED | 1 passed | 1 failed (13ms)\n")
        self.assertEqual(fr.failed_deno_tests(log), ["bad: one => ./x/a_test.ts:2:6: Error: p95 640 ms"])
        self.assertEqual(fr.failed_deno_tests("ok | 2 passed | 0 failed"), [])


class Lists(unittest.TestCase):
    def test_the_expected_tests_are_those_of_the_journey(self):
        names = re.findall(r"^\s+test\('([^']+)'", fr.JOURNEY.read_text(encoding="utf-8"), re.M)
        self.assertEqual(names, fr.MAKE + fr.USE)

    def test_every_frozen_app_has_its_commit_in_the_list(self):
        frozen = json.loads((fr.ROOT / "tools/consumer_contract/frozen_consumers.v1.json").read_text())["frozen"]
        listed = {app.split()[0]: one["commit"] for one in fr.released() for app in one["apps"]
                  if not app.startswith("ostinato")}
        self.assertEqual(listed, {one["app"]: one["pin"] for one in frozen})

    def test_every_released_commit_ends_at_the_previous_version(self):
        for one in fr.released():
            files = fr.git("ls-tree", "--name-only", one["commit"], "supabase/migrations/").splitlines()
            self.assertEqual(max(Path(f).name[:14] for f in files), fr.PREVIOUS_VERSION, one["commit"])


class Workflow(unittest.TestCase):
    TEXT = (fr.ROOT / ".github/workflows/final-rehearsal.yml").read_text(encoding="utf-8")

    def test_it_starts_by_hand_only_reads_and_knows_no_secret(self):
        self.assertIn("\non:\n  workflow_dispatch:\n\npermissions:\n  contents: read\n\njobs:\n", self.TEXT)
        self.assertEqual(self.TEXT.count("permissions:"), 1)
        self.assertNotIn("secrets", self.TEXT)

    def test_it_runs_every_part(self):
        self.assertIn(f"part: [{', '.join(fr.PARTS)}]", self.TEXT)


class Refusals(unittest.TestCase):
    def run_main(self, out: Path, changes: str = "") -> tuple[int, str]:
        said = io.StringIO()
        with mock.patch.object(fr, "git", lambda *a: changes if a[0] == "status" else "f" * 40), \
                contextlib.redirect_stderr(said), contextlib.redirect_stdout(io.StringIO()):
            return fr.main(["--out-dir", str(out), "--part", "access"]), said.getvalue()

    def test_an_existing_folder_and_open_changes_are_refused(self):
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(fr.Rehearsal, "access", side_effect=AssertionError("started")):
            self.assertEqual(self.run_main(Path(folder))[0], 2)
            code, said = self.run_main(Path(folder) / "new", " M x")
            self.assertEqual((code, "not committed" in said), (2, True))

    def test_a_crash_is_red_and_leaves_no_session_behind(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / "new"

            def crash(run):
                run.check("first", True)
                (out / "state.json").write_text("{}")
                raise fr.local_run.Red("broken")

            with mock.patch.object(fr.Rehearsal, "access", crash):
                self.assertEqual(self.run_main(out)[0], 1)
            self.assertEqual([p.name for p in out.glob("*.json")], ["result.json"])
            result = json.loads((out / "result.json").read_text())
            self.assertEqual((result["green"], result["head"], len(result["checks"])), (False, "f" * 40, 2))

    def test_a_held_lock_or_a_running_stack_is_refused_and_left_alone(self):
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(fr.local_run, "LOCK", Path(folder) / "lock"), \
                mock.patch.object(fr, "suite") as suite:
            fr.local_run.LOCK.mkdir()
            with self.assertRaises(fr.Refused), fr.Stack():
                pass
            self.assertTrue(fr.local_run.LOCK.exists())
            fr.local_run.LOCK.rmdir()
            running = subprocess.CompletedProcess([], 0)
            with mock.patch.object(fr.subprocess, "run", return_value=running), \
                    self.assertRaises(fr.Refused), fr.Stack():
                pass
            self.assertEqual({c.args[0] for c in suite.call_args_list}, {"check"})
            self.assertFalse(fr.local_run.LOCK.exists())

    def test_the_guards_of_the_suite_refuse_before_the_lock(self):
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(fr.local_run, "LOCK", Path(folder) / "lock"), \
                mock.patch.object(fr, "suite", side_effect=fr.local_run.Red("linked")):
            with self.assertRaises(fr.Refused), fr.Stack():
                pass
            self.assertFalse(fr.local_run.LOCK.exists())

    def test_only_the_lock_of_a_dead_owner_is_taken_over(self):
        gone = subprocess.Popen([sys.executable, "-c", ""])
        gone.wait()
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(fr.local_run, "LOCK", Path(folder) / "lock"):
            fr.local_run.LOCK.mkdir()
            pid = fr.local_run.LOCK / "pid"
            pid.write_text(str(os.getpid()))
            with self.assertRaises(fr.Refused):
                fr.Stack.take_lock()
            pid.write_text(str(gone.pid))
            fr.Stack.take_lock()
            self.assertEqual(list(fr.local_run.LOCK.iterdir()), [])

    def test_the_stack_goes_down_after_a_fault(self):
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(fr.local_run, "LOCK", Path(folder) / "lock"), \
                mock.patch.object(fr, "suite") as suite, \
                mock.patch.object(fr.subprocess, "run", return_value=subprocess.CompletedProcess([], 1)):
            with self.assertRaises(ValueError), fr.Stack():
                raise ValueError
            self.assertEqual([c.args[0] for c in suite.call_args_list], ["check", "up", "down"])
            self.assertFalse(fr.local_run.LOCK.exists())


class Runs(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.out = Path(folder.name) / "out"
        for number in fr.SIGNALS:
            self.addCleanup(signal.signal, number, signal.getsignal(number))

    def main(self, *parts: str) -> int:
        real = fr.git
        with mock.patch.object(fr, "git", lambda *a: "" if a[0] == "status" else real(*a)), \
                contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
            return fr.main(["--out-dir", str(self.out), *(x for p in parts for x in ("--part", p))])

    def test_a_script_that_fails_is_red(self):
        for code in (0, 1, 2):
            run = fr.Rehearsal(Path(tempfile.mkdtemp(dir=self.out.parent)))
            with contextlib.redirect_stdout(io.StringIO()), \
                    mock.patch.object(fr, "call", return_value=subprocess.CompletedProcess([], code, "PASS a\n", "")):
                run.access()
            self.assertEqual(run.checks[0]["green"], code == 0)

    def journey(self, output: str, code: int, **more) -> bool:
        run = fr.Rehearsal(self.out.parent)
        with contextlib.redirect_stdout(io.StringIO()), \
                mock.patch.object(fr, "call", return_value=subprocess.CompletedProcess([], code, output, "")):
            run.journey("x", self.out.parent, "ostinato", "use", "s", **more)
        return run.checks[0]["green"]

    def test_a_journey_needs_the_exit_code_and_a_control_its_reason(self):
        good = events(*((name, "success") for name in fr.USE))
        bad = events(*((name, "failure" if name == fr.BUYS else "success") for name in fr.USE))
        self.assertTrue(self.journey(good, 0))
        self.assertFalse(self.journey(good, 1))
        self.assertFalse(self.journey(bad, 1))
        self.assertFalse(self.journey(bad, 1, red=fr.BUYS, because="the reason"))
        self.assertTrue(self.journey(bad + "\nthe reason", 1, red=fr.BUYS, because="the reason"))

    def test_a_refusal_after_a_finished_part_keeps_the_result(self):
        with mock.patch.object(fr.Rehearsal, "chain", lambda run: run.check("chain", True)), \
                mock.patch.object(fr.Rehearsal, "access", side_effect=fr.Refused("taken")):
            self.assertEqual(self.main("chain", "access"), 1)
        result = json.loads((self.out / "result.json").read_text())
        self.assertEqual([c["green"] for c in result["checks"]], [True, False])

    def test_a_step_that_fails_is_red(self):
        with mock.patch.object(fr, "call", return_value=subprocess.CompletedProcess([], 2, "", "REJECT x")), \
                self.assertRaisesRegex(fr.local_run.Red, "REJECT x"):
            fr.suite("up")

    def test_a_stop_during_the_start_waits_for_the_start_and_then_stops_the_stack(self):
        """As `supabase start`: a child of the script that a signal to the script does not reach."""
        told = self.out.parent / "told"
        script = self.out.parent / "suite.sh"
        script.write_text(f"""if [ "$1" = up ]; then
  kill -TERM {os.getpid()}
  (sleep 1; echo "up ended" >> {told}) | cat
else echo "$1" >> {told}; fi
""")
        for number in fr.SIGNALS:
            signal.signal(number, fr.stop)
        with mock.patch.object(fr.local_run, "SUITE", script), \
                mock.patch.object(fr.local_run, "LOCK", self.out.parent / "lock"), \
                mock.patch.object(fr.subprocess, "run", return_value=subprocess.CompletedProcess([], 1)):
            with self.assertRaises(SystemExit), fr.Stack():
                self.fail("the start was stopped")
        self.assertEqual(told.read_text().splitlines(), ["check", "up ended", "down"])
        self.assertFalse((self.out.parent / "lock").exists())

    def test_a_stopped_run_waits_for_the_clean_up_of_its_child(self):
        child = f"trap 'sleep 1; echo done > {self.out}/cleaned' EXIT; echo > {self.out}/up; sleep 1 & wait; sleep 1"

        def access(run):
            (self.out / "state.json").write_text("{}")
            parent = os.getpid()
            subprocess.Popen(["bash", "-c", f"until [ -e {self.out}/up ]; do sleep 0.1; done; kill -TERM {parent}"])
            fr.call("bash", "-c", child)

        began = time.monotonic()
        with mock.patch.object(fr.Rehearsal, "access", access), self.assertRaises(SystemExit) as left:
            self.main("access")
        self.assertEqual(left.exception.code, 143)
        self.assertTrue((self.out / "cleaned").exists(), time.monotonic() - began)
        self.assertFalse((self.out / "state.json").exists())


if __name__ == "__main__":
    unittest.main()
