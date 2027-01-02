#!/usr/bin/env python3
"""O2-054 on the real local stack: what one transaction cannot show.

Real Auth accounts, two sessions at the same moment, real pg_cron, the upgrade
from the 11-migration state with a job that calls the old name, and the
operator tool from the count to the replay after a restore. Everything is
synthetic. It RESETS the local database, twice, and accepts no other one.

    tools/local_supabase/run_local_suite.sh up
    python3 supabase/tests/unconsented_accounts_local.py
    tools/local_supabase/run_local_suite.sh down

Not part of CI (like consent_device_caps_local.sh). Exit code 0 = all passed.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TOOL = ROOT / "tools" / "account_cleanup" / "account_cleanup.py"
API = "http://127.0.0.1:55321"
DB = re.compile(r"postgresql://postgres:[^@/]+@127\.0\.0\.1:55322/postgres")
OLD_STATE = "20261029120000"
JOBS = ("motion-unconsented-count", "motion-consent-housekeeping")
DELETING = ("motion_cleanup_approve(integer, text, jsonb)",
            "motion_cleanup_begin(bigint, text[], text[], text[], timestamptz, timestamptz)",
            "motion_cleanup_delete_one(bigint, text[], text)")
failed = 0


def check(name: str, good: bool, detail: object = "") -> None:
    global failed
    failed += not good
    print(("PASS  " if good else "FAIL  ") + name + (f"  ({detail})" if detail != "" else ""),
          flush=True)


def cli(*args: str) -> str:
    env = {k: v for k, v in os.environ.items() if not re.match(r"PG|SUPABASE_", k)}
    done = subprocess.run(["supabase", *args], cwd=ROOT, capture_output=True, text=True, env=env)
    if done.returncode != 0:
        sys.exit(f"supabase {args[0]} {args[1]} failed: {done.stderr[-400:]}")
    return done.stdout


def sql(statement: str, ok: bool = True) -> str:
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    done = subprocess.run(["psql", url, "-XAtq", "-v", "ON_ERROR_STOP=1"], input=statement,
                          capture_output=True, text=True, env=env)
    if ok and done.returncode != 0:
        sys.exit(f"SQL failed: {done.stderr[-600:]}\n{statement[:300]}")
    return done.stdout.strip() if done.returncode == 0 else "ERROR " + done.stderr.strip()


def sign_up(name: str, months: int) -> str:
    """A real sign-up; the trigger stores the declared age. Returns the id."""
    today = datetime.now(timezone.utc)
    index = today.year * 12 + today.month - 1 - months
    body = {"email": f"{name}@motion.test", "password": "a" * 32, "data": {"motion_age": {
        "birth_year_month": f"{index // 12}-{index % 12 + 1:02d}", "country": "DE",
        "policy_version": "v1"}}}
    request = urllib.request.Request(API + "/auth/v1/signup", json.dumps(body).encode(), {
        "Content-Type": "application/json", "apikey": anon})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=30) as answer:
        json.loads(answer.read())
    return sql(f"select id from auth.users where email = '{name}@motion.test'")


def candidate(name: str) -> str:
    """14.5 years old, everything 60 days ago, one app, a notice of 20 days."""
    u = sign_up(name, 174)
    sql(f"""delete from auth.sessions where user_id = '{u}';
      update auth.users set created_at = now() - interval '60 days',
        last_sign_in_at = now() - interval '60 days',
        email_confirmed_at = now() - interval '60 days' where id = '{u}';
      update public.motion_age_declarations set declared_at = now() - interval '60 days'
        where user_id = '{u}';
      insert into public.motion_account_app_days
        values ('{u}', 'ostinato', (now() at time zone 'utc')::date - 59);
      insert into public.motion_cleanup_notices values ('{u}', now() - interval '20 days', true);""")
    return u


def rules_on() -> None:
    sql("""insert into public.motion_cleanup_marks (name, since)
      select n, now() - interval '100 days' from unnest(array['rule_start', 'mail_attempts',
        'reports_ostinato', 'reports_gravita', 'reports_choreia', 'reports_jablab',
        'reports_lissom']) n on conflict (name) do update set since = excluded.since""")


def grants(on: bool) -> None:
    for f in DELETING:
        sql(f"{'grant' if on else 'revoke'} execute on function public.{f}"
            f" {'to' if on else 'from'} postgres")


def classes(u: str) -> str:
    return sql(f"select class || ready from public.motion_unconsented_classes('{u}')")


def alive(u: str) -> bool:
    return sql(f"select count(*) from auth.users where id = '{u}'") == "1"


def digest(u: str) -> str:
    return sql(f"select public.motion_account_digest('{u}')")


def open_run(u: str) -> str:
    """A running run for one account, written directly: here only the last step counts.
    Last month's count is written new each time, so nothing else stops the deletion."""
    sql("delete from public.motion_unconsented_counts; select public.motion_unconsented_count_store();"
        " update public.motion_unconsented_counts set taken_at = now() - interval '20 days'")
    return sql("insert into public.motion_cleanup_runs (n, fingerprint, state, started_at) values"
               f" (1, public.motion_digest_list_hash(array['{digest(u)}']), 'running', now())"
               " returning id")


def together(first: str, second: str) -> tuple[str, str]:
    """`first` keeps its transaction open; `second` begins inside it."""
    got: dict[int, str] = {}

    def work(i: int, statement: str) -> None:
        got[i] = sql(statement, ok=False)
    one = threading.Thread(target=work, args=(1, first))
    two = threading.Thread(target=work, args=(2, second))
    one.start()
    time.sleep(0.8)
    two.start()
    one.join()
    two.join()
    return got[1], got[2]


def same_moment() -> None:
    print("== two sessions at the same moment")
    changes = {
        "a purchase": "insert into public.motion_entitlements values ('$U', 'ostinato', 'apple',"
                      " 'p', '$U', 'active', now() + interval '9 days', now())",
        "a trial": "insert into public.motion_trial_ledger (user_id, store, app_id,"
                   " original_transaction_id) values ('$U', 'apple', 'lissom', '$U')",
        "a legal hold": "insert into public.motion_account_holds values ('$U', 'legal')",
        "a parent is asked": "select public.motion_consent_request_claim('$U', repeat('a', 64),"
                             " encode(sha256('$U'), 'hex'), encode(sha256('m$U'), 'hex'), 'en',"
                             " now() + interval '7 days')",
        "a corrected age": "update public.motion_age_declarations set birth_year_month ="
                           " '1990-01' where user_id = '$U'",
        "use in the same app": "select public.motion_note_app_day('$U', 'ostinato')",
        "use in another app": "select public.motion_note_app_day('$U', 'choreia')",
        "a session": "insert into auth.sessions (id, user_id, created_at, updated_at) values"
                     " (gen_random_uuid(), '$U', now(), now())",
        "a sign-in": "update auth.users set last_sign_in_at = now() where id = '$U'",
        "a purchase check": "select public.motion_edge_rate_slot('$U', 'verify-purchase', 5, 60)",
        "the notice is taken back": "update public.motion_cleanup_notices set delivered = false"
                                    " where user_id = '$U'",
    }
    for i, (name, change) in enumerate(changes.items()):
        u = candidate(f"race{i}")
        start = classes(u)
        run, d = open_run(u), digest(u)
        change = change.replace("$U", u)
        delete = f"select public.motion_cleanup_delete_one({run}, array['{d}'], '{d}')"
        a, b = together(f"begin; {change}; select pg_sleep(2); commit;", delete)
        check(f"{name}, committed while the deletion waits: kept",
              start == "18true" and "ERROR" not in a and b == "kept" and alive(u),
              f"{start} {a[-60:]!r} {b[-60:]!r}" if b != "kept" or "ERROR" in a else "")
        sql(f"delete from auth.users where id = '{u}'")

        u = candidate(f"back{i}")
        run, d = open_run(u), digest(u)
        change = changes[name].replace("$U", u)
        delete = f"select public.motion_cleanup_delete_one({run}, array['{d}'], '{d}')"
        a, b = together(f"begin; {delete}; select pg_sleep(2); commit;", change)
        left = sql(f"select count(*) from public.motion_deleted_account_receipts"
                   f" where user_id_digest = '{d}'")
        check(f"{name}, after the deletion took the account: no half account",
              a.startswith("deleted") and not alive(u) and left == "1",
              "" if a.startswith("deleted") else a[-80:])
    # an approval by the parent: the account is class 17 before and 03 after
    u = candidate("approve")
    sql(f"select public.motion_consent_request_claim('{u}', repeat('a', 64), repeat('b', 64),"
        " repeat('c', 64), 'en', now() + interval '7 days')")
    run, d = open_run(u), digest(u)
    a, b = together("begin; update public.motion_parental_consents set status = 'approved',"
                    f" token_digest = null, decided_at = now() where user_id = '{u}';"
                    " select pg_sleep(2); commit;",
                    f"select public.motion_cleanup_delete_one({run}, array['{d}'], '{d}')")
    check("the parent approves while the deletion waits: kept", b == "kept" and alive(u), b[-60:])
    # A company's directory points to the account. Where the auth service has no
    # such table yet, one of ours takes its place.
    installed = sql("select pg_get_functiondef('public.motion_cleanup_stops()'::regprocedure)")
    check("the clean-up looks at the directory", "auth.scim_users" in installed)
    real = sql("select to_regclass('auth.scim_users') is not null") == "t"
    u = candidate("directory")
    if real:
        link = ("insert into auth.sso_providers (id) values (gen_random_uuid()); insert into auth.scim_users"
                " (id, sso_provider_id, resource, user_id) select gen_random_uuid(), id,"
                f" '{{\"userName\": \"invented\"}}', '{u}' from auth.sso_providers")
    else:
        sql("create table public.motion_test_directory"
            " (user_id uuid references auth.users (id) on delete set null);"
            + installed.replace("auth.scim_users", "public.motion_test_directory"))
        link = f"insert into public.motion_test_directory values ('{u}')"
    run, d = open_run(u), digest(u)
    a, b = together(f"begin; {link}; select pg_sleep(2); commit;",
                    f"select public.motion_cleanup_delete_one({run}, array['{d}'], '{d}')")
    check("a directory user is linked while the deletion waits: refused, the account stays",
          "ERROR" not in a and "motion_cleanup_stop: directory_user_stays_behind" in b and alive(u),
          ("auth.scim_users" if real else "stand-in") + " " + a[-60:])
    sql("delete from auth.scim_users; delete from auth.sso_providers" if real
        else installed + "; drop table public.motion_test_directory")
    # under a stricter level the second look would be blind: refused
    u = candidate("level")
    run, d = open_run(u), digest(u)
    b = sql("begin isolation level repeatable read;"
            f" select public.motion_cleanup_delete_one({run}, array['{d}'], '{d}'); commit",
            ok=False)
    c = sql("begin isolation level serializable; select public.motion_cleanup_begin(1, '{}',"
            " '{}', '{}', now(), now()); commit", ok=False)
    check("another isolation level is refused",
          "motion_cleanup_isolation" in b and "motion_cleanup_isolation" in c and alive(u))
    # a sign-up at the same moment does not disturb a deletion
    u = candidate("quiet")
    run, d = open_run(u), digest(u)
    threading.Thread(target=sign_up, args=("newcomer", 300)).start()
    b = sql(f"select public.motion_cleanup_delete_one({run}, array['{d}'], '{d}')", ok=False)
    check("a sign-up at the same moment does not stop a deletion", b == "deleted", b[-60:])


def jobs() -> str:
    return sql("select string_agg(jobname || ' ' || active, ', ' order by jobname) from cron.job")


def wait_for_runs(command: str, times: int) -> str:
    """Lets the real pg_cron run a command, then takes the job away again."""
    job = sql(f"select cron.schedule('o2054-proof', '1 second', $c${command}$c$)")
    for _ in range(60):
        time.sleep(1)
        if int(sql(f"select count(*) from cron.job_run_details where jobid = {job}"
                   " and status in ('succeeded', 'failed')")) >= times:
            break
    result = sql("select string_agg(distinct status || ':' || return_message, ',') from"
                 f" cron.job_run_details where jobid = {job} and status in ('succeeded', 'failed')")
    sql(f"select cron.unschedule({job})")
    return result


def upgrade() -> None:
    print("== upgrade from an older state with a job that calls the old name")
    cli("db", "reset", "--local", "--no-seed", "--version", OLD_STATE)
    sql("create extension if not exists pg_cron")
    old_command = "select public.motion_purge_unconsented_accounts()"
    sql(f"select cron.schedule('o2054-old-job', '0 5 * * *', $c${old_command}$c$)")
    users = [sign_up(f"old{i}", 174) for i in range(3)]
    sql("update public.motion_age_declarations set declared_at = now() - interval '60 days'")
    # The danger is real: in this state the same command deletes them.
    check("control: the old function does delete here",
          sql(f"begin; {old_command}; rollback;") == "3")
    print("   every schedule off, the old job removed")
    sql("select cron.alter_job(jobid, active := false) from cron.job")
    check("no job is switched on", sql("select count(*) from cron.job where active") == "0")
    sql("select cron.unschedule('o2054-old-job')")
    sql("insert into public.motion_parental_consents (user_id, status, parent_email_digest,"
        " token_digest, requested_at, expires_at) values"
        f" ('{users[0]}', 'pending', 'x', repeat('a', 64), now(), now() + interval '7 days')")
    print("   step 3: all missing migrations in one go")
    cli("migration", "up", "--local")
    n = sql("select count(*) from supabase_migrations.schema_migrations")
    files = len(list((ROOT / "supabase" / "migrations").glob("*.sql")))
    check("all migrations are applied", n == str(files), f"{n}/{files}")
    check("no schedule after the migrations", sql("select count(*) from cron.job") == "0")
    check("no mark after the migrations: every account is kept",
          sql("select count(*) from public.motion_cleanup_marks") == "0")
    check("parents asked before are on record",
          sql("select string_agg(user_id::text, ',') from public.motion_parent_mail_attempts")
          == users[0])
    print("   step 4: read back")
    text = sql("select prosrc from pg_proc where proname = 'motion_purge_unconsented_accounts'")
    check("the old name holds no deletion", "auth.users" not in text)
    allowed = sql("select count(*) from pg_proc p, pg_roles r where p.proname in"
                  " ('motion_cleanup_approve', 'motion_cleanup_begin', 'motion_cleanup_delete_one')"
                  " and not r.rolsuper and has_function_privilege(r.oid, p.oid, 'execute')")
    check("no role may run the deletion", allowed == "0", allowed)
    for role in ("service_role", "postgres"):
        answer = sql(f"set role {role}; select public.motion_cleanup_delete_one(1, '{{}}', 'x')",
                     ok=False)
        check(f"{role} is refused", "permission denied" in answer)
    # Somebody registers the old job again, switched on, and the clock passes.
    result = wait_for_runs(old_command, 2)
    check("real pg_cron runs the old command: nobody is deleted",
          result == "succeeded:1 row" and all(alive(u) for u in users), result)
    print("   step 5: the two schedules")
    for _ in range(2):
        a = sql("select public.motion_schedule_unconsented_count()")
        b = sql("select public.motion_schedule_consent_housekeeping()")
        check("registered, switched off", a == b == "registered, switched off" and
              jobs() == ", ".join(f"{j} false" for j in sorted(JOBS)), jobs())
        sql("select cron.alter_job(jobid, active := true) from cron.job")
    sql("select public.motion_schedule_unconsented_count();"
        " select public.motion_schedule_consent_housekeeping()")
    for name in JOBS:
        command = sql(f"select command from cron.job where jobname = '{name}'")
        result = wait_for_runs(command, 1)
        check(f"real pg_cron runs {name}", result == "succeeded:1 row", result)
    check("both left every account alone", all(alive(u) for u in users))
    check("the count was stored", sql("select count(*) > 0 from public.motion_unconsented_counts"
                                      " where class = 'all' and n = 3") == "t")
    check("versions", True, sql("select 'PostgreSQL ' || current_setting('server_version')"
          " || ', pg_cron ' || extversion from pg_extension where extname = 'pg_cron'"))


def whole_run() -> None:
    print("== the tool, from the count to the replay")
    cli("db", "reset", "--local", "--no-seed")
    rules_on()
    grants(True)
    same_moment()
    grants(False)
    sql("delete from auth.users; delete from public.motion_cleanup_runs;"
        " delete from public.motion_deleted_account_receipts;"
        " delete from public.motion_unconsented_counts")
    goes = [candidate(f"goes{i}") for i in range(2)]
    pays = candidate("pays")
    adult = sign_up("adult", 400)
    with tempfile.TemporaryDirectory() as tmp:
        folder, key, words = Path(tmp) / "log", Path(tmp) / "key", Path(tmp) / "words.json"
        folder.mkdir(mode=0o700)
        key.touch(mode=0o600)
        key.write_text("k" * 40)

        def tool(*args: str) -> tuple[int, str]:
            env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
            done = subprocess.run([sys.executable, "-I", str(TOOL), *args], capture_output=True,
                                  text=True, env={**env, "MOTION_CLEANUP_DB_URL": url,
                                                  "MOTION_CLEANUP_LOG_DIR": str(folder),
                                                  "MOTION_CLEANUP_KEY_FILE": str(key)})
            return done.returncode, done.stdout + done.stderr

        code, out = tool()
        check("count", code == 0 and re.search(r"^ +18 +3 ", out, re.M) is not None)
        check("the count names nobody", not re.search(r"@|[0-9a-f]{32}|[0-9a-f]{8}-", out))
        code, out = tool("idle")
        check("the count of six months", code == 0 and re.search(
            r"^ +all +4 .*^ +i01 +4 ", out, re.M | re.S) is not None, out[:90])
        code, out = tool("list")
        check("list", code == 0 and out.startswith("3 "), out.strip())
        check("a first list allows nothing", tool("plan")[0] == 2)
        # eight days pass
        for f in folder.glob("list-*.enc"):
            then = datetime.now(timezone.utc) - timedelta(days=8)
            f.rename(folder / f"list-{then:%Y%m%dT%H%M%S}Z.enc")
        sql("update public.motion_cleanup_lists set taken_at = now() - interval '8 days'")
        code, out = tool("check")
        check("no run without last month's count", code == 1 and "no_count_of_last_month" in out)
        sql("select public.motion_unconsented_count_store(); update public.motion_unconsented_counts"
            " set taken_at = now() - interval '20 days'")
        code, out = tool("check")
        check("nothing stops a run now", code == 0, "" if code == 0 else out[-300:])
        tool("list")
        code, out = tool("plan")
        found = re.search(r"^(\d+) account\(s\), fingerprint ([0-9a-f]{64})$", out.strip())
        check("plan", code == 0 and found is not None and found[1] == "3", out.strip()[:40])
        fingerprint = found[2] if found else "0" * 64
        words.write_text(json.dumps({
            "scope": "test", "numbers_per_class": "test", "memberships": "0",
            "other_apps": "none", "backup": "test", "log_receipt": "test",
            "written_at": datetime.now(timezone.utc).isoformat()}))
        ask = ("approve", "--number", "3", "--fingerprint", fingerprint, "--statement", str(words))
        code, out = tool(*ask)
        check("as installed even the approval is refused",
              code == 2 and "permission denied" in out, out.strip()[:80])
        grants(True)
        code, out = tool(*ask)
        check("approval", code == 0, out.strip()[:80])
        run = out.split()[-1]
        backup = (datetime.now(timezone.utc) - timedelta(hours=3)).isoformat()
        go = ("run", "--run", run, "--backup-at", backup)
        code, out = tool(*go)
        check("a run without the switch deletes nobody",
              code == 0 and "nothing was deleted" in out and all(map(alive, goes)))
        code, out = tool("run", "--run", run, "--delete", "--backup-at",
                         (datetime.now(timezone.utc) - timedelta(hours=31)).isoformat())
        check("an old backup stops it", code == 2 and "motion_cleanup_backup" in out)
        # Between approval and run somebody pays: the list is another one.
        sql(f"insert into public.motion_entitlements values ('{pays}', 'ostinato', 'apple', 'p',"
            " 'x', 'active', now() + interval '9 days', now())")
        code, out = tool(*go, "--delete")
        check("somebody paid after the approval: nothing is deleted",
              code == 2 and "list_changed" in out and all(map(alive, goes)), out.strip()[-90:])
        # a new count and a new approval
        tool("list")
        out = tool("plan")[1]
        fingerprint = out.split()[-1]
        run = tool("approve", "--number", "2", "--fingerprint", fingerprint,
                   "--statement", str(words))[1].split()[-1]
        code, out = tool("run", "--run", run, "--backup-at", backup, "--delete")
        check("the approved run", code == 0 and "deleted=2 kept=0 gone=0" in out, out.strip()[-90:])
        check("exactly the two are gone",
              not any(map(alive, goes)) and alive(pays) and alive(adult)
              and sql("select count(*) from auth.users") == "2")
        code, out = tool("run", "--run", run, "--backup-at", backup, "--delete")
        check("the same approval does not work twice", code == 2)
        check("the log holds both", sorted(tool("log-digests", "--living", "0")[1].split()) == sorted(
            sql("select user_id_digest from public.motion_deleted_account_receipts").split()))
        # A backup from before the run is restored: the accounts are back, the
        # receipts are not.
        sql("delete from public.motion_deleted_account_receipts;"
            f" insert into auth.users (id, email) values ('{goes[0]}', 'back@motion.test')")
        code, out = tool("log")
        check("a restored database is noticed", code == 2 and "a restored database" in out)
        code, out = tool("replay-check")
        check("the number a replay would delete", code == 0 and out.startswith("1 living"), out)
        check("another number gives no digests", tool("log-digests", "--living", "0")[0] == 2)
        digests = tool("log-digests", "--living", "1")[1].split()
        sql("select public.motion_reapply_deleted_accounts(array['" + "','".join(digests) + "'])")
        check("the replay deletes only what the log holds",
              not alive(goes[0]) and alive(pays) and alive(adult))
        code, out = tool("log")
        check("log and database agree again", code == 0, out.strip())
        # One deletion is repaired by hand: the account is back, its receipt gone.
        back = digest(goes[0])
        sql(f"insert into auth.users (id, email) values ('{goes[0]}', 'back@motion.test');"
            f" delete from public.motion_deleted_account_receipts where user_id_digest = '{back}'")
        repaired = Path(tmp) / "digest"
        repaired.write_text(back)
        check("void", tool("log")[0] == 2 and tool("void", "--digest-file", str(repaired))[0] == 0
              and tool("log")[0] == 0)
        check("a repaired account is not replayed",
              back not in tool("log-digests", "--living", "0")[1])
        grants(False)
        check("no role may run the deletion any more", "permission denied" in tool(*ask)[1])


status = cli("status", "-o", "env")
values = dict(re.findall(r'^([A-Z_]+)="(.*)"$', status, re.M))
url, anon = values.get("DB_URL", ""), values.get("ANON_KEY", "")
if not DB.fullmatch(url) or not anon:
    sys.exit("REJECT: only the running local stack on 127.0.0.1:55322 is accepted")
upgrade()
whole_run()
print("ALL PASS" if not failed else f"{failed} FAILED")
sys.exit(1 if failed else 0)
