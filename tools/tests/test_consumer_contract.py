"""OST-CORE-004: the backward-compatibility gate has teeth.

The gate (tools/consumer_contract/contract_check.py) must stay green on the
real tree and must turn red on a deliberately breaking change: a public type
a frozen app uses disappears, a table / RPC / edge function of the server
contract disappears, or a new migration drops or renames something without an
explicit acknowledgement marker.

Run: python3 -m unittest tools/tests/test_consumer_contract.py -v
(stdlib-only, offline; no Flutter, Docker or Supabase stack needed.)
"""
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


def _core_tree(root):
    _write(root, "packages/motion_core/lib/motion_core.dart", BARREL)
    _write(root, "packages/motion_core/lib/src/pose.dart", POSE)
    _write(root, "packages/motion_core/lib/src/phase.dart", PHASE)
    _write(root, "packages/motion_core/lib/src/unexported.dart", "class Orphan {}\n")
    for name in ("motion-check-membership", "motion-delete-account"):
        _write(root, f"supabase/functions/{name}/index.ts", "// handler\n")
    _write(
        root,
        "supabase/migrations/20260101000000_base.sql",
        "create table public.motion_profiles (id uuid, birth_year int);\n"
        "create or replace function public.motion_was_account_deleted(uuid)\n"
        "returns boolean language sql as $$ select false $$;\n",
    )


def _manifest(**over):
    manifest = {
        "schema": 1,
        "migration_baseline": "20260101000000",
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

    def test_acknowledged_break_is_green_only_with_ticket_marker(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "supabase/migrations/20260301000000_ok.sql",
                "-- compat-break-ok: OST-999 reviewed with the frozen-app owners\n"
                "alter table public.motion_profiles drop column birth_year;\n",
            )
            self.assertEqual(gate.check_new_migrations(Path(tmp), _manifest()), [])
            _write(
                tmp,
                "supabase/migrations/20260301000000_ok.sql",
                "-- compat-break-ok:\n"
                "alter table public.motion_profiles drop column birth_year;\n",
            )
            self.assertEqual(len(gate.check_new_migrations(Path(tmp), _manifest())), 1)


BREAKER = "alter table public.motion_profiles drop column birth_year;\n"


class EscapeMarkerTest(unittest.TestCase):
    """The marker is an explicit, visible, ticketed decision, never a loophole."""

    def _run(self, migration_text):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "supabase/migrations/20260301000000_m.sql", migration_text)
            return gate.check_new_migrations(Path(tmp), _manifest())

    def test_unmarked_breaker_is_red(self):
        self.assertEqual(len(self._run(BREAKER)), 1)

    def test_valid_ticket_forms_pass(self):
        for ticket in ("OST-1", "OST-999", "OST-CORE-004", "OST-215 reason text after the ticket"):
            with self.subTest(ticket=ticket):
                self.assertEqual(self._run(f"-- compat-break-ok: {ticket}\n" + BREAKER), [])

    def test_marker_never_excuses_shrinking_the_server_contract(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "supabase/migrations/20260301000000_m.sql", "-- compat-break-ok: OST-1\n" + BREAKER)
            self.assertEqual(gate.check_new_migrations(Path(tmp), _manifest()), [])
            found = gate.run_all(Path(tmp), _manifest())
            self.assertEqual(len(found), 1)
            self.assertIn("motion_profiles", found[0])

    def test_malformed_markers_are_red_even_next_to_a_breaker(self):
        bad = [
            "-- compat-break-ok:",
            "-- compat-break-ok: reviewed",
            "-- compat-break-ok: OST-0",
            "-- compat-break-ok: OST-CORE-000",
            "-- compat-break-ok: OST-CORE-",
            "-- compat-break-ok: OST-12345",
            "-- compat-break-ok: GENERIC-1",
            "-- compat-break-ok: ost-12",
            "-- compat-break-ok OST-12",
            "/* compat-break-ok: OST-12 */",
            "select 1; -- compat-break-ok: OST-12",
        ]
        for marker in bad:
            with self.subTest(marker=marker):
                found = self._run(marker + "\n" + BREAKER)
                self.assertEqual(len(found), 1)
                self.assertIn("malformed", found[0])

    def test_malformed_marker_is_red_even_on_an_additive_migration(self):
        found = self._run("-- compat-break-ok: whatever\ncreate table public.motion_extra (id uuid);\n")
        self.assertEqual(len(found), 1)

    def test_marker_in_an_old_migration_changes_nothing_and_is_not_listed(self):
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(tmp, "supabase/migrations/20250101000000_old.sql", "-- compat-break-ok: OST-1\n")
            self.assertEqual(gate.acknowledged_breaks(Path(tmp), _manifest()), [])

    def test_every_used_marker_is_listed_and_printed_by_the_cli(self):
        script = REPO / "tools" / "consumer_contract" / "contract_check.py"
        with tempfile.TemporaryDirectory() as tmp:
            _core_tree(tmp)
            _write(
                tmp,
                "supabase/migrations/20260301000000_m.sql",
                "-- compat-break-ok: OST-CORE-004 reviewed\ndrop function public.internal_helper(uuid);\n",
            )
            manifest_path = Path(tmp) / "manifest.json"
            manifest_path.write_text(json.dumps(_manifest()), encoding="utf-8")
            self.assertEqual(
                gate.acknowledged_breaks(Path(tmp), _manifest()),
                [("20260301000000_m.sql", "OST-CORE-004")],
            )
            run = subprocess.run(
                [sys.executable, "-I", str(script), "--root", tmp, "--manifest", str(manifest_path)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
            self.assertIn("ACK: 20260301000000_m.sql carries compat-break-ok: OST-CORE-004", run.stdout)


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
