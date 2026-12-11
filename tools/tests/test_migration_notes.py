"""Geri dönüş notu kapısının (tools/check_migration_notes.py) kendi testi.

Negatif testler sahte bir ağaçta koşar: notu olmayan migration kırmızı
vermeli. Gerçek ağaç testi, depodaki bütün migration'ların notlu olduğunu
doğrular (docs/88-MIGRATION-ILERI-DUZELTME.md).
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
GATE = REPO / "tools" / "check_migration_notes.py"
NOTES_REL = Path("docs") / "migration-geri-donus-notlari.v1.json"


def entry(name, **over):
    e = {
        "dosya": name,
        "ne_degisir": "Yeni bir tablo ekler.",
        "geri_alma": "Yeni ileri-düzeltme migration'ı: tabloyu kullanımdan çıkar.",
        "veri_kaybi_riski": "yok",
        "veri_kaybi_aciklama": "Tablo boş; veri yok.",
        "uygulamalara_etkisi": "Yok; istemciler tabloyu görmez.",
    }
    e.update(over)
    return e


def run_gate(root):
    return subprocess.run(
        [sys.executable, "-I", str(GATE), "--root", str(root)],
        capture_output=True, text=True,
    )


class Tree:
    def __init__(self, files, entries):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "supabase" / "migrations").mkdir(parents=True)
        (self.root / "docs").mkdir()
        for f in files:
            (self.root / "supabase" / "migrations" / f).write_text("select 1;\n")
        (self.root / NOTES_REL).write_text(
            json.dumps({"version": 1, "migrations": entries}), encoding="utf-8")

    def __enter__(self):
        return self.root

    def __exit__(self, *a):
        self.tmp.cleanup()


class GateNegativeTests(unittest.TestCase):
    def test_all_noted_is_green(self):
        with Tree(["1_a.sql"], [entry("1_a.sql")]) as r:
            p = run_gate(r)
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)

    def test_migration_without_note_is_red(self):
        with Tree(["1_a.sql", "2_yeni.sql"], [entry("1_a.sql")]) as r:
            p = run_gate(r)
            self.assertNotEqual(p.returncode, 0)
            self.assertIn("2_yeni.sql", p.stdout + p.stderr)

    def test_empty_required_field_is_red(self):
        for field in ("ne_degisir", "geri_alma", "veri_kaybi_aciklama",
                      "uygulamalara_etkisi"):
            with self.subTest(field=field):
                with Tree(["1_a.sql"], [entry("1_a.sql", **{field: "  "})]) as r:
                    self.assertNotEqual(run_gate(r).returncode, 0)

    def test_missing_field_is_red(self):
        e = entry("1_a.sql")
        del e["geri_alma"]
        with Tree(["1_a.sql"], [e]) as r:
            self.assertNotEqual(run_gate(r).returncode, 0)

    def test_risk_value_must_be_var_or_yok(self):
        with Tree(["1_a.sql"], [entry("1_a.sql", veri_kaybi_riski="belki")]) as r:
            self.assertNotEqual(run_gate(r).returncode, 0)

    def test_stale_and_duplicate_entries_are_red(self):
        with Tree(["1_a.sql"], [entry("1_a.sql"), entry("9_yok.sql")]) as r:
            self.assertNotEqual(run_gate(r).returncode, 0)
        with Tree(["1_a.sql"], [entry("1_a.sql"), entry("1_a.sql")]) as r:
            self.assertNotEqual(run_gate(r).returncode, 0)

    def test_no_migrations_or_no_notes_file_is_red(self):
        with Tree([], []) as r:
            self.assertNotEqual(run_gate(r).returncode, 0)
        with Tree(["1_a.sql"], [entry("1_a.sql")]) as r:
            (r / NOTES_REL).unlink()
            self.assertNotEqual(run_gate(r).returncode, 0)


class RealTreeTest(unittest.TestCase):
    def test_every_real_migration_has_a_note(self):
        p = run_gate(REPO)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)


if __name__ == "__main__":
    unittest.main()
