"""Tests for the O2-021 migration-order proof.

Default run (no Docker, standard library only):
    python3 -I -m unittest discover -s tools/migration_order -p 'test_*.py' -v
Full proof against the local disposable Supabase stack (Docker + Supabase CLI):
    MIGRATION_ORDER_STACK=1 python3 -I -m unittest discover -s tools/migration_order -p 'test_*.py' -v
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
import migration_order_compare as moc  # noqa: E402


def _write(d: Path, name: str, text: str) -> None:
    (d / name).write_text(text, encoding="utf-8")


INV = [
    "relation|public.t|kind=r rls=true force_rls=false owner=postgres",
    "column|public.t.0001 id|uuid notnull=true default=- identity= generated= collation=-",
    "column|public.t.0002 name|text notnull=false default=- identity= generated= collation=-",
    "function|public.f(p uuid)|kind=f returns=boolean lang=sql secdef=true volatile=s strict=false config=search_path= owner=postgres src_md5=x",
    "acl|relation public.t|postgres=arwdDxtm/postgres",
    "acl|function public.f(p uuid)|authenticated=X/postgres,postgres=X/postgres",
    "function|public.internal(p uuid)|kind=f returns=void lang=sql",
    "acl|function public.internal(p uuid)|postgres=X/postgres,service_role=X/postgres",
    "policy|public.t.own|PERMISSIVE SELECT to authenticated using (id = auth.uid()) check -",
    "relation|auth.users|kind=r rls=true force_rls=false owner=supabase_auth_admin",
]


class NormalizeDump(unittest.TestCase):
    def test_drops_comments_settings_and_restrict_key(self):
        text = "\n".join([
            "--", "-- PostgreSQL database dump", "\\restrict AbC123random", "SET statement_timeout = 0;",
            "SELECT pg_catalog.set_config('search_path', '', false);", "",
            "CREATE TABLE public.t (", "    id uuid NOT NULL", ");   ", "\\unrestrict AbC123random",
        ])
        self.assertEqual(moc.normalize_dump(text), ["CREATE TABLE public.t (", "    id uuid NOT NULL", ");"])

    def test_two_runs_with_different_restrict_keys_are_equal(self):
        a = "\\restrict one\nCREATE TABLE public.t ();\n\\unrestrict one\n"
        b = "\\restrict two\nCREATE TABLE public.t ();\n\\unrestrict two\n"
        self.assertEqual(moc.normalize_dump(a), moc.normalize_dump(b))

    def test_schema_difference_is_kept(self):
        a = moc.normalize_dump("CREATE INDEX i ON public.t USING btree (id);\n")
        self.assertEqual(moc.changed_line_count(moc.diff([], a, "a", "b")), 1)


class Inventory(unittest.TestCase):
    def test_counts_by_kind_and_schema(self):
        self.assertEqual(moc.inventory_counts(INV, "public"),
                         {"acl": 3, "column": 2, "function": 2, "policy": 1, "relation": 1})
        self.assertEqual(moc.inventory_counts(INV)["relation"], 2)

    def test_additive_ok_when_only_added(self):
        final = INV + ["column|public.t.0003 extra|text notnull=false default=- identity= generated= collation=-"]
        self.assertEqual(moc.additive_problems(INV, final), [])

    def test_additive_sees_dropped_retyped_and_signature_change(self):
        final = [l for l in INV if "0002 name" not in l and not l.startswith("function|")]
        final.append("column|public.t.0002 (dropped)|- notnull=false default=- identity= generated= collation=-")
        final = [l.replace("uuid notnull", "text notnull") if "0001 id" in l else l for l in final]
        final.append("function|public.f(p text)|kind=f returns=boolean")
        probs = moc.additive_problems(INV, final)
        self.assertIn("column public.t.name is gone", probs)
        self.assertIn("column public.t.id changed type uuid -> text", probs)
        self.assertIn("client-callable function public.f(p uuid) is gone (signature changed or dropped)", probs)

    def test_server_only_function_may_change_signature(self):
        final = [l.replace("internal(p uuid)", "internal(p uuid, q text)") for l in INV]
        self.assertEqual(moc.additive_problems(INV, final), [])

    def test_client_callable_return_type_change_is_seen(self):
        final = [l.replace("returns=boolean lang", "returns=text lang") for l in INV]
        self.assertEqual(moc.additive_problems(INV, final),
                         ["client-callable function public.f(p uuid) changed return type boolean -> text"])

    def test_inventory_sql_marks_a_null_acl(self):
        # array_to_string over a NULL acl gives '' and not NULL, so a coalesce
        # would hide "PUBLIC may execute by default"; raw aclitem has no sort order.
        sql = (HERE / "schema_inventory.sql").read_text(encoding="utf-8")
        for col in ("n.nspacl", "relacl", "p.proacl"):
            self.assertIn(f"when {col} is null then '-'", sql)
        self.assertNotIn("coalesce(array_to_string(array(select x", sql.replace("p.proconfig", ""))
        self.assertNotRegex(sql, r"select x from unnest\([a-z.]*acl\)")

    def test_client_callable_detection(self):
        self.assertEqual(moc.client_callable_functions(INV), ["public.f(p uuid)"])
        extra = ["acl|function public.g()|-", "acl|function public.h()|=X/postgres,postgres=X/postgres",
                 "acl|function public.k()|anon=X*/postgres", "acl|function public.m()|postgres=X/postgres"]
        self.assertEqual(moc.client_callable_functions(INV + extra),
                         ["public.f(p uuid)", "public.g()", "public.h()", "public.k()"])

    def test_additive_sees_not_null_tightening_but_allows_widening(self):
        tight = [l.replace("text notnull=false", "text notnull=true") for l in INV]
        self.assertEqual(moc.additive_problems(INV, tight), ["column public.t.name became NOT NULL (old writers may fail)"])
        wide = [l.replace("uuid notnull=true", "uuid notnull=false") for l in INV]
        self.assertEqual(moc.additive_problems(INV, wide), [])

    def test_additive_sees_dropped_table(self):
        final = [l for l in INV if not l.startswith(("relation|public.t", "column|public.t"))]
        self.assertIn("relation public.t is gone", moc.additive_problems(INV, final))

    def test_server_contract(self):
        self.assertEqual(moc.server_contract_problems(INV, {"tables": ["t"], "rpcs": ["f"]}), [])
        self.assertEqual(moc.server_contract_problems(INV, {"tables": ["t", "u"], "rpcs": ["g"]}),
                         ["contract table u missing", "contract rpc g missing"])
        self.assertTrue(moc.server_contract_problems(INV, {"tables": [], "rpcs": []}))


class PreviousVersion(unittest.TestCase):
    def test_constant_matches_the_frozen_pins(self):
        version, per_pin = moc.derive_previous_version(ROOT)
        self.assertEqual(version, moc.PREVIOUS_VERSION)
        manifest = json.loads((ROOT / "tools/consumer_contract/frozen_consumers.v1.json").read_text(encoding="utf-8"))
        self.assertEqual(sorted(per_pin), sorted(a["app"] for a in manifest["frozen"]))

    def test_pin_content_mismatch_is_red(self):
        with tempfile.TemporaryDirectory() as tmp:
            clone = Path(tmp) / "clone"
            subprocess.run(["git", "clone", "-q", "--no-checkout", str(ROOT), str(clone)], check=True)
            subprocess.run(["git", "-C", str(clone), "checkout", "-q", "HEAD", "--", "supabase/migrations",
                            "tools/consumer_contract/frozen_consumers.v1.json"], check=True)
            first = sorted((clone / "supabase/migrations").glob("*.sql"))[0]
            first.write_text(first.read_text(encoding="utf-8") + "\n-- edited after the pin\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "differ from this tree"):
                moc.derive_previous_version(clone)

    def test_missing_pin_object_names_the_fix(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "tools/consumer_contract").mkdir(parents=True)
            (Path(tmp) / "tools/consumer_contract/frozen_consumers.v1.json").write_text(
                json.dumps({"frozen": [{"app": "x", "pin": "1" * 40}]}), encoding="utf-8")
            subprocess.run(["git", "init", "-q", tmp], check=True)
            with self.assertRaisesRegex(ValueError, "fetch-depth: 0"):
                moc.derive_previous_version(Path(tmp))

    def test_previous_version_is_a_prefix_of_the_tree(self):
        files = moc.migration_versions(ROOT)
        self.assertIn(moc.PREVIOUS_VERSION, files)
        self.assertEqual(len([v for v in files if v <= moc.PREVIOUS_VERSION]), moc.PREVIOUS_COUNT)
        self.assertGreater(len(files), moc.PREVIOUS_COUNT, "nothing left to apply after the previous version")


class Fixtures(unittest.TestCase):
    def test_sample_is_person_free(self):
        sql = (HERE / "previous_version_sample.sql").read_text(encoding="utf-8")
        self.assertNotRegex(sql, r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]")  # no e-mail address
        ids = set(re.findall(r"'([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'", sql))
        ids.discard("00000000-0000-0000-0000-000000000000")
        self.assertTrue(ids and all(i.startswith("0a210000-") for i in ids), ids)

    def test_sample_covers_every_previous_version_table(self):
        sql = (HERE / "previous_version_sample.sql").read_text(encoding="utf-8")
        fp = (HERE / "sample_fingerprint.sql").read_text(encoding="utf-8")
        tables = set()
        for name in sorted(p.name for p in (ROOT / "supabase/migrations").glob("*.sql")):
            if name[:14] <= moc.PREVIOUS_VERSION:
                text = (ROOT / "supabase/migrations" / name).read_text(encoding="utf-8")
                tables |= set(re.findall(r"create table (?:if not exists )?public\.(\w+)", text, re.I))
        self.assertGreaterEqual(len(tables), 7)
        for t in tables:
            self.assertIn(f"public.{t}", sql, f"sample has no row for {t}")
            self.assertIn(f"'{t}'", fp, f"fingerprint does not read {t}")


def _good_out_dir(d: Path) -> None:
    files = moc.migration_versions(ROOT)
    _write(d, "a-versions.txt", "\n".join(files) + "\n")
    _write(d, "b-versions.txt", "\n".join(files) + "\n")
    _write(d, "b-prev-versions.txt", "\n".join(v for v in files if v <= moc.PREVIOUS_VERSION) + "\n")
    dump = "\\restrict k1\nCREATE TABLE public.t (id uuid);\n"
    _write(d, "a-dump.sql", dump)
    _write(d, "b-dump.sql", dump.replace("k1", "k2"))
    _write(d, "b-negative-dump.sql", dump + "CREATE INDEX o ON public.t USING btree (id);\n")
    contract = json.loads((ROOT / "tools/consumer_contract/frozen_consumers.v1.json").read_text(encoding="utf-8"))["server_contract"]
    inv = list(INV)
    inv += [f"relation|public.{t}|kind=r" for t in contract["tables"]]
    inv += [f"function|public.{r}(p uuid)|kind=f" for r in contract["rpcs"]]
    inv.sort()
    for name in ("a-inventory.txt", "b-inventory.txt", "b-prev-inventory.txt"):
        _write(d, name, "\n".join(inv) + "\n")
    _write(d, "b-negative-inventory.txt", "\n".join(inv + ["index|public.o|CREATE INDEX o"]) + "\n")
    _write(d, "b-negative2-inventory.txt", "\n".join(inv + ["index|public.o|CREATE INDEX o", "acl|relation public.z|anon=r/postgres"]) + "\n")
    _write(d, "b-negative2-dump.sql", dump + "CREATE INDEX o ON public.t USING btree (id);\nGRANT SELECT ON TABLE public.t TO anon;\n")
    _write(d, "b-sample-cleanup.txt", "left|0\n")
    fp = "\n".join(f"fp|t{i}|1|abc" for i in range(8)) + "\n"
    _write(d, "b-sample-before.txt", fp)
    _write(d, "b-sample-after.txt", fp)
    n = len(list((ROOT / "supabase/tests").glob("*.sql")))
    tests = "\n".join(f"PASS  sql t{i}.sql" for i in range(n)) + "\n"
    _write(d, "a-sql-tests.txt", tests)
    _write(d, "b-sql-tests.txt", tests)
    _write(d, "contract-before.txt", "OK\nabc  file\n")
    _write(d, "contract-after.txt", "OK\nabc  file\n")
    _write(d, "contract-rc.txt", "0 0 ")


class Report(unittest.TestCase):
    def run_report(self, mutate=None) -> tuple[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            _good_out_dir(d)
            if mutate:
                mutate(d)
            import contextlib
            import io
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = moc.report(d, ROOT)
            if rc == 0:
                ev = json.loads((d / "evidence.json").read_text(encoding="utf-8"))
                self.assertEqual(ev["dump_lines"]["diff_changed_lines"], 0)
            return rc, buf.getvalue()

    def test_green(self):
        rc, out = self.run_report()
        self.assertEqual(rc, 0, out)
        self.assertNotIn("FAIL", out)

    def test_dump_difference_is_red(self):
        rc, out = self.run_report(lambda d: _write(d, "b-dump.sql", "CREATE TABLE public.t (id text);\n"))
        self.assertEqual(rc, 1)
        self.assertIn("FAIL  schema dump diff: 2 changed lines", out)

    def test_inventory_difference_is_red(self):
        rc, out = self.run_report(lambda d: _write(d, "b-inventory.txt", "\n".join(INV[:-1]) + "\n"))
        self.assertEqual(rc, 1)
        self.assertIn("FAIL  catalog inventory diff", out)

    def test_blind_negative_control_is_red(self):
        rc, out = self.run_report(lambda d: _write(d, "b-negative-dump.sql", (d / "a-dump.sql").read_text()))
        self.assertEqual(rc, 1)
        self.assertIn("FAIL  negative control (one extra index)", out)

    def test_second_control_only_seen_through_first_is_red(self):
        rc, out = self.run_report(lambda d: _write(d, "b-negative2-dump.sql", (d / "b-negative-dump.sql").read_text()))
        self.assertEqual(rc, 1)
        self.assertIn("FAIL  negative control (one extra grant)", out)

    def test_sample_left_before_tests_is_red(self):
        rc, out = self.run_report(lambda d: _write(d, "b-sample-cleanup.txt", "left|3\n"))
        self.assertEqual(rc, 1)
        self.assertIn("FAIL  sample removed before the SQL tests", out)

    def test_lost_sample_row_is_red(self):
        rc, out = self.run_report(lambda d: _write(d, "b-sample-after.txt", "fp|t0|0|-\n"))
        self.assertEqual(rc, 1)
        self.assertIn("FAIL  sample survives", out)

    def test_upgrade_not_starting_from_previous_is_red(self):
        rc, out = self.run_report(lambda d: _write(d, "b-prev-versions.txt", (d / "a-versions.txt").read_text()))
        self.assertEqual(rc, 1)
        self.assertIn("FAIL  applied versions b-prev-versions.txt", out)

    def test_failing_sql_test_is_red(self):
        rc, out = self.run_report(lambda d: _write(d, "b-sql-tests.txt", "FAIL  sql x.sql\n"))
        self.assertEqual(rc, 1)
        self.assertIn("FAIL  sql tests b-sql-tests.txt", out)

    def test_contract_change_is_red(self):
        rc, out = self.run_report(lambda d: _write(d, "contract-after.txt", "OK\ndef  file\n"))
        self.assertEqual(rc, 1)
        self.assertIn("FAIL  consumer contract gate", out)

    def test_every_other_check_can_go_red(self):
        def drop(name, needle):
            def go(d):
                _write(d, name, "".join(l + "\n" for l in (d / name).read_text().splitlines() if needle not in l))
            return go

        def text(name, value):
            return lambda d: _write(d, name, value)

        def same_as(name, other):
            return lambda d: _write(d, name, (d / other).read_text())

        last = moc.migration_versions(ROOT)[-1]
        cases = [
            (drop("a-versions.txt", last), "applied versions a-versions.txt"),
            (drop("b-versions.txt", last), "applied versions b-versions.txt"),
            (drop("b-inventory.txt", "public.t.0002 name"), "previous-version public schema kept"),
            (drop("b-prev-inventory.txt", "acl|function"), "previous-version public schema kept"),
            (drop("b-prev-inventory.txt", "relation|public.motion_profiles"), "frozen server contract present at previous"),
            (drop("b-inventory.txt", "relation|public.motion_profiles"), "frozen server contract present at final"),
            (text("a-sql-tests.txt", "FAIL  sql x.sql\n"), "sql tests a-sql-tests.txt"),
            (text("contract-rc.txt", "0 1 "), "consumer contract gate"),
            (same_as("b-negative-inventory.txt", "b-inventory.txt"), "negative control (one extra index)"),
            (same_as("b-negative2-inventory.txt", "b-negative-inventory.txt"), "negative control (one extra grant)"),
        ]
        for mutate, label in cases:
            with self.subTest(label):
                rc, out = self.run_report(mutate)
                self.assertEqual(rc, 1)
                self.assertIn("FAIL  " + label, out)

    def test_previous_count_mismatch_is_red(self):
        from unittest import mock
        with mock.patch.object(moc, "PREVIOUS_COUNT", moc.PREVIOUS_COUNT + 1):
            rc, out = self.run_report()
        self.assertEqual(rc, 1)
        self.assertIn(f"FAIL  previous version {moc.PREVIOUS_VERSION}", out)

    def test_empty_dumps_are_red(self):
        def empty(d):
            for n in ("a-dump.sql", "b-dump.sql"):
                _write(d, n, "-- nothing\n")
        rc, out = self.run_report(empty)
        self.assertEqual(rc, 1)
        self.assertIn("FAIL  schema dump diff", out)


class Guards(unittest.TestCase):
    SCRIPT = HERE / "migration_order_proof.sh"

    def run_script(self, *args, env=None):
        return subprocess.run(["bash", str(self.SCRIPT), *args], capture_output=True, text=True,
                              env={"PATH": os.environ["PATH"], "HOME": os.environ.get("HOME", "/tmp"), **(env or {})})

    def test_needs_out_dir(self):
        r = self.run_script()
        self.assertEqual(r.returncode, 2)
        self.assertIn("REJECT", r.stderr)

    def test_rejects_unknown_option(self):
        r = self.run_script("--linked")
        self.assertEqual(r.returncode, 2)

    def test_rejects_non_empty_out_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "x").write_text("x")
            r = self.run_script("--out-dir", tmp)
            self.assertEqual(r.returncode, 2)
            self.assertIn("must be new or empty", r.stderr)

    def test_rejects_remote_docker_socket(self):
        with tempfile.TemporaryDirectory() as tmp:
            r = self.run_script("--out-dir", tmp, env={"LOCAL_SUITE_DOCKER_SOCK": "tcp://example.invalid:2375"})
            self.assertEqual(r.returncode, 2)
            self.assertIn("REJECT", r.stderr)

    def test_no_remote_or_destructive_flags_in_script(self):
        text = self.SCRIPT.read_text(encoding="utf-8")
        for bad in ("--linked", "--project-ref", "db push", "functions deploy", "--db-url", "stop --all",
                    "--no-backup", "prune", "supabase link"):
            self.assertNotIn(bad, text, bad)


@unittest.skipUnless(os.environ.get("MIGRATION_ORDER_STACK") == "1", "set MIGRATION_ORDER_STACK=1 to run the stack proof")
class StackProof(unittest.TestCase):
    def test_full_proof(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "proof"
            r = subprocess.run(["bash", str(HERE / "migration_order_proof.sh"), "--out-dir", str(out)],
                               capture_output=True, text=True, timeout=1800)
            self.assertEqual(r.returncode, 0, r.stdout[-4000:] + r.stderr[-2000:])
            ev = json.loads((out / "evidence.json").read_text(encoding="utf-8"))
            self.assertEqual(ev["dump_lines"]["diff_changed_lines"], 0)
            self.assertEqual(ev["inventory"]["diff_changed_lines"], 0)
            self.assertTrue(all(r["ok"] for r in ev["results"]))


if __name__ == "__main__":
    unittest.main()
