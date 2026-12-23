#!/usr/bin/env python3
"""The whole kit once on the local stack, and the list for the trial project.

  local_run.py --out-dir NEW_FOLDER

1. The Supabase CLI installs the migrations its own way; the kit writes the list
   (NEW_FOLDER/schema-list.txt) from that database.
2. The database is emptied and given a hosted project's wide default rights. The
   kit then installs from nothing, through a made-up provider in front of the
   real local database, and must reach the list of step 1.
3. SQL tests, accounts, sign-in, functions, removal, emptying, installing again.

Local only: tools/local_supabase/run_local_suite.sh starts and stops the stack
and refuses anything else. Heavy; one stack at a time (docs/80-YEREL-SUPABASE.md).
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cases  # noqa: E402
import people  # noqa: E402
import source  # noqa: E402
import target  # noqa: E402
import trial_project as kit  # noqa: E402
from fake_provider import DatabaseError, FakeProvider  # noqa: E402

SUITE = source.ROOT / "tools/local_supabase/run_local_suite.sh"
LOCK = Path(os.environ.get("TMPDIR", "/tmp")) / "ostinato-motion-local-supabase.lock"
API = "http://127.0.0.1:55321"
# The same choice as in run_local_suite.sh: Colima here, another socket in CI.
DOCKER = "unix://" + (os.environ.get("LOCAL_SUITE_DOCKER_SOCK") or f"{Path.home()}/.colima/default/docker.sock")
REF, LIVE, PASSWORD = "a" * 20, "b" * 20, "x" * 16
CLEAN = {k: v for k, v in os.environ.items()
         if not k.upper().startswith(("PG", "SUPABASE_", "DOCKER_", "MOTION_"))}
WIDE_DEFAULTS = "".join(
    f"alter default privileges in schema public grant all on {what} to anon, authenticated, service_role;"
    for what in ("tables", "sequences", "functions"))


class Red(Exception):
    pass


def expect(title: str, good: bool, detail: str = "") -> None:
    print(f"{'PASS' if good else 'FAIL'}  {title}", flush=True)
    if not good:
        raise Red(f"{title}\n{detail}")


def suite(*args: str, root: Path = source.ROOT) -> None:
    done = subprocess.run(["bash", str(SUITE), *args], env={**CLEAN, "LOCAL_SUITE_ROOT": str(root)},
                          capture_output=True, text=True)
    expect(f"local stack: {args[0]}", done.returncode == 0, (done.stdout + done.stderr)[-3000:])


class Local:
    def __init__(self) -> None:
        done = subprocess.run(["supabase", "status", "-o", "env"], cwd=source.ROOT, text=True,
                              env={**CLEAN, "DOCKER_HOST": DOCKER},
                              capture_output=True, check=True)
        values = dict(line.split("=", 1) for line in done.stdout.splitlines() if "=" in line)
        self.url, self.anon = values["DB_URL"].strip('"'), values["ANON_KEY"].strip('"')
        if "@127.0.0.1:55322/" not in self.url:
            raise Red("not the local database")

    def psql(self, sql: str) -> str:
        done = subprocess.run(["psql", self.url, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-f", "-"],
                              input=sql, env=CLEAN, capture_output=True, text=True)
        if done.returncode:
            raise DatabaseError(done.stderr[-1500:])
        return done.stdout

    def provider(self, sql: str) -> list[dict]:
        if sql.startswith("begin;"):
            self.psql(sql)
            return []
        return json.loads(self.psql(f"select coalesce(json_agg(t), '[]') from (\n{sql}\n) t;"))

    def rows_left(self) -> dict[str, int]:
        """Rows of the accounts table and of every Motion table that has some."""
        lines = self.psql(
            "select relname || '|' || (xpath('/row/n/text()', query_to_xml(format("
            "'select count(*) as n from %s', oid::regclass), false, true, '')))[1]::text from pg_class "
            "where relkind = 'r' and (relnamespace = 'public'::regnamespace or oid = 'auth.users'::regclass);")
        counts = (line.split("|") for line in lines.splitlines())
        return {name: int(n) for name, n in counts if n != "0"}

    def inventory(self) -> set[str]:
        lines = self.psql(kit.INVENTORY.read_text()).splitlines()
        return {x for x in lines if not x.startswith("defacl|") and "supabase_migrations" not in x}

    def post(self, path: str, body: dict, token: str = "") -> tuple[int, dict]:
        request = urllib.request.Request(API + path, json.dumps(body).encode(), {
            "Content-Type": "application/json", "apikey": self.anon,
            "Authorization": f"Bearer {token or self.anon}"})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=60) as answer:
                return answer.status, json.loads(answer.read())
        except urllib.error.HTTPError as error:
            raw = error.read()
            try:
                return error.code, json.loads(raw)
            except ValueError:
                return error.code, {}


def look_at_the_cases(db: Local, command) -> None:
    """Every case starts as its list says, and no end is reached yet. Then the
    ends of some cases, written by hand, one for each kind of fact."""
    command("cases: every start is as listed", 0, "look", "all", "before")
    with_stages = [c for c in cases.load()["cases"] if c["stages"]]
    same = sum(c.get("unchanged", False) for c in with_stages)
    command("cases: no end holds before its steps", 1, "look", "all", "after",
            says=f"as expected: {same} of {len(with_stages)}")
    known = cases.ids()

    def right(case_id: str, who: str, store: str, state: str, days: int) -> None:
        db.psql("insert into public.motion_entitlements (user_id, app_id, store, product_id, "
                "original_transaction_id, state, expires_at, verified_at) values "
                f"('{known[who]}', 'ostinato', '{store}', 'made.up.product', 'made-up-{case_id}', '{state}', "
                f"now() + interval '{days} days', now());")

    def progress(who: str, lesson: str, deleted: bool) -> None:
        payload = "null" if deleted else "'{}'"
        db.psql("insert into public.motion_ostinato_progress (user_id, course_id, lesson_id, generation, deleted, "
                "version_tag, seq, device_id, written_at, format, payload_chars, payload) values "
                f"('{known[who]}', 'guitar', '{lesson}', 0, {deleted}, 'made-up', 1, gen_random_uuid(), now(), 2, "
                f"{0 if deleted else 2}, {payload});")

    def consent(who: str, status: str) -> None:
        db.psql("insert into public.motion_parental_consents (user_id, status, requested_at, expires_at, decided_at) "
                f"values ('{known[who]}', '{status}', now(), now() + interval '7 days', now());")

    right("buy", "O2-107/buy-apple", "apple", "active", 1)
    right("end", "O2-107/end-apple", "apple", "expired", -1)
    right("notice", "O2-107/notice-google", "google", "active", -1)
    right("refund", "O2-107/refund-google", "google", "revoked", 1)
    consent("O2-108/approve", "approved")
    consent("O2-108/refuse", "denied")
    progress("O2-109/offline", "one", False)
    progress("O2-109/offline", "two", False)
    progress("O2-109/backup", "one", True)
    db.psql(f"delete from auth.users where id = '{known['O2-109/deleted']}';")
    command("cases: time alone is no message of the store", 1, "look", "notice-google", "after",
            says="membership is google out of date")
    for case_id in ("buy-apple", "end-apple", "refund-google", "approve", "refuse", "offline", "backup", "deleted"):
        command(f"cases: the end of {case_id} is seen", 0, "look", case_id, "after")
        command(f"cases: {case_id} is not at its start any more", 1, "look", case_id, "before")


def run(out_dir: Path) -> None:
    listing = str(out_dir / "schema-list.txt")
    suite("up")
    suite("reset")
    db = Local()
    with FakeProvider(REF, db.provider) as provider, tempfile.TemporaryDirectory() as scratch:
        provider.auth.update(source.sign_in_settings())  # as a person entered them
        env = {**CLEAN, target.TARGET_ENV: REF, target.EXPECTED_ENV: REF, target.FORBIDDEN_ENV: LIVE,
               target.API_ENV: provider.base, people.PASSWORD_ENV: PASSWORD}

        def command(title: str, code: int, *args: str, says: str = "") -> str:
            began = time.monotonic()
            done = subprocess.run([sys.executable, "-B", str(source.HERE / "trial_project.py"), *args],
                                  env=env, capture_output=True, text=True)
            text = done.stdout + done.stderr
            with open(out_dir / "kit.log", "a", encoding="utf-8") as log:
                log.write(f"== {title}: {' '.join(args)}\n{text}")
            expect(f"{title} (exit {done.returncode}, {time.monotonic() - began:.0f} s)",
                   done.returncode == code and says in text, text[-3000:])
            return text

        command("the list, from the CLI's own installation", 0, "list", "--out", listing)

        blank = Path(scratch) / "blank"
        (blank / "supabase/migrations").mkdir(parents=True)
        shutil.copy(source.ROOT / "supabase/config.toml", blank / "supabase/config.toml")
        shutil.copytree(source.ROOT / "supabase/functions", blank / "supabase/functions")
        suite("reset", root=blank)
        db.psql(WIDE_DEFAULTS)
        before = db.inventory()
        expect("the database is empty", not any("|public.motion_" in x for x in before) and not db.rows_left())

        command("install from empty, equal to the list", 0, "install", "--list", listing)
        for slug, files in provider.uploads.items():
            folder = Path(scratch) / slug
            for name, content in files.items():
                (folder / name).parent.mkdir(parents=True, exist_ok=True)
                (folder / name).write_bytes(content)
            done = subprocess.run(["deno", "check", f"supabase/functions/{slug}/index.ts"], cwd=folder,
                                  env={**CLEAN, "NO_COLOR": "1"}, capture_output=True, text=True)
            expect(f"the uploaded files of {slug} are complete", done.returncode == 0, done.stderr[-2000:])
        suite("sql", *map(str, sorted((source.ROOT / "supabase/tests").glob("*.sql"))))

        db.psql("grant execute on function public.motion_account_restricted(uuid) to anon;")
        command("control: one extra right is red", 1, "readback", "--list", listing,
                says="not expected: acl|function public.motion_account_restricted")
        db.psql("revoke execute on function public.motion_account_restricted(uuid) from anon;")
        triggers = db.psql("select tgname || '|' || pg_get_triggerdef(oid) from pg_trigger where tgrelid = "
                           "'auth.users'::regclass and tgname like 'motion\\_%' order by 1;").splitlines()
        expect("the accounts table has our triggers", len(triggers) >= 2, str(triggers))
        for name, definition in (line.split("|", 1) for line in triggers):
            db.psql(f"drop trigger {name} on auth.users;")
            command(f"control: without the trigger {name} it is red", 1, "readback", "--list", listing,
                    says=f"missing: trigger|auth.users.{name}")
            db.psql(definition + ";")
        command("after the controls equal again", 0, "readback", "--list", listing)

        outsider = f"someone@{people.DOMAIN}"  # our domain, but not an id of the kit
        db.psql(f"insert into auth.users (id, email) values (gen_random_uuid(), '{outsider}');")
        rows = db.rows_left()
        command("made-up accounts", 0, "seed", *people.GROUPS)
        total = 1001 + sum(len(names) for names in people.GROUPS.values())
        expect(f"{total} accounts", db.psql("select count(*) from auth.users;").strip() == str(total))
        look_at_the_cases(db, command)
        tokens = {}
        for name in ("o2-045-teen-approve", "o2-049-other", "o2-090-person-a", "o2-102-load-1000",
                     "o2-106-member", "o2-106-free"):
            status, answer = db.post("/auth/v1/token?grant_type=password",
                                     {"email": f"{name}@{people.DOMAIN}", "password": PASSWORD})
            expect(f"{name} signs in", status == 200, str(status))
            tokens[name] = answer["access_token"]
        for name, active in (("o2-106-member", True), ("o2-106-free", False)):
            status, answer = db.post("/functions/v1/motion-check-membership", {"appId": "ostinato"}, tokens[name])
            expect(f"{name}: membership {'active' if active else 'not active'}",
                   status == 200 and bool(answer.get("active")) == active, f"{status} {answer}")
        status, answer = db.post("/functions/v1/motion-ostinato-progress", {}, tokens["o2-090-person-a"])
        expect("progress service is switched off", (status, answer.get("error")) == (503, "sync_off"), str(answer))
        status, answer = db.post("/functions/v1/motion-parental-consent",
                                 {"action": "request", "parentEmail": f"parent@{people.DOMAIN}", "locale": "en"},
                                 tokens["o2-045-teen-approve"])
        expect("without the mail secret no mail goes out",
               (status, answer.get("error")) == (503, "mail_unavailable"), f"{status} {answer}")
        gone = f"o2-045-teen-deny@{people.DOMAIN}"  # as a test that deletes its account
        db.psql(f"delete from auth.users where email = '{gone}';")
        command("the made-up accounts go", 0, "unseed")
        # The refused mail above gave its place back: the counter of the whole
        # day (g:) stays, at zero. It names no account and no address.
        counters = db.psql("select left(counter_key, 2) || count from public.motion_consent_mail_counters;")
        expect("only the day's own counter stays", counters.split() == ["g:0"], counters)
        expect("no row of them is left", db.rows_left() == {**rows, "motion_consent_mail_counters": 1},
               f"{db.rows_left()}, before the accounts {rows}")
        expect("an account with only one of the two marks stays",
               db.psql("select email from auth.users;").strip() == outsider)
        db.psql("delete from auth.users;")

        db.psql("insert into auth.users (id, email) values (gen_random_uuid(), 'someone@example.org');")
        for made, name in (("table public.other_thing (n int)", "table public.other_thing"),
                           ("function public.other_thing() returns int language sql as 'select 1'",
                            "function public.other_thing()")):
            db.psql(f"create {made};")
            command(f"a foreign {name.split()[0]} stops the emptying", 2, "empty", "--yes", "--other-accounts", "1",
                    says="not from this kit")
            db.psql(f"drop {name};")
        command("an account that is not ours stops the emptying", 2, "empty", "--yes",
                says="1 accounts are not made up")
        command("emptying", 0, "empty", "--yes", "--other-accounts", "1")
        after = db.inventory()
        expect("tables, functions and rights are as before the installation", before == after,
               "\n".join(sorted(before ^ after))[:3000])
        command("installing again", 0, "install", "--list", listing)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out-dir", required=True, type=Path)
    out_dir = parser.parse_args().out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=False)
    try:
        LOCK.mkdir()
    except FileExistsError:
        print(f"REFUSED: another run holds {LOCK}", file=sys.stderr)
        return 2
    (LOCK / "pid").write_text(str(os.getpid()))
    code, started = 1, False
    try:
        running = subprocess.run(["supabase", "status"], cwd=source.ROOT, capture_output=True,
                                 env={**CLEAN, "DOCKER_HOST": DOCKER})
        if running.returncode == 0:
            print("REFUSED: a local stack is already running", file=sys.stderr)
            return 2
        started = True
        run(out_dir)
        print("OK: the whole run passed")
        code = 0
    except (Red, DatabaseError, subprocess.SubprocessError, OSError) as error:
        print(f"RED: {error}", file=sys.stderr)
    finally:
        if started:
            try:
                suite("down")
            except Red:
                code = 1
        (LOCK / "pid").unlink(missing_ok=True)
        LOCK.rmdir()
    return code


if __name__ == "__main__":
    sys.exit(main())
