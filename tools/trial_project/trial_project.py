#!/usr/bin/env python3
"""Installs the Motion server into the empty trial project, and empties it again.

  trial_project.py plan                    what would go in (no network)
  trial_project.py check                   target and present state (reads only)
  trial_project.py list --out FILE         writes the list of tables, functions and
                                           rights of a LOCAL database
  trial_project.py install --list FILE     migrations and functions, every switch
                                           off; then the read-back
  trial_project.py readback --list FILE    compares the project with the list
  trial_project.py seed ROW... [--load-people N]    made-up accounts
  trial_project.py unseed                  removes the made-up accounts
  trial_project.py cases [CASE]            the cases of package C, or one as steps
                                           (no network)
  trial_project.py look CASE|all STAGE     compares the made-up accounts of a case
                                           with cases.v1.json (reads only)
  trial_project.py setting NAME VALUE      a switch or a plain setting; "off" removes
                                           it; "-" reads the value from the input
  trial_project.py empty [--yes] [--other-accounts N]    the way back; without --yes
                                           it only says what would go

Needs MOTION_TRIAL_REF, MOTION_TRIAL_EXPECTED_REF and MOTION_TRIAL_FORBIDDEN_REF.
The token comes from the keychain. Before every write the target is proven again
(target.py). Exit code: 0 done, 1 a step failed or the read-back differs,
2 refused before any write. Guide: docs/93-DENEME-PROJESI-KURULUMU.md.
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cases  # noqa: E402
import people  # noqa: E402
import source  # noqa: E402
from target import PROVIDER, Api, Failure, Refusal  # noqa: E402

INVENTORY = source.ROOT / "tools/migration_order/schema_inventory.sql"
HEADER = "# made from migrations "
# An empty schema that says: this project was filled by the kit. The live
# project has tables of the same names, but never this.
MARK = "trial_project_kit"
OWN_FUNCTION = re.compile(r"motion-[a-z0-9-]+")

STATE = f"""select
  (to_regnamespace('{MARK}') is not null) as is_ours,
  (to_regclass('supabase_migrations.schema_migrations') is not null) as has_history,
  (select count(*) from pg_class c where c.relnamespace = 'public'::regnamespace
     and c.relkind in ('r','p','v','m','S','f') and {{own_class}}) as relations,
  (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace
     and {{own_proc}}) as functions,
  (select count(*) from pg_class c where c.relnamespace = 'public'::regnamespace
     and c.relkind in ('r','p','v','m','S','f') and {{own_class}}
     and c.relname not like 'motion\\_%')
  + (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace
     and {{own_proc}} and p.proname not like 'motion\\_%') as foreign_objects,
  (select count(*) from auth.users u where {people.MADE_UP}) as made_up_accounts,
  (select count(*) from auth.users u where not coalesce({people.MADE_UP}, false)) as other_accounts,
  (select count(*) from pg_extension where extname = 'pg_cron') as has_cron"""


def _own(catalog: str, alias: str) -> str:
    return (f"not exists (select 1 from pg_depend d where d.classid = '{catalog}'::regclass "
            f"and d.objid = {alias}.oid and d.deptype = 'e')")


STATE = STATE.format(own_class=_own("pg_class", "c"), own_proc=_own("pg_proc", "p"))

# The default rights of new objects, brought to exactly what the local stack has
# with auto_expose_new_tables = false, whatever the hosted project starts with:
# first all of them, then without these. The migrations are written for that.
_ROLES = "anon, authenticated, service_role"
_NARROW = {"tables": "select, insert, update, delete", "sequences": "usage, select",
           "functions": "execute"}
QUIET_DEFAULTS = "".join(
    f"alter default privileges in schema public grant all on {what} to {_ROLES};\n"
    f"alter default privileges in schema public revoke {rights} on {what} from {_ROLES};\n"
    for what, rights in _NARROW.items())

HISTORY = """
create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations
  (version text not null primary key, statements text[], name text);
"""

DROP_OBJECTS = f"""
do $kit$
declare r record;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    for r in execute 'select jobid from cron.job where jobname like ''motion-%''' loop
      execute format('select cron.unschedule(%s::bigint)', r.jobid);
    end loop;
  end if;
  for r in select c.relname, c.relkind from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m')
        and c.relname like 'motion\\_%' and {_own("pg_class", "c")} loop
    execute format('drop %s if exists public.%I cascade', case r.relkind when 'v' then 'view'
      when 'm' then 'materialized view' else 'table' end, r.relname);
  end loop;
  for r in select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace
      and c.relkind = 'S' and c.relname like 'motion\\_%' loop
    execute format('drop sequence if exists public.%I cascade', r.relname);
  end loop;
  for r in select p.oid::regprocedure as sig from pg_proc p
      where p.pronamespace = 'public'::regnamespace and p.proname like 'motion\\_%'
        and {_own("pg_proc", "p")} loop
    execute format('drop routine if exists %s cascade', r.sig);
  end loop;
end $kit$;
delete from auth.audit_log_entries;
delete from supabase_migrations.schema_migrations;
drop schema if exists {MARK};
"""


def drop_accounts(others: int) -> str:
    """All accounts; undone if another number of foreign ones goes than was named."""
    return f"""
do $kit$
declare n bigint;
begin
  with gone as (delete from auth.users u returning not coalesce({people.MADE_UP}, false) as other)
  select count(*) filter (where other) into n from gone;
  if n <> {int(others)} then raise exception 'the number of accounts changed meanwhile'; end if;
end $kit$;
"""


def say(text: str) -> None:
    print(text, flush=True)


def quoted(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


# ----------------------------------------------------------------- reading
def state(api: Api) -> dict[str, Any]:
    return api.rows(STATE)[0]


def filled_by_the_kit(api: Api) -> dict[str, Any]:
    """Before anything but `install` changes something."""
    api.prove_target()
    now = state(api)
    if not now["is_ours"]:
        raise Refusal("the project was not filled by this kit")
    return now


def applied(api: Api, now: dict[str, Any]) -> list[tuple[str, str, str]]:
    if not now["has_history"]:
        return []
    return [(r["version"], r["name"], r["md5"]) for r in api.rows(
        "select version, coalesce(name, '') as name, "
        "md5(array_to_string(statements, '')) as md5 "
        "from supabase_migrations.schema_migrations order by version")]


def schema_lines(api: Api) -> list[str]:
    """Tables, columns, functions, rights and triggers of the public schema."""
    lines = [row["l"] for row in api.rows(INVENTORY.read_text(encoding="utf-8").rstrip().rstrip(";"))]
    kept = []
    for line in lines:
        kind, name, _ = line.split("|", 2)
        name = name.removeprefix("relation ").removeprefix("function ").removeprefix("column ")
        # The schema itself, extensions and the provider's own default rights
        # may differ between a hosted project and this Mac.
        if kind not in ("schema", "extension", "defacl") and (
                name.startswith("public.") or (kind == "trigger" and ".motion_" in name)):
            kept.append(line)
    return kept


def read_list(path: str, files: list[source.Migration]) -> list[str]:
    try:
        lines = Path(path).read_text(encoding="utf-8").splitlines()
    except OSError:
        raise Refusal("the list could not be read") from None
    if not lines or not lines[0].startswith(HEADER):
        raise Refusal("this file is not a list of the kit")
    if lines[0] != HEADER + source.fingerprint(files):
        raise Refusal("the list was made from other migrations; make it again on the local database")
    if len(lines) < 2:
        raise Refusal("the list is empty")
    return lines[1:]


def sign_in_open(api: Api) -> list[str]:
    """Sign-in settings that differ from supabase/config.toml. Only read: writing
    them needs a permission that can also pause and delete the project, so a
    person enters them in the provider's panel."""
    now = api.read("/config/auth")

    def differs(name: str, value: Any) -> bool:
        if name not in now:
            return True
        if isinstance(value, bool):  # the provider may send null for a switch that is off
            return (now[name] or False) is not value
        if isinstance(value, str):  # a list of addresses has no order
            return sorted((now[name] or "").replace(",", " ").split()) != sorted(value.split(","))
        return now[name] != value
    return [name for name, value in source.sign_in_settings().items() if differs(name, value)]


def difference(title: str, want: set, have: set) -> list[str]:
    return ([f"{title}: missing: {x}" for x in sorted(want - have)]
            + [f"{title}: not expected: {x}" for x in sorted(have - want)])


# ------------------------------------------------------------------- steps
def plan() -> None:
    files, functions = source.migrations(), source.functions()
    say(f"migrations: {len(files)}")
    for m in files:
        say(f"  {m.version} {m.name}")
    say(f"functions: {len(functions)}")
    for f in functions:
        say(f"  {f.slug} ({len(f.files)} files, session checked at the gateway: "
            f"{'yes' if f.verify_jwt else 'no'})")
    say("settings (all switches stay off = not set):")
    for name, about in source.settings().items():
        say(f"  {name}: {about['kind']}")
    for name in source.unlisted_settings(functions):
        say(f"  {name}: NOT LISTED in settings.v1.json, stays unset")


def check(api: Api) -> None:
    api.prove_target()
    now = state(api)
    say("OK: the token reaches the expected project and no other")
    say(f"migrations applied: {len(applied(api, now))}, public tables: {now['relations']}, "
        f"public functions: {now['functions']}, made-up accounts: {now['made_up_accounts']}, "
        f"other accounts: {now['other_accounts']}, deployed functions: {len(api.read('/functions'))}")
    for name in sign_in_open(api):
        say(f"open, a person enters it in the panel: {name} = {source.sign_in_settings()[name]}")


def make_list(api: Api, out: str) -> None:
    if api._base == PROVIDER:
        raise Refusal("a list is made on the local database only")
    lines = schema_lines(api)
    if not lines:
        raise Failure("the local database has no Motion schema")
    text = "\n".join([HEADER + source.fingerprint(source.migrations()), *lines]) + "\n"
    Path(out).write_text(text, encoding="utf-8")
    say(f"OK: {len(lines)} lines written")


def install(api: Api, list_path: str) -> int:
    files, functions = source.migrations(), source.functions()
    read_list(list_path, files)
    api.prove_target()
    now = state(api)
    done = applied(api, now)
    want = [(m.version, m.name, m.md5) for m in files]
    if now["foreign_objects"]:
        raise Refusal("the project holds tables or functions that are not from this kit")
    if done and not now["is_ours"]:
        raise Refusal("the project was not filled by this kit")
    if not done and (now["relations"] or now["functions"] or now["other_accounts"]):
        raise Refusal("the project is not empty and has no history of this kit")
    if done != want[:len(done)]:
        raise Refusal("the installed migrations are not the first ones of this tree; "
                      "empty the project and install again")
    unknown = [f["slug"] for f in api.read("/functions")
               if f["slug"] not in {g.slug for g in functions}]
    if unknown:
        raise Refusal(f"functions that are not in this tree are deployed: {len(unknown)}")

    api.execute(f"{QUIET_DEFAULTS}{HISTORY}create schema if not exists {MARK};")
    for m in files[len(done):]:
        api.execute(f"{m.sql}\n;\ninsert into supabase_migrations.schema_migrations "
                    f"(version, name, statements) values "
                    f"({quoted(m.version)}, {quoted(m.name)}, array[{quoted(m.sql)}]);")
        say(f"applied {m.version} {m.name}")
    for f in functions:
        api.deploy(f.slug, f.metadata, f.files)
        say(f"deployed {f.slug}")
    return readback(api, list_path)


def readback(api: Api, list_path: str) -> int:
    files, functions = source.migrations(), source.functions()
    expected = read_list(list_path, files)
    api.prove_target()
    found = difference("migration", {(m.version, m.name, m.md5) for m in files},
                       set(applied(api, state(api))))
    have = schema_lines(api)
    found += difference("schema", set(expected), set(have))
    deployed = api.read("/functions")
    found += difference("function", {(f.slug, f.verify_jwt, "ACTIVE") for f in functions},
                        {(f["slug"], f.get("verify_jwt"), f["status"]) for f in deployed})
    known = source.settings()
    # Names only. The provider also sends a value field; it is not looked at.
    names = {s["name"] for s in api.read("/secrets") if s["name"].startswith("MOTION_")}
    for name in sorted(names):
        kind = known.get(name, {}).get("kind")
        if kind == "switch":
            found.append(f"switch: is on: {name}")
        elif kind is None:
            found.append(f"setting: not listed in settings.v1.json: {name}")
    if names & {"MOTION_SMTP_HOST", "MOTION_AMAZON_SMTP_HOST"} and "MOTION_CONSENT_PAGE_URL" not in names:
        found.append("setting: mail is on without MOTION_CONSENT_PAGE_URL, so it would name the public page")
    if state(api)["has_cron"]:
        jobs = api.rows("select jobname from cron.job where active order by jobname")
        found += [f"schedule: is running: {j['jobname']}" for j in jobs]
    found += [f"sign-in setting differs: {name} (a person enters it in the panel)"
              for name in sign_in_open(api)]
    for line in found:
        say(f"DIFFERENT  {line}")
    say(f"compared: {len(files)} migrations, {len(expected)} schema lines, "
        f"{len(functions)} functions, {sum(k['kind'] == 'switch' for k in known.values())} switches")
    plain = sorted(n for n in names if known.get(n, {}).get("kind") == "plain")
    say(f"plain settings set (names): {', '.join(plain) or 'none'}")
    entered = sorted(n for n in names if known.get(n, {}).get("kind") == "secret")
    say(f"secrets entered (names): {', '.join(entered) or 'none'}")
    say("RED: the project differs from the list" if found else "OK: the project equals the list")
    return 1 if found else 0


def seed(api: Api, rows: list[str], load_people: int, password: str) -> None:
    sql = people.seed(rows, password, load_people)
    filled_by_the_kit(api)
    try:
        api.execute(sql)
    except Failure as error:
        # The database may quote the statement, and the password stands in it.
        status = re.search(r"status \d+", str(error))
        raise Failure(f"the accounts were not made ({status[0] if status else 'no answer'}); "
                      "the message is not shown, it can hold the password") from None
    say(f"OK: made-up accounts now: {state(api)['made_up_accounts']}")


def unseed(api: Api) -> None:
    before = filled_by_the_kit(api)
    api.execute(people.REMOVE)
    after = state(api)
    if after["made_up_accounts"] or after["other_accounts"] != before["other_accounts"]:
        raise Failure("the accounts are not as expected after the removal")
    say(f"OK: removed {before['made_up_accounts']}, other accounts untouched: {after['other_accounts']}")


def look(api: Api, case_id: str, name: str) -> int:
    """Reads only. `all` takes every case that has this stage."""
    if case_id == "all":
        chosen = [c for c in cases.load()["cases"] if name in c["stages"]]
        if not chosen:
            raise Refusal("no case has this stage")
    else:
        chosen = [cases.find(case_id)]
    want = {case["id"]: cases.stage(case, name) for case in chosen}
    filled_by_the_kit(api)
    rows = api.rows(cases.question(sorted({who for facts in want.values() for who in facts})))
    red = 0
    for one, facts in want.items():
        found = cases.compare(facts, [row for row in rows if row["who"] in facts])
        red += bool(found)
        say(f"{'DIFFERENT' if found else 'OK'}  {one} {name}")
        for line in found:
            say(f"    {line}")
    say(f"as expected: {len(want) - red} of {len(want)}")
    return 1 if red else 0


def setting(api: Api, name: str, value: str) -> None:
    about = source.settings().get(name)
    if about is None:
        raise Refusal("this setting is not listed in settings.v1.json")
    if about["kind"] == "secret":
        raise Refusal("a secret is entered by a person in the provider's panel, never here")
    filled_by_the_kit(api)
    if value == "off":
        api.write("DELETE", "/secrets", [name])
        say(f"OK: {name} is not set")
        return
    if value == "-":
        value = sys.stdin.read().strip()
    if about["kind"] == "switch" and value not in about["on"]:
        raise Refusal(f"{name} takes off, {', '.join(about['on'])}")
    if not value:
        raise Refusal("the value is empty")
    if about.get("names_project"):
        value = f"{value}:{api.ref}"
    api.write("POST", "/secrets", [{"name": name, "value": value}])
    say(f"OK: {name} is set")


def empty(api: Api, yes: bool, other_accounts: int) -> None:
    now = filled_by_the_kit(api)
    deployed = [f["slug"] for f in api.read("/functions")]
    names = [s["name"] for s in api.read("/secrets") if s["name"].startswith("MOTION_")]
    # Three signs that this is not the project the kit filled.
    if now["foreign_objects"]:
        raise Refusal("the project holds tables or functions that are not from this kit")
    if any(not OWN_FUNCTION.fullmatch(slug) for slug in deployed):
        raise Refusal("the project holds a deployed function that is not from this kit")
    if now["other_accounts"] != other_accounts:
        raise Refusal(f"{now['other_accounts']} accounts are not made up by this kit; look at them, "
                      f"then name that number with --other-accounts")
    say(f"goes: {now['relations']} tables and sequences, {now['functions']} database functions, "
        f"{now['made_up_accounts'] + now['other_accounts']} accounts, {len(deployed)} functions, "
        f"{len(names)} settings (entered secrets too), the project's sign-in log")
    if not yes:
        say("nothing was changed; add --yes")
        return
    for slug in deployed:
        api.write("DELETE", f"/functions/{slug}", None)
    if names:
        api.write("DELETE", "/secrets", names)
    api.execute(HISTORY + DROP_OBJECTS + drop_accounts(other_accounts))
    now = state(api)
    left = [now[k] for k in ("relations", "functions", "made_up_accounts", "other_accounts")]
    left += [len(applied(api, now)), len(api.read("/functions")),
             sum(s["name"].startswith("MOTION_") for s in api.read("/secrets"))]
    if any(left):
        raise Failure(f"something is left: {left}")
    say("OK: the project is empty; it can be installed again. The sign-in settings stay")


class Arguments(argparse.ArgumentParser):
    def error(self, message: str) -> Any:
        """Without the arguments: one of them could be a secret typed by mistake."""
        self.exit(2, "REFUSED: wrong arguments; see --help\n")


def main(argv: list[str] | None = None) -> int:
    os.environ.pop("SSLKEYLOGFILE", None)  # would write the keys of the connection to a file
    parser = Arguments(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("plan")
    commands.add_parser("check")
    commands.add_parser("list").add_argument("--out", required=True)
    for name in ("install", "readback"):
        commands.add_parser(name).add_argument("--list", required=True)
    one = commands.add_parser("seed")
    one.add_argument("rows", nargs="+")
    one.add_argument("--load-people", type=int, default=1000)
    commands.add_parser("unseed")
    commands.add_parser("cases").add_argument("case", nargs="?")
    one = commands.add_parser("look")
    one.add_argument("case")
    one.add_argument("stage")
    one = commands.add_parser("setting")
    one.add_argument("name")
    one.add_argument("value")
    one = commands.add_parser("empty")
    one.add_argument("--yes", action="store_true")
    one.add_argument("--other-accounts", type=int, default=0)
    args = parser.parse_args(argv)
    try:
        if args.command == "plan":
            plan()
            return 0
        if args.command == "cases":
            say(cases.text(args.case))
            return 0
        api = Api.from_environment(os.environ)
        if args.command == "check":
            check(api)
        elif args.command == "list":
            make_list(api, args.out)
        elif args.command == "install":
            return install(api, args.list)
        elif args.command == "readback":
            return readback(api, args.list)
        elif args.command == "seed":
            seed(api, args.rows, args.load_people, os.environ.get(people.PASSWORD_ENV, ""))
        elif args.command == "look":
            return look(api, args.case, args.stage)
        elif args.command == "unseed":
            unseed(api)
        elif args.command == "setting":
            setting(api, args.name, args.value)
        elif args.command == "empty":
            empty(api, args.yes, args.other_accounts)
        return 0
    except Refusal as error:
        print(f"REFUSED: {error}", file=sys.stderr)
        return 2
    except Failure as error:
        print(f"FAILED: {error}", file=sys.stderr)
        return 1
    except (LookupError, TypeError, AttributeError, ValueError) as error:
        print(f"FAILED: an answer has not the expected shape ({type(error).__name__})", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
