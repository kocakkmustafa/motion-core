#!/usr/bin/env python3
"""Line coverage of all Dart packages together, from their lcov files.

    python3 -I tools/coverage_total.py [--floor 91.8] [--root .]

Every `packages/<name>` with Dart files in `lib/` must have `coverage/lcov.info`.
Per package: hit lines / lines of `lib/`. A `lib/` file no test loads has no
record in lcov, so the rate alone would hide it: such a file is named, unless it
holds nothing but imports, exports, parts and comments. With `--floor` it is red.

Exit: 0 fine, 1 below the floor, 2 not measurable (a report missing or empty, or
a floor is asked for while a `lib/` file is in no report).
"""
import argparse
import math
import re
import sys
from pathlib import Path

# Files that only declare (an interface, a plain enum): no report can hold a line of
# them. `<package>/lib/...`; a name whose file has lines in a report is an error.
NO_LINES = {
    "motion_entitlements/lib/src/purchase_state.dart",
    "motion_entitlements/lib/src/server_adapter.dart",
}
LINK = re.compile(r"(?s)\s+|//[^\n]*|/\*.*?\*/|(?:library|import|export|part)\b[^;]*;")


def only_links(text):
    """Step by step, so that no input makes the search try every way to cut it."""
    at = 0
    while at < len(text):
        step = LINK.match(text, at)
        if not step:
            return False
        at = step.end()
    return True


def merge(into, lines):
    """A line that several records name is hit when one of them hit it."""
    for number, hits in lines.items():
        into[number] = max(into.get(number, 0), hits)


def read_lcov(text):
    """{file: {line: hits}}"""
    files, current = {}, None
    for line in text.splitlines():
        if line.startswith("SF:"):
            current = files.setdefault(line[3:].replace("\\", "/"), {})
        elif line.startswith("DA:") and current is not None:
            number, hits = line[3:].split(",")[:2]
            merge(current, {int(number): int(hits)})
    return files


def measure(package):
    """(hit, lines, files without a record) of one package folder."""
    lcov = package / "coverage" / "lcov.info"
    if not lcov.is_file():
        raise ValueError(f"{package.name}: no coverage/lcov.info")
    root, found = package.resolve(), {}
    for name, lines in read_lcov(lcov.read_text(encoding="utf-8")).items():
        path = (root / name).resolve()
        if not path.is_relative_to(root / "lib"):
            continue
        if not path.is_file():
            raise ValueError(f"{package.name}: the report names {name}, which does not exist (old report?)")
        merge(found.setdefault(path.relative_to(root).as_posix(), {}), lines)
    found = {f: lines for f, lines in found.items() if lines}
    for f in found:
        if f"{package.name}/{f}" in NO_LINES:
            raise ValueError(f"{package.name}: {f} has lines now, take it out of NO_LINES")
    if not found:
        raise ValueError(f"{package.name}: no line of lib/ in coverage/lcov.info")
    silent = [
        f.relative_to(package).as_posix()
        for f in sorted((package / "lib").rglob("*.dart"))
        if f.relative_to(package).as_posix() not in found
        and f"{package.name}/{f.relative_to(package).as_posix()}" not in NO_LINES
        and not only_links(f.read_text(encoding="utf-8"))
    ]
    hits = [h for lines in found.values() for h in lines.values()]
    return sum(h > 0 for h in hits), len(hits), silent


def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument("--floor", type=float)
    p.add_argument("--root", default=".")
    a = p.parse_args(argv)
    if a.floor is not None and not (math.isfinite(a.floor) and 0 < a.floor <= 100):
        p.error("--floor must be above 0 and at most 100")
    packages = [
        d for d in sorted((Path(a.root) / "packages").glob("*")) if any((d / "lib").rglob("*.dart"))
    ]
    faults, unloaded, hit, lines = [], 0, 0, 0
    for package in packages:
        try:
            h, n, silent = measure(package)
        except ValueError as e:
            faults.append(str(e))
            continue
        hit, lines, unloaded = hit + h, lines + n, unloaded + len(silent)
        print(f"{package.name}: {h}/{n} = {100 * h / n:.2f} %")
        for f in silent:
            print(f"  no line of {f} is in the report: no test loads it, or it only declares")
    if faults or not lines:
        print("NOT MEASURABLE\n" + "\n".join(faults or ["no package found"]))
        return 2
    print(f"all {len(packages)} packages: {hit}/{lines} = {100 * hit / lines:.4f} %")
    if a.floor is not None and unloaded:
        print(f"RED: {unloaded} files are in no report, the rate cannot be held against a floor")
        return 2
    if a.floor is not None and 100 * hit < a.floor * lines:
        print(f"RED: below the floor of {a.floor} %")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
