#!/usr/bin/env python3
"""The load of 1,000 people and a jump to 2,000, with limits that turn red (O2-102).

  load_run.py local --out-dir NEW_FOLDER [--short] [--people N] [--slow-ms N]
  load_run.py trial --out-dir NEW_FOLDER [--short] [--people N] --used-calls N --used-mb N
                    --own-mb N [--sign-ins-per-minute N]
  load_run.py clean-trial      removes what a killed trial run left behind

`local` starts and stops the disposable local stack. `--slow-ms` makes the
progress function of that copy slow on purpose: the run must then be red.
`trial` goes to the hosted trial project that tools/trial_project filled. It
needs that kit's variables and two more: MOTION_TRIAL_FORBIDDEN_NAME (the name of
the live project) and MOTION_TRIAL_PUBLISHABLE_KEY. Exit code: 0 green, 1 red, 2
refused, 3 no measurement. Guide: docs/91-YUK-TESTI.md.
"""
from __future__ import annotations

import argparse
import base64
import contextlib
import csv
import dataclasses
import email.header
import json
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
from target import Api, Failure, Refusal, read_ref  # noqa: E402
from verdict import (FULL, SHORT, Budget, Facts, Profile, budget, judge, percentile,  # noqa: E402
                     table)

ROW = "O2-102"
OURS = people.account_id(ROW, 0)[:14] + "%"
VERSION = "0.0.102"  # the made-up app version of the usage events
NAME_ENV, KEY_ENV = "MOTION_TRIAL_FORBIDDEN_NAME", "MOTION_TRIAL_PUBLISHABLE_KEY"
SWITCHES = {"MOTION_OSTINATO_PROGRESS_MODE": "on", "MOTION_OBSERVE_MODE": "all"}


# --------------------------------------------------------------------- SQL
def seed_sql(password: str, count: int) -> str:
    """Accounts as the kit makes them, and 20 practised lessons for each."""
    nobody = "00000000-0000-0000-0000-000000000000"
    text = json.dumps(crowds.payload(nobody, 1), separators=(",", ":"))
    text = text.replace(crowds.device(nobody), "<device>")
    return people.seed([ROW], password, count) + f"""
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
  where not exists (select 1 from public.motion_consent_mail_counters c where c.day = s.day);
"""
CLEAN = f"""
delete from auth.users u where {people.MADE_UP} and u.id::text like '{OURS}';
delete from public.motion_deleted_account_receipts r
  using (select {people.LOAD_ID} as id from generate_series(1, {people.LOAD_MAX}) n) m
  where r.user_id_digest = encode(sha256(convert_to(m.id, 'UTF8')), 'hex');
delete from public.motion_observations where app_version = '{VERSION}';
delete from public.motion_observation_counters;
delete from auth.audit_log_entries where payload->>'actor_id' like '{OURS}';
{SALT}"""

ROWS = """select c.relname as name, (xpath('/row/n/text()', query_to_xml(format(
  'select count(*) as n from %s', c.oid::regclass), false, true, '')))[1]::text::bigint as n
from pg_class c where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace order by 1"""

OUR_ROWS = "select " + ", ".join(
    f"(select count(*) from auth.{name} where {column} like '{OURS}') as {name}"
    for name, column in (("users", "id::text"), ("sessions", "user_id::text"), ("identities", "user_id::text"),
                         ("refresh_tokens", "user_id"), ("audit_log_entries", "payload->>'actor_id'")))

RECORDS = f"""select user_id::text as id, lesson_id as lesson, version_tag as tag, device_id::text as device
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
DAY_AGAIN = f"delete from public.motion_observation_counters where day = {TOMORROW};"


# ------------------------------------------------------------------ places
class Place:
    """Where the run goes. Only this knows the difference between the two."""
    name = ""
    key = ""
    budget: Budget | None = None
    per_minute = 1200
    note = ""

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

    def logs(self, out: Path) -> None:
        pass


class LocalPlace(Place):
    name = "local stack on this computer"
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

    def logs(self, out: Path) -> None:
        """The last lines of every container: why a stack under load gave up."""
        env = {**local_run.CLEAN, "DOCKER_HOST": local_run.DOCKER}
        try:
            names = subprocess.run(["docker", "ps", "-a", "--format", "{{.Names}} {{.Status}}"], env=env,
                                   capture_output=True, text=True, timeout=30).stdout.splitlines()
            for line in names:
                name = line.split()[0]
                if name.startswith("supabase_"):
                    done = subprocess.run(["docker", "logs", "--tail", "400", name], env=env, text=True, timeout=60,
                                          errors="replace", stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                    (out / f"log-{name}.txt").write_text(f"{line}\n{done.stdout}", encoding="utf-8")
        except (OSError, subprocess.SubprocessError):
            pass


class TrialPlace(Place):
    name = "hosted trial project"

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
    waiting = {(user, change["lessonId"]) for user, change in crowd.pending.items()}
    lost = sum(1 for key, tag in crowd.tags.items()
               if key not in stored or (stored[key]["tag"] != tag and key not in waiting))
    mixed = sum(1 for (user, _), r in stored.items() if r["device"] != crowds.device(user))
    return lost, mixed + len(stored.keys() - crowd.tags.keys())


def run(place: Place, profile: Profile, out: Path, say: Callable[[str], None] = print) -> int:
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    wanted = 3 * profile.jump_people + 500
    if soft != resource.RLIM_INFINITY and soft < wanted:
        resource.setrlimit(resource.RLIMIT_NOFILE, (wanted, hard))
    place.prove()
    place.execute(SALT)
    before = {r["name"]: r["n"] for r in place.rows(ROWS)}
    if before.get("motion_observations") or before.get("motion_observation_counters"):
        raise Refusal("the observation tables hold rows; the run could not tell them from its own")
    if any(place.rows(OUR_ROWS)[0].values()):
        raise Refusal("accounts of an earlier run are still there; remove them first")

    facts, crowd = Facts(), None
    minutes: list[dict] = []
    alarms: list[str] = []
    queries: list[dict] = []
    try:
        password = secrets.token_urlsafe(24)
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
            found = {"minute": minute, **place.rows(DATABASE)[0], **place.machine()}
            minutes.append(found)
            if minute == 1 or minute % 10 == 0 or minute == profile.end // 60:
                if told := place.alarm():
                    alarms.append(f"minute {minute}: {told}")
            # In the middle of the steady load, ten times.
            if facts.day_start_ms is None and minute * 60 >= profile.ramp + profile.steady / 2:
                facts.day_start_ms = []
                for _ in range(10):
                    place.execute(DAY_AGAIN)
                    answer = place.rows(DAY_START)[0]
                    if answer["result"] == "ok":
                        facts.day_start_ms.append(float(answer["ms"]))
            recent = [s for s in list(crowd.samples) if (minute - 1) * 60 <= s.at < minute * 60]
            say(f"minute {minute}: {len(recent)} calls, "
                f"{sum(s.status != 'ok' for s in recent)} failed, p95 "
                f"{percentile([s.ms for s in recent], .95):.0f} ms; {found}")

        crowd.run(look, "restore")
        queries = place.rows(QUERIES)
        facts.unresolved = crowd.settle()
        lost, mixed = compare(place.rows(RECORDS), crowd)
        facts.lost, facts.mixed = crowd.lost + lost, crowd.mixed + mixed
        facts.stopped, facts.planned = crowd.stopped, crowd.planned
        facts.read_and_wrote = crowd.read_and_wrote()
    finally:
        place.logs(out)
        place.execute(CLEAN)
        facts.left_behind = left_behind(place, before)
        say(f"test data left: {facts.left_behind or 'nothing'}")
    verdict, reasons = judge(crowd.samples, facts, profile)
    write_report(out, place, profile, crowd, facts, minutes, alarms, queries, verdict, reasons)
    say("\n".join([verdict, *reasons]))
    return {"GREEN": 0, "RED": 1}.get(verdict, 3)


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
        found = [m["load"] for m in minutes if "load" in m and profile.phase(m["minute"] * 60 - 30) == phase]
        return f"{min(found):.0f} to {max(found):.0f}" if found else "not read"
    signed = facts.sign_in or []
    plan = "" if profile == FULL else " (NOT the full plan of 1,000 and 2,000 people)"
    text = [f"# Load run: {verdict}{plan}", "", f"Place: {place.name}. {place.note}", "",
            *(f"- {reason}" for reason in reasons), "",
            f"People {profile.people}, jump to {profile.jump_people}; seconds: ramp {profile.ramp}, steady "
            f"{profile.steady}, jump {profile.jump}, recovery {profile.recovery}.",
            f"Calls planned {facts.planned}, made {len(crowd.samples)}. Read and wrote in the steady phase: "
            f"{facts.read_and_wrote} people. Lost writes {facts.lost}, mixed records {facts.mixed}, "
            f"unresolved {facts.unresolved}, left behind {facts.left_behind or 'nothing'}.",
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
    text += ["", "## Each minute", *(f"- {json.dumps(m, default=float)}" for m in minutes), ""]
    (out / "report.md").write_text("\n".join(text), encoding="utf-8")


# -------------------------------------------------------------- local stack
MAIL_PORT = 55325
DB_CONNECTIONS, GATEWAY_CONNECTIONS = 400, 8192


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


def widen_gateway() -> str:
    """The development gateway allows 512 connections. Our functions ask the database
    through the same gateway: when waiting calls hold all of them, no function can
    finish, and the stack stands still for good. The hosted gateway is another one."""
    env = {**local_run.CLEAN, "DOCKER_HOST": local_run.DOCKER}

    def docker(*args: str) -> str:
        done = subprocess.run(["docker", *args], env=env, capture_output=True, text=True, timeout=120)
        if done.returncode:
            raise Failure(f"docker {args[0]}: {done.stderr[-500:]}")
        return done.stdout
    names = [n for n in docker("ps", "--format", "{{.Names}}").splitlines() if n.startswith("supabase_kong_")]
    if len(names) != 1:
        raise Failure("the gateway of the local stack was not found")
    docker("exec", "-e", f"KONG_NGINX_EVENTS_WORKER_CONNECTIONS={GATEWAY_CONNECTIONS}",
           "-e", f"KONG_NGINX_MAIN_WORKER_RLIMIT_NOFILE={2 * GATEWAY_CONNECTIONS}", names[0], "kong", "reload")
    text = docker("exec", names[0], "sh", "-c", "cat /usr/local/kong/nginx.conf")
    if f"worker_connections {GATEWAY_CONNECTIONS};" not in text:
        raise Failure("the gateway did not take the new number of connections")
    time.sleep(5)  # the old worker hands over
    return f"gateway connections {GATEWAY_CONNECTIONS} (512 before)"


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
                raised = widen_gateway()
                place = LocalPlace(alarm_key, mails)
                limit = place.rows("select current_setting('max_connections') as n")[0]["n"]
                place.note += f" Raised for this run only: {raised}, database connections {limit} (100 before)."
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
    commands.add_parser("clean-trial")
    for one in (local, trial):
        one.add_argument("--out-dir", required=True, type=Path)
        one.add_argument("--short", action="store_true")
        # Fewer people (the jump doubles them), to find out how much a place carries.
        one.add_argument("--people", type=int, choices=range(10, 1001), metavar="10..1000")
    local.add_argument("--slow-ms", type=int, default=0)
    for name in ("--used-calls", "--used-mb", "--own-mb"):
        trial.add_argument(name, type=int, required=True)
    # The provider's limit for one address: 150 in 5 minutes.
    trial.add_argument("--sign-ins-per-minute", type=int, default=28)
    given = parser.parse_args(argv)
    # A polite end still removes the test data and stops the stack.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    try:
        if given.command == "clean-trial":
            place = TrialPlace(os.environ, None, 1)
            place.execute(CLEAN)
            left = {k: v for k, v in place.rows(OUR_ROWS)[0].items() if v}
            print(f"left: {left or 'nothing'}")
            return 1 if left else 0
        profile = SHORT if given.short else FULL
        if given.people:
            profile = dataclasses.replace(profile, people=given.people, jump_people=2 * given.people)
        if given.command == "local":
            given.out_dir.mkdir(parents=True, exist_ok=False)
            with local_stack(given.slow_ms) as place:
                return run(place, profile, given.out_dir, lambda t: print(t, flush=True))
        try:
            limits = budget(profile, given.used_calls, given.used_mb, given.own_mb)
        except ValueError as error:
            raise Refusal(str(error)) from None
        place = TrialPlace(os.environ, limits, given.sign_ins_per_minute)
        given.out_dir.mkdir(parents=True, exist_ok=False)
        return run(place, profile, given.out_dir, lambda t: print(t, flush=True))
    except Refusal as error:
        print(f"REFUSED: {error}", file=sys.stderr)
        return 2
    except (Failure, local_run.Red, local_run.DatabaseError, subprocess.SubprocessError, OSError) as error:
        print(f"RED: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
