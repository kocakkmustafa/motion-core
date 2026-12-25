"""Offline tests of the update tool: made-up refs, a made-up provider."""
from __future__ import annotations

import contextlib
import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import live_update as tool  # noqa: E402  (puts the kit's folder on the path)
import source  # noqa: E402
import target  # noqa: E402
from fake_provider import DatabaseError, FakeProvider  # noqa: E402

LIVE, OTHER = "b" * 20, "a" * 20
ALL = source.migrations()


class LiveUpdateTest(unittest.TestCase):
    def setUp(self) -> None:
        self.history = [{"version": m.version, "name": m.name} for m in ALL[:11]]
        self.executed: list[str] = []
        self.fail_on = ""
        self.server = "170006"
        self.keyboard = True
        self.provider = FakeProvider(LIVE, self.database)
        self.provider.__enter__()
        self.addCleanup(self.provider.__exit__)
        self.env = {tool.REF_ENV: LIVE, tool.OTHER_ENV: OTHER, tool.API_ENV: self.provider.base}

    def database(self, sql: str) -> list[dict]:
        if "server_version_num" in sql:
            return [{"v": self.server}]
        if not sql.startswith("begin;"):
            return self.history if "schema_migrations" in sql else [{"a": 1, "b": "ok"}]
        if self.fail_on and self.fail_on in sql:
            raise DatabaseError("canceling statement due to lock timeout")
        self.executed.append(sql)
        self.history += [{"version": m.version, "name": m.name} for m in ALL
                         if f"{tool.quoted(m.version)}, {tool.quoted(m.name)}, array[" in sql]
        return []

    def run_tool(self, *args: str, typed: str = "", **changes: str | None) -> tuple[int, str]:
        env = {k: v for k, v in {**self.env, **changes}.items() if v is not None}
        out, keyboard = io.StringIO(), io.StringIO(typed)
        keyboard.isatty = lambda: self.keyboard
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch("sys.stdin", keyboard), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = tool.main(list(args))
        return code, out.getvalue()

    def assert_untouched(self) -> None:
        self.assertEqual(self.executed, [])
        self.assertEqual(self.provider.functions, {})

    def test_without_go_or_without_the_word_nothing_changes(self) -> None:
        for args in (["migrations"], ["functions", "motion-observe"]):
            if args[0] == "functions":
                self.history = [{"version": m.version, "name": m.name} for m in ALL]
            code, out = self.run_tool(*args, typed="UPDATE\n")
            self.assertEqual(code, 0, out)
            self.assertIn("dry run", out)
            for typed in ("", "yes\n", "update\n"):
                code, out = self.run_tool(*args, "--go", typed=typed)
                self.assertEqual(code, 2, out)
                self.assertIn("nothing was changed", out)
        self.assert_untouched()

    def test_migrations_go_in_order_each_in_one_transaction_with_a_lock_limit(self) -> None:
        code, out = self.run_tool("migrations", "--go", typed="UPDATE\n")
        self.assertEqual(code, 0, out)
        self.assertEqual([h["version"] for h in self.history], [m.version for m in ALL])
        self.assertEqual(len(self.executed), len(ALL) - 11)
        for sql in self.executed:
            self.assertTrue(sql.startswith("begin;\nset local lock_timeout"))
            # 0 first, or a limit the role already has would stay in force.
            self.assertLess(sql.index("transaction_timeout = 0;"),
                            sql.index("transaction_timeout = '150s';"))
            self.assertTrue(sql.endswith(";commit;"))
        self.assertIn("nothing to apply", self.run_tool("migrations", "--go")[1])

    def test_a_failure_stops_and_the_next_run_goes_on_from_there(self) -> None:
        self.fail_on = ALL[13].name
        code, out = self.run_tool("migrations", "--go", typed="UPDATE\n")
        self.assertEqual(code, 1, out)
        self.assertIn(f"2 of {len(ALL) - 11} are in", out)
        self.assertEqual(len(self.history), 13)
        self.fail_on = ""
        self.assertEqual(self.run_tool("migrations", "--go", typed="UPDATE\n")[0], 0)
        self.assertEqual(len(self.history), len(ALL))

    def test_a_foreign_or_empty_history_is_refused(self) -> None:
        for history in ([], [{"version": "1", "name": "x"}], self.history[1:],
                        [{**self.history[0], "name": "other"}]):
            self.history = history
            self.assertEqual(self.run_tool("migrations", "--go", typed="UPDATE\n")[0], 2)
        self.assert_untouched()

    def test_functions_wait_for_the_migrations(self) -> None:
        code, out = self.run_tool("functions", "motion-observe", "--go", typed="UPDATE\n")
        self.assertEqual(code, 2, out)
        self.assertIn("they come first", out)
        self.assert_untouched()

    def test_functions_go_in_the_named_order(self) -> None:
        self.run_tool("migrations", "--go", typed="UPDATE\n")
        names = ["motion-verify-purchase", "motion-check-membership"]
        code, out = self.run_tool("functions", *names, "--go", typed="UPDATE\n")
        self.assertEqual(code, 0, out)
        self.assertEqual(list(self.provider.functions), names)

    def test_the_parent_function_goes_alone_and_names_are_checked(self) -> None:
        for names in ([tool.ALONE, "motion-observe"], ["motion-nothing"],
                      ["motion-observe", "motion-observe"]):
            self.assertEqual(self.run_tool("functions", *names, "--go", typed="UPDATE\n")[0], 2)
        self.assert_untouched()

    def test_a_wrong_target_is_refused_before_any_request(self) -> None:
        for changes in ({tool.REF_ENV: None}, {tool.OTHER_ENV: None}, {tool.OTHER_ENV: LIVE},
                        {tool.REF_ENV: "x"}, {tool.API_ENV: "https://example.com"}):
            self.assertEqual(self.run_tool("check", **changes)[0], 2)
        self.assertEqual(self.provider.log, [])

    def test_a_token_that_reaches_more_is_refused(self) -> None:
        self.provider.projects.append({"id": OTHER, "ref": OTHER, "status": "ACTIVE_HEALTHY"})
        self.assertEqual(self.run_tool("migrations", "--go", typed="UPDATE\n")[0], 2)
        self.assert_untouched()

    def test_the_entry_of_the_trial_project_is_never_read(self) -> None:
        self.assertNotEqual(tool.KEYCHAIN_SERVICE, target.KEYCHAIN_SERVICE)
        with mock.patch.object(target, "keychain_token", side_effect=target.Refusal("no")) as read:
            self.assertEqual(self.run_tool("check", **{tool.API_ENV: None})[0], 2)
        read.assert_called_once_with(service=tool.KEYCHAIN_SERVICE, account=tool.KEYCHAIN_ACCOUNT)

    def test_a_page_is_one_select(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "p.sql"
            for text, code in (("-- a; b\nselect ';' as a;\n", 0), ("select 1; delete from x;", 2),
                               ("delete from x", 2),
                               ("with d as (delete from x returning 1) select * from d", 2),
                               ("select * into y from x", 2), ("select nextval('s')", 2),
                               ("select public.motion_purge_old_request_counters()", 2),
                               ("select class from public.motion_unconsented_count()", 0),
                               ("select 'delete' as word", 0), ("select updated_at from x", 0)):
                file.write_text(text, encoding="utf-8")
                self.assertEqual(self.run_tool("page", str(file))[0], code, text)
        self.assert_untouched()

    def test_a_quoted_name_cannot_hide_a_function(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "p.sql"
            for text in ("""select 1 as "x'y", public.motion_purge_old_request_counters() as "z'w" """,
                         'select public."motion_purge_old_request_counters"()',
                         "select 1 as x$$ ; commit; update t set a=1; select 1 as y$$",
                         "select 1 /* /* */ ' */ ; commit; select 2 /* ' */",
                         r"select e'\'' ; commit; select '",
                         "select 'open"):
                file.write_text(text, encoding="utf-8")
                self.assertEqual(self.run_tool("page", str(file))[0], 2, text)
        self.assertNotIn("/database/query", str(self.provider.log))
        self.assertTrue(source.OWN_TRANSACTION.search(
            source.QUOTED.sub(" ", """select 1 as "a'b"; commit; select 2 as "c'd";""")))

    def test_a_text_cannot_carry_a_function_that_acts_outside_the_tables(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "p.sql"
            for text in ("select query_to_xml('select pg_terminate_backend(1)', true, true, '')",
                         "select pg_reload_conf()", "select pg_try_advisory_lock(1)"):
                file.write_text(text, encoding="utf-8")
                self.assertEqual(self.run_tool("page", str(file))[0], 2, text)
            file.write_bytes(b"select '\xff' as a")
            code, out = self.run_tool("page", str(file))
            self.assertEqual((code, "could not be read" in out), (2, True), out)
        self.assertNotIn("/database/query", str(self.provider.log))

    def test_a_page_names_its_columns(self) -> None:
        self.provider.database = lambda sql: [{"nr": 1, "what": "a"}, {"nr": 2, "what": "b"}]
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "p.sql"
            file.write_text("select nr, what from x", encoding="utf-8")
            code, out = self.run_tool("page", str(file))
        self.assertEqual(code, 0, out)
        self.assertIn("nr  what\n1  a\n2  b", out)

    def test_a_page_runs_read_only_and_must_give_rows(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "p.sql"
            file.write_text("select 1 as a;", encoding="utf-8")
            sent: list[str] = []

            def database(sql: str) -> list[dict]:
                sent.append(sql)
                return []
            self.provider.database = database
            code, out = self.run_tool("page", str(file))
        self.assertEqual(code, 1, out)
        self.assertEqual(sent, ["start transaction read only;\nselect 1 as a\n;rollback;"])

    def test_all_sent_but_the_last_reading_fails(self) -> None:
        asked = []

        def database(sql: str) -> list[dict]:
            asked.append(sql)
            if len(asked) == len(ALL) - 11 + 3:  # history, version, the files, history
                raise DatabaseError("no answer")
            return self.database(sql)
        self.provider.database = database
        code, out = self.run_tool("migrations", "--go", typed="UPDATE\n")
        self.assertEqual(code, 1, out)
        self.assertIn(f"all {len(ALL) - 11} were sent", out)

    def test_an_older_database_is_refused_before_the_first_file(self) -> None:
        self.server = "150008"
        code, out = self.run_tool("migrations", "--go", typed="UPDATE\n")
        self.assertEqual(code, 2, out)
        self.assert_untouched()

    def test_the_word_cannot_be_handed_in_by_a_pipe(self) -> None:
        self.keyboard = False
        self.assertEqual(self.run_tool("migrations", "--go", typed="UPDATE\n")[0], 2)
        self.assert_untouched()

    def _projects_fail_after(self, path: str, times: int) -> None:
        seen = []

        def after(method: str, asked: str) -> None:
            if path in asked and method == "POST":
                seen.append(asked)
                if len(seen) == times:
                    self.provider.projects_status = 503
        self.provider.after_request = after

    def test_a_refusal_in_the_middle_is_a_failure_with_the_number(self) -> None:
        # The first three database requests are the history, the version and file 1.
        self._projects_fail_after("/database/query", 3)
        code, out = self.run_tool("migrations", "--go", typed="UPDATE\n")
        self.assertEqual(code, 1, out)
        self.assertIn(f"1 of {len(ALL) - 11} are in", out)

    def test_a_stop_between_functions_names_the_number(self) -> None:
        self.history = [{"version": m.version, "name": m.name} for m in ALL]
        self._projects_fail_after("/functions/deploy", 1)
        code, out = self.run_tool("functions", "motion-observe", "motion-health-alarm", "--go",
                                  typed="UPDATE\n")
        self.assertEqual(code, 1, out)
        self.assertIn("1 of 2 are deployed", out)

    def test_the_way_back_sends_the_older_files(self) -> None:
        self.history = [{"version": m.version, "name": m.name} for m in ALL]
        name = "motion-check-membership"
        with tempfile.TemporaryDirectory() as folder:
            old = Path(folder)
            (old / "supabase/migrations").mkdir(parents=True)
            (old / f"supabase/migrations/{ALL[0].version}_{ALL[0].name}.sql").write_text("select 1;")
            (old / "supabase/config.toml").write_text("")
            (old / f"supabase/functions/{name}").mkdir(parents=True)
            (old / f"supabase/functions/{name}/index.ts").write_text("// older")
            code, out = self.run_tool("functions", name, "--root", folder, "--go", typed="UPDATE\n")
            self.assertEqual(code, 0, out)
        self.assertEqual(self.provider.uploads[name],
                         {f"supabase/functions/{name}/index.ts": b"// older"})
        self.assertEqual(self.run_tool("functions", name, "--root", "/nowhere", "--go")[0], 2)


if __name__ == "__main__":
    unittest.main()
