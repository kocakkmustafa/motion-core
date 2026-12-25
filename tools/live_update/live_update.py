#!/usr/bin/env python3
"""Brings a running project up to this tree: missing migrations, then functions by name.

Without --go every command only reads. With --go it shows what it will do and
waits for the word on the keyboard. It sets no setting, opens no switch, deletes
nothing, and changes no account. The way back for a function is the same command
with --root on an older checkout; a migration has no way back.

  live_update.py check
  live_update.py page FILE.sql           one SELECT from a file, printed as rows
  live_update.py migrations [--go]
  live_update.py functions NAME... [--root CHECKOUT] [--go]

MOTION_LIVE_REF names the project, MOTION_LIVE_OTHER_REF the one that must not be
touched (the trial project on the day itself, the live one in a rehearsal). The
token is read from the Mac's keychain and must reach the named project only.
See docs/96.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Mapping

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "trial_project"))
import source  # noqa: E402
import target  # noqa: E402
from target import Api, Failure, Refusal  # noqa: E402

REF_ENV, OTHER_ENV, API_ENV = "MOTION_LIVE_REF", "MOTION_LIVE_OTHER_REF", "MOTION_LIVE_API"
KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT = "yula-motion-live-update", "motion-live-update"
WORD = "UPDATE"
# Its texts and its settings change together with the public pages, on another day.
ALONE = "motion-parental-consent"
# A waiting lock would hold up every app; better to stop after 5 seconds. The
# database gives a file up before this tool stops waiting for the answer (180 s),
# so a file that got no answer cannot come in later, behind the next run's back.
# The 0 comes first: a timer that already runs (a default of the role) is not reset otherwise.
LOCK = ("set local lock_timeout = '5s';\nset local transaction_timeout = 0;\n"
        "set local transaction_timeout = '150s';\n")
# The lock of a page: the database itself refuses a write. The words below come first.
READ_ONLY = "start transaction read only;\n{}\n;rollback;"
# A SELECT can write too: through a WITH, INTO, or a function that acts.
ACTS = re.compile(r"\b(insert|update|delete|merge|truncate|into|call|nextval|setval|set_config|"
                  r"pg_terminate_backend|pg_cancel_backend|pg_notify|dblink\w*|lo_\w+|"
                  r"motion_(?!unconsented_count\b)\w+(?=\s*\())\b", re.I)
# These act outside the tables, where a read-only transaction does not help. They are refused
# inside a text as well, because query_to_xml('...') runs its text.
OUTSIDE = re.compile(r"\b(pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_notify|"
                     r"pg_(?:try_)?advisory\w*|dblink\w*)\b", re.I)
# What a page may hold besides bare SQL. A text with a letter before it (E'...') is not
# plain: its apostrophe stays and the page is refused.
PLAIN = re.compile(r"--[^\n]*|(?<![\w&$])'(?:[^']|'')*'")


def say(text: str) -> None:
    print(text, flush=True)


def quoted(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


def connect(env: Mapping[str, str]) -> Api:
    values = {}
    for name in (REF_ENV, OTHER_ENV):
        values[name] = env.get(name, "")
        if not values[name]:
            raise Refusal(f"{name} is missing")
        if not target.REF.fullmatch(values[name]):
            raise Refusal(f"{name} is not a project ref")
    if values[REF_ENV] == values[OTHER_ENV]:
        raise Refusal(f"{REF_ENV} and {OTHER_ENV} name the same project")
    base = env.get(API_ENV, "")
    if base and not target.LOOPBACK.fullmatch(base):
        raise Refusal(f"{API_ENV} may only be http://127.0.0.1:<port>")
    token = target.LOOPBACK_TOKEN if base else target.keychain_token(
        service=KEYCHAIN_SERVICE, account=KEYCHAIN_ACCOUNT)
    api = Api(values[REF_ENV], base or target.PROVIDER, token)
    api.prove_target()
    return api


def confirmed(go: bool) -> bool:
    if not go:
        say("nothing was changed; this was the dry run. Add --go to do it")
        return False
    say(f"type {WORD} and press return to do this, anything else to stop:")
    if not sys.stdin.isatty():
        raise Refusal("the word is typed on a keyboard, not handed in; nothing was changed")
    try:
        typed = sys.stdin.readline().strip()
    except KeyboardInterrupt:
        typed = ""
    if typed != WORD:
        raise Refusal("the word was not typed; nothing was changed")
    return True


def missing(api: Api, root: Path) -> list[source.Migration]:
    """What the project lacks. The project's history must be the start of ours."""
    done = [(r["version"], r["name"]) for r in api.rows(
        "select version, coalesce(name, '') as name "
        "from supabase_migrations.schema_migrations order by version")]
    files = source.migrations(root)
    if not done:
        raise Refusal("the project has no migration history; this tool only updates")
    if done != [(m.version, m.name) for m in files[:len(done)]]:
        raise Refusal("the project's migrations are not the first ones of this tree")
    say(f"migrations: {len(done)} applied, {len(files) - len(done)} missing")
    return files[len(done):]


def deployed(api: Api) -> dict[str, dict[str, Any]]:
    return {f["slug"]: f for f in api.read("/functions")}


def check(api: Api) -> int:
    say("the token reaches the named project and no other")
    for m in missing(api, source.ROOT):
        say(f"  missing {m.version} {m.name}")
    have = deployed(api)
    for f in source.functions():
        now = have.pop(f.slug, None)
        say(f"  {f.slug}: " + (f"version {now.get('version')}, {now['status']}" if now
                               else "not deployed"))
    for slug in sorted(have):
        say(f"  {slug}: deployed, not in this tree")
    return 0


def page(api: Api, path: str) -> int:
    try:
        text = Path(path).read_text(encoding="utf-8").strip().rstrip(";")
    except (OSError, UnicodeError):
        raise Refusal("the page could not be read") from None
    bare = PLAIN.sub(" ", text)
    if re.search(r"""["$'\\]|/\*""", bare):
        raise Refusal("a page has only plain '...' texts and -- comments; other quotes could hide "
                      "a statement")
    if ";" in bare or not re.match(r"\s*(select|with)\b", bare, re.I):
        raise Refusal("a page is one SELECT")
    word = ACTS.search(bare) or OUTSIDE.search(text)
    if word:
        raise Refusal(f"a page only reads; this word is not allowed: {word[0]}")
    api.prove_target()
    answer = api._send("POST", api._path("/database/query"),
                       json.dumps({"query": READ_ONLY.format(text)}).encode())
    if not isinstance(answer, list) or not answer or not all(isinstance(r, dict) for r in answer):
        raise Failure("the page gave no rows; nothing is proven by it")
    # Two columns of one name come back as one: the names on top make a lost one visible.
    say("  ".join(answer[0]))
    for row in answer:
        say("  ".join(str(value) for value in row.values()))
    return 0


def migrations(api: Api, go: bool) -> int:
    todo = missing(api, source.ROOT)
    for m in todo:
        say(f"  to apply {m.version} {m.name}")
    if not todo:
        say("OK: nothing to apply")
        return 0
    version = int(api.rows("select current_setting('server_version_num') as v")[0]["v"])
    if version < 170000:
        raise Refusal(f"the database is PostgreSQL {version // 10000}; the time limit needs 17")
    if not confirmed(go):
        return 0
    for number, m in enumerate(todo, 1):
        try:
            api.execute(f"{LOCK}{m.sql}\n;\ninsert into supabase_migrations.schema_migrations "
                        f"(version, name, statements) values "
                        f"({quoted(m.version)}, {quoted(m.name)}, array[{quoted(m.sql)}]);")
        except (Failure, Refusal, KeyboardInterrupt) as error:
            raise Failure(f"{m.version} {m.name}: {str(error) or 'stopped by hand'}. {number - 1} of "
                          f"{len(todo)} are in; wait 3 minutes, run check to see whether this one "
                          "is, then the same command goes on from there") from None
        say(f"applied {number} of {len(todo)}: {m.version} {m.name}")
    try:
        left = missing(api, source.ROOT)
    except (Failure, Refusal, LookupError, TypeError, KeyboardInterrupt) as error:
        raise Failure(f"all {len(todo)} were sent and accepted, but the history could not be read "
                      f"({type(error).__name__}: {error}); run check") from None
    if left:
        raise Failure("the history does not show all migrations")
    say("OK: all migrations are in")
    return 0


def functions(api: Api, names: list[str], root: Path, go: bool) -> int:
    if ALONE in names and len(names) > 1:
        raise Refusal(f"{ALONE} goes alone, on the day of the public pages")
    if len(set(names)) != len(names):
        raise Refusal("a function is named twice")
    if not all((root / "supabase" / part).exists() for part in ("functions", "migrations", "config.toml")):
        raise Refusal("--root is not a checkout of this repository")
    known = {f.slug: f for f in source.functions(root)}
    if any(name not in known for name in names):
        raise Refusal(f"not a function of the tree: {', '.join(n for n in names if n not in known)}")
    # An older tree knows fewer migrations than the project has; that is the way back.
    applied = {r["version"] for r in api.rows(
        "select version from supabase_migrations.schema_migrations order by version")}
    if {m.version for m in source.migrations(root)} - applied:
        raise Refusal("migrations of this tree are missing in the project; they come first")
    before = deployed(api)
    for name in names:
        say(f"  to deploy {name} ({len(known[name].files)} files, session checked at the gateway: "
            f"{'yes' if known[name].verify_jwt else 'no'}), version now: "
            f"{before.get(name, {}).get('version', 'none')}")
    if not confirmed(go):
        return 0
    for number, name in enumerate(names, 1):
        f = known[name]
        try:
            api.deploy(f.slug, f.metadata, f.files)
            now = deployed(api).get(name, {})
            if (now.get("status"), now.get("verify_jwt")) != ("ACTIVE", f.verify_jwt):
                raise Failure("it is not active with the right gateway check")
        except (Failure, Refusal, LookupError, TypeError, AttributeError, KeyboardInterrupt) as error:
            raise Failure(f"{name}: {str(error) or 'stopped by hand'}. {number - 1} of {len(names)} "
                          "are deployed; whether this one is, check shows by its version") from None
        old, new = before.get(name, {}).get("version"), now.get("version")
        say(f"deployed {number} of {len(names)}: {name}, version {new}"
            + (f" (LOOK: it was {old} before, the number did not change)" if new is not None and old == new
               else ""))
    say("OK: all named functions are deployed")
    return 0


def main(argv: list[str] | None = None) -> int:
    os.environ.pop("SSLKEYLOGFILE", None)  # would write the keys of the connection to a file
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check")
    commands.add_parser("page").add_argument("file")
    commands.add_parser("migrations").add_argument("--go", action="store_true")
    one = commands.add_parser("functions")
    one.add_argument("names", nargs="+", metavar="NAME")
    one.add_argument("--root", type=Path, default=source.ROOT)
    one.add_argument("--go", action="store_true")
    args = parser.parse_args(argv)
    try:
        api = connect(os.environ)
        if args.command == "check":
            return check(api)
        if args.command == "page":
            return page(api, args.file)
        if args.command == "migrations":
            return migrations(api, args.go)
        return functions(api, args.names, args.root, args.go)
    except Refusal as error:
        print(f"REFUSED: {error}", file=sys.stderr)
        return 2
    except Failure as error:
        print(f"FAILED: {error}", file=sys.stderr)
        return 1
    except (LookupError, TypeError, AttributeError, ValueError, OSError) as error:
        print(f"FAILED: an answer has not the expected shape ({type(error).__name__})", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
