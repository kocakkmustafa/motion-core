#!/usr/bin/env python3
"""OST-CORE-004: backward-compatibility gate for the frozen consumer apps.

Four apps are frozen on an older Core pin and must keep working against any
Core change that lands on main. This gate fails a Core PR when:

  1. a public type that a frozen app uses is no longer exported
     (names come from frozen_consumers.v1.json, extracted from the apps by
     extract_used_types.py at their pin);
  2. the server contract the client packages depend on shrinks: a table is
     dropped / renamed / loses a column, an RPC is dropped and not recreated,
     an edge function directory is gone;
  3. a NEW migration (newer than the manifest baseline) contains a destructive
     statement without a `-- compat-break-ok: <TICKET>` marker.

What it does NOT prove (stays with tools/consumer_matrix.sh, run locally on a
pin bump and attached as evidence): method signatures, constructor parameters,
runtime behavior. See docs/85-GERIYE-UYUM-KAPISI.md.

Usage: python3 tools/consumer_contract/contract_check.py [--root DIR]
           [--manifest FILE] [--check-pins]
Exit: 0 green, 1 violations (one `FAIL:` line each). Stdlib only, offline.
"""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

MANIFEST_RELATIVE = Path("tools/consumer_contract/frozen_consumers.v1.json")
# Escape marker: only a whole-line `--` comment inside a migration file, with a
# real ticket id (OST-123 or OST-CORE-004; leading zeros fine, an all-zero
# number or a placeholder is not). Anything
# else that mentions compat-break-ok is a malformed marker and fails the gate.
MARKER_WORD = "compat-break-ok"
MARKER_LINE = re.compile(
    r"^[ \t]*--[ \t]*compat-break-ok:[ \t]*(OST-(?:CORE-)?(?!0+(?![0-9]))[0-9]{1,4})(?![0-9A-Za-z-])(?:[ \t].*)?$",
    re.M,
)

_DECL = re.compile(
    r"^[ \t]*(?:(?:abstract|sealed|base|final|interface|mixin)[ \t]+)*"
    r"(?:class|mixin|enum|typedef)[ \t]+([A-Z]\w*)",
    re.M,
)
_DECL_EXTENSION = re.compile(r"^[ \t]*extension[ \t]+(?:type[ \t]+)?([A-Z]\w*)", re.M)
_EXPORT = re.compile(r"^[ \t]*export[ \t]+'([^']+)'([^;]*);", re.M)


def _strip_dart_comments(text):
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    return re.sub(r"(?m)^[ \t]*//.*$", "", text)


def _strip_sql_comments(text):
    text = re.sub(r"/\*.*?\*/", " ", text, flags=re.S)
    return re.sub(r"--[^\n]*", " ", text)


def _declared_in_file(path):
    code = _strip_dart_comments(path.read_text(encoding="utf-8"))
    return set(_DECL.findall(code)) | set(_DECL_EXTENSION.findall(code))


def _library_names(path, seen):
    """Public type names of one library file plus what it re-exports."""
    path = path.resolve()
    if path in seen or not path.is_file():
        return set()
    seen.add(path)
    names = _declared_in_file(path)
    code = _strip_dart_comments(path.read_text(encoding="utf-8"))
    for target, combinators in _EXPORT.findall(code):
        if target.startswith("package:") or target.startswith("dart:"):
            continue
        exported = _library_names(path.parent / target, seen)
        show = re.search(r"\bshow\b([^;]*?)(?:\bhide\b|$)", combinators)
        hide = re.search(r"\bhide\b([^;]*?)(?:\bshow\b|$)", combinators)
        if show:
            exported &= set(re.findall(r"\w+", show.group(1)))
        if hide:
            exported -= set(re.findall(r"\w+", hide.group(1)))
        names |= exported
    return names


def declared_types(root):
    """package -> public type names reachable from lib/*.dart barrels."""
    result = {}
    for package in sorted((Path(root) / "packages").glob("*")):
        lib = package / "lib"
        if not lib.is_dir():
            continue
        names = set()
        for barrel in sorted(lib.glob("*.dart")):
            names |= _library_names(barrel, set())
        result[package.name] = names
    return result


def check_surface(root, manifest):
    declared = declared_types(root)
    problems = []
    for entry in manifest["frozen"]:
        for package, used in sorted(entry["used_types"].items()):
            have = declared.get(package, set())
            for name in sorted(used):
                if name not in have:
                    problems.append(
                        f"frozen app '{entry['app']}' (pin {entry['pin'][:7]}) uses "
                        f"{package}.{name}, which is no longer exported"
                    )
    return problems


def _migrations(root):
    folder = Path(root) / "supabase" / "migrations"
    return sorted(folder.glob("*.sql")) if folder.is_dir() else []


def _ident(name):
    return r"(?:public\.)?\"?" + re.escape(name) + r"\"?"


def check_server_contract(root, manifest):
    contract = manifest["server_contract"]
    sql = [(m.name, _strip_sql_comments(m.read_text(encoding="utf-8")).lower()) for m in _migrations(root)]
    problems = []

    for table in contract["tables"]:
        ident = _ident(table)
        created = False
        for name, text in sql:
            if re.search(r"create\s+table\s+(?:if\s+not\s+exists\s+)?" + ident + r"\b", text):
                created = True
            if re.search(r"drop\s+table\s+(?:if\s+exists\s+)?" + ident + r"\b", text):
                problems.append(f"table {table} is dropped in {name}")
            for body in re.findall(
                r"alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?" + ident + r"\b([^;]*)", text
            ):
                if re.search(r"\brename\s+to\b", body):
                    problems.append(f"table {table} is renamed in {name}")
                if re.search(r"\bdrop\s+column\b|\brename\s+column\b", body):
                    problems.append(f"a column of table {table} is dropped or renamed in {name}")
        if not created:
            problems.append(f"table {table} is listed in the server contract but no migration creates it")

    for rpc in contract["rpcs"]:
        ident = _ident(rpc)
        state = None
        for _, text in sql:
            events = [(m.start(), "present") for m in re.finditer(
                r"create\s+(?:or\s+replace\s+)?function\s+" + ident + r"\s*\(", text)]
            events += [(m.start(), "absent") for m in re.finditer(
                r"drop\s+function\s+(?:if\s+exists\s+)?" + ident + r"\s*\(", text)]
            for _, kind in sorted(events):
                state = kind
        if state != "present":
            problems.append(f"rpc {rpc} does not exist after the last migration")

    for function in contract["edge_functions"]:
        if not (Path(root) / "supabase" / "functions" / function / "index.ts").is_file():
            problems.append(f"edge function {function} has no supabase/functions/{function}/index.ts")
    return problems


_DESTRUCTIVE = (
    ("drop table", r"\bdrop\s+table\b"),
    ("drop column", r"\balter\s+table\b[^;]*\bdrop\s+column\b"),
    ("rename", r"\balter\s+table\b[^;]*\brename\b"),
    ("column type change", r"\balter\s+table\b[^;]*\balter\s+column\b[^;]*\btype\b"),
    ("set not null", r"\balter\s+table\b[^;]*\bset\s+not\s+null\b"),
    ("drop constraint", r"\balter\s+table\b[^;]*\bdrop\s+constraint\b"),
    ("drop function", r"\bdrop\s+function\b"),
    ("drop schema/view/type", r"\bdrop\s+(?:schema|view|materialized\s+view|type)\b"),
    ("truncate", r"\btruncate\b"),
)


def _new_migrations(root, manifest):
    baseline = manifest["migration_baseline"]
    return [m for m in _migrations(root) if m.name[: len(baseline)] > baseline]


def acknowledged_breaks(root, manifest):
    """(migration name, ticket) for every valid escape marker in a new migration."""
    found = []
    for migration in _new_migrations(root, manifest):
        for ticket in MARKER_LINE.findall(migration.read_text(encoding="utf-8")):
            found.append((migration.name, ticket))
    return found


def check_new_migrations(root, manifest):
    problems = []
    for migration in _new_migrations(root, manifest):
        raw = migration.read_text(encoding="utf-8")
        valid = len(MARKER_LINE.findall(raw))
        if raw.count(MARKER_WORD) != valid:
            problems.append(
                f"new migration {migration.name} has a malformed '{MARKER_WORD}' marker; "
                f"use a whole-line '-- {MARKER_WORD}: OST-<n>' or 'OST-CORE-<n>' comment with a real ticket"
            )
            continue
        if valid:
            continue
        text = _strip_sql_comments(raw).lower()
        hits = [label for label, pattern in _DESTRUCTIVE if re.search(pattern, text, re.S)]
        if hits:
            problems.append(
                f"new migration {migration.name} is destructive ({', '.join(hits)}); "
                f"make it additive or add '-- {MARKER_WORD}: <TICKET>' with the reason"
            )
    return problems


def pin_is_ancestor(repo, sha):
    result = subprocess.run(
        ["git", "-C", str(repo), "merge-base", "--is-ancestor", sha, "HEAD"],
        capture_output=True,
        text=True,
    )
    return result.returncode == 0


def check_pins(root, manifest):
    problems = []
    for entry in manifest["frozen"]:
        if not pin_is_ancestor(root, entry["pin"]):
            problems.append(
                f"frozen app '{entry['app']}' pin {entry['pin'][:7]} is not an ancestor of HEAD "
                "(history rewritten or shallow checkout)"
            )
    return problems


def load_manifest(root, path=None):
    manifest_path = Path(path) if path else Path(root) / MANIFEST_RELATIVE
    return json.loads(manifest_path.read_text(encoding="utf-8"))


def check_not_vacuous(root, manifest):
    """A gate that checks nothing looks exactly like a gate that passes."""
    problems = []
    if manifest.get("schema") != 1:
        problems.append("manifest schema is not 1")
    frozen = manifest.get("frozen") or []
    if not frozen:
        problems.append("manifest lists no frozen app")
    for entry in frozen:
        if not re.fullmatch(r"[0-9a-f]{40}", str(entry.get("pin", ""))):
            problems.append(f"frozen app '{entry.get('app')}' has no full 40-hex pin")
        used = entry.get("used_types") or {}
        if not used or not all(used.values()):
            problems.append(f"frozen app '{entry.get('app')}' lists no used type")
    contract = manifest.get("server_contract") or {}
    for key in ("tables", "rpcs", "edge_functions"):
        if not contract.get(key):
            problems.append(f"server_contract.{key} is empty")
    if not re.fullmatch(r"[0-9]{14}", str(manifest.get("migration_baseline", ""))):
        problems.append("migration_baseline is not a 14-digit migration version")
    if not _migrations(root):
        problems.append("no migration file found, the server contract checked nothing")
    if not declared_types(root):
        problems.append("no Core package found, the type surface checked nothing")
    return problems


def summary(root, manifest):
    types = {(p, n) for e in manifest["frozen"] for p, v in e["used_types"].items() for n in v}
    contract = manifest["server_contract"]
    return (
        f"{len(manifest['frozen'])} frozen apps, {len(types)} used types, "
        f"{len(contract['tables'])} tables, {len(contract['rpcs'])} rpcs, "
        f"{len(contract['edge_functions'])} edge functions, "
        f"{len(_migrations(root))} migrations ({len(_new_migrations(root, manifest))} new)"
    )


def run_all(root, manifest, pins=False):
    problems = check_not_vacuous(root, manifest)
    if problems:
        return problems
    problems = check_surface(root, manifest)
    problems += check_server_contract(root, manifest)
    problems += check_new_migrations(root, manifest)
    if pins:
        problems += check_pins(root, manifest)
    return problems


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", default=str(Path(__file__).resolve().parents[2]))
    parser.add_argument("--manifest")
    parser.add_argument("--check-pins", action="store_true")
    args = parser.parse_args(argv)
    try:
        manifest = load_manifest(args.root, args.manifest)
        problems = run_all(Path(args.root), manifest, pins=args.check_pins)
        acks = acknowledged_breaks(Path(args.root), manifest) if not check_not_vacuous(Path(args.root), manifest) else []
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        print(f"FAIL: manifest or tree unreadable ({type(error).__name__}: {error})")
        return 1
    # Every escape marker in use is visible in the CI log, even when it passes.
    for name, ticket in acks:
        print(f"ACK: {name} carries {MARKER_WORD}: {ticket} (a reviewed break of the frozen-app contract)")
    for problem in problems:
        print(f"FAIL: {problem}")
    if problems:
        print(f"consumer contract: {len(problems)} violation(s)")
        return 1
    print(f"consumer contract OK: {summary(Path(args.root), manifest)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
