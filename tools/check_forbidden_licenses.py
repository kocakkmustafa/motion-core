#!/usr/bin/env python3
"""Forbidden-license gate for Motion Core dependencies (OST-135, decision D-6).

Stdlib only, no network. For one package it reads the resolved
`.dart_tool/package_config.json` (written by `dart pub get` / `flutter pub get`),
finds the LICENSE text of every THIRD-PARTY package it resolves and fails when a
text belongs to a forbidden family: GPL, AGPL, LGPL, SSPL or Creative Commons
NonCommercial. A permissive text with an extra restriction beside it ("or GPL",
"Commons Clause", "non-commercial") is not silently treated as permissive.

The repository's own packages (any package whose root is inside this repository)
are skipped. A package without a readable LICENSE file is reported as a warning
and does not fail (the app repositories run the strict gate on what they ship).

An exception is accepted only for exactly one `package` + `version` and only with
a non-empty `reason` and a `date` (tools/license_policy.v1.json). Nothing to scan,
an unreadable package_config.json or an unreadable policy is exit 2, never green.

This is a MEASUREMENT of license texts, not legal advice. It adds a check; it
loosens no existing gate.

Usage:
  python3 tools/check_forbidden_licenses.py <package_config.json>
         [--policy tools/license_policy.v1.json] [--root <repository root>]
Exit codes: 0 clean | 1 forbidden license found | 2 nothing checked / unreadable input
"""
import fnmatch
import json
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_POLICY = ROOT / "tools" / "license_policy.v1.json"
DEFAULT_DENY = ["GPL-*", "AGPL-*", "LGPL-*", "SSPL-*", "CC-*-NC*", "LicenseRef-restricted-text"]
LICENSE_NAMES = re.compile(r"^(licen[sc]e|copying|unlicense)", re.IGNORECASE)


def _norm(text):
    return re.sub(r"\s+", " ", text.lower())


_RESTRICTION = re.compile(
    r"non-?commercial|commons clause|general public license|affero|\b[la]?gpl(?:v?\d|\b)|server side public"
)


def classify(text):
    """LICENSE text -> set of SPDX ids found. Empty set = could not be classified."""
    t = _norm(text)
    # MPL-2.0 defines "Secondary License" by naming the GPL family; that is a
    # reference inside a weak-copyleft text, not a GPL dependency.
    t = re.sub(
        r'"secondary license" means either the gnu general public license.*?or any later versions '
        r"of those licenses\.",
        " ",
        t,
    )
    found = set()
    for m in re.finditer(
        r"gnu (lesser |library |affero )?general public license,? (?:\(?\w+\)? )?version (\d(?:\.\d)?)", t
    ):
        kind, ver = (m.group(1) or "").strip(), m.group(2)
        ver = ver if "." in ver else f"{ver}.0"
        if kind == "affero":
            found.add(f"AGPL-{ver}")
        elif kind in ("lesser", "library"):
            found.add("LGPL-2.0" if (ver == "2.0" and kind == "library") else f"LGPL-{ver}")
        else:
            found.add(f"GPL-{ver}")
    if "server side public license" in t:
        found.add("SSPL-1.0")
    if "creative commons" in t and ("noncommercial" in t or "non-commercial" in t):
        found.add("CC-BY-NC-4.0")
    if "mozilla public license" in t and "version 2.0" in t:
        found.add("MPL-2.0")
    if "apache license" in t and "version 2.0" in t:
        found.add("Apache-2.0")
    if "permission is hereby granted, free of charge" in t:
        found.add("MIT")
    if "redistribution and use in source and binary forms" in t:
        three = "neither the name" in t or "names of its contributors" in t or "the name of the copyright holder" in t
        found.add("BSD-3-Clause" if three else "BSD-2-Clause")
    if "permission to use, copy, modify, and/or distribute this software for any purpose with or without fee" in t:
        found.add("ISC")
    if "free and unencumbered software released into the public domain" in t:
        found.add("Unlicense")
    if "cc0 1.0 universal" in t or "creative commons zero" in t:
        found.add("CC0-1.0")
    if "sil open font license" in t:
        found.add("OFL-1.1")
        found.discard("MIT")
    if "altered source versions must be plainly marked" in t:
        found.add("Zlib")
    if "boost software license" in t:
        found.add("BSL-1.0")
    if "creative commons attribution 4.0" in t and "noncommercial" not in t:
        found.add("CC-BY-4.0")
    already_denied = any(i.startswith(("GPL-", "AGPL-", "LGPL-", "SSPL-", "CC-BY-NC")) for i in found)
    if _RESTRICTION.search(t) and not already_denied:
        found.add("LicenseRef-restricted-text")
    return found


def _denied(spdx_id, policy):
    return any(fnmatch.fnmatch(spdx_id.lower(), p.lower()) for p in policy.get("deny", DEFAULT_DENY))


def _has_exception(name, version, policy):
    for ex in policy.get("exceptions", []):
        if ex.get("package") == name and ex.get("version") == version and ex.get("reason") and ex.get("date"):
            return True
    return False


def _package_dir(root_uri, config_dir):
    """package_config rootUri -> directory (relative URIs resolve against the config's directory)."""
    parsed = urlparse(root_uri)
    if parsed.scheme == "file":
        return Path(unquote(parsed.path)).resolve()
    return (config_dir / unquote(root_uri)).resolve()


def _version_of(directory):
    """Version of a resolved package: the pubspec.yaml `version:` (pub treats a missing
    one as 0.0.0, as for the Flutter SDK's sky_engine); without a pubspec, the pub cache
    directory name `<name>-<version>`; '' when unknown."""
    pubspec = directory / "pubspec.yaml"
    if pubspec.is_file():
        try:
            m = re.search(r"^version:\s*['\"]?([^\s'\"#]+)", pubspec.read_text(encoding="utf-8"), re.MULTILINE)
        except OSError:
            m = None
        return m.group(1) if m else "0.0.0"
    m = re.match(r"^.+?-(\d[^/]*)$", directory.name)
    return m.group(1) if m else ""


def _license_text(directory):
    if not directory.is_dir():
        return None
    parts = []
    for entry in sorted(directory.iterdir()):
        if entry.is_file() and LICENSE_NAMES.match(entry.name):
            try:
                parts.append(entry.read_text(encoding="utf-8", errors="replace"))
            except OSError:
                continue
    return "\n".join(parts) if parts else None


def scan(config_path, repo_root, policy):
    """-> (violations, warnings, checked). `checked` counts third-party packages looked at."""
    config_path = Path(config_path)
    repo_root = Path(repo_root).resolve()
    config = json.loads(config_path.read_text(encoding="utf-8"))
    violations, warnings, checked = [], [], 0
    for pkg in config.get("packages", []):
        name = pkg.get("name", "?")
        directory = _package_dir(pkg.get("rootUri", ""), config_path.parent)
        if directory == repo_root or repo_root in directory.parents:
            continue  # the repository's own package
        checked += 1
        version = _version_of(directory)
        text = _license_text(directory)
        if text is None:
            warnings.append(f"{name} {version or '?'}: no LICENSE file found ({directory})")
            continue
        for spdx in sorted(i for i in classify(text) if _denied(i, policy)):
            if _has_exception(name, version, policy):
                continue
            violations.append(
                f"FORBIDDEN LICENSE: {name} {version or '?'} carries {spdx} "
                "(add an exception only with reason + date, in tools/license_policy.v1.json)"
            )
    return violations, warnings, checked


def main(argv):
    args = list(argv)
    policy_path, root = DEFAULT_POLICY, ROOT
    config = None
    while args:
        a = args.pop(0)
        if a == "--policy":
            policy_path = Path(args.pop(0))
        elif a == "--root":
            root = Path(args.pop(0))
        elif config is None:
            config = Path(a)
        else:
            print(f"unexpected argument: {a}", file=sys.stderr)
            return 2
    if config is None:
        print("usage: check_forbidden_licenses.py <package_config.json> [--policy P] [--root R]", file=sys.stderr)
        return 2
    try:
        policy = json.loads(Path(policy_path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"policy unreadable: {policy_path}: {exc}", file=sys.stderr)
        return 2
    try:
        violations, warnings, checked = scan(config, root, policy)
    except (OSError, ValueError) as exc:
        print(f"package_config unreadable: {config}: {exc}", file=sys.stderr)
        return 2
    for w in warnings:
        print(f"warning: {w}")
    if checked == 0:
        print("nothing to check: no third-party package resolved (an empty scan is not a pass)", file=sys.stderr)
        return 2
    if violations:
        for v in violations:
            print(v, file=sys.stderr)
        return 1
    print(f"forbidden-license gate clean: {checked} third-party packages, {len(warnings)} without a LICENSE file")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
