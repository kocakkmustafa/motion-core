"""Offline tests of the outside watch of the health alarm (O2-099)."""
import contextlib
import http.server
import io
import json
import re
import tempfile
import threading
import unittest
import urllib.error
from pathlib import Path

import importlib.util

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SPEC = importlib.util.spec_from_file_location("watch", HERE / "watch.py")
watch = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(watch)
watch.PAUSE_SECONDS = 0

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
    """One run of the script: (untold, mailed, red, printed)."""
    printed = io.StringIO()
    with tempfile.TemporaryDirectory() as folder:
        out = Path(folder) / "out"
        with contextlib.redirect_stdout(printed):
            code = watch.main({
                "HEALTH_ALARM_URL": URL,
                "HEALTH_ALARM_KEY": KEY,
                "GITHUB_REPOSITORY": "o/r",
                "GITHUB_TOKEN": "fixture",
                "DEFAULT_BRANCH": "main",
                "GITHUB_OUTPUT": str(out),
                **env,
            }, fake)
        assert code == 0
        values = dict(
            line.split("=") for line in out.read_text().splitlines())
    return (*(values[name] == "true" for name in ("untold", "mailed", "red")),
            printed.getvalue())


def past(number, conclusion="success", **other):
    return {"id": number, "conclusion": conclusion, "event": "schedule",
            "head_branch": "main", "head_repository": {"full_name": "o/r"},
            **other}


# The last real run is number 7; the newer ones say nothing.
RUNS = [past(9, "skipped"), past(8, "failure"), past(7)]


def steps(*names):
    """What the last run left: the ask step and the marker steps that ran."""
    ran = {watch.ASK_STEP, *names}
    return [{"name": name,
             "conclusion": "success" if name in ran else "skipped"}
            for name in (watch.ASK_STEP, watch.MAILED_STEP, watch.UNTOLD_STEP)]


OK = (200, {"result": "ok", "mail": "none"})
FAILED = (503, {"error": "mail_failed"})


DOWN = (200, {"result": "store_down", "mail": "sent"})
SOON = (200, {"result": "too_soon", "mail": "none"})
UNTOLD = [(503, {"error": word}) for word in
          ("mail_failed", "health_alarm_off", "not_configured")]
UNTOLD += [(401, {"error": "unauthorized"})]
FINE = (False, False, False)


def after(answer, *names):
    """The facts after `answer`, when the last run left these marker steps."""
    fake = Fake(answer, answer, runs=RUNS, steps=steps(*names))
    return run(fake)[:3], fake.bodies[0]["previous"]


class WatchTest(unittest.TestCase):
    def test_a_proper_check_is_green(self):
        for answer in (OK, SOON, (503, {"error": "state_not_saved"})):
            self.assertEqual(after(answer), (FINE, "ok"))

    def test_nobody_told_is_red_once_in_a_row(self):
        for answer in UNTOLD:
            self.assertEqual(after(answer), ((True, False, True), "ok"))
            self.assertEqual(after(answer, watch.UNTOLD_STEP),
                             ((True, False, False), "failed"))

    def test_a_mailed_database_outage_does_not_hide_a_silent_alarm(self):
        self.assertEqual(after(DOWN), ((False, True, False), "ok"))
        self.assertEqual(after(DOWN, watch.MAILED_STEP),
                         ((False, True, False), "store_down"))
        for answer in UNTOLD:
            facts, said = after(answer, watch.MAILED_STEP)
            self.assertEqual((facts[0], facts[2], said),
                             (True, True, "store_down"), answer)
        # The database answered again: a later outage is a new one.
        self.assertFalse(after(UNTOLD[0], watch.MAILED_STEP)[0][1])
        self.assertTrue(after(UNTOLD[1], watch.MAILED_STEP)[0][1])

    def test_a_silent_alarm_does_not_hide_a_database_outage(self):
        # "failed", not "store_down": the function mails it.
        self.assertEqual(after(DOWN, watch.UNTOLD_STEP),
                         ((False, True, False), "failed"))

    def test_too_soon_changes_nothing(self):
        self.assertEqual(after(SOON, watch.UNTOLD_STEP)[0],
                         (True, False, False))
        self.assertEqual(after(SOON, watch.MAILED_STEP)[0],
                         (False, True, False))

    def test_no_answer_is_asked_twice(self):
        red = (True, False, True)
        gone = urllib.error.URLError("x")
        self.assertEqual(run(Fake(gone, gone))[:3], red)
        self.assertEqual(run(Fake(TimeoutError(), OK))[:3], FINE)
        # The first call may have arrived: nobody knows if the mail went out.
        self.assertEqual(run(Fake(TimeoutError(), SOON))[:3], red)
        # A page instead of an answer, an unknown word, a redirect.
        for page in ((200, b"<html>"), (200, b"[]"), (404, {"code": "NOT"}),
                     (302, b"")):
            self.assertEqual(run(Fake(page, page))[:3], red, page)

    def test_the_end_of_an_outage_is_passed_on(self):
        self.assertEqual(after(OK, watch.UNTOLD_STEP), (FINE, "failed"))
        self.assertEqual(after(OK, watch.MAILED_STEP), (FINE, "store_down"))

    def test_only_own_runs_on_the_main_branch_count(self):
        told = steps(watch.UNTOLD_STEP)
        for other in ({"event": "pull_request"}, {"head_branch": "x"},
                      {"head_repository": {"full_name": "fork/r"}}):
            fake = Fake(FAILED, runs=[past(7, **other)], steps=told)
            self.assertEqual(run(fake)[:3], (True, False, True), other)

    def test_unknown_history_tells_again(self):
        for runs in ("broken", [], [past(9, "cancelled")]):
            self.assertEqual(run(Fake(FAILED, runs=runs))[:3],
                             (True, False, True))

    def test_missing_settings_are_red(self):
        for env in ({"HEALTH_ALARM_URL": ""}, {"HEALTH_ALARM_KEY": ""},
                    {"HEALTH_ALARM_URL": URL.replace("https", "http")}):
            self.assertEqual(run(Fake(), **env)[:3], (True, False, True))

    def test_nothing_secret_is_printed(self):
        for fake in (Fake(OK), Fake((200, URL.encode()), (200, KEY.encode()))):
            printed = run(fake)[3]
            self.assertNotIn(KEY, printed)
            self.assertNotIn("example", printed)

    def test_a_redirect_does_not_get_the_key(self):
        paths = []

        class Server(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                paths.append(self.path)
                self.send_response(302)
                self.send_header("Location", "/elsewhere")
                self.end_headers()

            do_GET = do_POST

            def log_message(self, *args):
                pass

        with http.server.HTTPServer(("127.0.0.1", 0), Server) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            url = f"http://127.0.0.1:{server.server_port}/alarm"
            self.assertIsNone(watch.ask(url, KEY, "ok"))
            server.shutdown()
        self.assertEqual(paths, ["/alarm"])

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
