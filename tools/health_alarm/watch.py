#!/usr/bin/env python3
"""Calls the health alarm once and notices when the alarm itself is silent.

Runs in .github/workflows/health-alarm.yml, outside the project it watches, so
it still runs when the database, the functions or the mail account do not
(O2-099, docs/94-SAGLIK-ALARMI.md). The alarm function mails its recipient.
This script only answers one question: could anybody be told?

  untold  nobody was told. The first such run in a row fails (red) and GitHub
          mails the user who last changed the schedule. Later ones stay green:
          one alarm per event here too.
  mailed  the function told its recipient that the database is down, and that
          still goes on. The next call says so, so it is not told twice.

These are two facts, not one: an outage that was mailed must not hide that
later nobody can be told, and the other way round. The workflow remembers each
as a step that ran; the next run reads those steps, so no store is needed.

The address and the key come from the environment and are never printed; only
fixed words are.
"""
import http.client
import json
import os
import sys
import time
import urllib.error
import urllib.request

ASK_STEP = "Ask the alarm"
UNTOLD_STEP = "Nobody could be told"
MAILED_STEP = "Database outage was mailed"
PAUSE_SECONDS = 5
TIMEOUT_SECONDS = 100
API = "https://api.github.com"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """The key must not follow a redirect to another address."""

    def redirect_request(self, *args, **kwargs):
        return None


def _open(request, timeout):
    return urllib.request.build_opener(NoRedirect).open(request, timeout=timeout)


def ask(url, key, previous, opener=_open):
    """One call. Returns the answer's fixed word, or None without an answer."""
    body = json.dumps({"previous": previous})
    try:
        request = urllib.request.Request(
            url,
            data=body.encode(),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "x-health-alarm-key": key,
            },
        )
        try:
            with opener(request, TIMEOUT_SECONDS) as response:
                raw = response.read(4096)
        except urllib.error.HTTPError as error:
            with error:
                raw = error.read(4096)
        answer = json.loads(raw)
        word = answer.get("result") or answer.get("error")
        return word if word in WORDS else None
    except (OSError, ValueError, AttributeError, TypeError,
            http.client.HTTPException):
        return None


# word -> somebody was told, or there was nothing to tell
WORDS = {
    "ok": True,
    "too_soon": True,
    "store_down": True,
    "mail_failed": False,
    "state_not_saved": True,
    "health_alarm_off": False,
    "not_configured": False,
    "unauthorized": False,
    "invalid_request": False,
    "method_not_allowed": False,
}


def decide(url, key, untold, mailed, opener=_open):
    """The two facts of the last run -> (word for the log, untold, mailed)."""
    previous = "store_down" if mailed else "failed" if untold else "ok"
    word = ask(url, key, previous, opener)
    if word == "too_soon":
        # Another check ran just now and nothing new is known.
        return word, untold, mailed
    if word is None:
        time.sleep(PAUSE_SECONDS)
        # Once more. If the first call arrived after all, the second is told
        # "too_soon": then nobody knows whether the mail went out.
        word = ask(url, key, previous, opener)
        if word is None or word == "too_soon":
            return "no_answer", True, mailed
    if word == "store_down":
        return word, False, True
    if WORDS[word]:
        return word, False, False
    # "mail_failed" means the database answered, or its outage was not mailed.
    return word, True, mailed and word != "mail_failed"


def last_run(repository, branch, workflow, token, opener=_open):
    """The two facts (untold, mailed) of the last real run. Unknown is no."""

    def get(path):
        request = urllib.request.Request(
            f"{API}/repos/{repository}/{path}",
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
            },
        )
        with opener(request, 30) as response:
            return json.load(response)

    try:
        runs = get(
            f"actions/workflows/{workflow}/runs?status=completed&per_page=20"
        )["workflow_runs"]
        for run in runs:
            # Only this repository's own runs on its main branch: a pull
            # request could bring a changed copy of the workflow.
            if (
                run["conclusion"] not in ("success", "failure")
                or run["event"] not in ("schedule", "workflow_dispatch")
                or run["head_branch"] != branch
                or run["head_repository"]["full_name"] != repository
            ):
                continue
            jobs = get(f"actions/runs/{int(run['id'])}/jobs")["jobs"]
            ran = {
                step["name"]
                for job in jobs
                for step in job.get("steps", [])
                if step["conclusion"] in ("success", "failure")
            }
            asked = any(
                step["name"] == ASK_STEP and step["conclusion"] == "success"
                for job in jobs
                for step in job.get("steps", [])
            )
            if asked:
                return UNTOLD_STEP in ran, MAILED_STEP in ran
            # It never got as far as asking: it says nothing.
    except (OSError, ValueError, KeyError, TypeError,
            http.client.HTTPException):
        pass
    return False, False


def main(env=os.environ, opener=_open):
    url = env.get("HEALTH_ALARM_URL", "")
    key = env.get("HEALTH_ALARM_KEY", "")
    before = last_run(
        env.get("GITHUB_REPOSITORY", ""),
        env.get("DEFAULT_BRANCH", ""),
        "health-alarm.yml",
        env.get("GITHUB_TOKEN", ""),
        opener,
    )
    if not url.startswith("https://") or not key:
        word, untold, mailed = "watch_not_configured", True, before[1]
    else:
        word, untold, mailed = decide(url, key, *before, opener)
    facts = {
        "untold": untold,
        "mailed": mailed,
        "red": untold and not before[0],
    }
    print(f"health alarm: {word}; {facts}; before: {before}")
    with open(env["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        for name, value in facts.items():
            output.write(f"{name}={str(value).lower()}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
