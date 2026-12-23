#!/usr/bin/env python3
"""The last rehearsal of the core before a release, on the local stack (O2-105).

  final_rehearsal.py --out-dir NEW_FOLDER [--part chain] [--part access] [--part clients]

chain    every migration from nothing, and from the version of the released
         apps, ends in the same database (tools/migration_order)
access   every SQL file, every Deno test, the client of this tree
         (tools/local_supabase/run_local_suite.sh all)
clients  accounts are made by the client code of every released app on the
         database that these apps know; the other migrations follow; then the
         same accounts and new ones are used by the released clients and by the
         client of this tree. Two controls must be red.

Without --part all three run. Local only: the two scripts and the guards of
run_local_suite.sh refuse anything else, and no function reaches a real store
or mail server. Heavy; one stack at a time (docs/80-YEREL-SUPABASE.md).
Exit codes: 0 green, 1 a check is red, 2 refused before anything started,
128 + n stopped by signal n, after the clean-up.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path[:0] = [str(ROOT / "tools/trial_project"), str(ROOT / "tools/migration_order")]
import local_run  # noqa: E402
from migration_order_compare import PREVIOUS_VERSION  # noqa: E402

# No proxy sees a request to this computer.
ENV = {**local_run.CLEAN, "NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"}
SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
PARTS = ("chain", "access", "clients")
PACKAGES = ("motion_account", "motion_entitlements", "motion_platform_signals")
CLIENTS = HERE / "released_clients.v1.json"
JOURNEY = HERE / "released_client_test.dart"
STAND_IN = HERE / "service_stand_in.ts"
STAND_IN_URL = "http://127.0.0.1:55399"
MAKE = ["accounts are made"]
KEEPS = "an older account keeps its session, name and age"
BUYS = "a new account buys, another account cannot take it"
USE = [
    KEEPS,
    "a purchase made before still counts, for its own app",
    "a trial used before stays used",
    "an older account states its age once",
    "an older teenager asks a parent, the parent approves",
    BUYS,
    "no account reaches another one, no stranger reaches any",
    "deletion is confirmed and ends every session",
]


class Refused(Exception):
    pass


def stop(number: int, _frame: object) -> None:
    """Leave through every clean-up; a second signal does not cut it short."""
    for one in SIGNALS:
        signal.signal(one, signal.SIG_IGN)
    raise SystemExit(128 + number)


def call(*command: str, cwd: Path = ROOT, env: dict[str, str] = ENV) -> subprocess.CompletedProcess:
    """subprocess.run, but a stopped run lets the child clean up and waits for it."""
    child = subprocess.Popen(command, cwd=cwd, env=env, text=True,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        out, err = child.communicate()
    except BaseException:
        child.terminate()
        child.communicate()
        raise
    return subprocess.CompletedProcess(command, child.returncode, out, err)


def suite(step: str) -> None:
    """A step of run_local_suite.sh; a stopped run waits until the step has ended."""
    done = call("bash", str(local_run.SUITE), step, env={**ENV, "LOCAL_SUITE_ROOT": str(ROOT)})
    if done.returncode:
        raise local_run.Red(f"local stack: {step}\n{(done.stdout + done.stderr)[-3000:]}")


def git(*args: str) -> str:
    done = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)
    if done.returncode:
        raise Refused(f"git {args[0]}: {done.stderr.strip()[-300:]}")
    return done.stdout.strip()


def released() -> list[dict]:
    return json.loads(CLIENTS.read_text(encoding="utf-8"))["clients"]


def read_results(lines: str) -> dict[str, str]:
    """{test name: success | failure | error | skipped} of `flutter test --machine`."""
    names, results = {}, {}
    for line in lines.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        if event.get("type") == "testStart":
            names[event["test"]["id"]] = event["test"]["name"]
        elif event.get("type") == "testDone" and not event.get("hidden"):
            name = names.get(event["testID"], "?")
            results[name] = "skipped" if event.get("skipped") else event["result"]
    return results


def failed_deno_tests(log: str) -> list[str]:
    """Name and first error line of every failed test in the output of `deno test`."""
    errors = log.partition("\n ERRORS \n")[2].partition("\n FAILURES \n")[0]
    return [f"{name}: {error}" for name, error in
            re.findall(r"^(.+ => \S+_test\.ts:\d+:\d+)\n(?:error: )?(.*)$", errors, re.M)]


def judge(results: dict[str, str], expected: list[str], red: list[str]) -> str:
    """Empty when exactly `expected` ran and exactly `red` of them failed."""
    faults = [f"unknown: {name}" for name in results if name not in expected]
    for name in expected:
        result = results.get(name)
        if result is None:
            faults.append(f"did not run: {name}")
        elif result not in ("success", "failure", "error"):
            faults.append(f"{result}: {name}")
        elif (result != "success") != (name in red):
            faults.append(f"{'green, must be red' if name in red else 'red'}: {name}")
    return "\n".join(faults)


class Stack:
    """The one local stack: the lock of run_local_suite.sh, up, and always down."""

    started = False

    @staticmethod
    def take_lock() -> None:
        lock = local_run.LOCK
        try:
            lock.mkdir()
            return
        except FileExistsError:
            pass
        try:
            os.kill(int((lock / "pid").read_text()), 0)
        except ProcessLookupError:  # its owner is gone
            (lock / "pid").unlink()
            lock.rmdir()
            lock.mkdir()
        except (OSError, ValueError):
            raise Refused(f"{lock} exists and its owner is not known") from None
        else:
            raise Refused(f"another run holds {lock}")

    def __enter__(self) -> None:
        try:
            suite("check")
        except local_run.Red as error:
            raise Refused(str(error)) from None
        self.take_lock()
        try:
            (local_run.LOCK / "pid").write_text(str(os.getpid()))
            running = subprocess.run(["supabase", "status"], cwd=ROOT, capture_output=True,
                                     env={**ENV, "DOCKER_HOST": local_run.DOCKER})
            if running.returncode == 0:
                raise Refused("a local stack is already running")
            self.started = True
            suite("up")
        except BaseException:
            self.__exit__()
            raise

    def __exit__(self, *_: object) -> None:
        try:
            if self.started:
                suite("down")
        finally:
            (local_run.LOCK / "pid").unlink(missing_ok=True)
            local_run.LOCK.rmdir()


class Rehearsal:
    def __init__(self, out: Path) -> None:
        self.out = out
        self.checks: list[dict] = []
        self.keys: dict[str, str] = {}

    def check(self, title: str, good: bool, detail: str = "") -> None:
        self.checks.append({"check": title, "green": good, "detail": detail})
        print(f"{'PASS' if good else 'FAIL'}  {title}", flush=True)
        if detail:
            print("      " + detail.replace("\n", "\n      "), flush=True)

    # ------------------------------------------------- the two older scripts
    def script(self, title: str, log: str, *command: str) -> None:
        done = call("bash", *command, env={**ENV, "LOCAL_SUITE_ROOT": str(ROOT)})
        (self.out / log).write_text(done.stdout + done.stderr, encoding="utf-8")
        told = [x for x in (done.stdout + done.stderr).splitlines() if re.match(r"(PASS|FAIL|REJECT|WARN)\b", x)]
        if done.returncode:
            for more in sorted((self.out / log.removesuffix(".log")).glob("deno-*.log")):
                told += failed_deno_tests(more.read_text(encoding="utf-8"))
        self.check(f"{title} (exit {done.returncode})", done.returncode == 0, "\n".join(told))

    def chain(self) -> None:
        self.script("chain: from nothing and from the released version, one result", "chain.log",
                    "tools/migration_order/migration_order_proof.sh", "--out-dir", str(self.out / "chain"))

    def access(self) -> None:
        self.script("access: every SQL file, every Deno test, the client of this tree", "access.log",
                    "tools/local_supabase/run_local_suite.sh", "all", "--log-dir", str(self.out / "access"))

    # ------------------------------------------------------------ the clients
    def prepare(self, commit: str) -> Path:
        """The client packages of one commit, with the journey in them."""
        folder = self.out / "clients" / commit[:8]
        folder.mkdir(parents=True)
        packed = subprocess.run(["git", "archive", commit, *(f"packages/{p}" for p in PACKAGES)],
                                cwd=ROOT, capture_output=True, check=True).stdout
        subprocess.run(["tar", "-x", "-C", str(folder)], input=packed, check=True)
        package = folder / "packages/motion_account"
        (package / "test/released_client_test.dart").write_bytes(JOURNEY.read_bytes())
        done = self.flutter(package, f"packages-{commit[:8]}", {}, "pub", "get")
        if done.returncode:
            raise local_run.Red(f"flutter pub get, {commit[:8]}: {done.stderr[-1500:]}")
        return package

    def flutter(self, package: Path, log: str, more: dict[str, str], *args: str) -> subprocess.CompletedProcess:
        done = call("flutter", *args, cwd=package, env={**ENV, **more})
        (self.out / f"{log}.log").write_text(done.stdout + done.stderr, encoding="utf-8")
        return done

    def journey(self, title: str, package: Path, app: str, phase: str, state: str,
                red: str = "", because: str = "") -> None:
        """`red`: the one test that must fail, and `because`: what its failure says."""
        log = f"{state}-{phase}"
        done = self.flutter(package, log, {
            **self.keys, "REHEARSAL_PHASE": phase, "REHEARSAL_APP": app,
            "REHEARSAL_STATE": str(self.out / f"{state}.json"),
        }, "test", "--machine", "test/released_client_test.dart")
        expected = MAKE if phase == "make" else USE
        faults = judge(read_results(done.stdout), expected, [red] if red else [])
        if because not in done.stdout:
            faults = f"{faults}\nred for another reason than: {because}".strip()
        if (done.returncode != 0) != bool(red):
            faults = f"{faults}\nexit code {done.returncode}".strip()
        self.check(f"{title}: {len(expected) - bool(red)} of {len(expected)} tests must be green",
                   not faults, faults and f"{faults}\nsee {log}.log")

    def supabase(self, *args: str) -> str:
        done = call("supabase", *args, env={**ENV, "DOCKER_HOST": local_run.DOCKER})
        if done.returncode:
            raise local_run.Red(f"supabase {args[0]} {args[1]}: {done.stderr[-1500:]}")
        return done.stdout

    def wait_for(self, url: str, seconds: int) -> None:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        request = urllib.request.Request(url, headers={"apikey": self.keys["MOTION_LOCAL_ANON_KEY"]})
        for _ in range(seconds):
            try:
                with opener.open(request, timeout=5):
                    return
            except OSError:
                time.sleep(1)
        raise local_run.Red(f"no answer from {url}")

    def ready(self) -> None:
        time.sleep(3)  # the data service reads the changed tables again
        self.wait_for(f"{local_run.API}/auth/v1/health", 60)
        nobody = "00000000-0000-4000-8000-000000000000"
        self.wait_for(f"{local_run.API}/rest/v1/rpc/motion_was_account_deleted?p_user_id={nobody}", 60)

    def warm_up(self, db: local_run.Local) -> None:
        """The first call of a function loads its packages; a client waits 10 seconds only."""
        for name, body, refusal in (("motion-check-membership", {"appId": "ostinato"}, 401),
                                    ("motion-delete-account", {}, 400)):
            for _ in range(3):
                try:
                    code = db.post(f"/functions/v1/{name}", body)[0]
                except OSError:
                    code = 0
                if code == refusal:
                    break
            else:
                raise local_run.Red(f"{name} does not start: {code or 'no answer'}")

    def stand_in(self, broken: str = "") -> subprocess.Popen:
        with open(self.out / f"stand-in{broken and '-'}{broken}.log", "w", encoding="utf-8") as log:
            process = subprocess.Popen(
                ["deno", "run", "--allow-env", "--allow-net=127.0.0.1", str(STAND_IN)],
                cwd=ROOT, stdout=log, stderr=subprocess.STDOUT,
                env={**ENV, **self.keys, "REHEARSAL_BREAK": broken, "NO_COLOR": "1"})
        try:
            self.wait_for(f"{STAND_IN_URL}/auth/v1/health", 120)
            if process.poll() is not None:
                raise local_run.Red("another program answers on the port of the stand-in")
        except BaseException:
            process.kill()
            raise
        return process

    def clients(self) -> None:
        packages = {one["commit"]: self.prepare(one["commit"]) for one in released()}
        here = self.prepare(git("rev-parse", "HEAD"))
        with Stack():
            self.clients_on_stack(packages, here)

    def clients_on_stack(self, packages: dict[str, Path], here: Path) -> None:
        db = local_run.Local()
        told = dict(line.split("=", 1) for line in self.supabase("status", "-o", "env").splitlines()
                    if "=" in line)
        self.keys = {
            "MOTION_LOCAL_API_URL": local_run.API,
            "MOTION_LOCAL_MAILPIT_URL": "http://127.0.0.1:55324",
            "MOTION_LOCAL_ANON_KEY": db.anon,
            "MOTION_LOCAL_SERVICE_ROLE_KEY": told["SERVICE_ROLE_KEY"].strip('"'),
        }

        def versions() -> list[str]:
            return db.psql("select version from supabase_migrations.schema_migrations order by 1;").split()

        files = sorted(p.name[:14] for p in (ROOT / "supabase/migrations").glob("*.sql"))
        old = [v for v in files if v <= PREVIOUS_VERSION]
        self.supabase("db", "reset", "--local", "--no-seed", "--version", PREVIOUS_VERSION)
        self.ready()
        self.check(f"clients: the database of the released apps, {len(old)} migrations", versions() == old)
        for one in released():
            self.journey(f"clients: {one['commit'][:8]} makes accounts on it",
                         packages[one["commit"]], one["run_as"], "make", one["commit"][:8])
        self.supabase("migration", "up", "--local")
        self.ready()
        self.check(f"clients: the other {len(files) - len(old)} migrations, with these accounts in place",
                   versions() == files)

        self.warm_up(db)
        first = released()[0]
        package, app = packages[first["commit"]], first["run_as"]
        service = self.stand_in()
        try:
            for one in released():
                self.journey(f"clients: {one['commit'][:8]} ({', '.join(one['apps'])}) with this service",
                             packages[one["commit"]], one["run_as"], "use", one["commit"][:8])
            self.journey("clients: this tree makes accounts", here, "ostinato", "make", "this-tree")
            self.journey("clients: this tree with this service", here, "ostinato", "use", "this-tree")

            self.journey("control 1, accounts", package, app, "make", "control-database")
            db.psql("alter table public.motion_profiles rename column display_name to shown_name;")
            self.ready()
            self.journey("control 1, a renamed column is seen", package, app, "use",
                         "control-database", red=KEEPS, because="42703")
            db.psql("alter table public.motion_profiles rename column shown_name to display_name;")
            self.ready()
        finally:
            service.terminate()
            service.wait()
        self.journey("control 2, accounts", package, app, "make", "control-service")
        service = self.stand_in("purchase-answer")
        try:
            self.journey("control 2, a renamed field of an answer is seen", package, app, "use",
                         "control-service", red=BUYS, because="the client accepts the answer")
        finally:
            service.terminate()
            service.wait()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out-dir", required=True, type=Path)
    parser.add_argument("--part", action="append", choices=PARTS)
    args = parser.parse_args(argv)
    for one in SIGNALS:
        if signal.getsignal(one) is not signal.SIG_IGN:  # as nohup leaves it
            signal.signal(one, stop)
    parts = [p for p in PARTS if p in (args.part or PARTS)]
    out = args.out_dir.resolve()
    try:
        if out.exists():
            raise Refused(f"{out} exists already")
        if git("status", "--porcelain"):
            raise Refused("the tree has changes that are not committed; the result names a commit")
        head = git("rev-parse", "HEAD")
        out.mkdir(parents=True)
        run = Rehearsal(out)
        try:
            for part in parts:
                getattr(run, part)()
        except Refused as error:
            if not run.checks:
                raise
            run.check(f"{part} could start", False, str(error))
        except (local_run.Red, local_run.DatabaseError, subprocess.SubprocessError, OSError) as error:
            run.check("the run came to its end", False, str(error)[-3000:])
        finally:
            for state in out.glob("*.json"):
                state.unlink()  # made-up accounts, but with their sessions
    except Refused as error:
        print(f"REFUSED: {error}", file=sys.stderr)
        return 2
    green = bool(run.checks) and all(c["green"] for c in run.checks)
    result = {"head": head, "parts": parts, "green": green, "checks": run.checks}
    (out / "result.json").write_text(json.dumps(result, indent=1) + "\n", encoding="utf-8")
    print(f"{'GREEN' if green else 'RED'}: {sum(c['green'] for c in run.checks)} of {len(run.checks)} checks, "
          f"{', '.join(parts)}, {head}")
    return 0 if green else 1


if __name__ == "__main__":
    sys.exit(main())
