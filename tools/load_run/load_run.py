#!/usr/bin/env python3
"""The load of 1,000 people and a jump to 2,000, with limits that turn red (O2-102).

  load_run.py local --out-dir NEW_FOLDER [--short] [--people N] [--slow-ms N]
  load_run.py trial --out-dir NEW_FOLDER [--short] [--people N] --used-calls N --used-mb N
                    --own-mb N --period-began YYYY-MM-DD [--sign-ins-per-minute N]
  load_run.py clean-trial [--with-counters]   removes what a killed trial run left

`local` starts and stops the disposable local stack. `--slow-ms` makes the
progress function of that copy slow on purpose: the run must then be red.
`trial` goes to the hosted trial project that tools/trial_project filled. It
needs that kit's variables and two more: MOTION_TRIAL_FORBIDDEN_NAME (the name of
the live project) and MOTION_TRIAL_PUBLISHABLE_KEY. Exit code: 0 green, 1 red, 2
refused, 3 no measurement, 4 TEST DATA MAY BE LEFT. Guide: docs/91-YUK-TESTI.md.
"""
from __future__ import annotations

import argparse
import base64
import contextlib
import csv
import dataclasses
import email.header
import json
import math
import os
import re
import resource
import secrets
import shutil
import signal
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable, Iterator, Mapping

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "trial_project")]
import crowd as crowds  # noqa: E402
import local_run  # noqa: E402
import people  # noqa: E402
import source  # noqa: E402
import trial_project as kit  # noqa: E402
from target import API_ENV, Api, Failure, Refusal, read_ref  # noqa: E402
from verdict import (FULL, SHORT, Budget, Facts, Profile, budget, judge, percentile,  # noqa: E402
                     table)

ROW = "O2-102"
OURS = people.account_id(ROW, 0)[:14] + "%"
VERSION = "0.0.102"  # the made-up app version of the usage events
NAME_ENV, KEY_ENV = "MOTION_TRIAL_FORBIDDEN_NAME", "MOTION_TRIAL_PUBLISHABLE_KEY"
SWITCHES = {"MOTION_OSTINATO_PROGRESS_MODE": "on", "MOTION_OBSERVE_MODE": "all"}


# --------------------------------------------------------------------- SQL
ONE_AT_A_TIME = "select pg_advisory_xact_lock(hashtext('load_run O2-102'));\n"


def seed_sql(password: str, count: int) -> str:
    """Accounts as the kit makes them, and 20 practised lessons for each."""
    nobody = "00000000-0000-0000-0000-000000000000"
    text = json.dumps(crowds.payload(nobody, 1), separators=(",", ":"))
    text = text.replace(crowds.device(nobody), "<device>")
    # The database gives up before the provider's client does, and cleaning waits
    # for the same lock: accounts can not appear after somebody looked for them.
    return ONE_AT_A_TIME + "set local transaction_timeout = '150s';\n" + people.seed([ROW], password, count) + f"""
insert into public.motion_ostinato_progress (user_id, course_id, lesson_id, generation, deleted,
    version_tag, seq, device_id, written_at, format, payload_chars, payload)
select r.id, '{crowds.COURSE}', r.lesson, 0, false,
    encode(sha256(convert_to(r.id::text || '/' || r.lesson, 'UTF8')), 'hex'),
    r.n + 1, r.device, now(), 2, length(r.body), r.body
from (select u.id, l.n, l.lesson, d.device, replace({kit.quoted(text)}, '<device>', d.device::text) as body
  from auth.users u
  cross join lateral (select extensions.uuid_generate_v5(u.id, 'phone') as device) d
  cross join unnest(array[{",".join(kit.quoted(crowds.lesson(n)) for n in range(crowds.LESSONS))}])
    with ordinality as l(lesson, n)
  where u.id::text like '{OURS}') r;
"""


# The run starts only when the two observation tables are empty, so all rows in
# them are its own. The provider's sign-in log names our accounts too.
# The day's salt of the counters stays only where the consent mails use it too.
SALT = """
delete from public.motion_consent_daily_salt s
  where not exists (select 1 from public.motion_consent_mail_counters c where c.day = s.day)
    and not exists (select 1 from public.motion_observation_counters o where o.day = s.day);
"""
CLEAN = ONE_AT_A_TIME + f"""
delete from auth.users u where {people.MADE_UP} and u.id::text like '{OURS}';
delete from public.motion_deleted_account_receipts r
  using (select {people.LOAD_ID} as id from generate_series(1, {people.LOAD_MAX}) n) m
  where r.user_id_digest = encode(sha256(convert_to(m.id, 'UTF8')), 'hex');
delete from public.motion_observations where app_version = '{VERSION}';
delete from auth.audit_log_entries where payload->>'actor_id' like '{OURS}';
"""
# 'n:' are the notes of the health alarm; only the local run switches that on.
COUNTERS = "delete from public.motion_observation_counters where counter_key not like 'n:%';\n"
ALL_COUNTERS = "delete from public.motion_observation_counters;\n"

ROWS = """select c.relname as name, (xpath('/row/n/text()', query_to_xml(format(
  'select count(*) as n from %s', c.oid::regclass), false, true, '')))[1]::text::bigint as n
from pg_class c where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace order by 1"""

OUR_ROWS = "select " + ", ".join(
    f"(select count(*) from auth.{name} where {column} like '{OURS}') as {name}"
    for name, column in (("users", "id::text"), ("sessions", "user_id::text"), ("identities", "user_id::text"),
                         ("refresh_tokens", "user_id"), ("audit_log_entries", "payload->>'actor_id'")))

# What clean-trial can see without the counts from before the run.
OUR_PUBLIC_ROWS = f"""select
  (select count(*) from public.motion_ostinato_progress where user_id::text like '{OURS}') as progress,
  (select count(*) from public.motion_observations where app_version = '{VERSION}') as observations,
  (select count(*) from public.motion_observation_counters where counter_key not like 'n:%') as counters,
  (select count(*) from public.motion_deleted_account_receipts r
    join (select {people.LOAD_ID} as id from generate_series(1, {people.LOAD_MAX}) n) m
    on r.user_id_digest = encode(sha256(convert_to(m.id, 'UTF8')), 'hex')) as receipts"""

RECORDS = f"""select user_id::text as id, lesson_id as lesson, version_tag as tag, device_id::text as device,
  payload::jsonb->>'updatedAt' as stamp
from public.motion_ostinato_progress where user_id::text like '{OURS}' order by 1, 2"""

QUERIES = """select s.calls, round(s.total_exec_time::numeric) as total_ms,
  round(s.mean_exec_time::numeric, 2) as mean_ms, round(s.max_exec_time::numeric, 1) as max_ms,
  s.userid::regrole::text as role, left(regexp_replace(s.query, '\\s+', ' ', 'g'), 220) as query
from extensions.pg_stat_statements s
where s.dbid = (select oid from pg_database where datname = current_database())
order by s.total_exec_time desc limit 10"""

DATABASE = """select count(*) as connections, count(*) filter (where state = 'active') as active,
  count(*) filter (where wait_event_type = 'Lock') as waiting,
  (select round(pg_database_size(current_database()) / 1e6) from (select 1) x) as mb,
  (select sessions from pg_stat_database where datname = current_database()) as opened
from pg_stat_activity where datname = current_database()"""

# The first event of a day, tomorrow's, on the tables as the run filled them.
# t0 is taken before the call, the outer clock after it.
TOMORROW = "(now() at time zone 'utc')::date + 1"
DAY_START = f"""select q.result, extract(epoch from clock_timestamp() - q.t0) * 1000 as ms
from (select clock_timestamp() as t0, public.motion_observation_record('{"0" * 32}', {TOMORROW},
  50, 20000, 1000, '{VERSION}', 'ios', 'counter', 'restore', null, null) as result offset 0) q"""
# Whole again each time: also tomorrow's salt, whose making cleans up as well.
DAY_AGAIN = f"delete from public.motion_observation_counters where day = {TOMORROW};{SALT}"
# What a database under load may answer; the run goes on or tidies up.
TROUBLE = (Failure, local_run.DatabaseError, local_run.Red, subprocess.SubprocessError, OSError)


class DataLeft(Exception):
    """Test data is, or may be, still there. Exit code 4."""


# ------------------------------------------------------------------ places
class Place:
    """Where the run goes. Only this knows the difference between the two."""
    name = ""
    key = ""
    budget: Budget | None = None
    per_minute = 1200
    note = ""
    clean = CLEAN + COUNTERS + SALT

    def base(self) -> str:
        """The address, with the target read anew: called before every request."""
        raise NotImplementedError

    def prove(self) -> None:
        """Asks again whether this is the right place; before every change."""

    def rows(self, sql: str) -> list[dict]:
        raise NotImplementedError

    def execute(self, sql: str) -> None:
        raise NotImplementedError

    def machine(self) -> dict[str, Any]:
        return {}

    def alarm(self) -> str:
        return ""

    def logs(self, out: Path, secret: str) -> None:
        pass


class LocalPlace(Place):
    name = "local stack on this computer"
    clean = CLEAN + ALL_COUNTERS + SALT
    note = ("These figures belong to this computer, which does other work at the same time. They are "
            "NOT figures of the hosted project and must not be compared with a promise to customers.")

    def __init__(self, alarm_key: str, mails: list[str]) -> None:
        self.db, self.mails = local_run.Local(), mails
        self.key, self._alarm_key = self.db.anon, alarm_key

    def base(self) -> str:
        return local_run.API

    def rows(self, sql: str) -> list[dict]:
        return self.db.provider(sql)

    def execute(self, sql: str) -> None:
        self.db.psql(f"begin;\n{sql}\n;commit;")

    def machine(self) -> dict[str, Any]:
        found: dict[str, Any] = {"load": round(os.getloadavg()[0], 1)}
        try:
            done = subprocess.run(
                ["docker", "stats", "--no-stream", "--format", "{{.Name}} {{.CPUPerc}} {{.MemUsage}}"],
                env={**local_run.CLEAN, "DOCKER_HOST": local_run.DOCKER}, capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.SubprocessError):
            return found
        for line in done.stdout.splitlines():
            name, cpu, memory = line.split()[:3]
            found[re.sub(r"^supabase_|_foundation-core.*$", "", name)] = f"{cpu} {memory}"
        return found

    def alarm(self) -> str:
        """One check of the health alarm, and the subject of its newest mail."""
        status, answer, ms, *_ = crowds.post(
            self.base(), "/functions/v1/motion-health-alarm", {"x-health-alarm-key": self._alarm_key},
            {"previous": "ok"}, 60)
        return (f"{status} {json.dumps(answer)} in {ms:.0f} ms; mails so far: {len(self.mails)}, "
                f"newest: {self.mails[-1] if self.mails else 'none'}")

    def logs(self, out: Path, secret: str) -> None:
        """The last lines of every container: why a stack under load gave up."""
        env = {**local_run.CLEAN, "DOCKER_HOST": local_run.DOCKER}
        try:
            names = subprocess.run(["docker", "ps", "-a", "--format", "{{.Names}} {{.Status}}"], env=env,
                                   capture_output=True, text=True, timeout=30).stdout.splitlines()
            for line in names:
                name = line.split()[0]
                if name.startswith("supabase_") and "_foundation-core" in name:
                    done = subprocess.run(["docker", "logs", "--tail", "400", name], env=env, text=True, timeout=60,
                                          errors="replace", stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                    (out / f"log-{name}.txt").write_text(
                        f"{line}\n{done.stdout}".replace(secret, "[password]"), encoding="utf-8")
        except (OSError, subprocess.SubprocessError):
            pass


class TrialPlace(Place):
    name = "hosted trial project"
    note = "CPU and memory of the project are not read here: they stand on the provider's reports page."

    def __init__(self, env: Mapping[str, str], limits: Budget | None, per_minute: int,
                 api: Api | None = None) -> None:
        read_ref(env)  # first: a wrong target never reads the keychain
        self.env, self.budget, self.per_minute = env, limits, per_minute
        self._live_name, self.key = env.get(NAME_ENV, "").strip(), env.get(KEY_ENV, "")
        if not self._live_name:
            raise Refusal(f"{NAME_ENV} is missing")
        # A secret key passes over the rights of a person. It is never sent.
        if not self.key.startswith("sb_publishable_"):
            raise Refusal(f"{KEY_ENV} is missing or not a publishable key")
        self.api = api or Api.from_environment(env)

    def base(self) -> str:
        return f"https://{read_ref(self.env)}.supabase.co"

    def prove(self) -> None:
        read_ref(self.env)
        name = self.api.prove_target().get("name")
        if not isinstance(name, str) or not name.strip():
            raise Refusal("the project shows no name")
        if name.strip().casefold() == self._live_name.casefold():
            raise Refusal("the project has the name of the live one")

    def rows(self, sql: str) -> list[dict]:
        return self.api.rows(sql)

    def execute(self, sql: str) -> None:
        self.prove()
        kit.filled_by_the_kit(self.api)
        self.api.execute(sql)


# ----------------------------------------------------------------- the run
def left_behind(place: Place, before: dict[str, int]) -> dict[str, int]:
    """Tables with another number of rows than before, and rows of our accounts."""
    after = {r["name"]: r["n"] for r in place.rows(ROWS)}
    found = {name: after.get(name, 0) - before.get(name, 0)
             for name in {*after, *before} if after.get(name, 0) != before.get(name, 0)}
    return {**found, **{f"auth.{name}": n for name, n in place.rows(OUR_ROWS)[0].items() if n}}


def expires(token: str) -> int:
    middle = token.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(middle + "=" * (-len(middle) % 4)))["exp"]


def compare(records: list[dict], crowd: crowds.Crowd) -> tuple[int, int]:
    """(confirmed writes that are not there, records of another person's phone)."""
    stored = {(r["id"], r["lesson"]): r for r in records}
    lost = sum(1 for (user, name), _ in crowd.tags.items() if (user, name) not in stored or not crowd.expected(
        user, name, stored[user, name]["tag"], stored[user, name].get("stamp")))
    mixed = sum(1 for (user, _), r in stored.items() if r["device"] != crowds.device(user))
    return lost, mixed + len(stored.keys() - crowd.tags.keys())


def tidy(place: Place, before: dict[str, int], say: Callable[[str], None], pause: float = 12.0) -> dict | None:
    """Removes the test data and looks whether some is left. None: nobody knows.

    A function that this computer gave up on may still write: so it waits first,
    and looks again after another wait. A failed attempt is made again."""
    before_this = {}
    if threading.current_thread() is threading.main_thread():
        for one in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            before_this[one] = signal.signal(one, signal.SIG_IGN)  # not in the middle of this
    try:
        return _tidy(place, before, say, pause)
    finally:
        for one, handler in before_this.items():
            signal.signal(one, handler)


def _tidy(place: Place, before: dict[str, int], tell: Callable[[str], None], pause: float) -> dict | None:
    def say(text: str) -> None:
        with contextlib.suppress(OSError):  # a closed terminal must not end the cleaning
            tell(text)

    left: dict | None = None
    for attempt in range(6):
        time.sleep(pause * (1 + attempt))
        try:
            place.execute(place.clean)
            time.sleep(pause)
            left = left_behind(place, before)
        except (Refusal, *TROUBLE) as error:
            say(f"removing the test data, attempt {attempt + 1}: {type(error).__name__}: {str(error)[:300]}")
            continue
        if not left:
            break
    if left is None:
        say(f"TEST DATA MAY BE LEFT in the {place.name}: remove it (hosted: load_run.py clean-trial --with-counters)")
    else:
        say(f"test data left: {left or 'nothing'}")
    return left


def run(place: Place, profile: Profile, out: Path, say: Callable[[str], None] = print, pause: float = 12.0) -> int:
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    wanted = 3 * profile.jump_people + 500
    if soft != resource.RLIM_INFINITY and soft < wanted:
        resource.setrlimit(resource.RLIMIT_NOFILE, (wanted, hard))
    place.prove()
    before = {r["name"]: r["n"] for r in place.rows(ROWS)}
    if before.get("motion_observations") or before.get("motion_observation_counters"):
        raise Refusal("the observation tables hold rows; the run could not tell them from its own")
    if any(place.rows(OUR_ROWS)[0].values()):
        raise Refusal("accounts of an earlier run are still there; remove them first")
    place.execute(SALT)
    before = {r["name"]: r["n"] for r in place.rows(ROWS)}

    facts, crowd = Facts({}), None
    failed: BaseException | None = None
    minutes: list[dict] = []
    alarms: list[str] = []
    queries: list[dict] = []
    password = secrets.token_urlsafe(24)
    try:
        try:
            place.execute(seed_sql(password, profile.jump_people))
        except Exception as error:  # the password stands in the statement
            raise Failure(f"the accounts were not made ({type(error).__name__})") from None
        emails = [f"{ROW.lower()}-load-{n:04d}@{people.DOMAIN}" for n in range(1, profile.jump_people + 1)]
        load_before = os.getloadavg()[0]
        users, facts.sign_in, facts.sign_in_errors = crowds.sign_in(
            place.base, place.key, emails, password, place.per_minute)
        say(f"signed in: {len(users)} of {len(emails)}, p95 {percentile(facts.sign_in, .95):.0f} ms, "
            f"load of this computer {load_before:.0f} to {os.getloadavg()[0]:.0f}")
        if len({user for user, _ in users}) != len(emails):
            raise Failure("not every person has an account and a session of their own")
        if min(expires(token) for _, token in users) < time.time() + profile.end + 180:
            raise Refusal("the first session would end before the run does")

        crowd = crowds.Crowd(profile, place.base, place.key, users, place.budget)
        place.rows("select extensions.pg_stat_statements_reset()::text as done")

        def look(minute: int) -> None:
            place.prove()
            found = {"minute": minute, **place.machine()}
            try:
                found.update(place.rows(DATABASE)[0])
                # In the middle of the steady load, five times.
                if facts.day_start_ms is None and minute * profile.minute >= profile.ramp + profile.steady / 2:
                    times = []
                    for _ in range(5):
                        place.execute(DAY_AGAIN)
                        answer = place.rows(DAY_START)[0]
                        if answer["result"] == "ok":
                            times.append(float(answer["ms"]))
                    facts.day_start_ms = times
            except TROUBLE as error:
                found["database"] = f"no answer: {type(error).__name__}"
            minutes.append(found)
            if minute == 1 or minute % 10 == 0 or minute == profile.end // profile.minute:
                if told := place.alarm():
                    alarms.append(f"minute {minute}: {told}")
            recent = [s for s in list(crowd.samples) if minute - 1 <= s.at / profile.minute < minute]
            say(f"minute {minute}: {len(recent)} calls, "
                f"{sum(s.status != 'ok' for s in recent)} failed, p95 "
                f"{percentile([s.ms for s in recent], .95):.0f} ms; {found}")

        crowd.run(look, "restore")
        facts.stopped, facts.planned = crowd.stopped, crowd.planned
        facts.read_and_wrote = crowd.read_and_wrote()
        facts.unresolved = len(crowd.pending)
        facts.lost, facts.mixed = crowd.lost, crowd.mixed
        facts.unresolved = crowd.settle()
        lost, mixed = compare(place.rows(RECORDS), crowd)
        facts.lost, facts.mixed = crowd.lost + lost, crowd.mixed + mixed
        try:  # last: the loss above matters more
            queries = place.rows(QUERIES)
        except TROUBLE as error:
            say(f"the heaviest queries were not read: {type(error).__name__}")
    except (Refusal, *TROUBLE) as error:
        failed, facts.failed = error, f"{type(error).__name__}: {str(error)[:300]}"
    except (SystemExit, KeyboardInterrupt) as error:
        failed, facts.failed = error, "stopped from outside"
        if crowd is not None:
            facts.planned, facts.unresolved = crowd.planned, len(crowd.pending)
            facts.lost, facts.mixed = crowd.lost, crowd.mixed
    finally:
        place.logs(out, password)
        facts.left_behind = tidy(place, before, say, pause)
    verdict = ""
    if crowd is not None and crowd.samples:
        verdict, reasons = judge(crowd.samples, facts, profile)
        write_report(out, place, profile, crowd, facts, minutes, alarms, queries, verdict, reasons)
        with contextlib.suppress(OSError):  # a closed terminal must not hide what is left
            say("\n".join([verdict, *reasons]))
    if facts.left_behind is None or facts.left_behind:
        raise DataLeft(str(facts.left_behind or "it could not be checked"))
    if failed:
        raise failed
    return {"GREEN": 0, "RED": 1}.get(verdict, 3)


# The provider's usage page may lag, and somebody may type an old number: what
# this computer itself used is kept beside it.
def used_here(book: Path, since: str) -> tuple[int, int]:
    lines = [json.loads(x) for x in book.read_text().splitlines()] if book.exists() else []
    recent = [x for x in lines if x["day"] >= since]
    return sum(x["calls"] for x in recent), math.ceil(sum(x["bytes"] for x in recent) / 1_000_000)


def used(book: Path, since: str, calls: int, size: int, now: float) -> tuple[int, int]:
    """What the organization has used at most. The page may not show the runs of the
    last two days yet, so they are added to it; older ones are in it."""
    def day(ago: int) -> str:
        return time.strftime("%Y-%m-%d", time.localtime(now - ago * 86_400))
    if since > day(0):
        raise ValueError("the billing period begins in the future")
    late, all_of_it = used_here(book, max(since, day(2))), used_here(book, since)
    return max(calls + late[0], all_of_it[0]), max(size + late[1], all_of_it[1])


def book_in(book: Path, calls: int, size: int) -> None:
    book.parent.mkdir(parents=True, exist_ok=True)
    with open(book, "a", encoding="utf-8") as raw:
        raw.write(json.dumps({"day": time.strftime("%Y-%m-%d"), "calls": calls, "bytes": size}) + "\n")


BOOK = Path.home() / ".local/state/motion-load-run/used.jsonl"


def write_report(out: Path, place: Place, profile: Profile, crowd: crowds.Crowd, facts: Facts,
                 minutes: list[dict], alarms: list[str], queries: list[dict],
                 verdict: str, reasons: list[str]) -> None:
    """report.md and result.json for people, samples.csv for a second look."""
    lines = table(crowd.samples, profile)
    with open(out / "samples.csv", "w", newline="", encoding="utf-8") as raw:
        sheet = csv.writer(raw)
        sheet.writerow(crowds.Sample._fields)
        sheet.writerows([round(x, 2) if isinstance(x, float) else x for x in s] for s in crowd.samples)
    (out / "result.json").write_text(json.dumps({
        "place": place.name, "verdict": verdict, "reasons": reasons, "profile": vars(profile),
        "facts": {**vars(facts), "sign_in": None}, "table": lines, "minutes": minutes,
        "alarm": alarms, "queries": queries}, indent=1, default=float), encoding="utf-8")

    def loads(phase: str) -> str:
        found = [m["load"] for m in minutes if "load" in m and profile.phase((m["minute"] - .5) * profile.minute) == phase]
        return f"{min(found):.0f} to {max(found):.0f}" if found else "not read"
    signed = facts.sign_in or []
    plan = "" if profile == FULL else " (NOT the full plan of 1,000 and 2,000 people)"
    text = [f"# Load run: {verdict}{plan}", "", f"Place: {place.name}. {place.note}", "",
            *(f"- {reason}" for reason in reasons), "",
            f"People {profile.people}, jump to {profile.jump_people}; seconds: ramp {profile.ramp}, steady "
            f"{profile.steady}, jump {profile.jump}, recovery {profile.recovery}.",
            f"Calls planned {sum(facts.planned.values())}, made {len(crowd.samples)}. Read and wrote in the steady phase: "
            f"{facts.read_and_wrote} people. Lost writes {facts.lost}, mixed records {facts.mixed}, "
            f"unresolved {facts.unresolved}, left behind "
            f"{'not known' if facts.left_behind is None else facts.left_behind or 'nothing'}. "
            f"Bytes counted for the budget: {crowd.moved}.",
            f"Sign-in, alone before the load: {len(signed)}, p50 {percentile(signed, .5):.0f}, p95 "
            f"{percentile(signed, .95):.0f}, p99 {percentile(signed, .99):.0f} ms, errors {facts.sign_in_errors}.",
            "First write of a day, ms: " + ", ".join(f"{x:.1f}" for x in facts.day_start_ms or []), "",
            "| phase | load of this computer | route | calls | ok/s | p50 | p95 | p99 | connect p95 | errors | sent | received |",
            "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    text += [f"| {x['phase']} | {loads(x['phase'])} | {x['route']} | {x['calls']} | {x['ok_per_second']} | {x['p50']} | "
             f"{x['p95']} | {x['p99']} | {x['connect_p95']} | {x['errors'] or 0} | {x['sent']} | {x['received']} |"
             for x in lines]
    text += ["", "## Health alarm", *(f"- {a}" for a in alarms or ["not asked in this place"]), "", "## Ten heaviest queries", "",
             "| total ms | calls | mean | max | role | query |", "|---|---|---|---|---|---|"]
    text += [f"| {q['total_ms']} | {q['calls']} | {q['mean_ms']} | {q['max_ms']} | {q['role']} | "
             f"`{q['query'].replace('|', '/').replace('`', '')}` |" for q in queries]
    if not queries:
        text += ["", "They were not read."]
    text += ["", "## Each minute",*(f"- {json.dumps(m, default=float)}" for m in minutes), ""]
    (out / "report.md").write_text("\n".join(text), encoding="utf-8")


# -------------------------------------------------------------- local stack
MAIL_PORT = 55325
DB_CONNECTIONS, GATEWAY_CONNECTIONS, SIGN_IN_POOL = 400, 8192, 20


class Mail(socketserver.StreamRequestHandler):
    """Takes a mail and keeps its subject. The stack's own mailbox refuses the
    sign-in that our functions always make."""
    timeout = 20

    def handle(self) -> None:
        self.wfile.write(b"220 load run\r\n")
        while line := self.rfile.readline(2000):
            word = line[:4].upper().strip()
            if word == b"DATA":
                self.wfile.write(b"354 go on\r\n")
                subject = ""
                while (line := self.rfile.readline(2000)) not in (b"", b".\r\n"):
                    if line.lower().startswith(b"subject:") and not subject:
                        subject = line[8:].decode("utf-8", "replace").strip()
                subject = str(email.header.make_header(email.header.decode_header(subject)))
                self.server.mails.append(subject or "without a subject")  # type: ignore[attr-defined]
            self.wfile.write({b"AUTH": b"235 ok\r\n", b"QUIT": b"221 bye\r\n"}.get(word, b"250 ok\r\n"))
            if word == b"QUIT":
                return


class Mails(list):
    """The subjects so far."""
    address = ("", 0)


class MailServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = daemon_threads = True


@contextlib.contextmanager
def mail_sink(port: int = MAIL_PORT) -> Iterator[Mails]:
    # On Linux a container reaches this computer by the bridge, not by loopback.
    where = "127.0.0.1" if sys.platform == "darwin" else "0.0.0.0"
    with MailServer((where, port), Mail) as server:
        mails = Mails()
        mails.address = server.server_address
        server.mails = mails  # type: ignore[attr-defined]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield mails
        finally:
            server.shutdown()


def local_tree(root: Path, alarm_key: str, slow_ms: int) -> None:
    """A copy of supabase/ with the switches on. The tree itself stays as it is."""
    shutil.copytree(source.ROOT / "supabase", root / "supabase",
                    ignore=shutil.ignore_patterns(".temp", ".branches", ".env*", "tests"))
    path = root / "supabase/config.toml"
    text = path.read_text(encoding="utf-8") + f"\n[db.settings]\nmax_connections = {DB_CONNECTIONS}\n"
    # 2,000 people do not sign in from one address, here they do.
    for old, new in (("sign_in_sign_ups = 30\n", "sign_in_sign_ups = 100000\n"),
                     ("token_refresh = 150\n", "token_refresh = 100000\n")):
        text = replace_once(text, old, new)
    path.write_text(text, encoding="utf-8")
    settings = {**SWITCHES, "MOTION_HEALTH_ALARM_MODE": "on", "MOTION_HEALTH_ALARM_KEY": alarm_key,
                "MOTION_HEALTH_ALARM_TO": f"alarm@{people.DOMAIN}", "MOTION_MAIL_FROM": f"load@{people.DOMAIN}",
                "MOTION_SMTP_HOST": "host.docker.internal", "MOTION_SMTP_PORT": str(MAIL_PORT),
                "MOTION_SMTP_TLS": "none", "MOTION_SMTP_USER": "made-up", "MOTION_SMTP_PASSWORD": "made-up"}
    (root / "supabase/functions/.env").write_text(
        "".join(f"{name}={value}\n" for name, value in settings.items()), encoding="utf-8")
    if slow_ms:
        path = root / "supabase/functions/motion-ostinato-progress/index.ts"
        first = "Deno.serve(async (request: Request) => {\n"
        path.write_text(replace_once(path.read_text(encoding="utf-8"), first,
                                     f"{first}  await new Promise((go) => setTimeout(go, {slow_ms}));\n"),
                        encoding="utf-8")


def docker(*args: str) -> str:
    done = subprocess.run(["docker", *args], env={**local_run.CLEAN, "DOCKER_HOST": local_run.DOCKER},
                          capture_output=True, text=True, timeout=120)
    if done.returncode:
        raise Failure(f"docker {args[0]}: {done.stderr[-500:]}")
    return done.stdout


def container(service: str) -> str:
    names = [n for n in docker("ps", "--format", "{{.Names}}").splitlines()
             if n.startswith(f"supabase_{service}_foundation-core")]
    if len(names) != 1:
        raise Failure(f"the container of {service} was not found")
    return names[0]


def pool_sign_in(folder: Path) -> str:
    """The development stack starts the sign-in service without a pool: it opened a
    new database connection for each of the four queries of a check, 170 a second,
    and that took all processors. The same container again, with a pool."""
    name = container("auth")
    old = json.loads(docker("inspect", name))[0]
    settings = folder / "auth.env"
    settings.write_text("".join(f"{line}\n" for line in old["Config"]["Env"]) + "".join(
        f"GOTRUE_DB_{limit}={SIGN_IN_POOL}\n" for limit in ("MAX_POOL_SIZE", "MAX_IDLE_POOL_SIZE")), encoding="utf-8")
    (network, joined), = old["NetworkSettings"]["Networks"].items()
    words = ["run", "-d", "--name", name, "--env-file", str(settings), "--network", network]
    for alias in joined.get("Aliases") or []:
        words += ["--network-alias", alias]
    for key, value in (old["Config"].get("Labels") or {}).items():
        words += ["--label", f"{key}={value}"]
    for bind in old["HostConfig"].get("Binds") or []:
        words += ["-v", bind]
    docker("rm", "-f", name)
    docker(*words, old["Config"]["Image"], *(old["Config"].get("Cmd") or []))
    settings.unlink()  # it holds the keys of this stack
    return f"database connections of the sign-in service pooled, {SIGN_IN_POOL} (no pool before)"


def widen_gateway() -> str:
    """The development gateway allows 512 connections. Our functions ask the database
    through the same gateway: when waiting calls hold all of them, no function can
    finish, and the stack stands still for good. The hosted gateway is another one."""
    name = container("kong")
    docker("exec", "-e", f"KONG_NGINX_EVENTS_WORKER_CONNECTIONS={GATEWAY_CONNECTIONS}",
           "-e", f"KONG_NGINX_MAIN_WORKER_RLIMIT_NOFILE={2 * GATEWAY_CONNECTIONS}", name, "kong", "reload")
    if f"worker_connections {GATEWAY_CONNECTIONS};" not in docker("exec", name, "cat", "/usr/local/kong/nginx.conf"):
        raise Failure("the gateway did not take the new number of connections")
    return f"gateway connections {GATEWAY_CONNECTIONS} (512 before)"


def wait_for_sign_in(place: Place) -> None:
    """A wrong password is refused with 400 as soon as the service is there."""
    for _ in range(60):
        status, *_ = crowds.post(place.base(), "/auth/v1/token?grant_type=password", {"apikey": place.key},
                                 {"email": f"nobody@{people.DOMAIN}", "password": "x"})
        if status == "400":
            return
        time.sleep(1)
    raise Failure("the sign-in service did not come back")


def replace_once(text: str, old: str, new: str) -> str:
    if text.count(old) != 1:
        raise Failure(f"expected exactly once: {old.strip()!r}")
    return text.replace(old, new)


@contextlib.contextmanager
def local_stack(slow_ms: int) -> Iterator[LocalPlace]:
    try:
        local_run.LOCK.mkdir()
    except FileExistsError:
        raise Refusal(f"another run holds {local_run.LOCK}") from None
    (local_run.LOCK / "pid").write_text(str(os.getpid()))
    try:
        running = subprocess.run(["supabase", "status"], cwd=source.ROOT, capture_output=True,
                                 env={**local_run.CLEAN, "DOCKER_HOST": local_run.DOCKER})
        if running.returncode == 0:
            raise Refusal("a local stack is already running")
        with tempfile.TemporaryDirectory() as scratch, mail_sink() as mails:
            root, alarm_key = Path(scratch), secrets.token_hex(32)
            local_tree(root, alarm_key, slow_ms)
            try:
                local_run.suite("up", root=root)
                local_run.suite("reset", root=root)
                raised = f"{pool_sign_in(root)}; {widen_gateway()}"  # the gateway last: it looks up the names again
                place = LocalPlace(alarm_key, mails)
                wait_for_sign_in(place)
                limit = place.rows("select current_setting('max_connections') as n")[0]["n"]
                place.note += f" Changed for this run only: {raised}; database connections {limit} (100 before); "
                place.note += "limits for sign-in and token refresh 100000; progress, observation and alarm switched on; "
                place.note += "the alarm mails go to a mailbox of this script."
                if slow_ms:
                    place.note += f" THE PROGRESS FUNCTION WAS MADE SLOW ON PURPOSE: {slow_ms} ms."
                yield place
            finally:
                local_run.suite("down", root=root)
    finally:
        (local_run.LOCK / "pid").unlink(missing_ok=True)
        local_run.LOCK.rmdir()


def main(argv: list[str] | None = None) -> int:
    os.environ.pop("SSLKEYLOGFILE", None)  # would write the keys of the connection to a file
    parser = kit.Arguments(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    local, trial = commands.add_parser("local"), commands.add_parser("trial")
    commands.add_parser("clean-trial").add_argument("--with-counters", action="store_true")
    for one in (local, trial):
        one.add_argument("--out-dir", required=True, type=Path)
        one.add_argument("--short", action="store_true")
        # Fewer people (the jump doubles them), to find out how much a place carries.
        one.add_argument("--people", type=int, choices=range(10, 1001), metavar="10..1000")
    local.add_argument("--slow-ms", type=int, default=0)
    for name in ("--used-calls", "--used-mb", "--own-mb"):
        trial.add_argument(name, type=int, required=True)
    trial.add_argument("--period-began", type=lambda x: time.strftime("%Y-%m-%d", time.strptime(x, "%Y-%m-%d")),
                       required=True, help="first day of the provider's billing period")
    # The provider's limit for one address: 150 in 5 minutes.
    trial.add_argument("--sign-ins-per-minute", type=int, default=28)
    given = parser.parse_args(argv)
    # A polite end still removes the test data and stops the stack.
    for one in (signal.SIGTERM, signal.SIGHUP):  # also a closed terminal
        signal.signal(one, lambda *_: sys.exit(143))
    try:
        if given.command != "local" and os.environ.get(API_ENV):
            raise Refusal(f"{API_ENV} is set: the checks would ask another place than the load goes to")
        if given.command == "clean-trial":
            place = TrialPlace(os.environ, None, 1)
            # The counters name no run: they go only when a person says so.
            place.execute(CLEAN + (COUNTERS + SALT if given.with_counters else ""))
            left = {k: v for sql in (OUR_ROWS, OUR_PUBLIC_ROWS) for k, v in place.rows(sql)[0].items() if v}
            print(f"left: {left or 'nothing'}")
            return 4 if left else 0
        profile = SHORT if given.short else FULL
        if given.people:
            profile = dataclasses.replace(profile, people=given.people, jump_people=2 * given.people)
        if given.command == "local":
            given.out_dir.mkdir(parents=True, exist_ok=False)
            with local_stack(given.slow_ms) as place:
                return run(place, profile, given.out_dir, lambda t: print(t, flush=True))
        try:
            if min(given.used_calls, given.used_mb) < 0:
                raise ValueError("the used amounts must be read on the provider's usage page")
            calls, size = used(BOOK, given.period_began, given.used_calls, given.used_mb, time.time())
            limits = budget(profile, calls, size, given.own_mb)
        except ValueError as error:
            raise Refusal(str(error)) from None
        place = TrialPlace(os.environ, limits, given.sign_ins_per_minute)
        given.out_dir.mkdir(parents=True, exist_ok=False)
        book_in(BOOK, limits.calls, limits.received)  # the most it can use, also when it is killed
        return run(place, profile, given.out_dir, lambda t: print(t, flush=True))
    except DataLeft as error:
        print(f"TEST DATA LEFT: {error}", file=sys.stderr)
        return 4
    except Refusal as error:
        print(f"REFUSED: {error}", file=sys.stderr)
        return 2
    except TROUBLE as error:
        print(f"RED: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
