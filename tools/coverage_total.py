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


def read_lcov(text):
    """{file: (hit, lines)}; a line that several records name is hit when one of them hit it."""
    files, current = {}, None
    for line in text.splitlines():
        if line.startswith("SF:"):
            current = files.setdefault(line[3:].replace("\\", "/"), {})
        elif line.startswith("DA:") and current is not None:
            number, hits = line[3:].split(",")[:2]
            current[int(number)] = max(current.get(int(number), 0), int(hits))
    return {f: (sum(h > 0 for h in lines.values()), len(lines)) for f, lines in files.items()}


def measure(package):
    """(hit, lines, files without a record) of one package folder."""
    lcov = package / "coverage" / "lcov.info"
    if not lcov.is_file():
        raise ValueError(f"{package.name}: no coverage/lcov.info")
    found = {}
    for name, value in read_lcov(lcov.read_text(encoding="utf-8")).items():
        path = Path(name)
        if path.is_absolute():
            try:
                path = path.resolve().relative_to(package.resolve())
            except ValueError:
                continue
        if path.parts[:1] == ("lib",):
            found[path.as_posix()] = value
    lines = sum(v[1] for v in found.values())
    if not lines:
        raise ValueError(f"{package.name}: no line of lib/ in coverage/lcov.info")
    silent = [
        f.relative_to(package).as_posix()
        for f in sorted((package / "lib").rglob("*.dart"))
        if f.relative_to(package).as_posix() not in found
        and not only_links(f.read_text(encoding="utf-8"))
    ]
    return sum(v[0] for v in found.values()), lines, silent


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
            print(f"  no test loads {f}, its lines are not in the rate")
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
