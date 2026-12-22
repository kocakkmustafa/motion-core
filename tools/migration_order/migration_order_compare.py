#!/usr/bin/env python3
"""O2-021 migration-order proof: comparison half (standard library only).

The shell driver `migration_order_proof.sh` builds two local databases on the
disposable local Supabase stack and writes their dumps and catalog
inventories into one output directory:

  path A "empty":    empty database -> every migration in order
  path B "upgrade":  migrations up to the previous version (the last migration
                     the frozen apps' Core pins know), synthetic sample rows,
                     then the remaining migrations

This module reads that directory and decides:

  1. normalized pg_dump of A == normalized pg_dump of B (0 differing lines)
  2. catalog inventory of A == inventory of B (tables, columns, constraints,
     indexes, policies, functions, triggers, grants, default privileges)
  3. the sample rows survive the remaining migrations (same fingerprint)
  4. the old contract still holds: every table, column and client-callable
     function in `public` at the previous version exists in the final schema
     with the same type / signature / return type, no old column became NOT
     NULL, and the frozen server contract (tables + RPC) is present
  5. the comparison is not blind: each negative control (B plus one extra
     index, then plus one extra grant) changes both the dump and the
     inventory against the state just before it
  6. applied migration versions: A = all files, B = previous set then all
  7. SQL tests: every supabase/tests/*.sql file passes on A and on B
  8. the consumer contract gate output and its files are unchanged

`report` prints PASS/FAIL lines, writes evidence.json and exits 0 only when
every check passes. `previous-version` derives the previous version from the
frozen pins in tools/consumer_contract/frozen_consumers.v1.json via git.
"""
from __future__ import annotations

import argparse
import difflib
import json
import re
import subprocess
import sys
from pathlib import Path

# The previous version chosen for O2-021: the last migration every frozen
# app's Core pin contains (all four pins: 11 files, last 20261029120000; also
# the live migration count read on 2026-12-01). `previous-version` re-derives
# it from git and the proof fails if a pin moves without this line moving.
PREVIOUS_VERSION = "20261029120000"
PREVIOUS_COUNT = 11

MIGRATION_RE = re.compile(r"^(\d{14})_[A-Za-z0-9_]+\.sql$")

# Lines a schema-only pg_dump prints that are not schema: comments, session
# settings, and the per-run random key of pg_dump's \restrict guard.
_DUMP_NOISE = (
    re.compile(r"^--"),
    re.compile(r"^\\(un)?restrict\b"),
    re.compile(r"^SET "),
    re.compile(r"^SELECT pg_catalog\.set_config\("),
)


def normalize_dump(text: str) -> list[str]:
    out = []
    for line in text.splitlines():
        line = line.rstrip()
        if not line or any(p.match(line) for p in _DUMP_NOISE):
            continue
        out.append(line)
    return out


def read_lines(path: Path) -> list[str]:
    return [l for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]


def diff(a: list[str], b: list[str], a_name: str, b_name: str) -> list[str]:
    return list(difflib.unified_diff(a, b, a_name, b_name, lineterm="", n=0))


def changed_line_count(d: list[str]) -> int:
    return sum(1 for l in d if l[:1] in "+-" and not l.startswith(("+++", "---")))


def inventory_counts(lines: list[str], schema: str | None = None) -> dict[str, int]:
    counts: dict[str, int] = {}
    for line in lines:
        kind, ident, _ = (line.split("|", 2) + ["", ""])[:3]
        if kind == "acl":
            ident = ident.split(" ", 1)[1] if " " in ident else ident
        if schema is not None and not ident.startswith(schema + "."):
            continue
        counts[kind] = counts.get(kind, 0) + 1
    return dict(sorted(counts.items()))


def _parse(lines: list[str]) -> dict[str, dict[str, str]]:
    by_kind: dict[str, dict[str, str]] = {}
    for line in lines:
        parts = line.split("|", 2)
        if len(parts) != 3:
            continue
        by_kind.setdefault(parts[0], {})[parts[1]] = parts[2]
    return by_kind


def _columns(inv: dict[str, dict[str, str]], schema: str) -> dict[tuple[str, str], str]:
    """(table, column) -> type for live columns of `schema`."""
    out = {}
    for ident, val in inv.get("column", {}).items():
        rel_and_num, _, name = ident.partition(" ")
        if name == "(dropped)" or not rel_and_num.startswith(schema + "."):
            continue
        table = rel_and_num.rsplit(".", 1)[0]
        out[(table, name)] = val.split(" default=")[0]  # "<type> notnull=<bool>"
    return out


def additive_problems(prev: list[str], final: list[str], schema: str = "public") -> list[str]:
    """What the previous version had in `schema` and the final one lost."""
    p, f = _parse(prev), _parse(final)
    problems = []
    for ident in sorted(p.get("relation", {})):
        if ident.startswith(schema + ".") and ident not in f.get("relation", {}):
            problems.append(f"relation {ident} is gone")
    fcols = _columns(f, schema)
    for (table, col), typ in sorted(_columns(p, schema).items()):
        if (table, col) not in fcols:
            problems.append(f"column {table}.{col} is gone")
        else:
            (ptype, _, pnn), (ftype, _, fnn) = typ.partition(" notnull="), fcols[(table, col)].partition(" notnull=")
            if ftype != ptype:
                problems.append(f"column {table}.{col} changed type {ptype} -> {ftype}")
            if pnn == "false" and fnn == "true":
                problems.append(f"column {table}.{col} became NOT NULL (old writers may fail)")
    for ident in client_callable_functions(prev, schema):
        if ident not in f.get("function", {}):
            problems.append(f"client-callable function {ident} is gone (signature changed or dropped)")
            continue
        old, new = (_returns(x["function"].get(ident, "")) for x in (p, f))
        if old != new:
            problems.append(f"client-callable function {ident} changed return type {old} -> {new}")
    return problems


def _returns(definition: str) -> str:
    m = re.search(r" returns=(.*?) lang=", definition)
    return m.group(1) if m else ""


# An ACL item that lets a client role (or everyone) execute: "anon=X/...",
# "authenticated=X/...", or the PUBLIC form "=X/...".
_CLIENT_EXECUTE = re.compile(r"(?:^|,)(?:anon|authenticated)?=[A-Za-z*]*X")


def client_callable_functions(inv_lines: list[str], schema: str = "public") -> list[str]:
    """Functions of `schema` that anon/authenticated/PUBLIC may execute.

    Only these are part of what a frozen client can call. A server-only
    function (execute revoked from the client roles) may change its
    signature in a later migration, as 20261117100000 does with
    motion_store_age_declaration; its callers are in the same migrations,
    and the A == B comparison still covers its final form."""
    inv = _parse(inv_lines)
    out = []
    for ident, acl in inv.get("acl", {}).items():
        if not ident.startswith("function "):
            continue
        fn = ident.split(" ", 1)[1]
        # A NULL proacl ("-") means the default: PUBLIC may execute.
        if fn.startswith(schema + ".") and (acl == "-" or _CLIENT_EXECUTE.search(acl)):
            out.append(fn)
    return sorted(out)


def server_contract_problems(final: list[str], contract: dict, schema: str = "public") -> list[str]:
    inv = _parse(final)
    rels = inv.get("relation", {})
    funcs = {k.split("(")[0] for k in inv.get("function", {})}
    problems = [f"contract table {t} missing" for t in contract.get("tables", []) if f"{schema}.{t}" not in rels]
    problems += [f"contract rpc {r} missing" for r in contract.get("rpcs", []) if f"{schema}.{r}" not in funcs]
    if not contract.get("tables") or not contract.get("rpcs"):
        problems.append("server contract list is empty (no silent green)")
    return problems


def migration_versions(root: Path) -> list[str]:
    names = sorted(p.name for p in (root / "supabase" / "migrations").glob("*.sql"))
    bad = [n for n in names if not MIGRATION_RE.match(n)]
    if bad:
        raise ValueError(f"unexpected migration file names: {bad}")
    return [n[:14] for n in names]


def _git(root: Path, *args: str) -> str:
    r = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise ValueError(f"git {' '.join(args[:2])} failed ({r.stderr.strip()[:200]}); "
                         "if a pin is missing, the clone is shallow (CI: actions/checkout with fetch-depth: 0)")
    return r.stdout


def derive_previous_version(root: Path) -> tuple[str, dict[str, str]]:
    """Last migration known to every frozen pin (min over pins of the pin's max).

    Also requires that each pin's migration files up to that version are
    byte-identical (same git blob) to the files in this tree, so path B
    applies exactly what the frozen apps were built against."""
    manifest = json.loads((root / "tools/consumer_contract/frozen_consumers.v1.json").read_text(encoding="utf-8"))
    per_pin: dict[str, str] = {}
    pin_blobs: dict[str, dict[str, str]] = {}
    for app in manifest["frozen"]:
        pin = app["pin"]
        if not re.fullmatch(r"[0-9a-f]{40}", pin):
            raise ValueError(f"bad pin for {app.get('app')}")
        blobs = {}
        for line in _git(root, "ls-tree", pin, "supabase/migrations/").splitlines():
            meta, _, path = line.partition("\t")
            name = Path(path).name
            if MIGRATION_RE.match(name):
                blobs[name] = meta.split()[2]
        if not blobs:
            raise ValueError(f"pin {pin} has no migrations")
        per_pin[app["app"]] = max(blobs)[:14]
        pin_blobs[app["app"]] = blobs
    if not per_pin:
        raise ValueError("no frozen apps in the manifest")
    version = min(per_pin.values())
    tree = sorted(p.name for p in (root / "supabase" / "migrations").glob("*.sql") if p.name[:14] <= version)
    tree_blobs = dict(zip(tree, _git(root, "hash-object", *[f"supabase/migrations/{n}" for n in tree]).split())) if tree else {}
    for app, blobs in sorted(pin_blobs.items()):
        known = {n: b for n, b in blobs.items() if n[:14] <= version}
        if known != tree_blobs:
            raise ValueError(f"pin of {app}: migrations up to {version} differ from this tree "
                             f"(names or content); path B would not apply what the frozen app knows")
    return version, per_pin


def _fingerprint(path: Path) -> list[str]:
    return [l for l in read_lines(path) if l.startswith("fp|")]


def _sql_results(path: Path) -> list[str]:
    return [l for l in read_lines(path) if l.startswith(("PASS", "FAIL"))]


def report(out_dir: Path, root: Path) -> int:
    results: list[tuple[bool, str]] = []
    ev: dict = {"previous_version": PREVIOUS_VERSION}

    def check(ok: bool, msg: str) -> None:
        results.append((ok, msg))
        print(("PASS  " if ok else "FAIL  ") + msg)

    files = migration_versions(root)
    prev_files = [v for v in files if v <= PREVIOUS_VERSION]
    ev["migration_files"] = len(files)
    for name, want in (("a-versions.txt", files), ("b-prev-versions.txt", prev_files), ("b-versions.txt", files)):
        got = read_lines(out_dir / name)
        check(got == want, f"applied versions {name}: {len(got)} (want {len(want)}, identical list)")
    check(len(prev_files) == PREVIOUS_COUNT, f"previous version {PREVIOUS_VERSION} = {len(prev_files)} migrations (want {PREVIOUS_COUNT})")

    dump_a = normalize_dump((out_dir / "a-dump.sql").read_text(encoding="utf-8"))
    dump_b = normalize_dump((out_dir / "b-dump.sql").read_text(encoding="utf-8"))
    d = diff(dump_a, dump_b, "empty-chain", "upgrade-chain")
    (out_dir / "dump.diff").write_text("\n".join(d) + "\n", encoding="utf-8")
    ev["dump_lines"] = {"a": len(dump_a), "b": len(dump_b), "diff_changed_lines": changed_line_count(d)}
    check(bool(dump_a) and not d, f"schema dump diff: {changed_line_count(d)} changed lines ({len(dump_a)} normalized lines each)")

    inv_a, inv_b = read_lines(out_dir / "a-inventory.txt"), read_lines(out_dir / "b-inventory.txt")
    d = diff(inv_a, inv_b, "empty-chain", "upgrade-chain")
    (out_dir / "inventory.diff").write_text("\n".join(d) + "\n", encoding="utf-8")
    ev["inventory"] = {
        "all_schemas": inventory_counts(inv_a),
        "public": inventory_counts(inv_a, "public"),
        "diff_changed_lines": changed_line_count(d),
    }
    check(bool(inv_a) and not d, f"catalog inventory diff: {changed_line_count(d)} changed lines ({len(inv_a)} objects each; public: {inventory_counts(inv_a, 'public')})")

    fp_before, fp_after = _fingerprint(out_dir / "b-sample-before.txt"), _fingerprint(out_dir / "b-sample-after.txt")
    rows = sum(int(l.split("|")[2]) for l in fp_before) if fp_before else 0
    ev["sample"] = {"tables": len(fp_before), "rows": rows, "fingerprint_equal": fp_before == fp_after}
    cleaned = read_lines(out_dir / "b-sample-cleanup.txt")
    ev["sample"]["left_after_cleanup"] = cleaned
    check(len(fp_before) >= 8 and all(l.split("|")[2] != "0" for l in fp_before) and fp_before == fp_after,
          f"sample survives the remaining migrations: {len(fp_before)} tables, {rows} rows, fingerprint {'equal' if fp_before == fp_after else 'DIFFERENT'}")
    check(cleaned == ["left|0"], f"sample removed before the SQL tests (rows left: {cleaned})")

    prev_inv = read_lines(out_dir / "b-prev-inventory.txt")
    probs = additive_problems(prev_inv, inv_b)
    ev["additive_problems"] = probs
    ev["client_callable_functions_previous"] = client_callable_functions(prev_inv)
    check(bool(prev_inv) and bool(ev["client_callable_functions_previous"]) and not probs,
          f"previous-version public schema kept (tables, column types, no new NOT NULL, "
          f"{len(ev['client_callable_functions_previous'])} client-callable function signatures): {len(probs)} lost"
          + (f": {probs}" if probs else ""))
    contract = json.loads((root / "tools/consumer_contract/frozen_consumers.v1.json").read_text(encoding="utf-8"))["server_contract"]
    for label, inv in (("previous", prev_inv), ("final", inv_b)):
        probs = server_contract_problems(inv, contract)
        check(not probs, f"frozen server contract present at {label} version ({len(contract['tables'])} tables, {len(contract['rpcs'])} rpc)" + (f": {probs}" if probs else ""))

    ev["negative_control"] = {}
    prev_dump, prev_inv = dump_b, inv_b
    for stem, what in (("b-negative", "one extra index"), ("b-negative2", "one extra grant")):
        neg_dump = normalize_dump((out_dir / f"{stem}-dump.sql").read_text(encoding="utf-8"))
        neg_inv = read_lines(out_dir / f"{stem}-inventory.txt")
        # Each control is compared with the state just before it, so the
        # second one is seen on its own, not through the first.
        n_dump = changed_line_count(diff(prev_dump, neg_dump, "before", stem))
        n_inv = changed_line_count(diff(prev_inv, neg_inv, "before", stem))
        ev["negative_control"][what] = {"dump_changed_lines": n_dump, "inventory_changed_lines": n_inv}
        check(n_dump > 0 and n_inv > 0, f"negative control ({what}) is seen: dump {n_dump}, inventory {n_inv} changed lines")
        prev_dump, prev_inv = neg_dump, neg_inv

    n_tests = len(list((root / "supabase" / "tests").glob("*.sql")))
    for name in ("a-sql-tests.txt", "b-sql-tests.txt"):
        res = _sql_results(out_dir / name)
        passed = sum(1 for l in res if l.startswith("PASS"))
        check(n_tests >= 1 and passed == n_tests == len(res), f"sql tests {name}: {passed}/{n_tests} files PASS")

    before, after = read_lines(out_dir / "contract-before.txt"), read_lines(out_dir / "contract-after.txt")
    check(bool(before) and before == after and (out_dir / "contract-rc.txt").read_text().split() == ["0", "0"],
          "consumer contract gate: exit 0 before and after, output and file hashes unchanged")

    ev["results"] = [{"ok": ok, "check": msg} for ok, msg in results]
    (out_dir / "evidence.json").write_text(json.dumps(ev, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    failed = sum(1 for ok, _ in results if not ok)
    print(("OK: " if not failed else "FAIL: ") + f"{len(results) - failed}/{len(results)} checks passed")
    return 0 if not failed else 1


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["report", "previous-version"])
    ap.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    ap.add_argument("--out-dir", type=Path)
    args = ap.parse_args(argv)
    if args.command == "previous-version":
        version, per_pin = derive_previous_version(args.root)
        for app, v in sorted(per_pin.items()):
            print(f"pin {app}: last migration {v}")
        if version != PREVIOUS_VERSION:
            print(f"FAIL  derived previous version {version} != PREVIOUS_VERSION {PREVIOUS_VERSION} (a pin moved: update the doc and constant)")
            return 1
        print(f"PASS  previous version {version} (every frozen pin knows it)")
        return 0
    if args.out_dir is None:
        ap.error("report needs --out-dir")
    return report(args.out_dir, args.root)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
