"""Offline tests of the outside watch of the health alarm (O2-099)."""
import contextlib
import io
import json
import re
import tempfile
import unittest
import urllib.error
from pathlib import Path

import importlib.util

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SPEC = importlib.util.spec_from_file_location("watch", HERE / "watch.py")
watch = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(watch)

URL = "https://alarm.example.invalid/motion-health-alarm"
KEY = "a" * 32


class Fake:
    """Answers the alarm from a list and GitHub from the last run."""

    def __init__(self, *answers, runs=None, steps=None):
        self.answers = list(answers)
        self.runs = runs if runs is not None else []
        self.steps = steps or []
        self.bodies = []

    def __call__(self, request, timeout):
        url = request.full_url
        if url == URL:
            self.bodies.append(json.loads(request.data))
            assert request.get_header("X-health-alarm-key") == KEY
            answer = self.answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            status, body = answer
            raw = body if isinstance(body, bytes) else json.dumps(body).encode()
            if status >= 300:
                raise urllib.error.HTTPError(url, status, "", {}, io.BytesIO(raw))
            return contextlib.closing(io.BytesIO(raw))
        assert url.startswith("https://api.github.com/repos/o/r/actions/"), url
        if self.runs == "broken":
            raise urllib.error.URLError("x")
        if "/workflows/health-alarm.yml/runs?" in url:
            return contextlib.closing(
                io.BytesIO(json.dumps({"workflow_runs": self.runs}).encode()))
        run = re.search(r"/runs/(\d+)/jobs$", url).group(1)
        steps = self.steps if run == "7" else []
        return contextlib.closing(
            io.BytesIO(json.dumps({"jobs": [{"steps": steps}]}).encode()))


def run(fake, **env):
    """One run of the script: (outage, red, printed)."""
    printed = io.StringIO()
    with tempfile.TemporaryDirectory() as folder:
        out = Path(folder) / "out"
        with contextlib.redirect_stdout(printed):
            code = watch.main({
                "HEALTH_ALARM_URL": URL,
                "HEALTH_ALARM_KEY": KEY,
                "GITHUB_REPOSITORY": "o/r",
                "GITHUB_TOKEN": "fixture",
                "GITHUB_OUTPUT": str(out),
                **env,
            }, fake)
        assert code == 0
        values = dict(
            line.split("=") for line in out.read_text().splitlines())
    return values["outage"] == "true", values["red"] == "true", printed.getvalue()


RUNS = [{"id": 9, "conclusion": "skipped"}, {"id": 7, "conclusion": "success"}]


def step(conclusion):
    return [{"name": watch.OUTAGE_STEP, "conclusion": conclusion}]


OK = (200, {"result": "ok", "mail": "none"})
FAILED = (503, {"error": "mail_failed"})


class WatchTest(unittest.TestCase):
    def test_a_proper_check_is_green(self):
        for answer in (OK, (200, {"result": "too_soon", "mail": "none"}),
                       (503, {"error": "state_not_saved"})):
            self.assertEqual(run(Fake(answer))[:2], (False, False))

    def test_database_down_was_told_by_the_function(self):
        fake = Fake((200, {"result": "store_down", "mail": "sent"}))
        self.assertEqual(run(fake)[:2], (True, False))

    def test_nobody_told_is_red_once_per_outage(self):
        words = ("mail_failed", "health_alarm_off", "not_configured")
        answers = [(503, {"error": word}) for word in words]
        answers += [(401, {"error": "unauthorized"})]
        for answer in answers:
            self.assertEqual(run(Fake(answer))[:2], (True, True), answer)
            again = Fake(answer, runs=RUNS, steps=step("success"))
            self.assertEqual(run(again)[:2], (True, False), answer)
            self.assertEqual(again.bodies, [{"previous": "failed"}])

    def test_no_answer_is_asked_twice(self):
        gone = urllib.error.URLError("x")
        self.assertEqual(run(Fake(gone, gone))[:2], (True, True))
        self.assertEqual(run(Fake(TimeoutError(), OK))[:2], (False, False))
        # The first call may have arrived: nobody knows if the mail went out.
        soon = (200, {"result": "too_soon", "mail": "none"})
        self.assertEqual(run(Fake(TimeoutError(), soon))[:2], (True, True))
        # A page instead of an answer, an unknown word, a redirect.
        for page in ((200, b"<html>"), (200, b"[]"), (404, {"code": "NOT"}),
                     (302, b"")):
            self.assertEqual(run(Fake(page, page))[:2], (True, True), page)

    def test_the_end_of_an_outage_is_passed_on_and_forgotten(self):
        fake = Fake(OK, runs=RUNS, steps=step("success"))
        self.assertEqual(run(fake)[:2], (False, False))
        self.assertEqual(fake.bodies, [{"previous": "failed"}])
        fake = Fake(OK, runs=RUNS, steps=step("skipped"))
        run(fake)
        self.assertEqual(fake.bodies, [{"previous": "ok"}])

    def test_unknown_history_tells_again(self):
        for runs in ("broken", [], [{"id": 9, "conclusion": "cancelled"}]):
            self.assertEqual(run(Fake(FAILED, runs=runs))[:2], (True, True))

    def test_missing_settings_are_red(self):
        for env in ({"HEALTH_ALARM_URL": ""}, {"HEALTH_ALARM_KEY": ""},
                    {"HEALTH_ALARM_URL": URL.replace("https", "http")}):
            self.assertEqual(run(Fake(), **env)[:2], (True, True))

    def test_nothing_secret_is_printed(self):
        for fake in (Fake(OK), Fake((200, URL.encode()), (200, KEY.encode()))):
            printed = run(fake)[2]
            self.assertNotIn(KEY, printed)
            self.assertNotIn("example", printed)

    def test_a_redirect_is_not_followed(self):
        self.assertIsNone(watch.NoRedirect().redirect_request())

    def test_every_word_of_the_function_is_known(self):
        text = "".join(
            (ROOT / "supabase/functions" / name).read_text(encoding="utf-8")
            for name in ("motion-health-alarm/index.ts",
                         "_shared/motion_health_alarm.ts"))
        words = set(re.findall(r'(?:result|error): "([a-z_]+)"', text))
        self.assertEqual(words, set(watch.WORDS))

    def test_the_parent_mail_ceiling_is_the_one_in_use(self):
        def number(name, path):
            text = (ROOT / "supabase/functions" / path).read_text(
                encoding="utf-8")
            return re.search(rf"const {name} = (\d+);", text).group(1)

        self.assertEqual(
            number("CONSENT_MAIL_LIMIT_PER_DAY",
                   "_shared/motion_health_alarm.ts"),
            number("MAX_GLOBAL_REQUESTS_PER_DAY",
                   "motion-parental-consent/index.ts"))


if __name__ == "__main__":
    unittest.main()
