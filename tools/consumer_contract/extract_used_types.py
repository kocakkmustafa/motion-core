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
    archive = subprocess.run(
        ["git", "-C", str(CORE_ROOT), "archive", "--format=tar", pin, "packages"],
        check=True,
        capture_output=True,
    ).stdout
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        tar.extractall(target, filter="data")
    return gate.declared_types(target)


def _identifiers(app_dir):
    found = set()
    for folder in SOURCE_DIRS:
        for path in (Path(app_dir) / folder).rglob("*.dart"):
            text = path.read_text(encoding="utf-8", errors="replace")
            if "package:motion_" not in text:
                continue
            found |= set(_CAMEL.findall(gate._strip_dart_comments(text)))
    return found


def extract(app, app_dir, pin):
    with tempfile.TemporaryDirectory() as tmp:
        declared = _core_at(pin, Path(tmp))
    identifiers = _identifiers(app_dir)
    used = {}
    for package, names in sorted(declared.items()):
        hit = sorted(names & identifiers)
        if hit:
            used[package] = hit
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
