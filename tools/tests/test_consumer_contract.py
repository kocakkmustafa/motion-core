"""OST-CORE-004: the backward-compatibility gate has teeth.

The gate (tools/consumer_contract/contract_check.py) must stay green on the
real tree and must turn red on a deliberately breaking change: a public type
a frozen app uses disappears, a table / RPC / edge function of the server
contract disappears, or a new migration drops or renames something without an
in-file escape (there is none, H-27).

Run: python3 -m unittest tools/tests/test_consumer_contract.py -v
(stdlib-only, offline; no Flutter, Docker or Supabase stack needed.)
"""
import contextlib
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "tools" / "consumer_contract"))
import contract_check as gate  # noqa: E402


def _write(root, relative_path, content):
    path = Path(root) / relative_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


BARREL = "library;\nexport 'src/pose.dart';\nexport 'src/phase.dart';\n"
POSE = "class PoseFrame {}\nenum PoseKind { a, b }\nclass _Hidden {}\n"
PHASE = "abstract class PhaseMachine {}\ntypedef PhaseCallback = void Function();\n"
BASE_SQL = (
    "create table public.motion_profiles (id uuid, birth_year int);\n"
    "create or replace function public.motion_was_account_deleted(uuid)\n"
    "returns boolean language sql as $$ select false $$;\n"
)
BASE_NAME = "20260101000000_base.sql"
# The one kind of new table the whole gate accepts (O2-081): server-only, deleted with the account.
SERVER_TABLE_SQL = (
    "create table public.motion_extra (id uuid primary key references auth.users (id) on delete cascade);\n"
    "alter table public.motion_extra enable row level security;\n"
    "revoke all on public.motion_extra from anon, authenticated;\n"
)


def _sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _core_tree(root):
    _write(root, "packages/motion_core/lib/motion_core.dart", BARREL)
    _write(root, "packages/motion_core/lib/src/pose.dart", POSE)
    _write(root, "packages/motion_core/lib/src/phase.dart", PHASE)
    _write(root, "packages/motion_core/lib/src/unexported.dart", "class Orphan {}\n")
    for name in ("motion-check-membership", "motion-delete-account"):
        _write(root, f"supabase/functions/{name}/index.ts", "// handler\n")
    _write(root, "supabase/migrations/20260101000000_base.sql", BASE_SQL)


def _manifest(**over):
    manifest = {
        "schema": 1,
        "migration_baseline": "20260101000000",
        "baseline_migrations": {BASE_NAME: _sha(BASE_SQL)},
        "frozen": [
            {
                "app": "app_one",
                "pin": "0" * 40,
                "used_types": {"motion_core": ["PoseFrame", "PhaseMachine"]},
            }
        ],
        "server_contract": {
            "tables": ["motion_profiles"],
            "rpcs": ["motion_was_account_deleted"],
            "edge_functions": ["motion-check-membership"],
        },
    }
    manifest.update(over)
    return manifest


class PublicSurfaceTest(unittest.TestCase):
    def test_declared_types_follow_barrel_and_skip_private_and_orphans(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            names = gate.declared_types(Path(tmp))["motion_core"]
            self.assertEqual(
                names,
                {"PoseFrame", "PoseKind", "PhaseMachine", "PhaseCallback"},
            )

    def test_green_when_every_used_type_is_still_exported(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            self.assertEqual(gate.check_surface(Path(tmp), _manifest()), [])

    def test_red_when_a_used_type_is_renamed(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "packages/motion_core/lib/src/pose.dart", POSE.replace("PoseFrame", "PoseFrameV2"))
            found = gate.check_surface(Path(tmp), _manifest())
            self.assertEqual(len(found), 1)
            self.assertIn("PoseFrame", found[0])
            self.assertIn("app_one", found[0])

    def test_red_when_the_export_line_is_dropped(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "packages/motion_core/lib/motion_core.dart", "library;\nexport 'src/pose.dart';\n")
            found = gate.check_surface(Path(tmp), _manifest())
            self.assertEqual(len(found), 1)
            self.assertIn("PhaseMachine", found[0])

    def test_adding_a_new_public_type_is_allowed(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "packages/motion_core/lib/src/pose.dart", POSE + "class BrandNew {}\n")
            self.assertEqual(gate.check_surface(Path(tmp), _manifest()), [])


class ServerContractTest(unittest.TestCase):
    def test_green_on_the_base_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            self.assertEqual(gate.check_server_contract(Path(tmp), _manifest()), [])

    def test_red_when_a_table_is_dropped(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "supabase/migrations/20260201000000_x.sql", "drop table public.motion_profiles;\n")
            found = gate.check_server_contract(Path(tmp), _manifest())
            self.assertEqual(len(found), 1)
            self.assertIn("motion_profiles", found[0])

    def test_red_when_a_table_is_renamed(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "supabase/migrations/20260201000000_x.sql",
                "alter table public.motion_profiles rename to motion_people;\n",
            )
            self.assertEqual(len(gate.check_server_contract(Path(tmp), _manifest())), 1)

    def test_red_when_a_column_of_the_table_is_dropped(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "supabase/migrations/20260201000000_x.sql",
                "alter table public.motion_profiles\n  drop column birth_year;\n",
            )
            self.assertEqual(len(gate.check_server_contract(Path(tmp), _manifest())), 1)

    def test_red_when_an_rpc_is_dropped_and_not_recreated(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "supabase/migrations/20260201000000_x.sql",
                "drop function public.motion_was_account_deleted(uuid);\n",
            )
            found = gate.check_server_contract(Path(tmp), _manifest())
            self.assertEqual(len(found), 1)
            self.assertIn("motion_was_account_deleted", found[0])

    def test_green_when_an_rpc_is_dropped_and_recreated_later(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "supabase/migrations/20260201000000_x.sql",
                "drop function public.motion_was_account_deleted(uuid);\n"
                "create function public.motion_was_account_deleted(uuid, text)\n"
                "returns boolean language sql as $$ select false $$;\n",
            )
            self.assertEqual(gate.check_server_contract(Path(tmp), _manifest()), [])

    def test_red_when_an_edge_function_is_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            os.remove(Path(tmp) / "supabase/functions/motion-check-membership/index.ts")
            found = gate.check_server_contract(Path(tmp), _manifest())
            self.assertEqual(len(found), 1)
            self.assertIn("motion-check-membership", found[0])

    def test_red_when_a_listed_table_never_existed(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            manifest = _manifest()
            manifest["server_contract"]["tables"] = ["motion_missing"]
            self.assertEqual(len(gate.check_server_contract(Path(tmp), manifest)), 1)


class NewMigrationTest(unittest.TestCase):
    def test_old_migrations_are_not_judged(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "supabase/migrations/20250101000000_old.sql", "drop table public.legacy;\n")
            self.assertEqual(gate.check_new_migrations(Path(tmp), _manifest()), [])

    def test_additive_new_migration_is_green(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "supabase/migrations/20260301000000_add.sql",
                "create table public.motion_extra (id uuid);\n"
                # K-1: every created table must enable row level security in the same file
                "alter table public.motion_extra enable row level security;\n"
                # H-27 add-on 6: a column is added only to a table created in the same file
                "alter table public.motion_extra add column nickname text;\n",
            )
            self.assertEqual(gate.check_new_migrations(Path(tmp), _manifest()), [])

    def test_new_destructive_statements_are_red(self):
        statements = [
            "drop table public.motion_extra;",
            "alter table public.motion_profiles drop column birth_year;",
            "alter table public.motion_profiles rename column birth_year to by;",
            "alter table public.motion_profiles alter column birth_year type text;",
            "alter table public.motion_profiles alter column birth_year set not null;",
            "alter table public.motion_profiles drop constraint motion_profiles_pkey;",
            "drop function public.motion_was_account_deleted(uuid);",
            "truncate public.motion_profiles;",
        ]
        for statement in statements:
            with self.subTest(statement=statement):
                with tempfile.TemporaryDirectory() as tmp:
                    _core_tree(tmp)
                    _write(tmp, "supabase/migrations/20260301000000_bad.sql", statement + "\n")
                    self.assertEqual(len(gate.check_new_migrations(Path(tmp), _manifest())), 1)

    def test_comment_mentions_do_not_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "supabase/migrations/20260301000000_note.sql",
                "-- we never drop table public.motion_profiles here\n"
                "/* drop column birth_year */\n"
                "create table public.motion_extra (id uuid);\n"
                "alter table public.motion_extra enable row level security;\n",  # K-1: RLS is mandatory
            )
            self.assertEqual(gate.check_new_migrations(Path(tmp), _manifest()), [])


BREAKER = "alter table public.motion_profiles drop column birth_year;\n"


INTERNAL_BREAKER = "drop function public.internal_helper(uuid);\n"

# Every shape of the retired escape marker, well-formed or not.
RETIRED_MARKERS = [
    "-- compat-break-ok: OST-1",
    "-- compat-break-ok: OST-CORE-004 reviewed with the frozen-app owners",
    "-- compat-break-ok: OST-215 reason text after the ticket",
    "-- compat-break-ok:",
    "-- compat-break-ok: reviewed",
    "-- compat-break-ok: OST-0",
    "-- compat-break-ok: GENERIC-1",
    "/* compat-break-ok: OST-12 */",
    "comment on table public.motion_profiles is 'x'; -- compat-break-ok: OST-12",
]


class NoEscapeHatchTest(unittest.TestCase):
    """Decision: no in-file way exists to excuse a destructive migration.

    A deliberate break needs a ticket, an Orchestration decision and a SEPARATE
    PR that moves the gate baseline (migration_baseline / frozen_consumers).
    Writing `compat-break-ok` in a migration must change nothing.
    """

    def _run(self, migration_text):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "supabase/migrations/20260301000000_m.sql", migration_text)
            return gate.run_all(Path(tmp), _manifest())

    def test_unmarked_breaker_is_red(self):
        for breaker in (BREAKER, INTERNAL_BREAKER):
            with self.subTest(breaker=breaker):
                self.assertTrue(self._run(breaker))

    def test_a_marker_comment_never_excuses_a_breaker(self):
        for marker in RETIRED_MARKERS:
            for breaker in (BREAKER, INTERNAL_BREAKER):
                with self.subTest(marker=marker, breaker=breaker):
                    found = self._run(marker + "\n" + breaker)
                    self.assertTrue(found)
                    self.assertTrue(any("destructive" in p or "motion_profiles" in p for p in found), found)

    def test_a_marker_gives_the_same_verdict_as_no_marker(self):
        for breaker in (BREAKER, INTERNAL_BREAKER):
            plain = self._run(breaker)
            for marker in RETIRED_MARKERS:
                with self.subTest(marker=marker):
                    if marker.startswith("comment on"):
                        # K-1: this marker line carries a statement of its own (`comment on` is red), so the
                        # verdict names one more statement; it must still be red and still not be excused.
                        self.assertTrue(self._run(marker + "\n" + breaker))
                        continue
                    self.assertEqual(self._run(marker + "\n" + breaker), plain)

    def test_the_marker_word_alone_is_just_a_comment(self):
        self.assertEqual(
            self._run(
                "-- compat-break-ok: OST-1\n" + SERVER_TABLE_SQL
            ),
            [],
        )

    def test_no_escape_code_is_left(self):
        for name in ("MARKER_LINE", "MARKER_WORD", "acknowledged_breaks"):
            self.assertFalse(hasattr(gate, name), name)
        source = (REPO / "tools" / "consumer_contract" / "contract_check.py").read_text(encoding="utf-8")
        self.assertNotIn("ACK:", source)

    def test_cli_is_red_and_prints_no_ack_for_a_marked_breaker(self):
        script = REPO / "tools" / "consumer_contract" / "contract_check.py"
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "supabase/migrations/20260301000000_m.sql", RETIRED_MARKERS[1] + "\n" + INTERNAL_BREAKER)
            manifest_path = Path(tmp) / "manifest.json"
            manifest_path.write_text(json.dumps(_manifest()), encoding="utf-8")
            run = subprocess.run(
                [sys.executable, "-I", str(script), "--root", tmp, "--manifest", str(manifest_path)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
            self.assertNotIn("ACK", run.stdout)
            self.assertIn("destructive", run.stdout)


class VacuousGateTest(unittest.TestCase):
    """A gate that checked nothing must not look green."""

    def _problems(self, manifest, build=True):
        with tempfile.TemporaryDirectory() as tmp:
            if build:
                _core_tree(tmp)
            return gate.run_all(Path(tmp), manifest)

    def test_no_frozen_app(self):
        self.assertTrue(self._problems(_manifest(frozen=[])))

    def test_app_without_used_types(self):
        entry = {"app": "app_one", "pin": "0" * 40, "used_types": {}}
        self.assertTrue(self._problems(_manifest(frozen=[entry])))
        entry["used_types"] = {"motion_core": []}
        self.assertTrue(self._problems(_manifest(frozen=[entry])))

    def test_short_or_missing_pin(self):
        entry = {"app": "app_one", "pin": "abc1234", "used_types": {"motion_core": ["PoseFrame"]}}
        self.assertTrue(self._problems(_manifest(frozen=[entry])))

    def test_empty_server_contract_lists(self):
        for key in ("tables", "rpcs", "edge_functions"):
            with self.subTest(key=key):
                manifest = _manifest()
                manifest["server_contract"][key] = []
                self.assertTrue(self._problems(manifest))

    def test_bad_baseline_and_schema(self):
        self.assertTrue(self._problems(_manifest(migration_baseline="soon")))
        self.assertTrue(self._problems(_manifest(schema=2)))

    def test_tree_without_migrations_or_packages(self):
        with tempfile.TemporaryDirectory() as tmp:
            found = gate.run_all(Path(tmp), _manifest())
            self.assertTrue(any("no migration" in p for p in found))
            self.assertTrue(any("no Core package" in p for p in found))

    def test_cli_is_red_on_an_unreadable_manifest(self):
        script = REPO / "tools" / "consumer_contract" / "contract_check.py"
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            broken = Path(tmp) / "manifest.json"
            broken.write_text("{ not json", encoding="utf-8")
            run = subprocess.run(
                [sys.executable, "-I", str(script), "--root", tmp, "--manifest", str(broken)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
            missing = subprocess.run(
                [sys.executable, "-I", str(script), "--root", tmp, "--manifest", str(Path(tmp) / "nope.json")],
                capture_output=True,
                text=True,
            )
            self.assertEqual(missing.returncode, 1, missing.stdout + missing.stderr)

    def test_green_run_reports_what_it_checked(self):
        script = REPO / "tools" / "consumer_contract" / "contract_check.py"
        run = subprocess.run([sys.executable, "-I", str(script), "--root", str(REPO)], capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertRegex(run.stdout, r"4 frozen apps, \d+ used types, 5 tables, 1 rpcs, 5 edge functions, \d+ migrations")


class BaselineIntegrityTest(unittest.TestCase):
    """Independent review BLOCKER 1: a date check alone can be walked around."""

    def _problems(self, mutate):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            mutate(Path(tmp))
            return gate.run_all(Path(tmp), _manifest())

    def test_untouched_baseline_is_green(self):
        self.assertEqual(self._problems(lambda root: None), [])

    def test_editing_a_baseline_migration_in_place_is_red(self):
        found = self._problems(
            lambda root: _write(root, f"supabase/migrations/{BASE_NAME}", BASE_SQL + "drop table public.foo;\n")
        )
        self.assertTrue(any("changed" in p and BASE_NAME in p for p in found), found)

    def test_deleting_a_baseline_migration_is_red(self):
        def mutate(root):
            _write(root, "supabase/migrations/20260101000001_later.sql", "create table public.motion_extra (id uuid);\n")
            os.remove(root / f"supabase/migrations/{BASE_NAME}")

        found = self._problems(mutate)
        self.assertTrue(any("missing" in p and BASE_NAME in p for p in found), found)

    def test_backdated_or_equal_stamp_new_migration_is_red_even_if_harmless(self):
        harmless = "create table public.motion_extra (id uuid);\nalter table public.motion_extra enable row level security;\n"
        for name in ("20200101000000_x.sql", "20260101000000_x.sql"):
            with self.subTest(name=name):
                found = self._problems(lambda root: _write(root, f"supabase/migrations/{name}", harmless))
                self.assertTrue(any("not in the baseline" in p for p in found), found)

    def test_harmless_later_migration_is_green(self):
        found = self._problems(lambda root: _write(root, "supabase/migrations/20260101000001_ok.sql", SERVER_TABLE_SQL))
        self.assertEqual(found, [])

    def test_backdated_destructive_migration_is_red(self):
        found = self._problems(
            lambda root: _write(root, "supabase/migrations/20200101000000_x.sql", "drop table public.foo;\n")
        )
        self.assertTrue(found)

    def test_baseline_listing_must_match_the_baseline_stamp(self):
        manifest = _manifest()
        manifest["baseline_migrations"]["20300101000000_future.sql"] = "0" * 64
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            self.assertTrue(gate.run_all(Path(tmp), manifest))

    def test_empty_baseline_listing_is_not_a_green_gate(self):
        manifest = _manifest(baseline_migrations={})
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            self.assertTrue(gate.run_all(Path(tmp), manifest))


class SqlMaskingTest(unittest.TestCase):
    """Independent review BLOCKER 2: the comment stripper must know quotes."""

    def test_string_literals_hide_comment_openers_and_semicolons(self):
        masked = gate.mask_sql("select '--'; drop table public.motion_profiles;")
        self.assertIn("drop table public.motion_profiles", masked)
        masked = gate.mask_sql("select '/*'; drop table public.foo; select '*/';")
        self.assertIn("drop table public.foo", masked)
        self.assertNotIn(";'", gate.mask_sql("select 'a;b' ;"))

    def test_doubled_quote_and_e_string_escapes(self):
        self.assertIn("drop table x", gate.mask_sql("select 'it''s -- fine'; drop table x;"))
        with self.assertRaises(ValueError):  # E strings are outside the narrow grammar
            gate.mask_sql("select E'a\\' -- b'; drop table x;")

    def test_comments_are_removed_and_block_comments_nest(self):
        masked = gate.mask_sql("-- drop table a;\n/* x /* drop table b */ drop table c */ select 1;")
        self.assertNotIn("drop table", masked)

    def test_dollar_quoted_bodies_are_masked(self):
        masked = gate.mask_sql("create function f() returns void language plpgsql as $b$ begin delete from t; end $b$;")
        self.assertNotIn("delete from", masked)
        self.assertIn("create function", masked)

    def test_text_inside_strings_is_not_executable_sql(self):
        masked = gate.mask_sql("comment on column public.t.c is 'does not truncate; drop table x';")
        self.assertNotIn("truncate", masked)
        self.assertNotIn("drop table", masked)


NEW_NAME = "20260301000000_m.sql"
BYPASS_ATTEMPTS = [
    "select '--'; drop table public.motion_profiles;",
    "select '/*'; drop table public.foo; select '*/';",
    "alter table public.motion_profiles drop age_band;",
    "alter table public.motion_profiles alter column birth_year set default ';', drop column birth_year;",
    "alter function public.motion_was_account_deleted(uuid) rename to zzz;",
    "revoke select on public.motion_profiles from anon;",
    "delete from public.motion_profiles;",
    "update public.motion_profiles set birth_year = null;",
    "drop policy p on public.motion_profiles;",
    "drop index i;",
    "drop trigger t on public.motion_profiles;",
    "drop procedure p();",
    "drop aggregate a(int);",
    "drop domain d;",
    "drop sequence s;",
    "drop extension e;",
    "alter view v rename to w;",
    "alter index i rename to j;",
    "alter table public.motion_profiles disable row level security;",
    "alter table public.motion_profiles detach partition p;",
    'alter table "public"."motion_profiles" drop column "birth_year";',
    'drop table "public"."motion_profiles";',
    "do $$ begin execute 'dr' || 'op table public.motion_profiles'; end $$;",
    "DROP TABLE IF EXISTS PUBLIC.MOTION_PROFILES;",
    "drop schema public cascade;",
    "drop materialized view mv;",
    "drop type t;",
]
ADDITIVE_STATEMENTS = [
    "create index i on public.motion_profiles (id);",
    "create table public.motion_extra (id uuid);\nalter table public.motion_extra enable row level security;",
    "create table public.motion_extra2 (id uuid);\nalter table public.motion_extra2 enable row level security;\n"
    "alter table public.motion_extra2 add column nickname text;",
]
# K-1 (Orchestration 2026-12-03 12:20): these were additive under the allow-list of 97eae3b and are now
# RED on purpose. The direction of their test changed (green -> red); nothing was deleted.
FORMER_ADDITIVE_NOW_RED = [
    # H-27 add-on 6 (review #6 E2): a column on an EXISTING table can shadow a function parameter
    "alter table public.motion_profiles add column nickname text;",
    "create policy p on public.motion_profiles for select using (true);",
    "grant select on public.motion_extra to authenticated;",
    "create table public.motion_extra (id uuid);\n"
    "insert into public.motion_extra (id) values (gen_random_uuid()) on conflict do nothing;",
    "comment on column public.motion_profiles.id is 'does not truncate; drop table x';",
    "create function public.motion_helper() returns void language plpgsql as $$ begin delete from public.motion_extra; end $$;",
]


class BypassRegressionTest(unittest.TestCase):
    """Every shape the independent review found must be red; additive stays green."""

    def _new(self, sql):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, f"supabase/migrations/{NEW_NAME}", sql + "\n")
            return gate.check_new_migrations(Path(tmp), _manifest())

    def test_each_bypass_attempt_is_red(self):
        for sql in BYPASS_ATTEMPTS:
            with self.subTest(sql=sql):
                self.assertEqual(len(self._new(sql)), 1)

    def test_additive_statements_stay_green(self):
        for sql in ADDITIVE_STATEMENTS:
            with self.subTest(sql=sql):
                self.assertEqual(self._new(sql), [])

    def test_all_additive_statements_together_stay_green(self):
        self.assertEqual(self._new("\n".join(ADDITIVE_STATEMENTS)), [])

    def test_former_additive_statements_are_red_under_the_coarse_rule(self):
        for sql in FORMER_ADDITIVE_NOW_RED:
            with self.subTest(sql=sql):
                self.assertEqual(len(self._new(sql)), 1)

    def test_server_contract_sees_quoted_schema_names_and_hidden_statements(self):
        cases = [
            'drop table "public"."motion_profiles";',
            "select '--'; drop table public.motion_profiles;",
            'alter table "public"."motion_profiles" rename to "motion_people";',
            "alter table public.motion_profiles drop birth_year;",
            'alter table public.motion_profiles drop column "birth_year";',
            "alter function public.motion_was_account_deleted(uuid) rename to zzz;",
            'drop function "public"."motion_was_account_deleted"(uuid);',
        ]
        for sql in cases:
            with self.subTest(sql=sql):
                with tempfile.TemporaryDirectory() as tmp:
                    _core_tree(tmp)
                    _write(tmp, "supabase/migrations/20260201000000_x.sql", sql + "\n")
                    self.assertTrue(gate.check_server_contract(Path(tmp), _manifest()))

    def test_unknown_statement_kinds_are_not_silently_green_for_do_blocks(self):
        self.assertEqual(len(self._new("do $$ begin null; end $$;")), 1)


class SymbolSurfaceTest(unittest.TestCase):
    """Review MAJOR: top-level functions and constants are API too."""

    FUNCS = (
        "bool isLessonUnlocked(int n) => n < 3;\n"
        "const int motionFreeLessonLimit = 3;\n"
        "final String motionBrand = 'x';\n"
        "Future<String> computeSha256Hex(List<int> bytes) async => '';\n"
        "bool _private() => true;\n"
    )

    def _tree(self, tmp, funcs=None):
        _core_tree(tmp)
        _write(tmp, "packages/motion_core/lib/src/funcs.dart", funcs or self.FUNCS)
        _write(
            tmp,
            "packages/motion_core/lib/motion_core.dart",
            BARREL + "export 'src/funcs.dart';\n",
        )

    def _manifest_with(self, names):
        entry = {"app": "app_one", "pin": "0" * 40, "used_types": {"motion_core": ["PoseFrame", *names]}}
        return _manifest(frozen=[entry])

    def test_top_level_functions_and_constants_are_declared(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._tree(tmp)
            names = gate.declared_types(Path(tmp))["motion_core"]
            for name in ("isLessonUnlocked", "motionFreeLessonLimit", "motionBrand", "computeSha256Hex"):
                self.assertIn(name, names)
            self.assertNotIn("_private", names)

    def test_red_when_a_used_function_is_renamed(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._tree(tmp, self.FUNCS.replace("isLessonUnlocked", "isLessonOpen"))
            found = gate.check_surface(Path(tmp), self._manifest_with(["isLessonUnlocked"]))
            self.assertEqual(len(found), 1)
            self.assertIn("isLessonUnlocked", found[0])

    def test_green_when_used_symbols_remain(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._tree(tmp)
            names = ["isLessonUnlocked", "motionFreeLessonLimit", "computeSha256Hex"]
            self.assertEqual(gate.check_surface(Path(tmp), self._manifest_with(names)), [])

    def test_local_variables_and_members_are_not_declarations(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "packages/motion_core/lib/src/pose.dart",
                POSE + "class Holder {\n  int count = 0;\n  void run() {\n    final inner = 1;\n  }\n}\n",
            )
            names = gate.declared_types(Path(tmp))["motion_core"]
            self.assertNotIn("count", names)
            self.assertNotIn("inner", names)
            self.assertNotIn("run", names)


class ExportCombinatorTest(unittest.TestCase):
    def _names(self, barrel):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "packages/motion_core/lib/motion_core.dart", barrel)
            return gate.declared_types(Path(tmp))["motion_core"]

    def test_show_limits_the_exported_names(self):
        self.assertEqual(self._names("library;\nexport 'src/pose.dart' show PoseFrame;\n"), {"PoseFrame"})

    def test_hide_removes_names(self):
        self.assertEqual(self._names("library;\nexport 'src/pose.dart' hide PoseKind;\n"), {"PoseFrame"})


REVIEW2_RED = [
    # BLOCKER 1: type change without the COLUMN keyword / SET DATA TYPE / IF EXISTS.
    "alter table public.motion_profiles alter birth_year type text;",
    "alter table public.motion_profiles alter birth_year set data type text;",
    "alter table if exists public.motion_profiles alter birth_year type text;",
    "alter table public.motion_profiles alter column birth_year set data type bigint;",
    # BLOCKER 2: `foo$bar$` is ONE identifier, the dollar quote opens later.
    "select 1 as foo$bar$;\ndrop table public.motion_profiles;\nselect $bar$ x $bar$;",
    "select 1 as a$$;\ndrop table public.motion_profiles;\nselect $$ x $$;",
    "create table public.motion_t9 (a$x$ int);\ndrop table public.motion_profiles;\nselect $x$ y $x$;",
    # BLOCKER 3: a WITH (CTE) statement hides the data change.
    "with a as (select 1) delete from public.motion_profiles;",
    "with a as (select 1) update public.motion_profiles set birth_year = 1;",
    "with a as (delete from public.motion_extra returning 1) select 1;",
    "merge into public.motion_profiles t using (select 1) s on true when matched then delete;",
    # MAJOR 6: statements that tighten or break a client without dropping anything.
    "alter policy p on public.motion_profiles using (false);",
    "create policy p on public.motion_profiles as restrictive for all using (false);",
    "alter table public.motion_profiles add column z int not null;",
    "alter table public.motion_profiles add constraint c check (false);",
    "alter table public.motion_profiles add constraint u unique (id);",
    # A constraint on an EXISTING table tightens it, `not valid` included (new writes are checked).
    "alter table public.motion_profiles add constraint c check (birth_year > 0) not valid;",
    "alter table public.motion_profiles add constraint c check (birth_year > 0);",
    "alter table public.motion_profiles enable row level security;",
    "create unique index i on public.motion_profiles (id);",
    "alter table public.motion_profiles owner to postgres;",
    "alter function public.motion_was_account_deleted(uuid) security invoker;",
    "alter default privileges in schema public revoke all on tables from anon;",
    "alter table public.motion_profiles disable trigger t;",
    "create rule r as on insert to public.motion_profiles do instead nothing;",
    "alter table public.motion_profiles set schema other;",
    "alter function public.motion_was_account_deleted(uuid) set schema other;",
    # MAJOR 5 stays red: revoke on an object this migration did NOT create.
    "revoke all on function public.motion_was_account_deleted(uuid) from anon;",
]
REVIEW2_GREEN = [
    "create index i on public.motion_profiles (id);",
    "create table public.motion_nick (id int);\nalter table public.motion_nick enable row level security;\n"
    "alter table public.motion_nick add column nickname text;",  # H-27 add-on 6: same-file table only
    # masking: a name with `$` hides nothing and shows nothing (K-1: the table also enables RLS)
    "create table public.motion_t (foo$bar$ int);\nalter table public.motion_t enable row level security;",
]
# K-1: green under the allow-list of 97eae3b, RED under the coarse file-level rule (direction changed).
REVIEW2_GREEN_NOW_RED = [
    "alter table public.motion_profiles add column nickname text;",  # H-27 add-on 6: existing table
    "alter table public.motion_profiles add column z int not null default 0;",  # default + NOT NULL
    "comment on table public.motion_profiles is $bar$ drop table public.motion_profiles; $bar$;",  # comment on
    "create table public.motion_extra (id uuid);\nrevoke all on public.motion_extra from public, anon;",  # no RLS
    "create function public.motion_pure(int) returns int language sql as $$ select 1 $$;\n"
    "revoke all on function public.motion_pure(int) from public, anon;",  # function
]


class ReviewTwoRegressionTest(unittest.TestCase):
    """Independent review #2 of 90d8b4f: every shape it found is red; the safe forms stay green."""

    def _new(self, sql):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, f"supabase/migrations/{NEW_NAME}", sql + "\n")
            return gate.check_new_migrations(Path(tmp), _manifest())

    def test_each_shape_from_the_review_is_red(self):
        for sql in REVIEW2_RED:
            with self.subTest(sql=sql):
                self.assertEqual(len(self._new(sql)), 1)

    def test_safe_shapes_stay_green(self):
        for sql in REVIEW2_GREEN:
            with self.subTest(sql=sql):
                self.assertEqual(self._new(sql), [])

    def test_former_safe_shapes_outside_the_coarse_rule_are_red(self):
        for sql in REVIEW2_GREEN_NOW_RED:
            with self.subTest(sql=sql):
                self.assertEqual(len(self._new(sql)), 1)

    def test_dollar_in_identifier_is_not_a_quote(self):
        self.assertIn("drop table", gate.mask_sql("select 1 as foo$bar$;\ndrop table t;\nselect $bar$ x $bar$;"))

    def test_part_of_files_are_part_of_the_library(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "packages/motion_core/lib/motion_core.dart",
                BARREL + "export 'src/controller.dart';\n",
            )
            _write(tmp, "packages/motion_core/lib/src/controller.dart", "part 'lease.dart';\nclass Controller {}\n")
            _write(tmp, "packages/motion_core/lib/src/lease.dart", "part of 'controller.dart';\nclass CaptureLease {}\n")
            self.assertIn("CaptureLease", gate.declared_types(Path(tmp))["motion_core"])
            entry = {"app": "app_one", "pin": "0" * 40, "used_types": {"motion_core": ["CaptureLease"]}}
            self.assertEqual(gate.check_surface(Path(tmp), _manifest(frozen=[entry])), [])
            _write(tmp, "packages/motion_core/lib/src/lease.dart", "part of 'controller.dart';\nclass LeaseRenamed {}\n")
            self.assertEqual(len(gate.check_surface(Path(tmp), _manifest(frozen=[entry]))), 1)


REVIEW3_RED = [
    # BLOCKER: `drop` after any ALTER, not only `alter table`.
    "alter publication supabase_realtime drop table public.motion_profiles;",
    "alter extension e drop table t;",
    "alter materialized view mv drop column a;",
    "alter foreign table ft drop column a;",
    "alter type ty drop attribute a;",
    "alter domain d drop constraint c;",
    # MAJOR 1: logic that runs at migration time from a function the migration creates.
    "create function public.zz() returns void language plpgsql as $$ begin delete from public.motion_profiles; end $$;\n"
    "select public.zz();",
    "create function public.zz() returns void language plpgsql as $$ begin delete from public.motion_profiles; end $$;\n"
    "call public.zz();",
    "create procedure public.zz() language plpgsql as $$ begin delete from public.motion_profiles; end $$;\n"
    "call public.zz();",
    "create function public.zz() returns void language sql begin atomic delete from public.motion_profiles; end;",
    # MAJOR 2: redefining a contract function with another header, a trigger on an old table.
    "create or replace function public.motion_was_account_deleted(uuid) returns boolean language sql security invoker as $$ select false $$;",
    "create or replace function public.motion_was_account_deleted(uuid) returns boolean language sql security definer set search_path = '' as $$ select false $$;",
    "create or replace function public.motion_was_account_deleted(uuid) returns text language sql as $$ select 'x' $$;",
    "create trigger tg before insert on public.motion_profiles for each row execute function public.f();",
    "create constraint trigger tg after insert on public.motion_profiles for each row execute function public.f();",
    # MAJOR 3: other statements that break a client without dropping anything.
    # Orchestration (H-27 add-on 3): even a same-header body fix of a contract function is red.
    "create or replace function public.motion_was_account_deleted(uuid)\nreturns boolean language sql as $$ select true $$;",
    # Allow-list: anything not listed is red, whatever it does.
    "select 1;",
    "select public.motion_was_account_deleted(null);",
    "do $$ begin null; end $$;",
    "call public.f();",
    "explain select 1;",
    "set search_path = public;",
    "begin;",
    "create extension pgcrypto;",
    "create view public.v as select 1;",
    "create table public.motion_x as select 1;",
    "update public.motion_extra set id = null;",
    "insert into public.motion_profiles (id) values (gen_random_uuid());",
    "with a as (select 1) insert into public.motion_extra select 1 returning 1;",
    "alter role anon nologin;",
    "alter user authenticator set statement_timeout = '1ms';",
    "alter role authenticator set statement_timeout = '1ms';",
    "alter sequence public.some_seq restart with 1;",
    "alter sequence public.some_seq maxvalue 5;",
    "alter domain d add constraint c check (value > 0);",
    "alter domain d set not null;",
    # MINOR: quoted column name with a space, EXPLAIN ANALYZE really runs the statement.
    'alter table public.motion_profiles alter column "birth year" type bigint;',
    'alter table public.motion_profiles alter column "birth year" set data type bigint;',
    "explain analyze delete from public.motion_profiles;",
    "explain (analyze, verbose) update public.motion_profiles set birth_year = 1;",
]
REVIEW3_GREEN = [
    "create table public.motion_x (id int);\nalter table public.motion_x enable row level security;",
]
# K-1: green under the allow-list of 97eae3b (function, trigger, sequence), RED under the coarse rule.
REVIEW3_GREEN_NOW_RED = [
    "create function public.motion_new(int) returns int language sql as $$ select 1 $$;",
    "create table public.motion_x (id int);\ncreate trigger tg before insert on public.motion_x for each row execute function public.f();",
    "create table public.motion_x (id int);\ncreate sequence public.s;\nalter sequence public.s owned by public.motion_x.id;",
    "create sequence public.s;\nalter sequence public.s increment by 2;",
]
# Must be RED: a drop hidden behind `a$$$x$` (one identifier) is a real drop.
REVIEW3_HIDDEN_DROP = "select 1 as a$$$x$;\ndrop table public.motion_profiles;\nselect $x$ q $x$;"


class ReviewThreeRegressionTest(unittest.TestCase):
    """Independent review #3 of 3fc13df: BLOCKER 1, MAJOR 3, MINOR 4."""

    def _new(self, sql):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, f"supabase/migrations/{NEW_NAME}", sql + "\n")
            return gate.check_new_migrations(Path(tmp), _manifest())

    def test_each_shape_from_review_three_is_red(self):
        for sql in REVIEW3_RED:
            with self.subTest(sql=sql):
                self.assertTrue(self._new(sql), sql)

    def test_safe_shapes_stay_green(self):
        for sql in REVIEW3_GREEN:
            with self.subTest(sql=sql):
                self.assertEqual(self._new(sql), [], sql)

    def test_former_safe_shapes_outside_the_coarse_rule_are_red(self):
        for sql in REVIEW3_GREEN_NOW_RED:
            with self.subTest(sql=sql):
                self.assertTrue(self._new(sql), sql)

    def test_dollar_run_inside_an_identifier_is_not_a_quote(self):
        masked = gate.mask_sql("select 1 as a$$$x$;\ndrop table t;\nselect $x$ q $x$;")
        self.assertEqual([s for s in masked.split(";") if s.strip()][1].strip(), "drop table t")
        self.assertTrue(self._new(REVIEW3_HIDDEN_DROP))

    def test_publication_drop_of_a_contract_table_breaks_the_server_contract(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "supabase/migrations/20260201000000_pub.sql",
                "alter publication supabase_realtime drop table public.motion_profiles;\n",
            )
            self.assertTrue(gate.check_server_contract(Path(tmp), _manifest()))

    def test_the_docs_count_matches_the_gate(self):
        text = (REPO / "docs" / "85-GERIYE-UYUM-KAPISI.md").read_text(encoding="utf-8")
        manifest = gate.load_manifest(REPO)
        names = {n for e in manifest["frozen"] for v in e["used_types"].values() for n in v}
        self.assertIn(f"bugün {len(names)} tekil ad", text)


ALLOW_LIST_GREEN = [
    # K-1 (Orchestration 12:20): the four permitted statement forms, each one checked on its own.
    "create table public.motion_new (id uuid, n int);\nalter table public.motion_new enable row level security;",
    # (ii) only on a table created in the same file (H-27 add-on 6)
    "create table public.motion_new (id int);\nalter table public.motion_new enable row level security;\n"
    "alter table public.motion_new add column a text;",
    "create table public.motion_new (id int);\nalter table public.motion_new enable row level security;\n"
    "alter table public.motion_new add column a int, add column b text null;",
    "create index i on public.motion_profiles (id);",
    "create table public.motion_new (id int);\nalter table public.motion_new enable row level security;\n"
    "revoke all on public.motion_new from anon, authenticated;",
]
# K-1: the allow-list of 97eae3b. Everything here that is not one of the four forms above is RED now
# (direction changed green -> red, see AllowListTest.test_former_allow_list_forms_outside_k1_are_red).
ALLOW_LIST_FORMER_GREEN = [
    # create table: a NEW name
    "create table public.motion_new (id uuid, n int);",
    # alter table on an existing table: only additions (nullable or with a value)
    "alter table public.motion_profiles add column a text;",
    "alter table public.motion_profiles add column if not exists a int default 0, add column b text;",
    "alter table public.motion_profiles add column c int not null default 1;",
    "alter table public.motion_profiles add column d uuid references public.motion_profiles (id);",
    # indexes (unique only on a table created here)
    "create index i on public.motion_profiles (id);",
    "create index concurrently i2 on public.motion_profiles using btree (birth_year);",
    "create table public.motion_new (id uuid);\ncreate unique index u on public.motion_new (id);",
    # functions and procedures: a NEW name, plain body
    "create function public.motion_fresh(int) returns int language sql as $$ select 1 $$;",
    "create function public.motion_fresh2() returns void language plpgsql as $$ begin null; end $$;",
    "create procedure public.motion_proc() language plpgsql as $$ begin null; end $$;",
    # triggers only on a table created here
    "create table public.motion_new (id uuid);\ncreate trigger tg before insert on public.motion_new "
    "for each row execute function public.f();",
    # policies (permissive), grants, comments
    "create policy p on public.motion_profiles for select using (true);",
    'create policy "own_rows" on public.motion_profiles for all to authenticated using (id = auth.uid());',
    "grant select, insert on public.motion_profiles to authenticated;",
    "grant execute on function public.motion_was_account_deleted(uuid) to service_role;",
    "comment on table public.motion_profiles is 'a note; with a semicolon';",
    # insert only into a table created here; sequences and types: NEW names
    "create table public.motion_new (id int);\ninsert into public.motion_new (id) values (1), (2);",
    "create sequence public.motion_seq;\nalter sequence public.motion_seq owned by none;",
    "create type public.motion_kind as enum ('a', 'b');",
    # revoke on what this migration created (H-22 pattern)
    "create table public.motion_new (id int);\nrevoke all on public.motion_new from public, anon;\n"
    "alter table public.motion_new enable row level security;",
]
ALLOW_LIST_RED = [
    "create table public.motion_profiles (id uuid);",
    "create table if not exists public.motion_profiles (id uuid);",
    "alter table public.motion_profiles add column z int not null;",
    "alter table public.motion_profiles add constraint c check (true);",
    "alter table public.motion_profiles enable row level security;",
    "alter table public.motion_profiles alter column birth_year set default 0;",
    "alter table public.motion_profiles add column a int, drop column b;",
    "alter table public.motion_profiles rename column a to b;",
    "create unique index u on public.motion_profiles (id);",
    "create function public.motion_was_account_deleted(uuid) returns boolean language sql as $$ select 1 $$;",
    "create trigger tg before insert on public.motion_profiles for each row execute function public.f();",
    "create policy p on public.motion_profiles as restrictive for all using (false);",
    "insert into public.motion_profiles (id) values (gen_random_uuid());",
    "create sequence public.s;\nalter sequence public.other restart;",
    "revoke all on public.motion_profiles from anon;",
    "update public.motion_profiles set birth_year = 0;",
    "delete from public.motion_profiles;",
    "truncate public.motion_profiles;",
    "vacuum;",
    # a name created twice, in one migration (sequence / type / function / table)
    "create sequence public.s;\ncreate sequence public.s;",
    "create type public.t as enum ('a');\ncreate type public.t as enum ('b');",
    "create function public.f() returns int language sql as $$ select 1 $$;\n"
    "create function public.f() returns int language sql as $$ select 2 $$;",
    "create table public.a (id int);\ncreate table public.a (id int);",
    # `if not exists` is red everywhere: the name may already be there and the statement does nothing
    "create sequence if not exists public.s;",
    "create index if not exists i on public.motion_profiles (id);",
]


REVIEW4_RED = [
    # B1: the lexer must read SQL exactly as PostgreSQL does.
    "comment on table public.motion_x is $é$ ' $é$;\ndrop table public.motion_profiles;\n"
    "comment on table public.motion_x is $é$ ' $é$;",
    "create type a$e as enum ('\\');\ncreate table newt (v a$e);\ninsert into newt values (a$e'\\');\n"
    "drop table public.motion_profiles;\ninsert into newt values (a$e'\\');",
    # B2: a bracket inside a quoted name must not confuse the action splitter or the name reader.
    'alter table public.motion_profiles add column "x(" int, alter column display_name type int;',
    'alter table public.motion_profiles add column "x(" int, drop constraint motion_profiles_pkey;',
    'alter table public.motion_profiles add column "x)" int, disable row level security;',
    'create table "x(" (a int);\nrevoke all on table "x(", public.motion_profiles from anon;',
    # B3: a function this migration creates must not run at migration time.
    "create function public.bad() returns int language plpgsql as $$ begin delete from public.motion_profiles; return 1; end $$;\n"
    "alter table public.motion_profiles add column z int default public.bad();",
    "create function public.bad() returns int language plpgsql as $$ begin return 1; end $$;\n"
    "create table public.newt (id int);\ninsert into public.newt values (public.bad());",
    "create function public.trg() returns trigger language plpgsql as $$ begin delete from public.motion_profiles; return new; end $$;\n"
    "create table public.newt (id int);\n"
    "create trigger tr before insert on public.newt for each row execute function public.trg();\n"
    "insert into public.newt values (1);",
    "create function public.bad() returns int language sql as $$ select 1 $$;\n"
    "create index i on public.motion_profiles (public.bad(id));",
    # B4: the trigger target is the table after the event list, not an `on` inside a quoted name.
    'alter table public.motion_profiles add column "a on newt" int;\ncreate table newt (id int);\n'
    'create trigger tr before insert or update of "a on newt" on public.motion_profiles '
    "for each row execute function public.trg();",
    # M1: NOT NULL / inline constraints on an existing table.
    'alter table public.motion_profiles add column "default" int not null;',
    "alter table public.motion_profiles add column generated int not null;",
    "alter table public.motion_profiles add column a int not null default null;",
    "alter table public.motion_profiles add column a int check (coalesce(a, 0) = 1);",
    "alter table public.motion_profiles add column a int unique;",
    "alter table public.motion_profiles add column a int primary key;",
    # M2: objects the migrations cannot see, quoted-name case.
    "create table if not exists auth.users (id uuid);\n"
    "create trigger t before insert on auth.users for each row execute function public.f();",
    "create table if not exists public.motion_new (id uuid);",
    "create sequence if not exists public.s;",
    "create type if not exists public.t as enum ('a');",
    "create or replace function auth.uid() returns uuid language sql as $$ select null::uuid $$;",
    "create or replace function public.handle_new_user() returns trigger language plpgsql as $$ begin return new; end $$;",
    'create table "N1" (id int);\nrevoke all on public.n1 from anon;',
    # m1, m3
    "create table public.c () inherits (public.motion_profiles);",
    "comment on table public.motion_profiles is 'abc;",
    "/* drop table public.motion_x;",
    'create table "unterminated (a int);',
    "create table public.motion_x (a int);\ncomment on table public.motion_x is $$ never closed;",
]
REVIEW4_GREEN = [
    # quoted names that are plain lower-case are the same object as unquoted ones (PostgreSQL rule)
    'create table "motion_new" (id int);\nalter table public.motion_new enable row level security;\n'
    "revoke all on public.motion_new from anon, authenticated;",
    'create table public.q ("Weird_Name1" int);\nalter table public.q enable row level security;',
]
# K-1: green under the allow-list of 97eae3b, RED under the coarse rule (direction changed).
REVIEW4_GREEN_NOW_RED = [
    "create table public.n1 (id int generated always as identity);\nrevoke all on sequence public.n1_id_seq from anon;",
    "create table public.n2 (id serial, name text);\nrevoke all on sequence public.n2_id_seq from anon;",
    "create function public.motion_fresh() returns trigger language plpgsql as $$ begin return new; end $$;\n"
    "create table public.motion_new (id int);\n"
    "create trigger tg before insert on public.motion_new for each row execute function public.motion_fresh();",
    'create table "motion_new" (id int);\nrevoke all on public.motion_new from anon;',  # no RLS
    "alter table public.motion_profiles add column a int not null default 5;",
    "alter table public.motion_profiles add column a int generated always as (birth_year + 1) stored;",
    "comment on table public.motion_profiles is $tag$ it's fine; drop table x; $tag$;",
    'create table public.q ("Weird_Name1" int);\ncomment on table public.q is \'ok; fine\';',
]
# Outside the NARROW grammar (Orchestration H-27 add-on 3): red even where PostgreSQL would accept it.
REVIEW4_OUTSIDE_GRAMMAR = [
    "comment on table public.motion_profiles is $é$ it's fine $é$;",  # non-ASCII dollar tag
    "comment on table public.motion_profiles is $a-b$ x $a-b$;",  # odd tag
    "comment on table public.motion_profiles is E'it\\'s';",  # E string
    "comment on table public.motion_profiles is U&'d\\0061t';",  # U& string
    "comment on table public.motion_profiles is B'101';",
    'create table public.q ("weird name(" int);',  # special characters in a quoted name
    'create table public."a;b" (a int);',
    'create table public."a""b" (a int);',
    'create table public."" (a int);',
    "create table public.motion_x (café int);",  # non-ASCII outside strings
    "comment on table public.motion_profiles is 'ok'; -- fine\n/* nested /* comment */ never closed",
]


class ReviewFourRegressionTest(unittest.TestCase):
    """Independent review #4 of 736411b: BLOCKER 4, MAJOR 3, MINOR 5."""

    def _new(self, sql):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, f"supabase/migrations/{NEW_NAME}", sql + "\n")
            return gate.check_new_migrations(Path(tmp), _manifest())

    def test_each_shape_from_review_four_is_red(self):
        for sql in REVIEW4_RED:
            with self.subTest(sql=sql):
                self.assertTrue(self._new(sql), sql)

    def test_safe_shapes_stay_green(self):
        for sql in REVIEW4_GREEN:
            with self.subTest(sql=sql):
                self.assertEqual(self._new(sql), [], sql)

    def test_former_safe_shapes_outside_the_coarse_rule_are_red(self):
        for sql in REVIEW4_GREEN_NOW_RED:
            with self.subTest(sql=sql):
                self.assertTrue(self._new(sql), sql)

    def test_the_lexer_reads_the_forms_it_accepts_exactly(self):
        # `a$e'\'` is the name a$e and a plain string holding a backslash (no E prefix)
        masked = gate.mask_sql("select a$e'\\';\ndrop table x;\nselect a$e'\\';")
        self.assertIn("drop table x", masked)
        masked = gate.mask_sql("select 1 -- it's\n; drop table y; select $tag$ ' $tag$;")
        self.assertIn("drop table y", masked)
        self.assertNotIn("it", masked.replace("select", ""))

    def test_everything_outside_the_narrow_grammar_is_red(self):
        for sql in REVIEW4_OUTSIDE_GRAMMAR:
            with self.subTest(sql=sql):
                self.assertTrue(self._new(sql), sql)
                with self.assertRaises(ValueError):
                    gate.mask_sql(sql)

    def test_a_bracket_in_a_quoted_name_is_outside_the_grammar(self):
        with self.assertRaises(ValueError):
            gate._statements('alter table t add column "x(" int, add column "y)" int;')

    def test_unbalanced_brackets_are_red(self):
        with self.assertRaises(ValueError):
            gate._split_top_level("add column a int default (1, add column b int")

    def test_a_second_migration_cannot_recreate_a_name_the_first_created(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "supabase/migrations/20260201000000_a.sql",
                "create table public.motion_a (id int);\nalter table public.motion_a enable row level security;\n",
            )
            _write(tmp, "supabase/migrations/20260301000000_b.sql", "create table public.motion_a (id int);\n")
            found = gate.check_new_migrations(Path(tmp), _manifest())
            self.assertEqual(len(found), 1)
            self.assertIn("20260301000000_b.sql", found[0])

    def test_depth_mutant_is_noticed(self):
        # a depth that is never raised would join `add column "x(" …, alter …` into one action
        parts = gate._split_top_level("add column a numeric(10, 2), alter column b type int")
        self.assertEqual(len(parts), 2)


class AllowListTest(unittest.TestCase):
    """H-27 add-on 3: a new migration passes only through the short allow-list (fail-closed)."""

    def _new(self, sql):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, f"supabase/migrations/{NEW_NAME}", sql + "\n")
            return gate.check_new_migrations(Path(tmp), _manifest())

    def test_every_listed_form_is_green(self):
        for sql in ALLOW_LIST_GREEN:
            with self.subTest(sql=sql):
                self.assertEqual(self._new(sql), [], sql)

    def test_everything_else_is_red_and_says_who_decides(self):
        for sql in ALLOW_LIST_RED:
            with self.subTest(sql=sql):
                found = self._new(sql)
                self.assertEqual(len(found), 1, sql)
                self.assertIn("Orchestration decision", found[0])
                # K-1: every red message names who decides (verbatim phrase from the decision)
                self.assertIn("Orchestration kararı + tabanı taşıyan ayrı PR", found[0])

    def test_former_allow_list_forms_outside_k1_are_red(self):
        # Of the old list only forms that are also K-1 forms stay green; every other one must be red.
        # H-27 add-on 6: `add column a text` on an EXISTING table is red now, so it is no longer in this tuple
        k1_forms = ("create index i on public.motion_profiles (id);",)
        for sql in ALLOW_LIST_FORMER_GREEN:
            if sql in k1_forms:
                continue  # also a K-1 form: stays green (checked in AllowListTest/K-1 tests)
            with self.subTest(sql=sql):
                self.assertTrue(self._new(sql), sql)

    def test_an_empty_or_comment_only_migration_is_green(self):
        self.assertEqual(self._new(""), [])
        self.assertEqual(self._new("-- nothing to do"), [])

    def test_one_unlisted_statement_makes_the_whole_file_red(self):
        sql = "create table public.motion_new (id int);\nselect 1;\ncreate index i on public.motion_new (id);"
        self.assertEqual(len(self._new(sql)), 1)

    def test_only_new_files_are_judged_the_baseline_is_not(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "supabase/migrations/20260101000000_base.sql", BASE_SQL)
            self.assertEqual(gate.check_new_migrations(Path(tmp), _manifest()), [])

    def test_an_earlier_new_migration_makes_its_names_old(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "supabase/migrations/20260201000000_a.sql",
                "create table public.motion_a (id int);\nalter table public.motion_a enable row level security;\n",
            )
            _write(tmp, "supabase/migrations/20260301000000_b.sql", "alter table public.motion_a add constraint c check (true);\n")
            found = gate.check_new_migrations(Path(tmp), _manifest())
            self.assertEqual(len(found), 1)
            self.assertIn("20260301000000_b.sql", found[0])


class RevokeNarrowingTest(unittest.TestCase):
    """Orchestration condition on the revoke narrowing: only objects THIS migration creates may be revoked."""

    def _new(self, sql, earlier=None):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            if earlier:
                _write(tmp, "supabase/migrations/20260201000000_earlier.sql", earlier + "\n")
            _write(tmp, f"supabase/migrations/{NEW_NAME}", sql + "\n")
            return gate.check_new_migrations(Path(tmp), _manifest())

    def test_revoke_on_an_object_created_in_the_same_migration_is_green(self):
        # K-1 (iv): only `alter table <this table> enable row level security` and
        # `revoke all on <this table> from anon, authenticated`, on a TABLE created in the same file.
        rls = "alter table public.motion_x enable row level security;\n"
        for sql in (
            "create table public.motion_x (id int);\n" + rls + "revoke all on public.motion_x from anon, authenticated;",
            "create table public.motion_x (id int);\n" + rls + "revoke all on table motion_x from authenticated, anon;",
            'create table "public"."motion_x" (id int);\n' + rls + "revoke all on public.motion_x from anon, authenticated;",
            "create table motion_x (id int);\n" + rls + "revoke all privileges on public.motion_x from anon, authenticated;",
            "create table public.motion_x (id int);\n" + rls,  # RLS is mandatory, the revoke is optional (Yönetim)
        ):
            with self.subTest(sql=sql):
                self.assertEqual(self._new(sql), [], sql)

    def test_former_revoke_forms_are_red_under_k1(self):
        # Green under the allow-list of 97eae3b; red now (no RLS, other roles, or not a table).
        for sql in (
            "create table public.motion_x (id int);\nrevoke all on public.motion_x from anon;",
            "create table public.motion_x (id int);\nrevoke all on table motion_x from anon;",
            'create table "public"."motion_x" (id int);\nrevoke all on public.motion_x from anon;',
            "create table motion_x (id int);\nrevoke all on public.motion_x from anon;",
            "create table public.a (id int);\ncreate table public.b (id int);\nrevoke all on public.a, public.b from anon;",
            "create function public.f(int) returns int language sql as $$ select 1 $$;\n"
            "revoke all on function public.f(int) from anon;",
            "create sequence public.s;\nrevoke all on sequence public.s from anon;",
            # revoke with RLS but on a name that is not a table of this file, or from other roles
            "create table public.motion_x (id int);\nalter table public.motion_x enable row level security;\n"
            "revoke all on public.motion_x from public, anon, authenticated;",
            "create table public.motion_x (id int);\nalter table public.motion_x enable row level security;\n"
            "revoke select on public.motion_x from anon, authenticated;",
        ):
            with self.subTest(sql=sql):
                self.assertTrue(self._new(sql), sql)

    def test_rls_without_revoke_is_green_and_revoke_without_rls_is_red(self):
        rls_only = "create table public.motion_x (id int);\nalter table public.motion_x enable row level security;"
        revoke_only = (
            "create table public.motion_x (id int);\nrevoke all on public.motion_x from anon, authenticated;"
        )
        self.assertEqual(self._new(rls_only), [])
        self.assertEqual(len(self._new(revoke_only)), 1)

    def test_revoke_on_an_object_this_migration_did_not_create_is_red(self):
        for sql in (
            "revoke select on public.motion_profiles from anon;",
            "revoke all on table public.motion_profiles from anon;",
            "create table public.a (id int);\nrevoke all on public.a, public.motion_profiles from anon;",
            "revoke all on all tables in schema public from anon;",
            "revoke all on all functions in schema public from anon;",
            "revoke all on schema public from anon;",
            "revoke some_role from some_user;",
        ):
            with self.subTest(sql=sql):
                self.assertEqual(len(self._new(sql)), 1)

    def test_a_name_in_another_schema_is_not_the_same_object(self):
        self.assertEqual(
            len(self._new("create table other.motion_x (id int);\nrevoke all on public.motion_x from anon;")), 1
        )
        self.assertEqual(
            len(self._new("create table public.motion_x (id int);\nrevoke all on other.motion_x from anon;")), 1
        )
        # K-1: was green (same object). Now red: only tables in `public` are judged, and the file lacks RLS.
        self.assertEqual(len(self._new("create table other.motion_x (id int);\nrevoke all on other.motion_x from anon;")), 1)

    def test_create_or_replace_of_an_old_object_does_not_make_it_new(self):
        sql = (
            "create or replace function public.motion_was_account_deleted(uuid)\n"
            "returns boolean language sql as $$ select false $$;\n"
            "revoke all on function public.motion_was_account_deleted(uuid) from anon;"
        )
        self.assertEqual(len(self._new(sql)), 1)
        self.assertEqual(len(self._new("create table if not exists public.motion_profiles (id uuid);\n"
                                       "revoke all on public.motion_profiles from anon;")), 1)

    def test_an_object_an_earlier_new_migration_created_is_not_new(self):
        sql = "revoke all on public.motion_early from anon;"
        earlier = "create table public.motion_early (id int);\nalter table public.motion_early enable row level security;"
        self.assertEqual(len(self._new(sql, earlier=earlier)), 1)  # K-1: the earlier file itself must be green

    def test_revoke_before_the_create_is_red(self):
        self.assertEqual(
            len(self._new("revoke all on public.motion_x from anon;\ncreate table public.motion_x (id int);")), 1
        )

    def test_tightening_a_table_created_in_the_same_migration_is_green(self):
        # K-1 keeps the part that is a permitted form (RLS on the new table) green ...
        sql = "create table public.motion_x (id uuid, n int);\nalter table public.motion_x enable row level security;"
        self.assertEqual(self._new(sql), [])
        # ... and turns the rest red (direction changed): constraint, NOT NULL column, unique index, policy.
        for extra in (
            "alter table public.motion_x add constraint u unique (id);",
            "alter table public.motion_x add column z int not null;",
            "create unique index i on public.motion_x (n);",
            "create policy p on public.motion_x for all using (false);",
        ):
            with self.subTest(extra=extra):
                self.assertTrue(self._new(sql + "\n" + extra), extra)

    def test_tightening_an_old_table_is_red_in_every_form(self):
        for sql in (
            "alter table only public.motion_profiles add column z int not null;",
            "alter table public.motion_profiles add column a int, add column z text not null;",
            "alter table public.motion_profiles add check (birth_year > 0);",
            "alter table public.motion_profiles add primary key (id);",
            "alter table public.motion_profiles add foreign key (id) references public.motion_profiles (id);",
            "alter table public.motion_profiles force row level security;",
            "create unique index concurrently i on public.motion_profiles (id);",
            "create policy p on public.motion_profiles as restrictive using (false);",
            "alter table public.motion_profiles alter column birth_year type bigint, add column q int;",
            "alter table public.motion_profiles disable rule r;",
        ):
            with self.subTest(sql=sql):
                self.assertEqual(len(self._new(sql)), 1)

    def test_with_clause_forms(self):
        self.assertEqual(len(self._new("with a as (select 1) update public.motion_profiles set birth_year = 1;")), 1)
        self.assertEqual(len(self._new("with a as (select 1) merge into public.motion_extra t using a on true when matched then delete;")), 1)
        self.assertEqual(
            len(self._new("insert into public.motion_profiles select 1 on conflict (id) do update set birth_year = 1;")), 1
        )
        self.assertEqual(len(self._new("with a as (select 1) select * from a;")), 1)


class SurvivingMutantsTest(unittest.TestCase):
    """Review #2 MINOR: mutants of the gate that no test noticed."""

    def test_baseline_hashes_include_the_baseline_stamp_itself(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "supabase/migrations/20260101000001_after.sql", "create table public.motion_extra (id uuid);\n")
            self.assertEqual(gate.baseline_hashes(Path(tmp), "20260101000000"), {BASE_NAME: _sha(BASE_SQL)})

    def test_set_schema_is_red(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, f"supabase/migrations/{NEW_NAME}", "alter table public.motion_extra set schema other;\n")
            self.assertIn("set schema", gate.check_new_migrations(Path(tmp), _manifest())[0])

    def test_quoted_identifier_names_survive_masking(self):
        # a quoted name keeps its case (another object than the lower-case one) and its
        # special characters never reach the statement text raw
        masked = gate.mask_sql('drop table "Public"."motion_profiles";')
        self.assertIn('"Public"', masked)
        self.assertIn('"motion_profiles"', masked)
        with self.assertRaises(ValueError):
            gate._statements('drop table "a;b";')
        self.assertEqual(gate._statements('drop table "A_b1";'), ['drop table "A_b1"'])

    def test_extension_declarations_are_exports(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "packages/motion_core/lib/src/ext.dart", "extension PoseX on int {}\nextension type Wrapped(int v) {}\n")
            _write(tmp, "packages/motion_core/lib/motion_core.dart", BARREL + "export 'src/ext.dart';\n")
            names = gate.declared_types(Path(tmp))["motion_core"]
            self.assertTrue({"PoseX", "Wrapped"} <= names)

    def test_a_non_sha256_baseline_value_is_red(self):
        manifest = _manifest(baseline_migrations={BASE_NAME: "abc"})
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            self.assertTrue(any("sha256" in p for p in gate.check_not_vacuous(Path(tmp), manifest)))

    def test_an_empty_baseline_listing_names_the_problem(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            problems = gate.check_not_vacuous(Path(tmp), _manifest(baseline_migrations={}))
            self.assertTrue(any("baseline_migrations is empty" in p for p in problems))

    def test_main_returns_red_not_a_traceback_on_a_broken_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            path = Path(tmp) / "m.json"
            path.write_text(json.dumps({"schema": 1, "frozen": "oops"}), encoding="utf-8")
            self.assertEqual(gate.main(["--root", tmp, "--manifest", str(path)]), 1)

    def test_the_four_expected_apps_are_fixed_in_the_code(self):
        self.assertEqual(gate.EXPECTED_APPS, ("choreia", "gravita", "jablab", "lissom"))
        self.assertEqual(gate.check_expected_apps(gate.load_manifest(REPO)), [])
        manifest = gate.load_manifest(REPO)
        manifest["frozen"] = manifest["frozen"][:1]
        self.assertEqual(len(gate.check_expected_apps(manifest)), 1)
        self.assertEqual(len(gate.check_expected_apps(_manifest())), 1)

    def test_cli_is_red_when_the_manifest_lost_an_app(self):
        script = REPO / "tools" / "consumer_contract" / "contract_check.py"
        manifest = gate.load_manifest(REPO)
        manifest["frozen"] = manifest["frozen"][:1]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "m.json"
            path.write_text(json.dumps(manifest), encoding="utf-8")
            run = subprocess.run(
                [sys.executable, "-I", str(script), "--root", str(REPO), "--manifest", str(path)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
            self.assertIn("expects", run.stdout)


class PinCliTest(unittest.TestCase):
    def test_check_pins_is_red_for_a_pin_that_is_not_an_ancestor(self):
        script = REPO / "tools" / "consumer_contract" / "contract_check.py"
        manifest = gate.load_manifest(REPO)
        manifest["frozen"][0]["pin"] = "f" * 40
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "manifest.json"
            path.write_text(json.dumps(manifest), encoding="utf-8")
            run = subprocess.run(
                [sys.executable, "-I", str(script), "--root", str(REPO), "--manifest", str(path), "--check-pins"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
            self.assertIn("not an ancestor", run.stdout)


class PinHistoryTest(unittest.TestCase):
    def _git(self, repo, *args):
        env = dict(
            os.environ,
            GIT_AUTHOR_NAME="t",
            GIT_AUTHOR_EMAIL="t@users.noreply.github.com",
            GIT_COMMITTER_NAME="t",
            GIT_COMMITTER_EMAIL="t@users.noreply.github.com",
        )
        return subprocess.run(
            ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True, env=env
        ).stdout.strip()

    def test_pin_must_be_an_ancestor_of_head(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            self._git(repo, "init", "-q")
            _write(repo, "a.txt", "1")
            self._git(repo, "add", "a.txt")
            self._git(repo, "commit", "-q", "-m", "one")
            first = self._git(repo, "rev-parse", "HEAD")
            _write(repo, "a.txt", "2")
            self._git(repo, "commit", "-q", "-am", "two")
            self.assertTrue(gate.pin_is_ancestor(repo, first))
            self.assertFalse(gate.pin_is_ancestor(repo, "f" * 40))


class RealTreeTest(unittest.TestCase):
    def test_gate_is_green_on_the_checked_in_tree(self):
        self.assertEqual(gate.run_all(REPO, gate.load_manifest(REPO)), [])

    def test_manifest_covers_the_four_frozen_apps_with_real_content(self):
        manifest = gate.load_manifest(REPO)
        self.assertEqual(
            sorted(entry["app"] for entry in manifest["frozen"]),
            ["choreia", "gravita", "jablab", "lissom"],
        )
        for entry in manifest["frozen"]:
            self.assertRegex(entry["pin"], r"^[0-9a-f]{40}$")
            self.assertTrue(entry["used_types"]["motion_core"], entry["app"])

    def test_cli_exit_codes(self):
        script = REPO / "tools" / "consumer_contract" / "contract_check.py"
        ok = subprocess.run([sys.executable, "-I", str(script), "--root", str(REPO)], capture_output=True, text=True)
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "supabase/migrations/20260301000000_bad.sql", "drop table public.motion_profiles;\n")
            manifest_path = Path(tmp) / "manifest.json"
            manifest_path.write_text(json.dumps(_manifest()), encoding="utf-8")
            bad = subprocess.run(
                [sys.executable, "-I", str(script), "--root", tmp, "--manifest", str(manifest_path)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(bad.returncode, 1, bad.stdout + bad.stderr)
            self.assertIn("motion_profiles", bad.stdout)


K1_PHRASE = "Orchestration kararı + tabanı taşıyan ayrı PR"
K1_RLS = "alter table public.{0} enable row level security;"


def _rls_for(sql):
    """`sql` plus an `enable row level security` line for every public table it creates, so a red verdict
    comes from the hazard under test and not from the missing RLS."""
    import re

    names = re.findall(r"create\s+table\s+public\.([a-z_0-9]+)", sql)
    return sql + "".join("\n" + K1_RLS.format(name) for name in dict.fromkeys(names))


K1_GREEN = [
    # (i) create table <new name>, columns of the plain built-in types, literal defaults only
    "create table public.motion_new (\n  id uuid primary key,\n  n int not null default 0,\n"
    "  price numeric(10, 2) default 1.5,\n  label text default 'x',\n  flag boolean default true,\n"
    "  note text default null,\n  tags text[],\n  at timestamp with time zone,\n"
    "  name character varying(20) unique\n);\nalter table public.motion_new enable row level security;",
    # CHECK: new-table column vs literal, built-in comparison, AND/OR/NOT, IN (literals), IS [NOT] NULL
    "create table public.motion_c (\n  n int default -1 check (n > -5 and n <= 10),\n"
    "  s text check (s in ('a', 'b') or s is null),\n  t int check (not (t = 5)),\n"
    "  u int check (u is not null),\n  constraint c_ok check (n <> 3 and s != 'z' and n >= 0)\n);\n"
    "alter table public.motion_c enable row level security;",
    # REFERENCES a table created in the same file (also itself), table-level constraints
    "create table public.motion_a (id int primary key);\n"
    "create table public.motion_b (id int primary key, a_id int references public.motion_a (id) on delete cascade,\n"
    "  parent int references public.motion_b (id), constraint u unique (a_id),\n"
    "  foreign key (id) references public.motion_a (id) on update no action);\n"
    "alter table public.motion_a enable row level security;\nalter table public.motion_b enable row level security;",
    # (iv) with the optional revoke, either role order, either spelling
    "create table public.motion_x (id int);\nalter table public.motion_x enable row level security;\n"
    "revoke all on table public.motion_x from authenticated, anon;",
    # (ii) ADD COLUMN: nullable, no default, no reference; several actions are fine. ONLY on a table
    # created in the same file (Orchestration H-27 add-on 6: a new column on an EXISTING table can shadow an
    # unqualified parameter of an existing function).
    "create table public.motion_ac (id int);\nalter table public.motion_ac enable row level security;\n"
    "alter table public.motion_ac add column a int, add b text null, add column c numeric(8, 2),\n"
    "  add column d timestamp with time zone, add column e text[];",
    # (iii) CREATE INDEX on plain column names only (an old table or one created in this file)
    "create index on public.motion_profiles (id, birth_year);",
    "create index motion_i on public.motion_profiles using btree (display_name);",
    "create table public.motion_y (id int, n int);\ncreate index y_n on public.motion_y (n);\n"
    "alter table public.motion_y enable row level security;",
    # several statements, each one checked on its own
    "create table public.motion_p (id int);\nalter table public.motion_p enable row level security;\n"
    "alter table public.motion_p add column p_id int;\ncreate index on public.motion_profiles (id);",
    "",
    "-- only a comment, and /* a /* nested */ one */",
]

# name -> statements. Each statement must be RED alone (after `_rls_for`) and say who decides.
# Red for the missing `enable row level security` alone (K-1: a CREATE TABLE without it is red).
K1_NO_RLS = [
    "create table public.motion_new (id int);",
    "create table public.motion_new (id int);\nrevoke all on public.motion_new from anon, authenticated;",
    "create table public.a (id int);\ncreate table public.b (id int);\nalter table public.a enable row level security;",
    "alter table public.a enable row level security;\ncreate table public.a (id int);",
    "create table public.a (id int);\nrevoke all on table public.a from anon, authenticated;",
]

K1_RED = {
    "row level security forms other than `enable` on a table of this file": [
        "create table public.a (id int);\nalter table public.a force row level security;",
        "create table public.a (id int);\nalter table public.a disable row level security;",
        "create table public.a (id int);\nalter table public.a no force row level security;",
        "create table public.a (id int);\nalter table only public.a enable row level security;",
        "create table public.a (id int);\nalter table public.a enable row level security, add column b int;",
        "create table public.a (id int);\nalter table public.a enable always row level security;",
    ],
    "indexes": [
        "create unique index u on public.motion_profiles (id);",
        "create unique index on public.motion_profiles (id);",
        "create index i on public.motion_profiles (id) where id is not null;",
        "create index i on public.motion_profiles (id) include (birth_year);",
        "create index i on public.motion_profiles ((lower(display_name)));",
        "create index i on public.motion_profiles ((birth_year / 0));",
        "create index i on public.motion_profiles (lower(display_name));",
        "create index i on public.motion_profiles (public.some_function(id));",
        "create index i on public.motion_profiles (id desc);",
        "create index i on public.motion_profiles (id nulls first);",
        "create index i on public.motion_profiles (id text_pattern_ops);",
        "create index concurrently i on public.motion_profiles (id);",
        "create index if not exists i on public.motion_profiles (id);",
        "create index i on public.motion_profiles using made_up_method (id);",
        "create index i on public.motion_profiles (id) with (fillfactor = 70);",
        "create index i on public.motion_profiles (id) tablespace pg_default;",
        "create index i on only public.motion_profiles (id);",
        "create index i on public.motion_profiles ();",
        "create table public.n (a int);\ncreate unique index u on public.n (a);",
        "create table public.n (a int);\ncreate index i on public.n ((a / 0));",
    ],
    "foreign keys": [
        "create table public.motion_b (id int, p uuid references public.motion_profiles (id));",
        "create table public.motion_b (id int, p uuid references auth.users (id));",
        "create table public.motion_b (id int, foreign key (id) references public.motion_profiles (id));",
        "create table public.motion_b (id int, constraint f foreign key (id) references public.motion_profiles);",
        "create table public.motion_b (id int references public.motion_later (id));\ncreate table public.motion_later (id int primary key);",
        "alter table public.motion_profiles add column a int references public.motion_profiles (id);",
        "create table public.motion_b (id int references public.motion_b (id) deferrable);",
        "create table public.motion_b (id int references public.motion_b (id) on delete set default);",
    ],
    "add column": [
        # H-27 add-on 6 (review #6 E2): any ADD COLUMN on an EXISTING table is red, a nullable plain one too
        "alter table public.motion_profiles add column a int;",
        "alter table public.motion_profiles add column a int, add b text null;",
        "alter table public.motion_deleted_account_receipts add column p_user_id uuid;",
        "alter table public.motion_age_declarations add column p_user_id uuid;",
        "alter table public.motion_profiles add column nickname text;",
        "alter table public.motion_profiles add column a int not null;",
        "alter table public.motion_profiles add column a int default 0;",
        "alter table public.motion_profiles add column a int default null;",
        "alter table public.motion_profiles add column a timestamptz default now();",
        "alter table public.motion_profiles add column if not exists a int;",
        "alter table public.motion_profiles add column a int generated always as (1) stored;",
        "alter table public.motion_profiles add column a int generated by default as identity;",
        "alter table public.motion_profiles add column a serial;",
        "alter table public.motion_profiles add column a int check (a > 0);",
        "alter table public.motion_profiles add column a int unique;",
        "alter table public.motion_profiles add column a int primary key;",
        "alter table public.motion_profiles add column a int references public.motion_profiles (id);",
        "alter table public.motion_profiles add column a int constraint c null;",
        "alter table public.motion_profiles add column a text collate \"C\";",
        "alter table public.motion_profiles add column a public.some_enum;",
        "alter table public.motion_profiles add column a int, drop column b;",
        "alter table public.motion_profiles add column a int, alter column b set not null;",
        "alter table public.motion_profiles add constraint c check (true);",
        "alter table public.motion_profiles alter column birth_year type bigint;",
        "alter table public.motion_profiles alter column birth_year set default 0;",
        "alter table public.motion_profiles drop column birth_year;",
        "alter table public.motion_profiles rename column birth_year to by;",
        "alter table public.motion_profiles rename to motion_people;",
        "alter table public.motion_profiles owner to postgres;",
        "alter table public.motion_profiles set schema other;",
        "alter table public.motion_profiles validate constraint c;",
        "alter table if exists public.motion_profiles add column a int;",
        "alter table only public.motion_profiles add column a int;",
        "alter table other.motion_profiles add column a int;",
        "alter table public.motion_profiles enable row level security;",  # an EXISTING table (iv: same file only)
        "alter table public.motion_profiles add column a int enable row level security;",
        "alter table public.motion_profiles;",
    ],
    "defaults, checks, generated columns, types in a new table": [
        "create table public.t (a timestamptz default now());",
        "create table public.t (a uuid default gen_random_uuid());",
        "create table public.t (a text default 'x'::text);",
        "create table public.t (a int default (1));",
        "create table public.t (a int default 1 + 1);",
        "create table public.t (a timestamptz default current_timestamp);",
        "create table public.t (a text default $$x$$);",
        "create table public.t (a int[] default array[1]);",
        "create table public.t (a int default public.some_function());",
        "create table public.t (a int default nextval('s'));",
        "create table public.t (a int check (length(a::text) > 0));",
        "create table public.t (a text check (length(a) > 0));",
        "create table public.t (a int check (a::int > 0));",
        "create table public.t (a int check (a > (select 1)));",
        "create table public.t (a int check (a + 1 > 0));",
        "create table public.t (a int, b int check (a = b));",
        "create table public.t (a int check (true));",
        "create table public.t (a int check (a between 1 and 2));",
        "create table public.t (a text check (a like 'x%'));",
        "create table public.t (a int check (coalesce(a, 0) > 0));",
        "create table public.t (a int check (a > 0) no inherit);",
        "create table public.t (a int check (b > 0));",  # a column the table does not have
        "create table public.t (a int generated always as (1) stored);",
        "create table public.t (a int generated always as identity);",
        "create table public.t (a int generated by default as identity);",
        "create table public.t (a serial);",
        "create table public.t (a bigserial);",
        "create table public.t (a public.some_enum);",
        "create table public.t (a citext);",
        "create table public.t (a int collate \"C\");",
        "create table public.t (a int, exclude using gist (a with =));",
        "create table public.t (a int, like public.motion_profiles including all);",
        "create table public.t (a int, constraint c check (a > 0) not valid);",
        "create table public.t (a int, primary key (b));",
        "create table public.t (a int, unique (a, a + 1));",
    ],
    "create table forms": [
        "create table if not exists public.t (a int);",
        "create table public.motion_profiles (a int);",
        "create table PUBLIC.MOTION_PROFILES (a int);",
        "create table other.t (a int);\nalter table other.t enable row level security;",
        "create temp table t (a int);",
        "create unlogged table public.t (a int);",
        "create table public.t () inherits (public.motion_profiles);",
        "create table public.t partition of public.motion_profiles for values in (1);",
        "create table public.t as select 1;",
        "create table public.t (a int) with (fillfactor = 70);",
        "create table public.t (a int) on commit drop;",
        "create table public.t (a int) tablespace pg_default;",
        "create table public.t (a int) partition by range (a);",
        "create table public.t (a int, a int);\n",
        "create table public.t (a int);\ncreate table public.t (b int);",
        "create table public.t;",
        "create table public.t (a int) ;  values (1);",
        "create table public.t (a int) ;  table public.motion_profiles;",
    ],
    "functions, triggers, grants, policies and other objects": [
        "create function public.f() returns int language sql as $$ select 1 $$;",
        "create or replace function public.f() returns int language sql as $$ select 1 $$;",
        "create procedure public.p() language sql as $$ select 1 $$;",
        "alter function public.f() owner to postgres;",
        "drop function public.f();",
        "create trigger tg before insert on public.motion_profiles for each row execute function public.f();",
        "create table public.n (a int);\ncreate trigger tg before insert on public.n for each row execute function public.f();",
        "grant select on public.motion_profiles to authenticated;",
        "grant authenticated to authenticator with set false;",
        "grant authenticated to authenticator with set true;",
        "grant motion_x to anon;",
        "revoke select on public.motion_profiles from anon;",
        "create policy p on public.motion_profiles for select using (true);",
        "create table public.n (a int);\nalter table public.n enable row level security;\n"
        "create policy p on public.n for select to authenticated using (false);",
        "create view public.v as select 1;",
        "create materialized view public.v as select 1;",
        "create extension if not exists pgcrypto;",
        "create extension pgcrypto;",
        "create role r;",
        "alter role anon nologin;",
        "create schema s;",
        "create sequence public.s;",
        "alter sequence public.s restart;",
        "create type public.t as enum ('a');",
        "create domain public.d as int;",
        "create publication p for all tables;",
        "alter publication supabase_realtime add table public.motion_profiles;",
        "comment on table public.motion_profiles is 'x';",
        "create table public.n (a int);\nalter table public.n enable row level security;\ncomment on table public.n is 'x';",
        "create rule r as on insert to public.motion_profiles do instead nothing;",
        "create operator public.+++ (function = public.f, leftarg = int);",
    ],
    "data and everything else": [
        "insert into public.motion_profiles (id) values (gen_random_uuid());",
        "create table public.n (a int);\nalter table public.n enable row level security;\ninsert into public.n values (1);",
        "update public.motion_profiles set birth_year = 1;",
        "delete from public.motion_profiles;",
        "truncate public.motion_profiles;",
        "select 1;",
        "select public.motion_was_account_deleted(null);",
        "do $$ begin null; end $$;",
        "call public.f();",
        "begin;\ncreate table public.n (a int);\nalter table public.n enable row level security;\ncommit;",
        "set search_path = public;",
        "notify pgrst, 'reload schema';",
        "vacuum;",
        "drop table public.motion_profiles;",
        "drop index i;",
        "explain select 1;",
        "copy public.motion_profiles from program 'x';",
        "lock table public.motion_profiles;",
        "values (1);",
    ],
    "revoke and row level security outside the one permitted form": [
        "revoke all on public.motion_profiles from anon, authenticated;",
        "create table public.n (a int);\nalter table public.n enable row level security;\nrevoke all on public.n from anon;",
        "create table public.n (a int);\nalter table public.n enable row level security;\n"
        "revoke all on public.n from public, anon, authenticated;",
        "create table public.n (a int);\nalter table public.n enable row level security;\n"
        "revoke select on public.n from anon, authenticated;",
        "create table public.n (a int);\nalter table public.n enable row level security;\n"
        "revoke all on public.n from anon, authenticated, service_role;",
        "create table public.n (a int);\nalter table public.n enable row level security;\n"
        "revoke all on public.n from anon, authenticated cascade;",
        "create table public.n (a int);\nalter table public.n enable row level security;\n"
        "revoke all on all tables in schema public from anon, authenticated;",
        "create table public.n (a int);\nalter table public.n enable row level security;\n"
        "revoke all on public.n, public.motion_profiles from anon, authenticated;",
        "revoke all on schema public from anon, authenticated;",
        "revoke some_role from some_user;",
    ],
}

# Hazards from independent reviews #4 and #5 (5 ran them against a real PostgreSQL 18). They stay as
# permanent RED regression tests; the coarse rule must turn every one red without reading a function body.
REVIEW5_RED = [
    # E1: an existing function runs at migration time (values (f()), default f(), index (f()))
    "create table public.motion_new_log (n integer);\ninsert into public.motion_new_log (n)\nwith d as (delete from public.motion_profiles returning 1)\nselect 1 from d;",
    "create table public.motion_new_log (n integer);\ninsert into public.motion_new_log (n) values (public.motion_reapply_deleted_accounts(array[encode(sha256(convert_to('1','UTF8')),'hex')]));",
    "alter table public.motion_profiles add column x int default public.motion_purge_old_deletion_receipts();",
    "create index motion_p2 on public.motion_profiles (public.motion_purge_old_deletion_receipts());",
    "create table public.motion_new (id uuid primary key, v int);\ninsert into public.motion_new values (gen_random_uuid(), nextval('public.motion_new_x_seq'));",
    "create function public.motion_new_helper() returns integer language plpgsql as $$ begin execute 'delete from public.motion_profiles'; return 1; end; $$;\ncreate table public.motion_new_log (n integer);\ninsert into public.motion_new_log (n) values (public.motion_new_helper());",
    # E2: role membership options
    "grant authenticated to authenticator with set false;",
    "grant select on public.motion_profiles to anon with grant option;",
    # E3: an expression index on an existing table is a hidden constraint (division by zero)
    "create index motion_profiles_name_guard on public.motion_profiles ((case when display_name = 'Bob' then 1 / (length(display_name) - 3) else 1 end));",
    "create index motion_p_idx on public.motion_profiles ((display_name::integer));",
    "create index motion_p_idx on public.motion_profiles ((1 / (length(display_name) - 3)));",
    # MAJOR: type confusion, an auth.users-named function makes trigger/constraint/revoke look new
    "create function public.motion_block() returns trigger language plpgsql as $$ begin raise exception 'signup blocked'; end; $$;\n"
    "create function auth.users() returns integer language sql as 'select 1';\n"
    "create trigger motion_block_signup before insert on auth.users for each row execute function public.motion_block();\n"
    "alter table auth.users add constraint motion_email_must_be_x check (email like '%@x');\n"
    "revoke all on table auth.users from anon, authenticated;",
    # MAJOR: a foreign key from a new table to an existing table
    "create table public.motion_new_notes (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users (id));\n"
    "insert into public.motion_new_notes (user_id) values ('11111111-1111-1111-1111-111111111111');",
    "alter table public.motion_profiles add column parent uuid not null default '00000000-0000-0000-0000-000000000001' references auth.users(id);",
    "alter table public.motion_profiles add column parent uuid references public.motion_profiles(user_id) on delete restrict;",
    # MINOR: forms of ADD COLUMN, policies, comments, types, operators, extensions
    "alter table public.motion_profiles add column x int generated always as (length(display_name)) stored;",
    "alter table public.motion_profiles add column x text collate \"C\";",
    "alter table public.motion_profiles add column x int default 1 not null constraint c check (x > 0);",
    "alter table public.motion_profiles add column x int not null default 1 constraint \"c\" references auth.users(id);",
    "alter table public.motion_profiles add column if not exists x text default 'a' not null;",
    "alter table public.motion_profiles add column x int not null default (1);",
    "create table public.motion_new (a int generated always as identity);\ninsert into public.motion_new values (default);",
    "create index motion_idx on public.motion_profiles (display_name) where display_name <> '';",
    "create index on public.motion_profiles (display_name) include (created_at);",
    "create index if not exists motion_i on public.motion_profiles (display_name);",
    "create policy motion_p_all on public.motion_profiles for all to anon using (true);",
    "create policy p on public.motion_profiles as /* c */ restrictive for select using (true);",
    "create policy p on public.motion_profiles as permissive for select to authenticated using (false);",
    "create table public.motion_new (a int);\ncreate policy p on public.motion_new as restrictive for select using (true);",
    "create sequence public.motion_s;\nalter sequence public.motion_s owned by public.motion_profiles.display_name;",
    "create type public.motion_t as enum ('a');\nalter table public.motion_profiles add column t public.motion_t not null default 'a';",
    "create table public.motion_n (like public.motion_profiles including all);",
    "create function public.motion_fn() returns int language plpgsql as $x$ begin execute 'drop table public.motion_profiles'; return 1; end $x$;",
    "create function public.lower(varchar) returns text language sql as 'select ''x''::text';",
    "create function public.motion_was_account_deleted(text) returns boolean language sql as 'select false';",
    'create function "public"."motion_was_account_deleted"(text) returns boolean language sql as \'select false\';',
    "comment on table public.motion_profiles is 'x';",
    "create table public.motion_new (a int);\ncreate trigger tr before insert on public.motion_new for each row execute function public.motion_consent_no_revive();",
    "create or replace function public.motion_brand_new() returns int language sql as 'select 1';",
    "create extension if not exists pgcrypto;",
    "create schema motion_x;",
    "create function public.motion_f(a int) returns int language sql immutable as $$ select a $$;\nalter function public.motion_f(int) owner to postgres;",
    "create table public.motion_n (a int, b int generated always as (a + 1) stored, primary key (a), foreign key (a) references public.motion_profiles(user_id), unique (b));",
    "create table public.motion_n (a int);\nalter table public.motion_n add column b int default public . motion_f ();",
    "create table public.motion_n (a int);\ncreate index on public.motion_n ((motion_f()));",
    "create table public.motion_n (a int);\ncreate operator public.+++ (function = public.motion_f, leftarg = int);",
    "create table public.motion_n (a int);\ncreate type public.motion_ty;\ncreate function public.motion_tyin(cstring) returns public.motion_ty language internal as 'int4in';",
    # the name the migration cannot see: a table with an existing name in any spelling
    'create table "public"."motion_profiles" (a int);',
    "create table public . motion_profiles (a int);",
    "create table public.MOTION_PROFILES (a int);",
    'create table public."Motion_Profiles" (a int);',
    # hidden statements: lexer corners (the whole file is red when the lexer cannot read it)
    "create table public.motion_n (a int); comment on table public.motion_n is E'x\\'; drop table public.motion_profiles; --';",
    "create table public.motion_n (a int); select $é$ ; drop table public.motion_profiles; $é$;",
    "create table public.motion_n (a int); /* a /* b */ c */ drop table public.motion_profiles;",
    'create table public.motion_n ("a;b" int);',
    "create table public.motion_n (a int); drop table public.motion_profiles; -- ok",
    "create table public.motion_n (a int); comment on table public.motion_n is 'x'; -- ;\ndrop table public.motion_profiles",
    "create table public.motion_n (a int); comment on table public.motion_n is $a$ x $a$; drop table public.motion_profiles;",
    "create table public.motion_n (a int); comment on table public.motion_n is U&'\\0041';",
    "create table public.motion_n (a int); dr op table public.motion_profiles;",
    "create table public.motion_n (a int);\nd rop",
    "create table public.motion_n (a int);\tdrop table public.motion_profiles;",
    "create table public.motion_n (a int);drop table public.motion_profiles;",
    "create table public.motion_n (a int);\nDROP table public.motion_profiles;",
    "create table public.motion_n (a int);  alter table public.motion_profiles drop column display_name;",
    "create table public.motion_n (a int);  alter table public.motion_profiles alter column display_name type varchar(10);",
    "create table public.motion_n (a int);  alter table public.motion_profiles rename column display_name to nm;",
    "create table public.motion_n (a int);  alter table public.motion_profiles alter column display_name set default 'x';",
    "create table public.motion_n (a int);  alter table public.motion_profiles validate constraint motion_profiles_display_name_check;",
    "create table public.motion_n (a int);  alter table public.motion_profiles alter column display_name drop not null;",
    "create table public.motion_n (a int);  truncate public.motion_profiles;",
    "create table public.motion_n (a int);  update public.motion_profiles set display_name = '';",
    "create table public.motion_n (a int);  with x as (delete from public.motion_profiles returning 1) insert into public.motion_n select 1 from x;",
    "create table public.motion_n (a int);  copy public.motion_n from program 'x';",
    "create table public.motion_n (a int);  lock table public.motion_profiles;",
    "create table public.motion_n (a int);  vacuum full public.motion_profiles;",
    "create table public.motion_n (a int);  reindex table public.motion_profiles;",
    "create table public.motion_n (a int);  cluster public.motion_profiles using motion_profiles_pkey;",
    "create table public.motion_n (a int);  security label on table public.motion_profiles is 'x';",
    "create table public.motion_n (a int);  create view public.motion_v as select 1;",
    "create table public.motion_n (a int);  refresh materialized view public.x;",
    "create table public.motion_n (a int);  reassign owned by anon to authenticated;",
    "create table public.motion_n (a int);  import foreign schema x from server y into public;",
    "create table public.motion_n (a int);  prepare p as select 1;",
    "create table public.motion_n (a int);  analyze public.motion_profiles;",
    "create table public.motion_n (a int);\nrevoke all on table public.motion_n from public, anon, authenticated;\ngrant select on public.motion_n to authenticated;",
]


class CoarseRuleTest(unittest.TestCase):
    """K-1 (Orchestration 2026-12-03 12:20, Yönetim answers 12:5x): a new migration passes only when EVERY
    statement is one of four forms; everything else, or anything not understood, is red."""

    def _new(self, sql, earlier=None):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            if earlier:
                _write(tmp, "supabase/migrations/20260201000000_earlier.sql", earlier + "\n")
            _write(tmp, f"supabase/migrations/{NEW_NAME}", sql + "\n")
            return gate.check_new_migrations(Path(tmp), _manifest())

    def test_the_permitted_forms_are_green(self):
        for sql in K1_GREEN:
            with self.subTest(sql=sql):
                self.assertEqual(self._new(sql), [], sql)

    def test_everything_outside_the_four_forms_is_red_and_says_who_decides(self):
        for group, statements in K1_RED.items():
            for sql in statements:
                with self.subTest(group=group, sql=sql):
                    found = self._new(_rls_for(sql))
                    self.assertEqual(len(found), 1, sql)
                    self.assertIn(K1_PHRASE, found[0])

    def test_a_table_without_row_level_security_is_red_on_its_own(self):
        # no `_rls_for`: the missing RLS alone makes the file red ("revoke yes, RLS no" included)
        for sql in K1_NO_RLS:
            with self.subTest(sql=sql):
                found = self._new(sql)
                self.assertEqual(len(found), 1, sql)
                self.assertIn(K1_PHRASE, found[0])
        found = self._new("create table public.motion_new (id int);")
        self.assertIn("row level security", found[0])

    def test_one_red_statement_makes_the_whole_file_red(self):
        green = "create table public.motion_new (id int);\nalter table public.motion_new enable row level security;"
        self.assertEqual(self._new(green), [])
        for extra in ("select 1;", "comment on table public.motion_new is 'x';", "drop table public.motion_new;"):
            with self.subTest(extra=extra):
                self.assertEqual(len(self._new(green + "\n" + extra)), 1)

    def test_a_table_an_earlier_new_migration_created_is_not_new(self):
        earlier = "create table public.motion_early (id int);\nalter table public.motion_early enable row level security;"
        self.assertEqual(self._new(earlier), [])
        self.assertEqual(len(self._new(_rls_for("create table public.motion_early (id int);"), earlier=earlier)), 1)
        # an index or a column on it is allowed: the table exists and the statement is a permitted form
        self.assertEqual(self._new("create index on public.motion_early (id);", earlier=earlier), [])

    def test_the_old_baseline_names_are_old_too(self):
        # motion_profiles is created in the baseline; recreating it is red even with RLS
        sql = "create table public.motion_profiles (id int);\nalter table public.motion_profiles enable row level security;"
        self.assertEqual(len(self._new(sql)), 1)

    def test_revoke_and_rls_target_only_tables_of_the_same_file(self):
        sql = "alter table public.motion_profiles enable row level security;"
        self.assertEqual(len(self._new(sql)), 1)
        sql = "create table public.motion_x (id int);\nalter table public.motion_x enable row level security;\n"
        self.assertEqual(len(self._new(sql + "revoke all on public.motion_profiles from anon, authenticated;")), 1)

    def test_default_and_check_accept_only_the_narrow_literals_and_comparisons(self):
        narrow = (
            "create table public.t (a int default 0, b text default 'x', c boolean default false, d text default null,\n"
            "  e int check (e = 1 or e <> 2 or e < 3 or e <= 4 or e > 5 or e >= 6),\n"
            "  f text check (f is not null and f in ('a') and not f in ('b')));\n"
            "alter table public.t enable row level security;"
        )
        self.assertEqual(self._new(narrow), [])

    def test_unreadable_files_are_red(self):
        for sql in REVIEW4_OUTSIDE_GRAMMAR:
            with self.subTest(sql=sql):
                found = self._new(sql)
                self.assertEqual(len(found), 1)
                self.assertIn(K1_PHRASE, found[0])


class ReviewFiveRegressionTest(unittest.TestCase):
    """Independent review #5 of 97eae3b (real PostgreSQL 18): E1-E3 BLOCKER, MAJOR 4, MINOR 4.

    Every hazard it ran stays a permanent RED test. They were red-by-bug-hunt under the allow-list; the coarse
    rule makes them red by construction (function bodies are never read)."""

    def _new(self, sql):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, f"supabase/migrations/{NEW_NAME}", sql + "\n")
            return gate.check_new_migrations(Path(tmp), _manifest())

    def test_every_hazard_from_review_five_is_red(self):
        for sql in REVIEW5_RED:
            with self.subTest(sql=sql):
                found = self._new(sql)
                self.assertEqual(len(found), 1, sql)
                self.assertIn(K1_PHRASE, found[0])

    def test_they_are_red_for_the_hazard_not_only_for_a_missing_rls(self):
        for sql in REVIEW5_RED:
            with self.subTest(sql=sql):
                self.assertEqual(len(self._new(_rls_for(sql))), 1, sql)


class Taban27Test(unittest.TestCase):
    """H-27 add-on 2: "baseline N records = N files on main". main has 27 migration files; the baseline lists 27."""

    def test_the_baseline_lists_every_migration_file_up_to_its_stamp_with_its_sha256(self):
        manifest = gate.load_manifest(REPO)
        paths = sorted((REPO / "supabase" / "migrations").glob("*.sql"))
        old = [path for path in paths if path.name.split("_", 1)[0] <= manifest["migration_baseline"]]
        self.assertEqual(len(old), 27)
        self.assertEqual(sorted(manifest["baseline_migrations"]), [path.name for path in old])
        for path in old:
            self.assertEqual(manifest["baseline_migrations"][path.name], hashlib.sha256(path.read_bytes()).hexdigest())
        self.assertEqual(manifest["migration_baseline"], old[-1].name.split("_", 1)[0])

    def test_every_newer_migration_of_the_real_tree_passes_the_additive_rule(self):
        # O2-081: docs/85 permits an additive migration without moving the baseline; this test used to
        # forbid every new file.
        self.assertEqual(gate.check_new_migrations(REPO, gate.load_manifest(REPO)), [])
        self.assertEqual(gate.check_new_tables(REPO, gate.load_manifest(REPO)), [])

    def test_server_table_with_account_key_and_service_grant(self):
        table = (
            "create table public.n1 (user_id uuid not null references auth.users (id) on delete cascade, v int);\n"
            "alter table public.n1 enable row level security;\n"
            "revoke all on public.n1 from anon, authenticated;\n"
        )
        grant = "grant select, insert, update, delete on public.n1 to service_role;\n"
        key = "references auth.users (id) on delete cascade"
        green = [table, table + grant, table + "grant select on table public.n1 to service_role;"]
        red = [table.replace(key, new) for new in (
            "references auth.users (id)",
            "references auth.users on delete cascade",
            "references auth.users (id) on delete set null",
            "references auth.users (id) on delete no action",
            "references auth.users (id) on update cascade",
            "references auth.users (id) on delete cascade on update cascade",
            "references auth.users (email) on delete cascade",
            "references auth.sessions (id) on delete cascade",
            "references auth.users (id) on delete cascade deferrable",
            "references public.motion_profiles (user_id) on delete cascade",
        )]
        red += [table + new for new in (
            "grant select on public.n1 to authenticated;",
            "grant select on public.n1 to anon;",
            "grant select on public.n1 to public;",
            "grant select on public.n1 to service_role, authenticated;",
            "grant select on public.n1 to service_role with grant option;",
            "grant all on public.n1 to service_role;",
            "grant truncate on public.n1 to service_role;",
            "grant select (v) on public.n1 to service_role;",
            "grant select on public.motion_profiles to service_role;",
            "grant select on public.n1, public.motion_profiles to service_role;",
            "grant select on all tables in schema public to service_role;",
            "grant select on auth.users to service_role;",
            "grant service_role to authenticated;",
            "grant execute on function public.f() to service_role;",
        )]
        # A second table hanging on the first one must not block the deletion of an account.
        child = (
            "create table public.n2 (id bigint primary key, n1_id uuid %s);\n"
            "alter table public.n2 enable row level security;\n"
        )
        keyed = table.replace("user_id uuid not null", "user_id uuid primary key")
        green.append(keyed + child % "references public.n1 (user_id) on delete cascade")
        red += [keyed + child % f"references public.n1 (user_id){action}" for action in (
            "", " on delete restrict", " on delete no action", " on delete set null", " on update cascade",
            " on delete cascade on delete restrict",
        )]
        red.append(child.replace("n2", "n1x").replace("%s", "") + keyed.replace("v int", "v uuid references public.n1 (user_id)"))
        for want, cases in ((0, green), (1, red)):
            for sql in cases:
                with self.subTest(sql=sql), tempfile.TemporaryDirectory() as tmp:
                    _core_tree(tmp)
                    _write(tmp, f"supabase/migrations/{NEW_NAME}", sql + "\n")
                    self.assertEqual(len(gate.check_new_migrations(Path(tmp), _manifest())), want)

    def test_the_two_merged_migrations_are_in_the_baseline_not_judged_by_the_coarse_rule(self):
        manifest = gate.load_manifest(REPO)
        # they would be red as NEW files (functions, grants): the decision (K-2) put them into the baseline
        red = "\n".join(
            gate.check_new_migrations(
                REPO, {**manifest, "migration_baseline": "20261204090000", "baseline_migrations": {}}
            )
        )
        for name in ("20261204100000_motion_observations.sql", "20261204120000_motion_consent_device_caps_v2.sql"):
            self.assertIn(name, manifest["baseline_migrations"])
            self.assertIn(name, red)

    def test_a_shrunk_or_padded_baseline_listing_is_red(self):
        manifest = gate.load_manifest(REPO)
        shrunk = dict(manifest, baseline_migrations=dict(list(manifest["baseline_migrations"].items())[:-1]))
        self.assertTrue(gate.check_baseline_migrations(REPO, shrunk))
        padded = json.loads(json.dumps(manifest))
        padded["baseline_migrations"]["20261204125959_not_on_main.sql"] = "0" * 64
        self.assertTrue(gate.check_baseline_migrations(REPO, padded))


class ServerOnlyTableTest(unittest.TestCase):
    """O2-081, founder's DECISION 2026-12-22 10:44: a new table only the server uses, deleted with the account.

    Every red case is the accepted file plus or minus ONE thing, run through `run_all`, so it is red for that thing.
    """

    KEY = "references auth.users (id) on delete cascade"
    LOCK = "alter table public.n1 enable row level security;\n"
    REVOKE = "revoke all on public.n1 from anon, authenticated;\n"
    TABLE = f"create table public.n1 (user_id uuid not null {KEY}, v int);\n" + LOCK + REVOKE
    CHILD = (
        "create table public.n2 (id bigint primary key, n1_id uuid %s);\n"
        "alter table public.n2 enable row level security;\nrevoke all on public.n2 from anon, authenticated;\n"
    )
    KEYED = TABLE.replace("user_id uuid not null", "user_id uuid primary key")

    def _found(self, *files):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            for number, sql in enumerate(files):
                path = Path(tmp) / "supabase" / "migrations" / f"2026030{number + 1}000000_m.sql"
                path.write_bytes(sql.encode("utf-8"))  # bytes: a bare CR must reach the gate as it is
            try:
                return gate.run_all(Path(tmp), _manifest())
            except ValueError as error:  # outside the grammar: `main` prints FAIL and exits 1 on it
                return [f"unreadable ({error})"]

    def _all_green(self, cases):
        for sql in cases:
            with self.subTest(sql=sql):
                self.assertEqual(self._found(sql), [])

    def _all_red(self, cases, why=""):
        for sql in cases:
            with self.subTest(sql=sql):
                found = self._found(sql)
                self.assertTrue(found)
                self.assertIn(why, " ".join(found))

    def test_the_decided_form_is_green_in_every_spelling(self):
        self._all_green([
            self.TABLE,
            self.TABLE + "grant select, insert, update, delete on public.n1 to service_role;",
            self.TABLE + "grant select on table n1 to service_role;",
            self.TABLE + "GRANT Select, INSERT ON Public.N1 TO Service_Role;",
            self.TABLE + 'grant select on "public"."n1" to service_role;',
            self.TABLE + "grant /* one /* two */ */ select -- three\n on public.n1 to service_role;",
            self.TABLE.replace(self.KEY, "REFERENCES Auth.Users ( ID ) ON DELETE CASCADE"),
            self.TABLE.replace(f"not null {self.KEY}", f"{self.KEY} not null"),
            self.TABLE.replace(self.KEY, "").replace("v int", f"v int, foreign key (user_id) {self.KEY}"),
            self.TABLE.replace("not null", "").replace("v int", "v int, primary key (user_id, v)"),
            self.KEYED + self.CHILD % "not null references public.n1 (user_id) on delete cascade",
            self.KEYED + self.CHILD % "not null references public.n1 (user_id) on update cascade on delete cascade",
            # account <- n1 <- n2 <- n3
            self.KEYED + self.CHILD % "not null references public.n1 (user_id) on delete cascade"
            + (self.CHILD % "not null references public.n2 (id) on delete cascade").replace("public.n2 enable", "public.n3 enable")
            .replace("table public.n2 (", "table public.n3 (").replace("on public.n2 from", "on public.n3 from"),
            # a second parent (here the table itself) does not undo the link to the account
            self.KEYED.replace("v int", "v uuid not null references public.n1 (user_id) on delete cascade"),
        ])

    def test_grant_to_another_role_is_red(self):
        self._all_red([self.TABLE + f"grant select on public.n1 to {role};" for role in (
            "anon", "authenticated", "public", "ANON", "Authenticated", "PUBLIC", '"anon"', '"public"',
            "service_role, anon", "anon, service_role", "service_role, service_role", "group service_role",
            "authenticator", "postgres", "current_user", "session_user", "current_role", "supabase_admin",
            '"service_role"', '"Service_Role"', "service_role authenticated", "service_role.anon", "", "'anon'",
        )])

    def test_grant_on_another_table_or_object_is_red(self):
        self._all_red([self.TABLE + f"grant select on {target} to service_role;" for target in (
            "public.motion_profiles", "motion_profiles", "PUBLIC.Motion_Profiles", '"motion_profiles"',
            'public."motion_profiles"', "table public.motion_profiles", "public.n1, public.motion_profiles",
            "public.motion_profiles, public.n1", "auth.users", '"auth"."users"', "other.n1", '"Public".n1',
            '"N1"', "public.n9", "db.public.n1", "only public.n1", "public.n1 *",
            "all tables in schema public", "ALL TABLES IN SCHEMA Public", "all sequences in schema public",
            "all functions in schema public", "table all tables in schema public", "schema public",
            "sequence public.n1", "database postgres", "function public.motion_was_account_deleted(uuid)",
            "function public.n1", "foreign table public.n1", "large object 1", "tables",
        )])

    def test_grant_of_another_right_or_a_column_is_red(self):
        self._all_red([self.TABLE + f"grant {rights} on public.n1 to service_role;" for rights in (
            "all", "ALL", "all privileges", "truncate", "references", "trigger", "maintain", "usage", "execute",
            "create", "select, truncate", "truncate, select", "select (v)", "select (user_id, v)",
            "select, update (v)", "update (v), select", '"select"', "select insert", "select,", "", "service_role",
        )])

    def test_grant_with_any_tail_is_red(self):
        self._all_red([self.TABLE + f"grant select on public.n1 to service_role {tail};" for tail in (
            "with grant option", "WITH GRANT OPTION", "with /* x */ grant option", "with admin option",
            "with set false", "granted by postgres", "granted by current_user", "cascade",
        )])

    def test_other_ways_to_hand_out_a_right_are_red(self):
        self._all_red([self.TABLE + sql for sql in (
            "grant service_role to authenticated;",
            "grant service_role to anon with inherit true;",
            "alter default privileges in schema public grant select on tables to service_role;",
            "alter default privileges grant select on tables to anon;",
            "do $$ begin grant select on public.n1 to anon; end $$;",
            "do $x$ begin execute 'grant select on public.n1 to anon'; end $x$;",
            "set role service_role;",
            "set search_path = auth;",
            "create policy p on public.n1 for select to authenticated using (true);",
            "create view public.w as select * from public.n1;",
            "alter table public.n1 disable row level security;",
            "alter table public.n1 owner to authenticated;",
            "alter table public.n1 rename to n3;",
            "revoke select on public.motion_profiles from service_role;",
            "revoke all on public.n1 from service_role;",
        )])

    def test_hiding_a_grant_is_red(self):
        good = "grant select on public.n1 to service_role;"
        bad = "grant select on public.motion_profiles to authenticated;"
        self._all_red([self.TABLE + sql for sql in (
            good + bad,
            good + " " + bad + " " + good,
            good[:-1] + " " + bad,
            good + "/* a /* b */ */" + bad,
            good + "-- a\n" + bad,
            good + "-- a\r" + bad,
            good + "-- a\r\n" + bad,
            good + "/* open " + bad,
            good + "select ';';" + bad,
            "grant select on public.n1 to /* service_role */ anon;",
            "grant select on public.n1 to -- service_role\n anon;",
            "grant select on public.n1 to service_role /* , */ , anon;",
            "grant select on /* public.n1 */ public.motion_profiles to service_role;",
            "grant select on public.n1 to service_role\n\n, anon;",
            "grant select on public.n1 to service_role\u00a0;",
            "grant select on public.n1 to s\u0435rvice_role;",
            "grant select on public.n1\u200b to service_role;",
            "grant select on public.n1 to service_role\x0b;",
            'grant select on public."n1; x" to service_role;',
            'grant select on U&"n1" to service_role;',
            'grant select on public."n1"" to service_role;',
            "grant select on public.n1 to $$service_role$$;",
            "grant select on public.n1 to service_role;" + "\\" + "c other",
        )])

    def test_a_grant_belongs_to_the_file_that_creates_the_table(self):
        grant = "grant select on public.n1 to service_role;"
        self._all_red([grant + self.TABLE, grant])
        self.assertEqual(self._found(self.TABLE + grant), [])
        found = self._found(self.TABLE, grant)
        self.assertEqual(len(found), 1)
        self.assertIn("grant on a table this file did not create", found[0])

    def test_any_other_link_to_the_account_table_is_red(self):
        self._all_red([self.TABLE.replace(self.KEY, key) for key in (
            "references auth.users (id)", "references auth.users", "references auth.users on delete cascade",
            "references auth.users (id) on delete set null", "references auth.users (id) on delete set default",
            "references auth.users (id) on delete restrict", "references auth.users (id) on delete no action",
            "references auth.users (id) on update cascade", self.KEY + " on update cascade",
            self.KEY + " on delete restrict", "references auth.users (id) on delete restrict on delete cascade",
            "references auth.users (id) on update cascade on delete cascade",
            self.KEY + " deferrable", self.KEY + " initially deferred", self.KEY + " not valid",
            "references auth.users (id) match full on delete cascade",
            "references auth.users (email) on delete cascade", "references auth.users (id, email) on delete cascade",
            "references auth.users () on delete cascade", 'references auth.users ("ID") on delete cascade',
            "references auth.sessions (id) on delete cascade", "references auth.identities (id) on delete cascade",
            'references "Auth".users (id) on delete cascade', 'references auth."Users" (id) on delete cascade',
            "references users (id) on delete cascade", "references public.users (id) on delete cascade",
            "references auth.users.id on delete cascade", "references auth /* . */ users (id) on delete cascade",
            "references public.motion_profiles (id) on delete cascade",
        )])
        self._all_red([
            self.TABLE + f"alter table public.n1 add column other uuid {self.KEY};",
            self.TABLE + f"alter table public.n1 add foreign key (user_id) {self.KEY};",
            self.TABLE + f"alter table public.motion_profiles add column other uuid {self.KEY};",
            self.TABLE + "create index on auth.users (email);",
            self.TABLE + "alter table auth.users enable row level security;",
        ])

    def test_a_reference_that_could_block_a_deletion_is_red(self):
        self._all_red([self.KEYED + self.CHILD % f"not null references public.n1 (user_id){action}" for action in (
            "", " on delete restrict", " on delete no action", " on delete set null", " on update cascade",
            " on delete cascade on delete restrict", " on delete restrict on delete cascade",
        )])
        # A second, harmless key does not excuse the blocking one.
        self._all_red([
            self.KEYED + self.CHILD % f"not null {self.KEY} references public.n1 (user_id)",
            self.KEYED.replace("v int", "v uuid references public.n1 (user_id)"),
        ], "block an account deletion")

    def test_a_table_that_outlives_the_account_is_red(self):
        nullable = self.TABLE.replace("not null ", "")
        self._all_red([
            self.TABLE.replace(" " + self.KEY, ""),  # an account id without the link
            "create table public.n1 (id bigint primary key, v int);\n" + self.LOCK + self.REVOKE,
            nullable,  # a row with a null key belongs to nobody and stays
            nullable.replace("uuid", "uuid null"),
            nullable.replace("uuid", "uuid unique"),
            nullable.replace("uuid", "uuid default null"),
            nullable.replace("uuid", "uuid check (user_id is not null)"),
            nullable.replace(self.KEY, "").replace("v int", f"v int, foreign key (user_id) {self.KEY}"),
            nullable.replace("v int", "v int not null, unique (user_id)"),
            self.KEYED + self.CHILD % "",  # a second table nobody deletes
            self.KEYED + self.CHILD % "references public.n1 (user_id) on delete cascade",
            self.KEYED + self.CHILD.replace("bigint primary key", "uuid primary key")
            % "not null references public.n2 (id) on delete cascade",  # only on itself
            self.KEYED.replace("v int", "v int not null, unique (user_id, v)")
            + (self.CHILD % "not null, w int, foreign key (n1_id, w) references public.n1 on delete cascade"),
        ], "not deleted with the account")

    def test_a_table_left_open_to_the_apps_is_red(self):
        self._all_red([
            self.TABLE.replace(self.REVOKE, ""),
            self.TABLE.replace(self.REVOKE, "") + "grant select on public.n1 to service_role;",
            self.KEYED + (self.CHILD % "not null references public.n1 (user_id) on delete cascade").replace(
                "revoke all on public.n2 from anon, authenticated;", ""
            ),
        ], "not server-only")
        self._all_red([
            self.TABLE.replace(self.LOCK, ""),
            self.TABLE.replace("from anon, authenticated", "from anon"),
            self.TABLE.replace("from anon, authenticated", "from authenticated"),
            self.TABLE.replace("revoke all", "revoke select"),
            self.TABLE.replace(self.REVOKE, "-- " + self.REVOKE),
            self.TABLE.replace(self.REVOKE, "/* " + self.REVOKE + " */"),
            self.TABLE.replace(self.REVOKE, 'revoke all on public."N1" from anon, authenticated;'),
        ])

    def test_a_name_that_means_a_system_table_is_red(self):
        """Separate reviewer: a plain `pg_class` is pg_catalog.pg_class, whatever this file created in public."""
        self._all_red([self.TABLE.replace("public.n1", f"public.{name}") + tail for name in (
            "pg_class", "pg_authid", "PG_Class", '"pg_class"', '"PG_class"', "pg_n1",
        ) for tail in ("", f"grant select on {name} to service_role;")], "starting with pg_")
        self._all_red([
            self.TABLE.replace("public.n1", "public.pg_class").replace("all on public.pg_class", "all on pg_class"),
            self.TABLE + "grant select on pg_authid to service_role;",
            self.TABLE + "revoke all on pg_class from anon, authenticated;",
            self.TABLE + "create index on pg_class (relname);",
        ], "starting with pg_")

    def test_a_table_cannot_stand_in_for_a_type_or_be_copied(self):
        for name in ("text", "zone", '"text"', "varying"):
            self._all_red([self.TABLE.replace("public.n1", f"public.{name}")], "named like a type word")
        self._all_red([self.TABLE.replace("v int", copied) for copied in (
            "like text", "like n1", "LIKE text", "like public.motion_profiles", "like text including all",
        )], "keyword")

    def test_the_command_ci_runs_applies_the_rule(self):
        """The whole gate as CI starts it, on a copy of the real migrations plus one file."""
        real = gate.load_manifest(REPO)
        for sql, want in ((self.TABLE, 0), (self.TABLE.replace("not null ", ""), 1), (self.TABLE + "grant all on n1 to anon;", 1)):
            with self.subTest(sql=sql), tempfile.TemporaryDirectory() as tmp:
                for folder in ("packages", "supabase"):
                    shutil.copytree(REPO / folder, Path(tmp) / folder, ignore=shutil.ignore_patterns(".dart_tool", "build"))
                _write(tmp, str(gate.MANIFEST_RELATIVE), json.dumps(real))
                _write(tmp, "supabase/migrations/20991231000000_m.sql", sql)
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(gate.main(["--root", tmp]), want)


class DartTighteningTest(unittest.TestCase):
    """The Dart side of the gate reads sources with regular expressions; three shapes fooled it (review #5)."""

    def _names(self, source, name="extra.dart"):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, f"packages/motion_core/lib/src/{name}", source)
            _write(tmp, "packages/motion_core/lib/motion_core.dart", BARREL + f"export 'src/{name}';\n")
            return gate.declared_types(Path(tmp))["motion_core"]

    def test_a_declaration_inside_a_nested_block_comment_is_not_declared(self):
        names = self._names("/* outer /* inner */ class Fake {}\n*/\nclass Real {}\n")
        self.assertIn("Real", names)
        self.assertNotIn("Fake", names)

    def test_a_declaration_inside_a_triple_quoted_string_is_not_declared(self):
        for quote in ("'''", '"""'):
            with self.subTest(quote=quote):
                names = self._names(f"const s = {quote}\nclass Fake {{}}\n{quote};\nclass Real {{}}\n")
                self.assertIn("Real", names)
                self.assertNotIn("Fake", names)

    def test_a_declaration_inside_a_single_line_string_or_raw_string_is_not_declared(self):
        names = self._names("const a = 'x\\'';\nconst b = r'\\';\nclass Real {}\n")
        self.assertIn("Real", names)

    def test_a_comment_opener_inside_a_string_does_not_swallow_the_rest(self):
        names = self._names("const open = '/*';\nclass Real {}\nconst close = '*/';\nclass AlsoReal {}\n")
        self.assertTrue({"Real", "AlsoReal"} <= names)

    def test_a_string_interpolation_with_a_nested_quote_is_read_to_its_end(self):
        names = self._names("final s = 'a ${'b'} c';\nclass Real {}\n")
        self.assertIn("Real", names)

    def test_part_files_get_the_same_treatment(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "packages/motion_core/lib/motion_core.dart", BARREL + "export 'src/controller.dart';\n")
            _write(tmp, "packages/motion_core/lib/src/controller.dart", "part 'lease.dart';\nclass Controller {}\n")
            _write(
                tmp,
                "packages/motion_core/lib/src/lease.dart",
                "part of 'controller.dart';\n/* a /* b */ class Fake {} */\nconst s = '''\nclass Fake2 {}\n''';\nclass Lease {}\n",
            )
            names = gate.declared_types(Path(tmp))["motion_core"]
            self.assertIn("Lease", names)
            self.assertFalse({"Fake", "Fake2"} & names)

    def test_exports_inside_comments_do_not_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "packages/motion_core/lib/motion_core.dart",
                BARREL + "/* outer /* inner */\nexport 'src/unexported.dart';\n*/\n",
            )
            self.assertNotIn("Orphan", gate.declared_types(Path(tmp))["motion_core"])

    def test_the_extractor_ignores_identifiers_in_nested_comments(self):
        sys.path.insert(0, str(REPO / "tools" / "consumer_contract"))
        import extract_used_types as extractor

        with tempfile.TemporaryDirectory() as tmp:
            _write(
                tmp,
                "lib/main.dart",
                "import 'package:motion_core/motion_core.dart';\n/* a /* b */ PoseKind */\nvoid main() { PoseFrame(); }\n",
            )
            found = extractor._identifiers(tmp)
            self.assertIn("PoseFrame", found)
            self.assertNotIn("PoseKind", found)


class ManifestFloorTest(unittest.TestCase):
    """A shrinking manifest must not turn the gate green: the floors live in the code (like EXPECTED_APPS)."""

    def _cli(self, manifest):
        script = REPO / "tools" / "consumer_contract" / "contract_check.py"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "m.json"
            path.write_text(json.dumps(manifest), encoding="utf-8")
            return subprocess.run(
                [sys.executable, "-I", str(script), "--root", str(REPO), "--manifest", str(path)],
                capture_output=True,
                text=True,
            )

    def test_the_real_manifest_meets_every_floor(self):
        self.assertEqual(gate.check_manifest_floor(gate.load_manifest(REPO)), [])

    def test_the_floors_are_fixed_in_the_code(self):
        self.assertEqual(sorted(gate.MIN_USED_TYPES), sorted(gate.EXPECTED_APPS))
        manifest = gate.load_manifest(REPO)
        for entry in manifest["frozen"]:
            total = sum(len(names) for names in entry["used_types"].values())
            self.assertGreaterEqual(total, gate.MIN_USED_TYPES[entry["app"]], entry["app"])
        self.assertGreaterEqual(len(manifest["baseline_migrations"]), gate.MIN_BASELINE_MIGRATIONS)

    def test_dropping_one_used_type_of_any_app_is_red(self):
        for index in range(4):
            with self.subTest(index=index):
                manifest = gate.load_manifest(REPO)
                package = sorted(manifest["frozen"][index]["used_types"])[0]
                manifest["frozen"][index]["used_types"][package].pop()
                self.assertTrue(gate.check_manifest_floor(manifest))
                run = self._cli(manifest)
                self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
                self.assertIn("floor", run.stdout)

    def test_dropping_a_whole_package_of_used_types_is_red(self):
        manifest = gate.load_manifest(REPO)
        manifest["frozen"][0]["used_types"] = {"motion_core": manifest["frozen"][0]["used_types"]["motion_core"][:3]}
        self.assertTrue(gate.check_manifest_floor(manifest))

    def test_a_shorter_baseline_listing_or_server_contract_is_red(self):
        manifest = gate.load_manifest(REPO)
        manifest["baseline_migrations"].popitem()
        self.assertTrue(gate.check_manifest_floor(manifest))
        manifest = gate.load_manifest(REPO)
        manifest["server_contract"]["tables"].pop()
        self.assertTrue(gate.check_manifest_floor(manifest))
        manifest = gate.load_manifest(REPO)
        manifest["server_contract"]["edge_functions"] = manifest["server_contract"]["edge_functions"][:-1]
        self.assertTrue(gate.check_manifest_floor(manifest))

    def test_a_floor_on_a_synthetic_manifest_does_not_break_the_unit_fixtures(self):
        # the floors guard the real manifest (main()); the synthetic fixtures of the other tests stay valid
        self.assertEqual(gate.check_not_vacuous(REPO, gate.load_manifest(REPO)), [])


class ReviewSixRegressionTest(unittest.TestCase):
    """Independent review #6 of 1b3f458: BLOCKER 2, MAJOR 2, MINOR 3. RED first, on purpose.

    Orchestration still has to decide E2 (does K-1 narrow ADD COLUMN?); the E2 tests below assert only what
    holds under every option: the two shapes the review ran must be red."""

    def _tree_with_real_migrations(self, tmp, sql):
        import shutil

        _core_tree(tmp)
        shutil.rmtree(Path(tmp) / "supabase" / "migrations")
        shutil.copytree(REPO / "supabase" / "migrations", Path(tmp) / "supabase" / "migrations")
        # newer than every real file, so that a moved baseline never swallows it
        _write(tmp, "supabase/migrations/99991231000000_new.sql", sql + "\n")
        return gate.check_new_migrations(Path(tmp), gate.load_manifest(REPO))

    # E1: apps import lib/<package>.dart only; a second file in lib/ must not hide a dropped export.
    def test_a_second_file_in_lib_does_not_keep_a_dropped_export_alive(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "packages/motion_core/lib/motion_core.dart", "library;\nexport 'src/phase.dart';\n")
            _write(tmp, "packages/motion_core/lib/motion_core_legacy.dart", "library;\nexport 'src/pose.dart';\n")
            found = gate.check_surface(Path(tmp), _manifest())
            self.assertEqual(len(found), 1, found)
            self.assertIn("PoseFrame", found[0])

    def test_only_the_main_barrel_of_a_package_counts(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "packages/motion_core/lib/other_barrel.dart", "class OnlyInTheOtherBarrel {}\n")
            self.assertNotIn("OnlyInTheOtherBarrel", gate.declared_types(Path(tmp))["motion_core"])
            self.assertIn("PoseFrame", gate.declared_types(Path(tmp))["motion_core"])

    # E2: the two receipts shapes of the review (a new column named like a parameter of an existing function)
    def test_add_column_that_shadows_a_parameter_of_an_existing_function_is_red(self):
        for sql in (
            "alter table public.motion_deleted_account_receipts add column p_user_id uuid;",
            "alter table public.motion_age_declarations add column p_user_id uuid;",
        ):
            with self.subTest(sql=sql):
                with tempfile.TemporaryDirectory() as tmp:
                    found = self._tree_with_real_migrations(tmp, sql)
                    self.assertEqual(len(found), 1, sql)
                    self.assertIn(K1_PHRASE, found[0])

    # Orchestration H-27 add-on 6 (E2 decision (i)): ADD COLUMN only on a table created in the SAME file.
    def test_add_column_is_allowed_only_on_a_table_created_in_the_same_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            same_file = (
                "create table public.motion_new (id int);\nalter table public.motion_new enable row level security;\n"
                "alter table public.motion_new add column nickname text;\n"
            )
            _write(tmp, "supabase/migrations/20260201000000_a.sql", same_file)
            self.assertEqual(gate.check_new_migrations(Path(tmp), _manifest()), [])
            # a table an EARLIER new migration created is an existing table for the next file
            _write(tmp, "supabase/migrations/20260301000000_b.sql", "alter table public.motion_new add column more text;\n")
            found = gate.check_new_migrations(Path(tmp), _manifest())
            self.assertEqual(len(found), 1)
            self.assertIn("20260301000000_b.sql", found[0])
            self.assertIn(K1_PHRASE, found[0])
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "supabase/migrations/20260201000000_a.sql", "alter table public.motion_profiles add column nickname text;\n")
            found = gate.check_new_migrations(Path(tmp), _manifest())
            self.assertEqual(len(found), 1)
            self.assertIn("existing table", found[0])

    def test_the_docs_state_the_reason_and_the_widened_protected_list(self):
        text = (REPO / "docs" / "85-GERIYE-UYUM-KAPISI.md").read_text(encoding="utf-8")
        self.assertIn("nitelenmemiş parametre", text)  # why ADD COLUMN on an existing table is red
        self.assertIn("`tools/consumer_contract/` klasörünün TAMAMI", text)  # protected: the whole folder
        self.assertIn("yeni dosya eklemek dâhil", text)
        self.assertIn(".github/workflows/ci.yml", text)

    # ANA 3: CI must run Python isolated (-I); a stray tools/consumer_contract/hashlib.py must not take over.
    def test_every_python_step_of_the_ci_job_runs_isolated(self):
        text = (REPO / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        lines = text.splitlines()
        start = next(i for i, line in enumerate(lines) if line.startswith("  consumer-contract:"))
        end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith("  ") and not lines[i].startswith("   ")), len(lines))
        runs = [line for line in lines[start:end] if line.strip().startswith("run:") and "python" in line]
        self.assertTrue(runs)
        for line in runs:
            with self.subTest(line=line.strip()):
                self.assertIn("python3 -I ", line)

    # ANA 4: the floors count DISTINCT names; a repeated name is red.
    def test_repeated_names_do_not_satisfy_the_manifest_floors(self):
        manifest = gate.load_manifest(REPO)
        for index in range(4):
            with self.subTest(app=manifest["frozen"][index]["app"]):
                shrunk = json.loads(json.dumps(manifest))
                entry = shrunk["frozen"][index]
                package, names = next(iter(entry["used_types"].items()))
                floor = gate.MIN_USED_TYPES[entry["app"]]
                entry["used_types"] = {package: [names[0]] * floor}
                self.assertTrue(gate.check_manifest_floor(shrunk))
        shrunk = json.loads(json.dumps(manifest))
        shrunk["server_contract"]["tables"] = [shrunk["server_contract"]["tables"][0]] * 5
        self.assertTrue(gate.check_manifest_floor(shrunk))
        shrunk = json.loads(json.dumps(manifest))
        shrunk["server_contract"]["edge_functions"] = [shrunk["server_contract"]["edge_functions"][0]] * 5
        self.assertTrue(gate.check_manifest_floor(shrunk))

    def test_a_duplicate_entry_in_the_manifest_is_red_even_above_the_floor(self):
        manifest = gate.load_manifest(REPO)
        package = sorted(manifest["frozen"][0]["used_types"])[0]
        manifest["frozen"][0]["used_types"][package].append(manifest["frozen"][0]["used_types"][package][0])
        self.assertTrue(gate.check_manifest_floor(manifest) or gate.check_not_vacuous(REPO, manifest))

    # MINOR: whitespace is the ASCII set PostgreSQL uses (space, tab, newline, carriage return, form feed).
    def test_unicode_and_control_whitespace_is_not_whitespace(self):
        for space in (" ", " ", "\x0b", "\x85", "　"):
            with self.subTest(space=repr(space)):
                with tempfile.TemporaryDirectory() as tmp:
                    _core_tree(tmp)
                    _write(
                        tmp,
                        "supabase/migrations/20260301000000_m.sql",
                        "create table public.t3 (id int);\nalter table public.t3" + space + "enable row level security;\n",
                    )
                    self.assertEqual(len(gate.check_new_migrations(Path(tmp), _manifest())), 1)

    def test_system_user_is_not_a_plain_column_in_a_check(self):
        for sql in (
            'create table public.t4 ("system_user" text, check (system_user = \'x\'));',
            'create table public.t4 ("session_user" text, check (session_user = \'x\'));',
        ):
            with self.subTest(sql=sql):
                with tempfile.TemporaryDirectory() as tmp:
                    _core_tree(tmp)
                    _write(
                        tmp,
                        "supabase/migrations/20260301000000_m.sql",
                        sql + "\nalter table public.t4 enable row level security;\n",
                    )
                    self.assertEqual(len(gate.check_new_migrations(Path(tmp), _manifest())), 1)

    def test_a_call_at_column_zero_is_not_a_declaration(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "packages/motion_core/lib/src/extra.dart", "ghost(1);\nclass Real {}\n")
            _write(tmp, "packages/motion_core/lib/motion_core.dart", BARREL + "export 'src/extra.dart';\n")
            names = gate.declared_types(Path(tmp))["motion_core"]
            self.assertIn("Real", names)
            self.assertNotIn("ghost", names)


# ---------------------------------------------------------------------------------------------
# Independent review #7 (head 0f2cbb5), infrastructure findings E-ext, A1, A2 (Yönetim: YAP).
# RED first: every test below fails on 0f2cbb5.
# ---------------------------------------------------------------------------------------------
import extract_used_types as gen  # noqa: E402

# Review #7 named four public extensions; the generator shows that frozen apps call members of two of
# them (jablab/gravita/choreia/lissom: `.mirrored()`, BeatGrid queries). TimingVerdictInfo and
# MotionTeenPurchaseStatus are public but no frozen app calls any of their members, so they correctly
# stay out of the manifest (a frozen app cannot break on what it never calls).
EXTENSIONS = (
    ("motion_core", "src/scoring/reference_builder.dart", "MirrorAngles"),
    ("motion_core", "src/rhythm/beat_grid.dart", "BeatGridQueries"),
)
UNUSED_EXTENSIONS = ("TimingVerdictInfo", "MotionTeenPurchaseStatus")


class ExtensionUseTest(unittest.TestCase):
    """E-ext: apps call the MEMBERS of a public extension, never its name (`1.0.mirrored()`), so a
    name-only manifest does not notice an extension that becomes private."""

    def _core(self, tmp, body="double mirrored() => -this;"):
        _write(tmp, "core/packages/motion_core/lib/motion_core.dart", "library;\nexport 'src/ext.dart';\nexport 'src/t.dart';\n")
        _write(tmp, "core/packages/motion_core/lib/src/ext.dart", "extension MirrorAngles on double {\n  " + body + "\n}\n")
        _write(tmp, "core/packages/motion_core/lib/src/t.dart", "class Plain {}\n")
        return Path(tmp) / "core"

    def _app(self, tmp, code):
        _write(tmp, "app/lib/a.dart", "import 'package:motion_core/motion_core.dart';\n" + code + "\n")
        return Path(tmp) / "app"

    def test_an_extension_is_used_when_only_a_member_is_called(self):
        with tempfile.TemporaryDirectory() as tmp:
            used = gen.used_types(self._core(tmp), self._app(tmp, "void f() { 1.0.mirrored(); }"))
            self.assertIn("MirrorAngles", used.get("motion_core", []), used)

    def test_an_extension_nobody_calls_is_not_used(self):
        with tempfile.TemporaryDirectory() as tmp:
            used = gen.used_types(self._core(tmp), self._app(tmp, "void f() { Plain(); }"))
            self.assertNotIn("MirrorAngles", used.get("motion_core", []), used)
            self.assertIn("Plain", used["motion_core"])

    def test_a_member_name_in_a_comment_or_string_is_not_a_use(self):
        with tempfile.TemporaryDirectory() as tmp:
            code = "// 1.0.mirrored()\nvoid f() { var s = 'mirrored()'; }"
            used = gen.used_types(self._core(tmp), self._app(tmp, code))
            self.assertNotIn("MirrorAngles", used.get("motion_core", []), used)

    def test_getters_count_as_members_too(self):
        with tempfile.TemporaryDirectory() as tmp:
            core = self._core(tmp, "double get half => this / 2;")
            used = gen.used_types(core, self._app(tmp, "void f() { 1.0.half; }"))
            self.assertIn("MirrorAngles", used.get("motion_core", []), used)

    def test_the_real_manifest_lists_the_extensions_the_frozen_apps_call(self):
        manifest = gate.load_manifest(REPO)
        listed = {name for entry in manifest["frozen"] for names in entry["used_types"].values() for name in names}
        for _, _, name in EXTENSIONS:
            with self.subTest(extension=name):
                self.assertIn(name, listed)
        for name in UNUSED_EXTENSIONS:
            with self.subTest(unused=name):
                self.assertNotIn(name, listed)

    def test_making_a_used_extension_private_is_red_on_the_real_tree(self):
        import shutil

        manifest = gate.load_manifest(REPO)
        for package, relative, name in EXTENSIONS:
            with self.subTest(extension=name):
                with tempfile.TemporaryDirectory() as tmp:
                    for source in (REPO / "packages").glob("*"):
                        if (source / "lib").is_dir():
                            shutil.copytree(source / "lib", Path(tmp) / "packages" / source.name / "lib")
                    self.assertEqual(gate.check_surface(Path(tmp), manifest), [])  # control: the copy is green
                    target = Path(tmp) / "packages" / package / "lib" / relative
                    text = target.read_text(encoding="utf-8")
                    self.assertIn("extension " + name, text)
                    target.write_text(text.replace("extension " + name, "extension _" + name), encoding="utf-8")
                    found = gate.check_surface(Path(tmp), manifest)
                    self.assertTrue(any(name in line for line in found), found)


class CombinatorOrderTest(unittest.TestCase):
    """K2: `show A show B` applies the combinators in turn (intersection), it must not union A and B."""

    def _names(self, combinators):
        with tempfile.TemporaryDirectory() as tmp:
            _write(tmp, "packages/p/lib/p.dart", f"library;\nexport 'src/x.dart' {combinators};\n")
            _write(tmp, "packages/p/lib/src/x.dart", "class A {}\nclass B {}\nclass C {}\n")
            return gate.declared_types(Path(tmp))["p"]

    def test_two_shows_intersect(self):
        self.assertEqual(self._names("show A show B"), set())

    def test_show_then_hide(self):
        self.assertEqual(self._names("show A, B hide A"), {"B"})

    def test_hide_then_show(self):
        self.assertEqual(self._names("hide A show A, B"), {"B"})

    def test_single_combinators_still_work(self):
        self.assertEqual(self._names("show A, C"), {"A", "C"})
        self.assertEqual(self._names("hide B"), {"A", "C"})


class ShadowingTest(unittest.TestCase):
    """A1: `unittest discover -s tools/tests` puts that folder on sys.path[0]; a `hashlib.py` there
    blinds the gate's own test. A file or folder named like a standard-library module is red."""

    def test_the_real_tree_has_no_shadowing_names(self):
        self.assertEqual(gate.check_shadowing(REPO), [])

    def test_a_stdlib_named_file_is_red_in_both_gate_folders(self):
        for folder in ("tools/tests", "tools/consumer_contract"):
            for name in ("hashlib.py", "json.py", "re.py", "sys.py", "unittest.py", "pathlib.py"):
                with self.subTest(folder=folder, name=name):
                    with tempfile.TemporaryDirectory() as tmp:
                        _write(tmp, f"{folder}/{name}", "# shadow\n")
                        found = gate.check_shadowing(Path(tmp))
                        self.assertEqual(len(found), 1, found)
                        self.assertIn(name, found[0])

    def test_a_stdlib_named_package_folder_is_red(self):
        with tempfile.TemporaryDirectory() as tmp:
            _write(tmp, "tools/tests/hashlib/__init__.py", "# shadow\n")
            self.assertEqual(len(gate.check_shadowing(Path(tmp))), 1)

    def test_an_ordinary_name_is_green(self):
        with tempfile.TemporaryDirectory() as tmp:
            _write(tmp, "tools/tests/test_something.py", "# ok\n")
            _write(tmp, "tools/consumer_contract/helper_thing.py", "# ok\n")
            self.assertEqual(gate.check_shadowing(Path(tmp)), [])

    def test_the_cli_runs_the_shadowing_check(self):
        source = (REPO / "tools" / "consumer_contract" / "contract_check.py").read_text(encoding="utf-8")
        self.assertIn("check_shadowing(", source.split("def main", 1)[1])

    def test_the_docs_protect_the_test_folder(self):
        text = (REPO / "docs" / "85-GERIYE-UYUM-KAPISI.md").read_text(encoding="utf-8")
        self.assertIn("`tools/tests/` klasörünün TAMAMI", text)


class CiWorkflowTest(unittest.TestCase):
    """A2: the CI job must run exactly the two gate commands, with nothing that lets a red step pass."""

    CHECK = "python3 -I tools/consumer_contract/contract_check.py --check-pins"
    TESTS = "python3 -I -m unittest discover -s tools/tests -p test_consumer_contract.py -v"

    def _real(self):
        return (REPO / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")

    def test_the_real_workflow_is_green(self):
        self.assertEqual(gate.check_ci_workflow(self._real()), [])

    def test_the_job_runs_exactly_the_two_commands(self):
        text = self._real()
        self.assertEqual(text.count("run: " + self.CHECK), 1)
        self.assertEqual(text.count("run: " + self.TESTS), 1)

    def _mutants(self):
        text = self._real()
        head = "    name: Geriye uyum kapısı (donuk dört uygulama, OST-CORE-004)\n"
        yield "or true", text.replace("run: " + self.CHECK, "run: " + self.CHECK + " || true")
        yield "or true on the tests", text.replace("run: " + self.TESTS, "run: " + self.TESTS + " || true")
        yield "semicolon true", text.replace("run: " + self.CHECK, "run: " + self.CHECK + "; true")
        yield "continue-on-error before", text.replace(
            "      - name: Kapının kendisi", "      - continue-on-error: true\n        name: Kapının kendisi"
        )
        yield "continue-on-error after", text.replace(
            "run: " + self.CHECK, "run: " + self.CHECK + "\n        continue-on-error: true"
        )
        yield "step if false", text.replace("run: " + self.CHECK, "if: false\n        run: " + self.CHECK)
        yield "job if false", text.replace(head, head + "    if: false\n")
        yield "job continue-on-error", text.replace(head, head + "    continue-on-error: true\n")
        yield "block scalar", text.replace("run: " + self.CHECK, "run: |\n          " + self.CHECK)
        yield "folded scalar", text.replace("run: " + self.CHECK, "run: >\n          " + self.CHECK)
        yield "no -I", text.replace("run: " + self.CHECK, "run: python3 tools/consumer_contract/contract_check.py --check-pins")
        yield "no --check-pins", text.replace("run: " + self.CHECK, "run: python3 -I tools/consumer_contract/contract_check.py")
        yield "other pattern", text.replace("-p test_consumer_contract.py", "-p test_nothing.py")
        yield "step replaced", text.replace("        run: " + self.CHECK + "\n", "        run: echo skipped\n")
        yield "extra run", text.replace("run: " + self.CHECK, "run: " + self.CHECK + "\n\n      - run: echo extra")
        yield "shell override", text.replace("run: " + self.CHECK, "shell: true\n        run: " + self.CHECK)
        yield "job defaults", text.replace(head, head + "    defaults:\n      run:\n        shell: true\n")
        yield "job renamed away", text.replace("  consumer-contract:", "  consumer-contract-renamed:")
        yield "trigger removed", text.replace("  pull_request:\n", "")
        yield "push removed", text.replace('  push:\n    branches: ["main"]\n', "")
        yield "push narrowed away from main", text.replace('    branches: ["main"]\n', '    branches: ["release"]\n', 1)
        yield "every run cancels", text.replace("cancel-in-progress: ${{ github.event_name == 'pull_request' }}", "cancel-in-progress: true")
        yield "one group for every run", text.replace("github.event.pull_request.number || github.run_id", "github.ref")
        # review #8 E1: forms the line-by-line key list did not see
        yield "continuation or true", text.replace("run: " + self.CHECK, "run: " + self.CHECK + "\n          || true")
        yield "quoted if", text.replace(head, head + '    "if": false\n')
        yield "single-quoted continue-on-error", text.replace(head, head + "    'continue-on-error': true\n")
        yield "flow-style step", text.replace(
            "run: " + self.CHECK, "run: " + self.CHECK + '\n      - { run: "echo skipped" }'
        )
        yield "flow-style forbidden key", text.replace(
            "run: " + self.CHECK, "run: " + self.CHECK + '\n      - { "continue-on-error": true, name: x }'
        )
        # review #8 E2: the surroundings of the job
        yield "top-level defaults after jobs", text + '\ndefaults:\n  run:\n    shell: "true {0}"\n'
        yield "top-level defaults before jobs", text.replace(
            "permissions:\n", 'defaults:\n  run:\n    shell: "true {0}"\npermissions:\n', 1
        )
        yield "top-level env", text.replace("permissions:\n", "env:\n  X: y\npermissions:\n", 1)
        yield "permissions widened", text.replace("  contents: read\n", "  contents: write\n", 1)
        yield "workflow renamed", text.replace("name: ci\n", "name: other\n", 1)
        yield "checkout ref", text.replace(
            "          fetch-depth: 0\n", "          fetch-depth: 0\n          ref: 0123456789abcdef0123456789abcdef01234567\n"
        )
        yield "checkout path", text.replace("          fetch-depth: 0\n", "          fetch-depth: 0\n          path: sub\n")
        yield "checkout depth", text.replace("          fetch-depth: 0\n", "          fetch-depth: 1\n")
        yield "python version", text.replace(
            '          python-version: "3.12"\n\n      - name: Kapının', '          python-version: "3.9"\n\n      - name: Kapının'
        )

    def test_every_mutant_is_red(self):
        real = self._real()
        for label, mutant in self._mutants():
            with self.subTest(mutant=label):
                self.assertNotEqual(mutant, real, "the mutation did not apply")
                self.assertTrue(gate.check_ci_workflow(mutant), label)

    # Orchestration condition (core#42, before merge): the expected text is FIXED in the gate file and
    # is never derived from ci.yml; a check that equals itself checks nothing.
    def test_the_expected_text_is_literal_in_the_gate_file_not_read_from_ci_yml(self):
        source = (REPO / "tools" / "consumer_contract" / "contract_check.py").read_text(encoding="utf-8")
        for line in list(gate.CI_JOB) + list(gate.CI_PREAMBLE):
            with self.subTest(line=line):
                self.assertIn(repr(line)[1:-1].replace('\\"', '"'), source)
        body = source.split("def check_ci_workflow", 1)[1].split("\ndef ", 1)[0]
        self.assertNotIn("open(", body)
        self.assertNotIn("read_text", body)
        self.assertNotIn(".github", body)

    def test_changing_ci_yml_and_not_the_expected_text_is_red(self):
        real = self._real()
        before = (list(gate.CI_JOB), list(gate.CI_PREAMBLE))
        for old, new in (
            ("fetch-depth: 0", "fetch-depth: 2"),
            ('python-version: "3.12"\n\n      - name: Kapının', 'python-version: "3.13"\n\n      - name: Kapının'),
            ("-p test_consumer_contract.py -v", "-p test_consumer_contract.py"),
            ("persist-credentials: false\n          # Pin atası", "persist-credentials: true\n          # Pin atası"),
        ):
            with self.subTest(change=old[:40]):
                mutant = real.replace(old, new, 1)
                self.assertNotEqual(mutant, real)
                self.assertTrue(gate.check_ci_workflow(mutant))
        self.assertEqual(before, (list(gate.CI_JOB), list(gate.CI_PREAMBLE)))

    def test_comments_and_blank_lines_do_not_matter(self):
        text = self._real().replace("      - uses: actions/setup-python", "\n      # a comment\n      - uses: actions/setup-python", 1)
        self.assertEqual(gate.check_ci_workflow(text), [])

    def test_the_cli_runs_the_workflow_check(self):
        source = (REPO / "tools" / "consumer_contract" / "contract_check.py").read_text(encoding="utf-8")
        self.assertIn("check_ci_workflow(", source.split("def main", 1)[1])

    def test_the_docs_say_package_metadata_is_not_checked(self):
        text = (REPO / "docs" / "85-GERIYE-UYUM-KAPISI.md").read_text(encoding="utf-8")
        self.assertIn("paket meta verisi", text)
        self.assertIn("denetlenmez", text)


if __name__ == "__main__":
    unittest.main()
