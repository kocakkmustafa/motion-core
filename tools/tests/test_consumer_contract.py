"""OST-CORE-004: the backward-compatibility gate has teeth.

The gate (tools/consumer_contract/contract_check.py) must stay green on the
real tree and must turn red on a deliberately breaking change: a public type
a frozen app uses disappears, a table / RPC / edge function of the server
contract disappears, or a new migration drops or renames something without an
in-file escape (there is none, H-27).

Run: python3 -m unittest tools/tests/test_consumer_contract.py -v
(stdlib-only, offline; no Flutter, Docker or Supabase stack needed.)
"""
import hashlib
import json
import os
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
                "alter table public.motion_profiles add column nickname text;\n"
                "create table public.motion_extra (id uuid);\n",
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
                "create table public.motion_extra (id uuid);\n",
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
                    self.assertEqual(self._run(marker + "\n" + breaker), plain)

    def test_the_marker_word_alone_is_just_a_comment(self):
        self.assertEqual(self._run("-- compat-break-ok: OST-1\ncreate table public.motion_extra (id uuid);\n"), [])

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
        harmless = "create table public.motion_extra (id uuid);\n"
        for name in ("20200101000000_x.sql", "20260101000000_x.sql"):
            with self.subTest(name=name):
                found = self._problems(lambda root: _write(root, f"supabase/migrations/{name}", harmless))
                self.assertTrue(any("not in the baseline" in p for p in found), found)

    def test_harmless_later_migration_is_green(self):
        harmless = "create table public.motion_extra (id uuid);\n"
        found = self._problems(lambda root: _write(root, "supabase/migrations/20260101000001_ok.sql", harmless))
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
    "alter table public.motion_profiles add column nickname text;",
    "create index i on public.motion_profiles (id);",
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
    "alter table public.motion_profiles add column nickname text;",
    "alter table public.motion_profiles add column z int not null default 0;",
    "create index i on public.motion_profiles (id);",
    # masking: a name with `$` and a dollar-quoted string hide nothing and show nothing
    "create table public.motion_t (foo$bar$ int);",
    "comment on table public.motion_profiles is $bar$ drop table public.motion_profiles; $bar$;",
    # MAJOR 5: a migration may lock down what it creates itself (H-22 pattern).
    "create table public.motion_extra (id uuid);\nrevoke all on public.motion_extra from public, anon;",
    "create function public.motion_pure(int) returns int language sql as $$ select 1 $$;\n"
    "revoke all on function public.motion_pure(int) from public, anon;",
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
    # m5: an identity / serial column brings its own sequence, created by this migration
    "create table public.n1 (id int generated always as identity);\nrevoke all on sequence public.n1_id_seq from anon;",
    "create table public.n2 (id serial, name text);\nrevoke all on sequence public.n2_id_seq from anon;",
    # a function and a trigger on a new table, no insert: nothing runs now
    "create function public.motion_fresh() returns trigger language plpgsql as $$ begin return new; end $$;\n"
    "create table public.motion_new (id int);\n"
    "create trigger tg before insert on public.motion_new for each row execute function public.motion_fresh();",
    # quoted names that are plain lower-case are the same object as unquoted ones (PostgreSQL rule)
    'create table "motion_new" (id int);\nrevoke all on public.motion_new from anon;',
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
            _write(tmp, "supabase/migrations/20260201000000_a.sql", "create table public.motion_a (id int);\n")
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
            _write(tmp, "supabase/migrations/20260201000000_a.sql", "create table public.motion_a (id int);\n")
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
        for sql in (
            "create table public.motion_x (id int);\nrevoke all on public.motion_x from anon;",
            "create table public.motion_x (id int);\nrevoke all on table motion_x from anon;",
            'create table "public"."motion_x" (id int);\nrevoke all on public.motion_x from anon;',
            "create table motion_x (id int);\nrevoke all on public.motion_x from anon;",
            "create table public.a (id int);\ncreate table public.b (id int);\nrevoke all on public.a, public.b from anon;",
            "create function public.f(int) returns int language sql as $$ select 1 $$;\n"
            "revoke all on function public.f(int) from anon;",
            "create sequence public.s;\nrevoke all on sequence public.s from anon;",
        ):
            with self.subTest(sql=sql):
                self.assertEqual(self._new(sql), [])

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
        self.assertEqual(self._new("create table other.motion_x (id int);\nrevoke all on other.motion_x from anon;"), [])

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
        self.assertEqual(len(self._new(sql, earlier="create table public.motion_early (id int);")), 1)

    def test_revoke_before_the_create_is_red(self):
        self.assertEqual(
            len(self._new("revoke all on public.motion_x from anon;\ncreate table public.motion_x (id int);")), 1
        )

    def test_tightening_a_table_created_in_the_same_migration_is_green(self):
        sql = (
            "create table public.motion_x (id uuid, n int);\n"
            "alter table public.motion_x add constraint u unique (id);\n"
            "alter table public.motion_x add column z int not null;\n"
            "alter table public.motion_x enable row level security;\n"
            "create unique index i on public.motion_x (n);\n"
            "create policy p on public.motion_x for all using (false);"
        )
        self.assertEqual(self._new(sql), [])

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


if __name__ == "__main__":
    unittest.main()
