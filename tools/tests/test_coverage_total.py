"""coverage_total.py: the sum, the floor, and each way a measurement can be missing."""
import contextlib
import importlib.util
import io
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SPEC = importlib.util.spec_from_file_location(
    "coverage_total", Path(__file__).resolve().parents[1] / "coverage_total.py"
)
tool = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tool)


class CoverageTotalTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def package(self, name, lcov, **files):
        lib = self.root / "packages" / name / "lib"
        lib.mkdir(parents=True)
        for file, text in (files or {"a": "int a() => 1;"}).items():
            (lib / f"{file}.dart").write_text(text, encoding="utf-8")
        if lcov is not None:
            (lib.parent / "coverage").mkdir()
            (lib.parent / "coverage" / "lcov.info").write_text(lcov, encoding="utf-8")

    def run_tool(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = tool.main(["--root", str(self.root), *args])
        return code, out.getvalue()

    def test_sum_weighs_lines_not_packages(self):
        self.package("one", "SF:lib/a.dart\nDA:1,1\nDA:2,0\nend_of_record\n")
        full = "\n".join(f"DA:{i},3" for i in range(1, 9))
        self.package("two", f"SF:lib/a.dart\n{full}\nend_of_record\n")
        code, out = self.run_tool("--floor", "90")
        self.assertEqual(code, 0)
        self.assertIn("all 2 packages: 9/10 = 90.0000 %", out)

    def test_below_the_floor_is_red(self):
        self.package("one", "SF:lib/a.dart\nDA:1,1\nDA:2,0\nend_of_record\n")
        self.assertEqual(self.run_tool("--floor", "50.1")[0], 1)
        self.assertEqual(self.run_tool("--floor", "50")[0], 0)

    def test_the_floor_of_the_job_is_red_one_line_below(self):
        ci = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "ci.yml"
        runs = re.findall(r"(?m)^ +run: python3 -I tools/coverage_total\.py(.*)$", ci.read_text(encoding="utf-8"))
        self.assertEqual(len(runs), 1)
        found = re.fullmatch(r" --floor (\d+(?:\.\d+)?)", runs[0])
        self.assertIsNotNone(found, "the job must run the tool with a floor and nothing after it")
        floor = float(found[1])
        self.assertGreaterEqual(floor, 91.8)
        enough = next(n for n in range(10001) if 100 * n >= floor * 10000)
        for hit, code in ((enough, 0), (enough - 1, 1)):
            lines = "".join(f"DA:{i},{int(i <= hit)}\n" for i in range(1, 10001))
            self.package(f"p{code}", f"SF:lib/a.dart\n{lines}end_of_record\n")
            got, out = self.run_tool("--floor", found[1])
            self.assertEqual(got, code, out)
            (self.root / "packages" / f"p{code}").rename(self.root / f"done{code}")

    def test_missing_or_empty_file_is_never_green(self):
        self.package("one", "SF:lib/a.dart\nDA:1,1\nend_of_record\n")
        self.package("two", None)
        code, out = self.run_tool()
        self.assertEqual(code, 2)
        self.assertIn("two: no coverage/lcov.info", out)
        self.package("three", "")
        self.assertIn("three: no line of lib/", self.run_tool()[1])

    def test_no_package_is_never_green(self):
        self.assertEqual(self.run_tool()[0], 2)

    def test_tests_and_other_packages_do_not_count(self):
        here = self.root / "packages" / "one"
        self.package(
            "one",
            f"SF:{here}/lib/a.dart\nDA:1,1\nDA:2,0\nend_of_record\n"
            "SF:test/help.dart\nDA:1,1\nend_of_record\n"
            "SF:/elsewhere/lib/b.dart\nDA:1,1\nend_of_record\n",
        )
        self.assertIn("one: 1/2 = 50.00 %", self.run_tool()[1])

    def test_a_line_named_twice_counts_once(self):
        self.package("one", "SF:lib/a.dart\nDA:1,0\nend_of_record\nSF:lib/a.dart\nDA:1,2\nend_of_record\n")
        self.package("two", "SF:lib/a.dart\nDA:1,2\nend_of_record\nSF:lib/a.dart\nDA:1,0\nend_of_record\n")
        out = self.run_tool()[1]
        self.assertIn("one: 1/1 = 100.00 %", out)
        self.assertIn("two: 1/1 = 100.00 %", out)

    def test_a_file_no_test_loads_is_named(self):
        self.package(
            "one",
            "SF:lib/a.dart\nDA:1,1\nend_of_record\n",
            a="int a() => 1;",
            b="// nobody loads this\nint b() => 2;",
            links="/// All of it.\nlibrary one;\nexport 'a.dart'\n    show a;\n",
        )
        code, out = self.run_tool()
        self.assertEqual(code, 0)
        self.assertIn("no line of lib/b.dart", out)
        self.assertNotIn("links.dart", out)
        self.assertEqual(self.run_tool("--floor", "50")[0], 2)

    def test_a_record_without_lines_does_not_hide_a_file(self):
        self.package(
            "one",
            "SF:lib/a.dart\nDA:1,1\nend_of_record\nSF:lib/b.dart\nend_of_record\n",
            a="int a() => 1;",
            b="int b() => 2;",
        )
        self.assertEqual(self.run_tool("--floor", "50")[0], 2)

    def test_a_file_that_only_declares_is_listed_and_the_list_stays_true(self):
        self.package(
            "one",
            "SF:lib/a.dart\nDA:1,1\nend_of_record\n",
            a="int a() => 1;",
            b="abstract interface class B { int x(); }",
        )
        with mock.patch.object(tool, "NO_LINES", {"one/lib/b.dart"}):
            self.assertEqual(self.run_tool("--floor", "50")[0], 0)
        with mock.patch.object(tool, "NO_LINES", {"one/lib/b.dart", "one/lib/a.dart"}):
            code, out = self.run_tool("--floor", "50")
        self.assertEqual(code, 2)
        self.assertIn("lib/a.dart has lines now", out)

    def test_an_old_report_is_never_green(self):
        self.package("one", "SF:lib/a.dart\nDA:1,1\nend_of_record\nSF:lib/gone.dart\nDA:1,1\nend_of_record\n")
        self.assertEqual(self.run_tool("--floor", "50")[0], 2)

    def test_two_spellings_of_one_file_are_one_file(self):
        here = self.root / "packages" / "one"
        self.package(
            "one",
            "SF:lib/a.dart\nDA:1,0\nDA:2,0\nend_of_record\n"
            f"SF:{here}/lib/a.dart\nDA:1,1\nend_of_record\n"
            "SF:lib/../test/help.dart\nDA:1,1\nend_of_record\n",
        )
        self.assertIn("one: 1/2 = 50.00 %", self.run_tool()[1])

    def test_long_comments_and_gaps_do_not_stall_it(self):
        text = "\n" * 5000 + "// // " * 5000 + "\n" + "/* a */ " * 5000
        self.assertTrue(tool.only_links(text))
        self.assertFalse(tool.only_links(text + "int b = 1;"))

    def test_a_floor_that_can_never_be_red_is_refused(self):
        self.package("one", "SF:lib/a.dart\nDA:1,0\nend_of_record\n")
        for floor in ("nan", "-1", "0", "101"):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                self.run_tool(f"--floor={floor}")


if __name__ == "__main__":
    unittest.main()
