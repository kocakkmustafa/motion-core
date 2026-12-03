#!/usr/bin/env python3
"""Regenerates the `frozen` part of frozen_consumers.v1.json (OST-CORE-004).

For each frozen app: used_types = CamelCase identifiers in the app's Dart
sources (files that import a motion_* package) that are public types of the
Core packages AT THE APP'S PIN. Core at the pin is read with `git archive`,
so the numbers do not depend on what main looks like today.

Usage (read-only on the apps; writes only the manifest you name):
  python3 tools/consumer_contract/extract_used_types.py --out FILE \
      --app NAME=APP_DIR@PIN [--app ...]
`--keep` loads the existing manifest and only replaces the listed apps.
`--baseline-from-tree STAMP` also (re)writes migration_baseline and the sha256
listing of every migration at or before STAMP from this checkout.
The output holds no absolute paths.
"""
import argparse
import io
import json
import re
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import contract_check as gate  # noqa: E402

CORE_ROOT = Path(__file__).resolve().parents[2]
# Types AND top-level functions/constants: every identifier the app writes that
# is also a public name of the Core packages at the pin.
_CAMEL = re.compile(r"\b[A-Za-z][A-Za-z0-9_]*\b")
SOURCE_DIRS = ("lib", "packages", "test", "integration_test")


def _core_at(pin, target):
    """Extract the Core packages at `pin` into `target` (read-only on the repository)."""
    archive = subprocess.run(
        ["git", "-C", str(CORE_ROOT), "archive", "--format=tar", pin, "packages"],
        check=True,
        capture_output=True,
    ).stdout
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        tar.extractall(target, filter="data")


def _app_sources(app_dir):
    for folder in SOURCE_DIRS:
        for path in sorted((Path(app_dir) / folder).rglob("*.dart")):
            text = path.read_text(encoding="utf-8", errors="replace")
            if "package:motion_" in text:
                yield text


def _identifiers(app_dir):
    """Every word the apps write outside comments (strings are kept: over-capturing is the safe side)."""
    found = set()
    for text in _app_sources(app_dir):
        found |= set(_CAMEL.findall(gate._strip_dart_comments(text)))
    return found


def _code_identifiers(app_dir):
    """Words in real code only: comments AND string contents are blanked (review #7 E-ext)."""
    found = set()
    for text in _app_sources(app_dir):
        found |= set(_CAMEL.findall(gate._dart_code(text)))
    return found


def _braced_body(code, start):
    """The text between the first `{` at or after `start` and its matching `}` ('' if there is none)."""
    open_at = code.find("{", start)
    if open_at < 0:
        return ""
    depth = 0
    for position in range(open_at, len(code)):
        depth += {"{": 1, "}": -1}.get(code[position], 0)
        if depth == 0:
            return code[open_at + 1 : position]
    return code[open_at + 1 :]


# `get name`, `set name`, `name(`, `name<T>(`, `name =` (static field): a public member of an extension.
_MEMBER = re.compile(
    r"\b(?:get|set)[ \t\r\n]+([a-z]\w*)|\b([a-z]\w*)[ \t\r\n]*(?:<[^<>;{}]*>[ \t\r\n]*)?\(|\b([a-z]\w*)[ \t\r\n]*=(?![=>])"
)
_KEYWORDS = frozenset({"if", "for", "while", "switch", "return", "super", "this", "operator", "get", "set", "assert", "catch"})


def _member_names(body):
    """Public member names declared directly in an extension body (method bodies are skipped).

    An over-capture (a parameter-default call, a field type's helper) only adds an extension to the
    used list, which makes the gate stricter, never looser. Operators have no callable name: not covered.
    """
    top, depth = [], 0
    for char in body:
        if char == "{":
            depth += 1
            top.append(" ")
        elif char == "}":
            depth -= 1
            top.append(" ")
        elif depth == 0:
            top.append(char)
    names = set()
    for match in _MEMBER.finditer("".join(top)):
        name = next(group for group in match.groups() if group)
        if name not in _KEYWORDS:
            names.add(name)
    return names


def extension_members(core_root):
    """package -> {public extension name: its member names}, from every lib/**/*.dart of the package.

    Apps call `1.0.mirrored()`, never `MirrorAngles`, so the NAME of an extension is invisible in app code.
    """
    result = {}
    for package in sorted((Path(core_root) / "packages").glob("*")):
        lib = package / "lib"
        if not lib.is_dir():
            continue
        found = {}
        for path in sorted(lib.rglob("*.dart")):
            code = gate._dart_code(path.read_text(encoding="utf-8"))
            for match in gate._DECL_EXTENSION.finditer(code):
                found.setdefault(match.group(1), set()).update(_member_names(_braced_body(code, match.end())))
        result[package.name] = found
    return result


def used_types(core_root, app_dir):
    """package -> sorted names the app uses: a public type/function it writes, or a public extension
    one of whose members it writes (the extension name itself never appears in app code)."""
    declared = gate.declared_types(core_root)
    identifiers = _identifiers(app_dir)
    code_words = _code_identifiers(app_dir)
    members = extension_members(core_root)
    used = {}
    for package, names in sorted(declared.items()):
        hit = set(names & identifiers)
        for extension, own in members.get(package, {}).items():
            if extension in names and own & code_words:
                hit.add(extension)
        if hit:
            used[package] = sorted(hit)
    return used


def extract(app, app_dir, pin):
    with tempfile.TemporaryDirectory() as tmp:
        _core_at(pin, Path(tmp))
        used = used_types(Path(tmp), app_dir)
    return {"app": app, "pin": pin, "used_types": used}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True)
    parser.add_argument("--app", action="append", required=True, help="NAME=APP_DIR@PIN")
    parser.add_argument("--keep", action="store_true")
    parser.add_argument(
        "--baseline-from-tree",
        metavar="STAMP",
        help="set migration_baseline to STAMP and pin every migration at or before it by sha256",
    )
    args = parser.parse_args(argv)
    entries = {}
    out = Path(args.out)
    manifest = json.loads(out.read_text(encoding="utf-8")) if args.keep and out.exists() else {"schema": 1}
    for entry in manifest.get("frozen", []):
        entries[entry["app"]] = entry
    for spec in args.app:
        name, rest = spec.split("=", 1)
        app_dir, pin = rest.rsplit("@", 1)
        entries[name] = extract(name, app_dir, pin)
    manifest["frozen"] = [entries[key] for key in sorted(entries)]
    if args.baseline_from_tree:
        manifest["migration_baseline"] = args.baseline_from_tree
        manifest["baseline_migrations"] = gate.baseline_hashes(CORE_ROOT, args.baseline_from_tree)
    out.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    for entry in manifest["frozen"]:
        total = sum(len(v) for v in entry["used_types"].values())
        print(f"{entry['app']}: pin {entry['pin'][:7]}, {total} used types")
    return 0


if __name__ == "__main__":
    sys.exit(main())
