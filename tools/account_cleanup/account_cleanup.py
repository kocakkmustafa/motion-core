#!/usr/bin/env python3
"""Accounts that wait for a parent's approval: count, lists, deletion log, run.

Without a command it COUNTS and changes nothing. The deleting half needs
`run ... --delete`, an approval, two lists, a log outside the database, and
rights in the database that no role has after the installation
(supabase/migrations/20261222150000_motion_unconsented_accounts.sql). Every
command accepts only the address of the local test database (127.0.0.1:55322);
do not forward that port. Using it on a live project is a separate, approved
step that has to change this file.

  account_cleanup.py [count]          numbers per class (read only)
  account_cleanup.py check            count + reasons why no run may start (read only)
  account_cleanup.py idle             accounts without use for six months: numbers per
                                      class (read only; nothing deletes such accounts)
  account_cleanup.py list             take today's list, keep it encrypted
  account_cleanup.py log [--new-database]   copy new deletion receipts to the log,
                                      check it; the switch: after a restore into
                                      another database, once both agree again
  account_cleanup.py void --digest-file FILE   a deletion that was repaired: the
                                      account lives again and its receipt is gone
  account_cleanup.py plan             number and fingerprint of who could be deleted
  account_cleanup.py approve --number N --fingerprint F --statement FILE
  account_cleanup.py run --run ID --backup-at TIME [--delete]
  account_cleanup.py replay-check     how many living accounts the log names (read only)
  account_cleanup.py log-digests --living N [--other-database]
                                        digests for the replay after a restore;
                                      N is the number replay-check gave

Environment: MOTION_CLEANUP_DB_URL (never an argument: arguments are visible to
other programs), MOTION_CLEANUP_LOG_DIR and MOTION_CLEANUP_KEY_FILE. There is no
default place for the log: without one nothing is deleted. The key file is one
line of 32 to 512 printable characters without spaces. Only the standard library,
psql (16 or newer) and openssl are used. Nothing here prints an account.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit

HEX = re.compile(r"[0-9a-f]{64}")
ZERO = "0" * 64
LOG_VERSION = "1"
VOID = "void"
LIST_DAYS = 45
LOCAL_PORT = 55322  # supabase/config.toml
KEY_ROUNDS = "600000"
LOG_DAYS = 3 * 365 + 1  # receipts live three years; a line at least as long


class Stop(Exception):
    """Nothing more happens. The message never names an account."""


# --------------------------------------------------------------- database
def connection(url: str) -> dict[str, str]:
    """The URL as PG* variables. This machine only; no option may redirect it."""
    try:
        u = urlsplit(url)
        port = u.port or 5432
    except ValueError:
        raise Stop("database URL is not valid") from None
    if u.scheme not in ("postgres", "postgresql") or not u.hostname or not u.username:
        raise Stop("database URL is not valid")
    if u.hostname != "127.0.0.1" or port != LOCAL_PORT:
        raise Stop("only the local test database is accepted")
    if u.query or u.fragment:
        raise Stop("database URL must not carry options")
    name = unquote(u.path.lstrip("/"))
    if not re.fullmatch(r"[A-Za-z0-9_]+", name):
        raise Stop("database name is not valid")
    env = {"PGHOST": u.hostname, "PGPORT": str(port), "PGUSER": unquote(u.username),
           "PGDATABASE": name, "PGCONNECT_TIMEOUT": "10"}
    if u.password:
        env["PGPASSWORD"] = unquote(u.password)
    return env


class Database:
    def __init__(self, url: str):
        self.env = connection(url)

    def rows(self, statement: str, params: tuple[str, ...] = (),
             read_only: bool = False) -> list[list[str]]:
        """Runs ONE statement in its own transaction. Values travel as parameters:
        a statement that fails is written to the server's log, its values are not."""
        mode = "read only" if read_only else "read write"
        end = "\\bind " + " ".join(map(quoted, params)) + " \\g" if params else ";"
        script = ("set statement_timeout = '60s';\n"
                  f"begin isolation level read committed {mode};\n{statement} {end}\ncommit;\n")
        env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
        try:
            done = subprocess.run(
                ["psql", "-X", "-w", "-q", "-A", "-t", "-F", "\t", "-v", "ON_ERROR_STOP=1"],
                input=script, capture_output=True, text=True, env={**env, **self.env}, timeout=120)
        except (OSError, subprocess.SubprocessError):
            raise Stop("database: psql is missing or did not answer") from None
        if done.returncode != 0:
            raise Stop("database: " + reason(done.stderr))
        return [line.split("\t") for line in done.stdout.splitlines() if line]


def reason(stderr: str) -> str:
    """The first error line, without anything that could name a person."""
    line = next((x for x in stderr.splitlines() if "ERROR" in x or "FATAL" in x), "failed")
    line = re.sub(r"^psql:[^ ]*:? ?", "", line)
    line = re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{64}|[^\s\"=(]+@[^\s\")]+", "<hidden>", line)
    return line[:200]


def text_list(digests: list[str]) -> str:
    if any(not HEX.fullmatch(d) for d in digests):
        raise Stop("not a digest")
    return "{" + ",".join(digests) + "}"


def quoted(value: str) -> str:
    """One argument of psql's \\bind."""
    if any(c in value for c in "\0\r\n"):
        raise Stop("character not allowed")
    return "'" + value.replace("\\", "\\\\").replace("'", "''") + "'"


# -------------------------------------------------------- encrypted folder
class Store:
    """The private folder. Everything in it is encrypted with the key file."""

    def __init__(self, folder: str | None, key: str | None):
        if not folder or not key:
            raise Stop("no log folder or no key file is set: nothing is deleted")
        self.folder, self.key = Path(folder), Path(key)
        if not self.folder.is_dir() or not os.access(self.folder, os.W_OK):
            raise Stop("the log folder is missing or cannot be written")
        # openssl reads the first line only: the file must be exactly that line.
        try:
            good = re.fullmatch(rb"[!-~]{32,512}\n?", self.key.read_bytes())
        except OSError:
            good = None
        if not good:
            raise Stop("the key file must be one line of 32 to 512 printable characters")
        for path in (self.folder, self.key):
            if stat.S_IMODE(path.stat().st_mode) & 0o077:
                raise Stop(f"{path.name}: only its owner may have access")
        if self.folder.resolve() in self.key.resolve().parents:
            raise Stop("the key must not lie in the log folder")

    def _openssl(self, data: bytes, *mode: str) -> bytes:
        try:
            done = subprocess.run(
                ["openssl", "enc", "-aes-256-cbc", "-pbkdf2", "-iter", KEY_ROUNDS, *mode,
                 "-pass", f"file:{self.key}"], input=data, capture_output=True, timeout=120)
        except (OSError, subprocess.SubprocessError):
            raise Stop("openssl is missing or did not answer") from None
        if done.returncode != 0:
            raise Stop("encryption failed (wrong key or damaged file?)")
        return done.stdout

    def write(self, name: str, text: str) -> None:
        """Replaces the file in one step and reads it back."""
        target, part = self.folder / name, self.folder / (name + ".part")
        try:
            with os.fdopen(os.open(part, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as f:
                f.write(self._openssl(text.encode(), "-salt"))
                f.flush()
                os.fsync(f.fileno())
            os.replace(part, target)
        except OSError as e:
            raise Stop(f"cannot write {name}: {e.strerror}") from None
        if self.read(name) != text:
            raise Stop(f"{name} does not read back")

    def erase_old(self, now: datetime) -> None:
        """Lists, and plans of a stopped run, name accounts: 45 days, no longer."""
        for when, name in dated_files(self, "list-*.enc") + dated_files(self, "plan-*.enc"):
            if when < now - timedelta(days=LIST_DAYS):
                (self.folder / name).unlink()

    def read(self, name: str) -> str:
        path = self.folder / name
        if not path.exists():
            return ""
        try:
            return self._openssl(path.read_bytes(), "-d").decode()
        except (OSError, UnicodeDecodeError):
            raise Stop(f"cannot read {name}") from None


# ------------------------------------------------------------------- log
# One line per deleted account, whatever the reason of the deletion:
#   version number day digest hash-of-the-line-before
# A repaired deletion gets a second line with "void" in place of the version;
# such an account is no longer named by the log and is never replayed.
# A second file holds numbers only: the database the log belongs to, lines,
# last hash, and one line per run.
def line_hash(line: str) -> str:
    return hashlib.sha256(line.encode()).hexdigest()


def parse_log(text: str) -> list[list[str]]:
    """Checks every line and the chain between them."""
    lines, before, dead, short = [], None, set(), False
    for raw in text.splitlines():
        part = raw.split(" ")
        if (len(part) != 5 or part[0] not in (LOG_VERSION, VOID) or not part[1].isdigit()
                or not HEX.fullmatch(part[3]) or not HEX.fullmatch(part[4])):
            raise Stop("the log has a line of the wrong form")
        try:
            date.fromisoformat(part[2])
        except ValueError:
            raise Stop("the log has a line of the wrong form") from None
        number = int(part[1])
        if before is None:
            short = number > 1  # old lines have gone
            ok = short or (number == 1 and part[4] == ZERO)
        else:
            ok = number == before[0] + 1 and part[4] == before[1]
        # deleted, then perhaps void, then perhaps deleted again
        known = part[3] in dead
        if not ok or (known if part[0] == LOG_VERSION else not known and not short):
            raise Stop("the log was changed: a line is missing, doubled or different")
        before = (number, line_hash(raw))
        (dead.add if part[0] == LOG_VERSION else dead.discard)(part[3])
        lines.append(part)
    return lines


def head(text: str) -> str:
    """'first last hash' of the log, kept in the totals file."""
    lines = text.splitlines()
    if not lines:
        return f"0 0 {ZERO}"
    return f"{lines[0].split(' ')[1]} {lines[-1].split(' ')[1]} {line_hash(lines[-1])}"


class Log:
    receipts: set[str] = set()  # of the last export

    def __init__(self, store: Store):
        self.store = store
        self.text = store.read("deletions.log")
        self.totals = store.read("totals.log")
        self.lines = parse_log(self.text)
        heads = [x for x in self.totals.splitlines() if x.startswith("head ")]
        if (heads or self.text) and "head " + head(self.text) not in heads:
            raise Stop("the log does not match its totals: lines are missing")

    def digests(self, since: date | None = None) -> list[str]:
        """Accounts the log says are deleted, without the repaired ones."""
        last = {x[3]: x for x in self.lines}
        return [d for d, x in last.items() if x[0] != VOID
                and (since is None or date.fromisoformat(x[2]) >= since)]

    def identity(self, db: Database) -> tuple[str, list[str]]:
        """This database, and the one the log was written for (none: never noted)."""
        this = "db " + db.rows("select system_identifier from pg_catalog.pg_control_system()",
                               read_only=True)[0][0]
        return this, [x for x in self.totals.splitlines() if x.startswith("db ")]

    def belongs_to(self, db: Database, new: bool = False) -> None:
        """One log, one database: a copy must never look like a restore."""
        this, kept = self.identity(db)
        if kept == [this]:
            return
        if kept and not new:
            raise Stop("this log belongs to another database: stop and find out why."
                       " Nothing was written")
        rest = [x for x in self.totals.splitlines() if not x.startswith("db ")]
        rest = rest if any(x.startswith("head ") for x in rest) else ["head " + head(self.text)]
        self.store.write("totals.log", "\n".join([this, *rest]) + "\n")
        self.__init__(self.store)

    @staticmethod
    def next_line(text: str, kind: str, day: str, digest: str) -> str:
        last = text.splitlines()[-1:]
        number = int(last[0].split(" ")[1]) + 1 if last else 1
        return f"{kind} {number} {day} {digest} {line_hash(last[0]) if last else ZERO}\n"

    def void(self, db: Database, digest: str, today: date) -> None:
        self.belongs_to(db)
        if not HEX.fullmatch(digest) or digest not in self.digests():
            raise Stop("the log names no such deletion")
        if db.rows("select exists (select 1 from auth.users u where"
                   " public.motion_account_digest(u.id) = $1), exists (select 1 from"
                   " public.motion_deleted_account_receipts r where r.user_id_digest = $1)",
                   (digest,), read_only=True) != [["t", "f"]]:
            raise Stop("only for an account that lives again and whose receipt is gone")
        self.save(self.text + self.next_line(self.text, VOID, today.isoformat(), digest))

    def save(self, text: str, note: str | None = None) -> None:
        if text != self.text or note:
            parse_log(text)
            keep = [x for x in self.totals.splitlines() if not x.startswith("head ")]
            keep += [note] if note else []
            # Old and new head first, so that a break between the files is not
            # taken for a changed log; then only the new one.
            old, new = "head " + head(self.text), "head " + head(text)
            self.store.write("totals.log", "\n".join(keep + [old, new]) + "\n")
            self.store.write("deletions.log", text)
            self.store.write("totals.log", "\n".join(keep + [new]) + "\n")
        self.__init__(self.store)

    def export(self, db: Database, today: date, new_database: bool = False) -> int:
        """Adds the receipts the log does not have. Returns how many."""
        if not new_database:
            self.belongs_to(db)
        rows = db.rows("select user_id_digest, to_char(created_at at time zone 'utc',"
                       " 'YYYY-MM-DD') from public.motion_deleted_account_receipts"
                       " order by created_at, user_id_digest", read_only=True)
        receipts = self.receipts = {r[0] for r in rows}
        if set(self.digests(window(today))) - receipts:
            raise Stop("the log knows deletions the database does not. Stop and find the"
                       " cause: a restored database (replay-check, then the replay) or an"
                       " account that was brought back (void). Never replay without knowing")
        if new_database:
            self.belongs_to(db, new=True)
        known, text, added = set(self.digests()), self.text, 0
        for digest, day in rows:
            if digest in known:
                continue
            added += 1
            text += self.next_line(text, LOG_VERSION, day, digest)
        # Lines go only when the receipt itself is gone for good. The last line
        # stays, so the numbers go on.
        lines = text.splitlines()
        while len(lines) > 1 and lines[0].split(" ")[3] not in receipts and \
                date.fromisoformat(lines[0].split(" ")[2]) < today - timedelta(days=LOG_DAYS):
            lines.pop(0)
        self.save("".join(x + "\n" for x in lines))
        return added


def window(today: date) -> date:
    """Lines this old may have lost their receipt already (three years)."""
    return today - timedelta(days=3 * 365 - 3)


# ----------------------------------------------------------------- lists
def list_hash(digests: list[str]) -> str:
    return hashlib.sha256("\n".join(sorted(set(digests))).encode()).hexdigest()


def dated_files(store: Store, pattern: str) -> list[tuple[datetime, str]]:
    found = []
    for path in store.folder.glob(pattern):
        m = re.fullmatch(r"(?:list|plan-\d+)-(\d{8}T\d{6})Z\.enc", path.name)
        if m:
            when = datetime.strptime(m[1], "%Y%m%dT%H%M%S").replace(tzinfo=timezone.utc)
            found.append((when, path.name))
    return sorted(found)


def take_list(db: Database, store: Store, now: datetime) -> int:
    rows = db.rows("select unnest(public.motion_unconsented_list())")
    digests = [r[0] for r in rows]
    text_list(digests)
    store.write(f"list-{now:%Y%m%dT%H%M%S}Z.enc", "".join(d + "\n" for d in digests))
    return len(digests)


def two_lists(store: Store, now: datetime) -> tuple[list[str], list[str]]:
    """The youngest list that is at least 7 days old, and the newest of today."""
    files = dated_files(store, "list-*.enc")
    old = [n for w, n in files if now - timedelta(days=LIST_DAYS) < w <= now - timedelta(days=7)]
    new = [n for w, n in files if w.date() == now.date()]
    if not old or not new:
        raise Stop("two lists are needed: one at least 7 days old and one of today")
    return store.read(old[-1]).split(), store.read(new[-1]).split()


# -------------------------------------------------------------- commands
def class_rows(db: Database, function: str = "motion_unconsented_count") -> list[list[str]]:
    rows = db.rows(f"select class, n, label from public.{function}()", read_only=True)
    n = {r[0]: int(r[1]) for r in rows}
    if sum(v for c, v in n.items() if re.fullmatch(r"i?\d\d", c)) != n.get("all", -1):
        raise Stop("the classes do not add up to all accounts")
    return rows


def counts(db: Database) -> dict[str, int]:
    return {r[0]: int(r[1]) for r in class_rows(db)}


def show_count(db: Database, out, function: str = "motion_unconsented_count") -> None:
    for c, n, label in class_rows(db, function):
        print(f"{c:>8} {n:>7}  {label}", file=out)
    print("Read only. Nothing was changed.", file=out)


def show_check(db: Database, out) -> bool:
    show_count(db, out)
    stops = [r[0] for r in db.rows("select public.motion_cleanup_stops()", read_only=True)]
    for s in stops:
        print(f"STOP {s}", file=out)
    print("No run may start." if stops else "No reason to stop.", file=out)
    return not stops


def plan(db: Database, store: Store, now: datetime) -> list[str]:
    old, new = two_lists(store, now)
    rows = db.rows("select unnest(public.motion_cleanup_plan($1::text[], $2::text[]))",
                   (text_list(old), text_list(new)), read_only=True)
    return [r[0] for r in rows]


STATEMENT = ("scope", "numbers_per_class", "memberships", "other_apps", "backup",
             "log_receipt", "written_at")


def approve(db: Database, number: int, fingerprint: str, statement: str) -> str:
    try:
        data = json.loads(Path(statement).read_text())
    except (OSError, ValueError):
        raise Stop("the statement file cannot be read") from None
    if not isinstance(data, dict) or set(data) != set(STATEMENT) or \
            any(not isinstance(v, str) or not v.strip() for v in data.values()):
        raise Stop("the statement needs exactly these filled lines: " + ", ".join(STATEMENT))
    if not HEX.fullmatch(fingerprint):
        raise Stop("the fingerprint is not valid")
    return db.rows("select public.motion_cleanup_approve($1::integer, $2, $3::jsonb)",
                   (str(int(number)), fingerprint, json.dumps(data)))[0][0]


def run(db: Database, store: Store, run_id: int, backup_at: str, delete: bool,
        now: datetime, out) -> bool:
    log = Log(store)
    planned = plan(db, store, now)
    print(f"{len(planned)} account(s), fingerprint {list_hash(planned)}", file=out)
    if not delete:
        print("Dry run: nothing was deleted (--delete is off).", file=out)
        return True
    try:
        backup = datetime.fromisoformat(backup_at)
    except (TypeError, ValueError):
        raise Stop("the time of the last backup is not known") from None
    if backup.tzinfo is None:
        raise Stop("the time of the last backup needs a time zone")
    # 1. what is already deleted goes to the log, 2. the plan, 3. delete,
    # 4. the log again, 5. compare, 6. erase the plan.
    log.export(db, now.date())
    before = counts(db)
    old, new = two_lists(store, now)
    # Every line whose receipt exists goes along, however old: a replay gives an
    # old deletion a new receipt.
    recent = set(log.digests(window(now.date())))
    known = [d for d in log.digests() if d in log.receipts or d in recent]
    rows = db.rows(
        "select unnest(public.motion_cleanup_begin($1::bigint, $2::text[], $3::text[],"
        " $4::text[], $5::timestamptz, $6::timestamptz))",
        (str(int(run_id)), text_list(old), text_list(new), text_list(known), now.isoformat(),
         backup.isoformat()))
    todo = [r[0] for r in rows]
    result = {"deleted": 0, "kept": 0, "gone": 0}
    deleted, failure = [], None
    plan_file = f"plan-{int(run_id)}-{now:%Y%m%dT%H%M%S}Z.enc"
    try:
        store.write(plan_file, "".join(d + "\n" for d in todo))
        for digest in todo:
            answer = db.rows(
                "select public.motion_cleanup_delete_one($1::bigint, $2::text[], $3)",
                (str(int(run_id)), text_list(todo), digest))[0][0]
            if answer not in result:
                raise Stop("the database gave an answer that is not known")
            result[answer] += 1
            if answer == "deleted":
                deleted.append(digest)
    except (Stop, OSError, KeyboardInterrupt) as e:
        failure = str(e) or "interrupted"
        try:
            db.rows("select public.motion_cleanup_stop($1::bigint)", (str(int(run_id)),))
        except Stop:
            pass  # a run is over by itself soon after its start
    try:
        log.export(db, now.date())
    except Stop as e:
        raise Stop(f"{result['deleted']} or more account(s) may be deleted and NOT in the"
                   f" log ({failure or e}). Run `log` before anything else, above all before"
                   " a backup is restored") from None
    if set(deleted) - set(log.digests()):
        raise Stop("a deleted account is missing in the log")
    after = counts(db)
    text = " ".join(f"{k}={v}" for k, v in result.items())
    log.save(log.text, f"run {int(run_id)} {now.date()} {text}"
                       f" {'stopped' if failure else 'done'}")
    print(text, file=out)
    if failure:
        raise Stop(f"the run was stopped: {failure}. The plan file stays; a new count and a"
                   " new approval are needed")
    (store.folder / plan_file).unlink()
    odd = {c for c in before if c.isdigit() and c != "18" and before[c] != after[c]}
    if odd or after["all"] != before["all"] - result["deleted"]:
        print("LOOK: other numbers changed during the run: "
              + (", ".join(sorted(odd)) or "all accounts"), file=out)
        return False
    return True


def living(db: Database, digests: list[str]) -> list[int]:
    """What a replay would delete: all, with a purchase or trial, with a hold."""
    row = db.rows(
        "select count(*), count(*) filter (where exists (select 1 from"
        " public.motion_entitlements e where e.user_id = u.id) or exists (select 1 from"
        " public.motion_trial_ledger l where l.user_id = u.id)), count(*) filter (where"
        " exists (select 1 from public.motion_account_holds h where h.user_id = u.id))"
        " from auth.users u where public.motion_account_digest(u.id) = any ($1::text[])",
        (text_list(digests),), read_only=True)[0]
    return [int(x) for x in row]


def main(argv: list[str], out=sys.stdout, database=Database, now: datetime | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, allow_abbrev=False,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="command")
    for name in ("count", "idle", "check", "list", "log", "plan", "replay-check", "log-digests"):
        sub.add_parser(name, allow_abbrev=False)
    a = sub.add_parser("approve", allow_abbrev=False)
    a.add_argument("--number", type=int, required=True)
    a.add_argument("--fingerprint", required=True)
    a.add_argument("--statement", required=True)
    sub.choices["log"].add_argument("--new-database", action="store_true")
    sub.choices["log-digests"].add_argument("--living", type=int, required=True)
    sub.choices["log-digests"].add_argument("--other-database", action="store_true")
    v = sub.add_parser("void", allow_abbrev=False)
    v.add_argument("--digest-file", required=True)
    r = sub.add_parser("run", allow_abbrev=False)
    r.add_argument("--run", type=int, required=True)
    r.add_argument("--backup-at", required=True)
    r.add_argument("--delete", action="store_true", help="really delete (off by default)")
    args = p.parse_args(argv)
    command = args.command or "count"
    now = now or datetime.now(timezone.utc)
    env = os.environ.get
    try:
        url = env("MOTION_CLEANUP_DB_URL")
        if not url:
            raise Stop("MOTION_CLEANUP_DB_URL is not set")
        db = database(url)
        if command == "count":
            show_count(db, out)
            return 0
        if command == "idle":
            show_count(db, out, "motion_idle_count")
            return 0
        if command == "check":
            return 0 if show_check(db, out) else 1
        if command == "approve":
            print("run", approve(db, args.number, args.fingerprint, args.statement), file=out)
            return 0
        store = Store(env("MOTION_CLEANUP_LOG_DIR"), env("MOTION_CLEANUP_KEY_FILE"))
        store.erase_old(now)
        if command == "list":
            print(f"{take_list(db, store, now)} candidate(s) on today's list", file=out)
        elif command == "log":
            log = Log(store)
            added = log.export(db, now.date(), args.new_database)
            print(f"{added} new line(s), {len(log.lines)} in all", file=out)
        elif command == "void":
            try:
                digest = Path(args.digest_file).read_text().strip()
            except (OSError, UnicodeDecodeError):
                raise Stop("the digest file cannot be read") from None
            Log(store).void(db, digest, now.date())
            print("noted: this deletion was repaired and is never replayed", file=out)
        elif command in ("replay-check", "log-digests"):
            log = Log(store)
            digests = log.digests()
            found = living(db, digests)
            this, kept = log.identity(db)
            other = kept != [this]
            if command == "replay-check":
                print("{} living account(s) are named by the log, a replay would delete them;"
                      " of these {} with a purchase or trial, {} with a hold".format(*found),
                      file=out)
                if other:
                    print("CAREFUL: this log was written for another database. Accounts may"
                          " live here that were never deleted here", file=out)
            elif other and not args.other_database:
                raise Stop("this log was written for another database. Only for a restore"
                           " into a new one: --other-database")
            elif args.living != found[0]:
                raise Stop("the number of living accounts is another one: run replay-check")
            else:
                print("\n".join(digests), file=out)
        elif command == "plan":
            planned = plan(db, store, now)
            print(f"{len(planned)} account(s), fingerprint {list_hash(planned)}", file=out)
        else:
            return 0 if run(db, store, args.run, args.backup_at, args.delete, now, out) else 1
        return 0
    except Stop as e:
        print(f"STOPPED: {e}", file=sys.stderr if out is sys.stdout else out)
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
