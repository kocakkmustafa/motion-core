"""Proves the forbidden-license gate has teeth (OST-135, decision D-6).

It must fail on a GPL/AGPL/LGPL/SSPL/CC-NC dependency (found from the LICENSE text
of a resolved package), stay quiet on permissive licenses, never treat an empty
or unreadable input as green, honour an exception only when it carries a reason
and a date for exactly that package and version, and skip the repository's own
packages. Fixtures are built in a temporary directory at run time: no forbidden
dependency is ever committed.

Run: python3 -m unittest tools/tests/test_check_forbidden_licenses.py -v
(stdlib only, no network.)
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import check_forbidden_licenses as gate  # noqa: E402

GPL3 = (
    "GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n\n"
    "This program is free software: you can redistribute it under the terms of "
    "the GNU General Public License, version 3."
)
LGPL21 = (
    "GNU LESSER GENERAL PUBLIC LICENSE\nVersion 2.1, February 1999\n\n"
    "Licensed under the GNU Lesser General Public License, version 2.1."
)
AGPL3 = (
    "GNU AFFERO GENERAL PUBLIC LICENSE Version 3, 19 November 2007. "
    "Licensed under the GNU Affero General Public License, version 3."
)
SSPL = "Server Side Public License. VERSION 1, OCTOBER 16, 2018."
CC_NC = "Creative Commons Attribution-NonCommercial 4.0 International Public License"
MIT = (
    "MIT License\n\nCopyright (c) 2026 Someone\n\nPermission is hereby granted, "
    "free of charge, to any person obtaining a copy of this software."
)
MIT_OR_GPL = MIT + "\n\nAlternatively you may use this software under the GPL v2."
MPL2 = (
    "Mozilla Public License Version 2.0\n\n"
    '1.12. "Secondary License" means either the GNU General Public License, '
    "Version 2.0, the GNU Lesser General Public License, Version 2.1, the GNU "
    "Affero General Public License, Version 3.0, or any later versions of those "
    "licenses."
)


class Workspace:
    """A repository root, a pub cache and the package_config.json that ties them."""

    def __init__(self, tmp):
        self.root = Path(tmp) / "repo"
        self.cache = Path(tmp) / "pubcache"
        self.config = self.root / "packages" / "app" / ".dart_tool" / "package_config.json"
        self.config.parent.mkdir(parents=True)
        self.packages = []

    def third_party(self, name, version, license_text):
        pkg = self.cache / f"{name}-{version}"
        pkg.mkdir(parents=True)
        if license_text is not None:
            (pkg / "LICENSE").write_text(license_text, encoding="utf-8")
        self.packages.append({"name": name, "rootUri": pkg.as_uri(), "packageUri": "lib/"})
        return pkg

    def first_party(self, name, license_text):
        pkg = self.root / "packages" / name
        pkg.mkdir(parents=True)
        (pkg / "LICENSE").write_text(license_text, encoding="utf-8")
        # relative rootUri, resolved against the .dart_tool directory (the pub format)
        self.packages.append({"name": name, "rootUri": f"../../{name}", "packageUri": "lib/"})

    def write_config(self):
        self.config.write_text(
            json.dumps({"configVersion": 2, "packages": self.packages}), encoding="utf-8"
        )

    def scan(self, policy=None):
        self.write_config()
        return gate.scan(self.config, self.root, policy or {"deny": gate.DEFAULT_DENY})


class ClassifyTest(unittest.TestCase):
    def test_forbidden_families_are_found(self):
        self.assertTrue(any(i.startswith("GPL-") for i in gate.classify(GPL3)))
        self.assertTrue(any(i.startswith("LGPL-") for i in gate.classify(LGPL21)))
        self.assertTrue(any(i.startswith("AGPL-") for i in gate.classify(AGPL3)))
        self.assertIn("SSPL-1.0", gate.classify(SSPL))
        self.assertTrue(any(i.startswith("CC-BY-NC") for i in gate.classify(CC_NC)))

    def test_permissive_texts_are_not_forbidden(self):
        self.assertEqual(gate.classify(MIT), {"MIT"})

    def test_mpl_secondary_license_clause_is_not_a_gpl_dependency(self):
        self.assertEqual(gate.classify(MPL2), {"MPL-2.0"})

    def test_extra_restriction_beside_a_permissive_text_is_not_silently_permissive(self):
        self.assertIn("LicenseRef-restricted-text", gate.classify(MIT_OR_GPL))


class ScanTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Workspace(self._tmp.name)

    def violations_for(self, text, name="dep", version="1.0.0", policy=None):
        self.ws.third_party(name, version, text)
        violations, _, _ = self.ws.scan(policy)
        return violations

    def test_each_forbidden_family_is_a_violation(self):
        for text in (GPL3, LGPL21, AGPL3, SSPL, CC_NC, MIT_OR_GPL):
            with self.subTest(text=text[:30]):
                self.setUp()
                self.assertEqual(len(self.violations_for(text)), 1)

    def test_permissive_and_weak_copyleft_pass(self):
        self.assertEqual(self.violations_for(MIT, "a"), [])
        self.assertEqual(self.violations_for(MPL2, "b"), [])

    def test_a_violation_names_package_version_and_license(self):
        (message,) = self.violations_for(GPL3, "evil_pkg", "2.3.4")
        self.assertIn("evil_pkg", message)
        self.assertIn("2.3.4", message)
        self.assertIn("GPL-3.0", message)

    def test_exception_needs_reason_date_and_the_same_version(self):
        policy = {
            "deny": gate.DEFAULT_DENY,
            "exceptions": [
                {"package": "good", "version": "1.0.0", "reason": "because", "date": "2026-12-03"},
                {"package": "norsn", "version": "1.0.0", "date": "2026-12-03"},
                {"package": "nodate", "version": "1.0.0", "reason": "because"},
                {"package": "oldver", "version": "0.9.0", "reason": "because", "date": "2026-12-03"},
            ],
        }
        self.assertEqual(self.violations_for(GPL3, "good", policy=policy), [])
        for name in ("norsn", "nodate", "oldver"):
            with self.subTest(name=name):
                self.setUp()
                self.assertEqual(len(self.violations_for(GPL3, name, policy=policy)), 1)

    def test_version_comes_from_pubspec_and_a_missing_one_is_0_0_0(self):
        policy = {
            "deny": gate.DEFAULT_DENY,
            "exceptions": [
                {"package": "sdkpkg", "version": "0.0.0", "reason": "SDK notice", "date": "2026-12-03"},
            ],
        }
        pkg = self.ws.third_party("sdkpkg", "ignored-dir-name", GPL3)
        (pkg / "pubspec.yaml").write_text("name: sdkpkg\n", encoding="utf-8")
        violations, _, _ = self.ws.scan(policy)
        self.assertEqual(violations, [])
        (pkg / "pubspec.yaml").write_text("name: sdkpkg\nversion: 2.0.1\n", encoding="utf-8")
        violations, _, _ = self.ws.scan(policy)
        self.assertEqual(len(violations), 1)
        self.assertIn("2.0.1", violations[0])

    def test_the_repository_own_packages_are_skipped(self):
        self.ws.first_party("motion_core", GPL3)
        violations, warnings, checked = self.ws.scan()
        self.assertEqual((violations, warnings, checked), ([], [], 0))

    def test_a_package_without_a_license_file_is_reported_not_failed(self):
        self.ws.third_party("nolic", "1.0.0", None)
        violations, warnings, checked = self.ws.scan()
        self.assertEqual(violations, [])
        self.assertEqual(checked, 1)
        self.assertEqual(len(warnings), 1)
        self.assertIn("nolic", warnings[0])


class MainTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Workspace(self._tmp.name)
        self.policy = Path(self._tmp.name) / "policy.json"
        self.policy.write_text(json.dumps({"deny": gate.DEFAULT_DENY}), encoding="utf-8")

    def run_main(self):
        self.ws.write_config()
        return gate.main(
            [str(self.ws.config), "--root", str(self.ws.root), "--policy", str(self.policy)]
        )

    def test_exit_codes(self):
        self.ws.third_party("fine", "1.0.0", MIT)
        self.assertEqual(self.run_main(), 0)
        self.ws.third_party("evil", "1.0.0", GPL3)
        self.assertEqual(self.run_main(), 1)

    def test_nothing_to_check_is_never_green(self):
        # only the repository's own package: zero third-party packages scanned
        self.ws.first_party("motion_core", MIT)
        self.assertEqual(self.run_main(), 2)

    def test_missing_or_broken_input_is_never_green(self):
        missing = Path(self._tmp.name) / "nope.json"
        self.assertEqual(gate.main([str(missing), "--root", str(self.ws.root)]), 2)
        self.ws.config.write_text("not json", encoding="utf-8")
        self.assertEqual(
            gate.main([str(self.ws.config), "--root", str(self.ws.root), "--policy", str(self.policy)]),
            2,
        )

    def test_missing_policy_is_never_green(self):
        self.ws.third_party("fine", "1.0.0", MIT)
        self.ws.write_config()
        gone = Path(self._tmp.name) / "gone.json"
        self.assertEqual(
            gate.main([str(self.ws.config), "--root", str(self.ws.root), "--policy", str(gone)]), 2
        )


if __name__ == "__main__":
    unittest.main()
