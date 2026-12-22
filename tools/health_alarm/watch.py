#!/usr/bin/env python3
"""Calls the health alarm once and notices when the alarm itself is silent.

Runs in .github/workflows/health-alarm.yml, outside the project it watches, so
it still runs when the database, the functions or the mail account do not
(O2-099, docs/94-SAGLIK-ALARMI.md). The alarm function mails its recipient.
This script only answers one question: could anybody be told?

  outage  no proper check this time (the database is down, or nobody was told).
          The workflow remembers it as a step that ran; the next run reads that
          step, so no store is needed.
  red     nobody was told, and this is the first run of the outage. The run
          fails and GitHub mails the owner. Later runs of the same outage stay
          green: one alarm per event here too.

The address and the key come from the environment and are never printed; only
fixed words are.
"""
import http.client
import json
import os
import sys
import urllib.error
import urllib.request

OUTAGE_STEP = "Outage is open"
TIMEOUT_SECONDS = 100
API = "https://api.github.com"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """The key must not follow a redirect to another address."""

    def redirect_request(self, *args, **kwargs):
        return None


def _open(request, timeout):
    return urllib.request.build_opener(NoRedirect).open(request, timeout=timeout)


def ask(url, key, previous_failed, opener=_open):
    """One call. Returns the answer's fixed word, or None without an answer."""
    body = json.dumps({"previous": "failed" if previous_failed else "ok"})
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


# word -> (somebody was told or there is nothing to tell, outage)
WORDS = {
    "ok": (True, False),
    "too_soon": (True, False),
    "store_down": (True, True),
    "mail_failed": (False, True),
    "state_not_saved": (True, False),
    "health_alarm_off": (False, True),
    "not_configured": (False, True),
    "unauthorized": (False, True),
    "invalid_request": (False, True),
    "method_not_allowed": (False, True),
}


def decide(url, key, previous_failed, opener=_open):
    """Returns (word for the log, outage, red)."""
    word = ask(url, key, previous_failed, opener)
    if word is None:
        # Once more. If the first call arrived after all, the second is told
        # "too_soon": then nobody knows whether the mail went out.
        word = ask(url, key, previous_failed, opener)
        if word is None or word == "too_soon":
            return "no_answer", True, not previous_failed
    told, outage = WORDS[word]
    return word, outage, not told and not previous_failed


def previous_failed(repository, workflow, token, opener=_open):
    """Did the last finished run leave an open outage? Unknown means no."""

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
            # A run that was skipped or cancelled says nothing.
            if run["conclusion"] not in ("success", "failure"):
                continue
            jobs = get(f"actions/runs/{int(run['id'])}/jobs")["jobs"]
            return any(
                step["name"] == OUTAGE_STEP and step["conclusion"] == "success"
                for job in jobs
                for step in job.get("steps", [])
            )
    except (OSError, ValueError, KeyError, TypeError,
            http.client.HTTPException):
        pass
    return False


def main(env=os.environ, opener=_open):
    url = env.get("HEALTH_ALARM_URL", "")
    key = env.get("HEALTH_ALARM_KEY", "")
    before = previous_failed(
        env.get("GITHUB_REPOSITORY", ""),
        "health-alarm.yml",
        env.get("GITHUB_TOKEN", ""),
        opener,
    )
    if not url.startswith("https://") or not key:
        word, outage, red = "watch_not_configured", True, not before
    else:
        word, outage, red = decide(url, key, before, opener)
    print(f"health alarm: {word}; outage: {outage}; before: {before}")
    with open(env["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write(f"outage={str(outage).lower()}\nred={str(red).lower()}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
