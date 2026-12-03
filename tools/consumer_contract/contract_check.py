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
     statement. There is NO in-file escape: a deliberate break is a ticket, an
     Orchestration decision and a separate PR that moves the gate baseline.

What it does NOT prove (stays with tools/consumer_matrix.sh, run locally on a
pin bump and attached as evidence): method signatures, constructor parameters,
runtime behavior. See docs/85-GERIYE-UYUM-KAPISI.md.

Usage: python3 tools/consumer_contract/contract_check.py [--root DIR]
           [--manifest FILE] [--check-pins]
Exit: 0 green, 1 violations (one `FAIL:` line each). Stdlib only, offline.
"""
import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

MANIFEST_RELATIVE = Path("tools/consumer_contract/frozen_consumers.v1.json")

_DECL = re.compile(
    r"^[ \t]*(?:(?:abstract|sealed|base|final|interface|mixin)[ \t]+)*"
    r"(?:class|mixin|enum|typedef)[ \t]+([A-Z]\w*)",
    re.M,
)
_DECL_EXTENSION = re.compile(r"^[ \t]*extension[ \t]+(?:type[ \t]+)?([A-Z]\w*)", re.M)
# Top-level (column 0) public functions, getters-as-functions and constants:
# `bool isLessonUnlocked(...)`, `const int motionFreeLessonLimit = 3;`.
_DECL_SYMBOL = re.compile(
    r"^(?!(?:import|export|part|library|class|abstract|sealed|base|interface|mixin|enum|"
    r"typedef|extension|final[ \t]+class|return|if|for|while|switch)\b)(?![@/}])"
    r"(?:(?:const|final|late|var)[ \t]+)*(?:[A-Za-z_][\w<>,.?\[\] \t]*?[ \t]+)?"
    r"([a-z]\w*)[ \t]*(?:\(|=(?!=))",
    re.M,
)
_EXPORT = re.compile(r"^[ \t]*export[ \t]+'([^']+)'([^;]*);", re.M)


def _strip_dart_comments(text):
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    return re.sub(r"(?m)^[ \t]*//.*$", "", text)


def mask_sql(text):
    """Lower-cased SQL where nothing executable hides in comments or quotes.

    Comments (also nested block comments) become a space; string literals
    ('..' with '' escapes, E'..' with backslash escapes) become ''; dollar-quoted
    bodies become $$$$ (a function body is runtime logic, not a migration
    statement; a `do` block stays visible as the `do` keyword); quoted
    identifiers are kept so their names can still be matched.
    """
    out = []
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        pair = text[i : i + 2]
        if pair == "--":
            j = text.find("\n", i)
            i = n if j < 0 else j
            out.append(" ")
        elif pair == "/*":
            depth, i = 1, i + 2
            while i < n and depth:
                if text[i : i + 2] == "/*":
                    depth, i = depth + 1, i + 2
                elif text[i : i + 2] == "*/":
                    depth, i = depth - 1, i + 2
                else:
                    i += 1
            out.append(" ")
        elif c == "'":
            escaped = i > 0 and text[i - 1] in "eE" and (i < 2 or not (text[i - 2].isalnum() or text[i - 2] == "_"))
            j = i + 1
            while j < n:
                if escaped and text[j] == "\\":
                    j += 2
                    continue
                if text[j] == "'":
                    if text[j + 1 : j + 2] == "'":
                        j += 2
                        continue
                    break
                j += 1
            out.append("''")
            i = j + 1
        elif c == '"':
            j = i + 1
            while j < n:
                if text[j] == '"':
                    if text[j + 1 : j + 2] == '"':
                        j += 2
                        continue
                    break
                j += 1
            out.append(text[i : j + 1])
            i = j + 1
        elif c == "$":
            tag = re.match(r"\$(?:[A-Za-z_]\w*)?\$", text[i:])
            if tag:
                close = text.find(tag.group(0), i + len(tag.group(0)))
                out.append("$$$$")
                i = n if close < 0 else close + len(tag.group(0))
            else:
                out.append(c)
                i += 1
        else:
            out.append(c)
            i += 1
    return "".join(out).lower()


def _statements(text):
    return [s.strip() for s in mask_sql(text).split(";") if s.strip()]


def _declared_in_file(path):
    code = _strip_dart_comments(path.read_text(encoding="utf-8"))
    return (
        set(_DECL.findall(code))
        | set(_DECL_EXTENSION.findall(code))
        | set(_DECL_SYMBOL.findall(code))
    )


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
    """`name`, `public.name`, `"public"."name"`; case already folded by mask_sql."""
    return r"(?:\"?public\"?\s*\.\s*)?\"?" + re.escape(name) + r"\"?(?![\w])"


def check_server_contract(root, manifest):
    contract = manifest["server_contract"]
    sql = [(m.name, _statements(m.read_text(encoding="utf-8"))) for m in _migrations(root)]
    problems = []

    for table in contract["tables"]:
        ident = _ident(table)
        created = False
        for name, statements in sql:
            for stmt in statements:
                if re.match(r"create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?" + ident, stmt):
                    created = True
                if re.match(r"drop\s+table\b", stmt) and re.search(ident, stmt):
                    problems.append(f"table {table} is dropped in {name}")
                alter = re.match(r"alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?" + ident + r"(.*)", stmt, re.S)
                if alter:
                    body = alter.group(1)
                    if re.search(r"\brename\s+to\b", body):
                        problems.append(f"table {table} is renamed in {name}")
                    if re.search(
                        r"\bdrop\s+(?:column\s+)?(?!not\s+null\b|default\b|constraint\b|identity\b|expression\b)\"?\w+"
                        r"|\brename\s+(?:column\s+)?\"?\w+\"?\s+to\b",
                        body,
                    ):
                        problems.append(f"a column of table {table} is dropped or renamed in {name}")
        if not created:
            problems.append(f"table {table} is listed in the server contract but no migration creates it")

    for rpc in contract["rpcs"]:
        ident = _ident(rpc)
        state = None
        for _, statements in sql:
            for stmt in statements:
                if re.match(r"create\s+(?:or\s+replace\s+)?function\s+" + ident + r"\s*\(", stmt):
                    state = "present"
                elif re.match(r"drop\s+function\s+(?:if\s+exists\s+)?" + ident + r"\s*\(", stmt):
                    state = "absent"
                elif re.match(r"alter\s+function\s+" + ident + r"\s*\([^)]*\)\s+(?:rename\s+to|set\s+schema)\b", stmt):
                    state = "absent"
        if state != "present":
            problems.append(f"rpc {rpc} does not exist after the last migration")

    for function in contract["edge_functions"]:
        if not (Path(root) / "supabase" / "functions" / function / "index.ts").is_file():
            problems.append(f"edge function {function} has no supabase/functions/{function}/index.ts")
    return problems


# Statement-level (masked SQL, split on top-level `;`). Every `drop` is a break,
# including policy/index/trigger: the contract only grows.
_DESTRUCTIVE = (
    ("drop", r"drop\b"),
    ("rename", r"alter\b.*\brename\b"),
    ("alter table drop", r"alter\s+table\b.*\bdrop\b"),
    ("column type change", r"alter\s+table\b.*\balter\s+column\b.*\btype\b"),
    ("set not null", r"alter\s+table\b.*\bset\s+not\s+null\b"),
    ("disable row level security", r"alter\s+table\b.*\b(?:disable|no\s+force)\s+row\s+level\s+security\b"),
    ("detach partition", r"alter\s+table\b.*\bdetach\s+partition\b"),
    ("set schema", r"alter\b.*\bset\s+schema\b"),
    ("revoke", r"revoke\b"),
    ("delete", r"delete\s+from\b"),
    ("truncate", r"truncate\b"),
    ("dynamic sql (do/execute)", r"(?:do|execute)\b"),
)


def _destructive_labels(root, manifest, statements):
    tables = manifest["server_contract"]["tables"]
    labels = []
    for stmt in statements:
        for label, pattern in _DESTRUCTIVE:
            if re.match(pattern, stmt, re.S) and label not in labels:
                labels.append(label)
        for table in tables:
            if re.match(r"update\s+(?:only\s+)?" + _ident(table), stmt) and "rewrite of a contract table" not in labels:
                labels.append("rewrite of a contract table")
    return labels


def _stamp(migration):
    return migration.name.split("_", 1)[0]


def _new_migrations(root, manifest):
    baseline = manifest["migration_baseline"]
    return [m for m in _migrations(root) if _stamp(m) > baseline]


def baseline_hashes(root, baseline):
    """name -> sha256 of every migration at or before the baseline stamp."""
    return {
        m.name: hashlib.sha256(m.read_bytes()).hexdigest()
        for m in _migrations(root)
        if _stamp(m) <= baseline
    }


def check_baseline_migrations(root, manifest):
    """Applied migrations are immutable: edit, delete or a backdated file is red."""
    baseline = manifest["migration_baseline"]
    listed = manifest["baseline_migrations"]
    present = {m.name: m for m in _migrations(root)}
    problems = []
    for name, digest in sorted(listed.items()):
        if name.split("_", 1)[0] > baseline:
            problems.append(f"baseline listing names {name}, which is newer than the baseline {baseline}")
        elif name not in present:
            problems.append(f"baseline migration {name} is missing")
        elif hashlib.sha256(present[name].read_bytes()).hexdigest() != digest:
            problems.append(f"baseline migration {name} changed after it was applied (migrations are immutable)")
    for name, migration in sorted(present.items()):
        if _stamp(migration) <= baseline and name not in listed:
            problems.append(
                f"migration {name} is at or before the baseline stamp {baseline} but not in the baseline listing "
                "(backdated or unregistered)"
            )
    return problems


def check_new_migrations(root, manifest):
    """No in-file escape: a comment cannot excuse a destructive statement."""
    problems = []
    for migration in _new_migrations(root, manifest):
        labels = _destructive_labels(root, manifest, _statements(migration.read_text(encoding="utf-8")))
        if labels:
            problems.append(
                f"new migration {migration.name} is destructive ({', '.join(labels)}); "
                "make it additive; a deliberate break needs a ticket, an Orchestration decision and a "
                "separate PR that moves migration_baseline (docs/85-GERIYE-UYUM-KAPISI.md)"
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
    listing = manifest.get("baseline_migrations")
    if not isinstance(listing, dict) or not listing:
        problems.append("baseline_migrations is empty, applied migrations would not be pinned")
    elif not all(re.fullmatch(r"[0-9a-f]{64}", str(digest)) for digest in listing.values()):
        problems.append("baseline_migrations holds a value that is not a sha256")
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
    problems += check_baseline_migrations(root, manifest)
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
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        print(f"FAIL: manifest or tree unreadable ({type(error).__name__}: {error})")
        return 1
    for problem in problems:
        print(f"FAIL: {problem}")
    if problems:
        print(f"consumer contract: {len(problems)} violation(s)")
        return 1
    print(f"consumer contract OK: {summary(Path(args.root), manifest)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
