"""Offline tests of the last rehearsal (O2-105): no stack, no Flutter, no network.

    python3 -I -m unittest discover -s tools/final_rehearsal -p 'test_*.py' -v
"""
from __future__ import annotations

import contextlib
import io
import json
import re
import subprocess
import sys
import tempfile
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
                mock.patch.object(fr.local_run, "suite") as suite:
            fr.local_run.LOCK.mkdir()
            with self.assertRaises(fr.Refused), fr.Stack():
                pass
            self.assertTrue(fr.local_run.LOCK.exists())
            fr.local_run.LOCK.rmdir()
            running = subprocess.CompletedProcess([], 0)
            with mock.patch.object(fr.subprocess, "run", return_value=running), \
                    self.assertRaises(fr.Refused), fr.Stack():
                pass
            suite.assert_not_called()
            self.assertFalse(fr.local_run.LOCK.exists())

    def test_the_stack_goes_down_after_a_fault(self):
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(fr.local_run, "LOCK", Path(folder) / "lock"), \
                mock.patch.object(fr.local_run, "suite") as suite, \
                mock.patch.object(fr.subprocess, "run", return_value=subprocess.CompletedProcess([], 1)):
            with self.assertRaises(ValueError), fr.Stack():
                raise ValueError
            self.assertEqual([c.args[0] for c in suite.call_args_list], ["up", "down"])
            self.assertFalse(fr.local_run.LOCK.exists())


if __name__ == "__main__":
    unittest.main()
