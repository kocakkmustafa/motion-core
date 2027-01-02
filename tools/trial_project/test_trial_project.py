"""Offline tests of the trial-project kit: made-up refs, a made-up provider."""
from __future__ import annotations

import contextlib
import http.client
import io
import os
import re
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import cases  # noqa: E402
import people  # noqa: E402
import source  # noqa: E402
import target  # noqa: E402
import trial_project as kit  # noqa: E402
from fake_provider import DatabaseError, FakeProvider  # noqa: E402

TRIAL, LIVE, OTHER = "a" * 20, "b" * 20, "c" * 20
PASSWORD = "x" * 16


class Database:
    """Knows just enough of the kit's questions to follow an installation."""

    def __init__(self) -> None:
        self.state = {"has_history": False, "relations": 0, "functions": 0, "foreign_objects": 0,
                      "made_up_accounts": 0, "other_accounts": 0, "has_cron": 0, "is_ours": False}
        self.applied: list[dict] = []
        self.lines = ["relation|public.motion_x|kind=r", "schema|public|owner=someone",
                      "acl|function public.motion_x()|postgres=X/postgres",
                      # As the database writes it: without the schema of the function.
                      "trigger|auth.users.motion_t|EXECUTE FUNCTION motion_x()",
                      "trigger|auth.users.of_the_provider|EXECUTE FUNCTION auth.x()"]
        self.jobs: list[dict] = []
        self.held: list[dict] = []
        self.executed: list[str] = []
        self.fail_on = ""
        self.error = ""

    def __call__(self, sql: str) -> list[dict]:
        if sql.startswith("begin;"):
            if self.fail_on and self.fail_on in sql:
                raise DatabaseError(self.error or f"syntax error near {sql[-300:]}")
            if not sql.endswith(";commit;"):
                raise DatabaseError("not one transaction")
            self.executed.append(sql)
            if f"create schema if not exists {kit.MARK}" in sql:
                self.state["is_ours"] = True
            if f"drop schema if exists {kit.MARK}" in sql:
                self.state["is_ours"] = False
            for m in source.migrations():
                if f"{kit.quoted(m.version)}, {kit.quoted(m.name)}, array[" in sql:
                    self.applied.append({"version": m.version, "name": m.name, "md5": m.md5})
            if kit.DROP_OBJECTS in sql:
                self.applied = []
            self.state["has_history"] = True
            return []
        if sql.startswith("with made_up("):
            return self.held
        if "from cron.job" in sql:
            return self.jobs
        if "as foreign_objects" in sql:
            return [self.state]
        if "schema_migrations order by" in sql:
            return self.applied
        return [{"l": line} for line in self.lines]


class KitTest(unittest.TestCase):
    def setUp(self) -> None:
        self.db = Database()
        self.provider = FakeProvider(TRIAL, self.db)
        # A person enters the sign-in settings in the panel before the installation.
        self.provider.auth.update(source.sign_in_settings())
        self.provider.__enter__()
        self.addCleanup(self.provider.__exit__)
        self.env = {target.TARGET_ENV: TRIAL, target.EXPECTED_ENV: TRIAL,
                    target.FORBIDDEN_ENV: LIVE, target.API_ENV: self.provider.base,
                    people.PASSWORD_ENV: PASSWORD}
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.list = str(Path(folder.name) / "list.txt")
        self.run_kit("list", "--out", self.list)
        self.provider.log.clear()

    def run_kit(self, *args: str, **changes: str | None) -> tuple[int, str]:
        env = {k: v for k, v in {**self.env, **changes}.items() if v is not None}
        out = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = kit.main(list(args))
        return code, out.getvalue()

    WRITING = [("install", "--list", "LIST"), ("seed", "O2-090"), ("unseed",),
               ("setting", "MOTION_OBSERVE_MODE", "all"), ("empty", "--yes")]

    def each_write(self):
        for args in self.WRITING:
            yield [self.list if a == "LIST" else a for a in args]

    # ---------------------------------------------------------- the target
    def test_a_wrong_or_missing_ref_is_refused_before_any_request(self) -> None:
        cases = [
            ("REF is the forbidden", {target.TARGET_ENV: LIVE}),
            ("REF is the forbidden", {target.TARGET_ENV: LIVE, target.EXPECTED_ENV: LIVE}),
            ("EXPECTED_REF is the forbidden", {target.EXPECTED_ENV: LIVE}),
            ("not the expected project", {target.TARGET_ENV: OTHER}),
            ("TRIAL_REF is missing", {target.TARGET_ENV: None}),
            ("EXPECTED_REF is missing", {target.EXPECTED_ENV: None}),
            ("FORBIDDEN_REF is missing", {target.FORBIDDEN_ENV: None}),
            ("TRIAL_REF is missing", {target.TARGET_ENV: ""}),
            ("not a project ref", {target.TARGET_ENV: TRIAL + "/../" + LIVE}),
            ("not a project ref", {target.TARGET_ENV: TRIAL + "\n"}),
        ]
        for reason, changes in cases:
            for args in self.each_write():
                with self.subTest(reason, changes=changes, command=args[0]):
                    code, out = self.run_kit(*args, **changes)
                    self.assertEqual(code, 2, out)
                    self.assertIn(reason, out)
                    self.assertEqual(self.provider.log, [])
                    self.assertNotIn(LIVE, out)

    def test_a_token_that_reaches_another_project_is_refused(self) -> None:
        mine = {"id": TRIAL, "ref": TRIAL, "status": "ACTIVE_HEALTHY"}
        cases = {
            "the live one too": [mine, {"id": LIVE, "ref": LIVE}],
            "only another": [{"id": OTHER, "ref": OTHER}],
            "only the older name differs": [{**mine, "id": LIVE}],
            "none": [], "no list": {"projects": [mine]}, "no name": [mine, {}],
            "twice": [mine, mine], "asleep": [{**mine, "status": "INACTIVE"}],
        }
        for title, projects in cases.items():
            self.provider.projects = projects
            for args in self.each_write():
                with self.subTest(title, command=args[0]):
                    self.provider.log.clear()
                    code, out = self.run_kit(*args)
                    self.assertEqual(code, 2, out)
                    self.assertEqual(self.provider.writes(), [])
                    self.assertNotIn(LIVE, out)

    def test_a_missing_permission_is_named(self) -> None:
        api = target.Api.from_environment(self.env)
        with self.assertRaisesRegex(target.Failure, "missing.*project_admin_write"):
            api.write("PATCH", "/config/auth", {})

    def test_a_list_that_cannot_be_read_is_refused(self) -> None:
        for status in (302, 401, 403, 500):
            with self.subTest(status):
                self.provider.projects_status = status
                self.provider.log.clear()
                code, _ = self.run_kit("install", "--list", self.list)
                self.assertEqual(code, 2)
                self.assertEqual(self.provider.log, [("GET", "/v1/projects")])

    def test_the_target_is_proven_again_before_every_write(self) -> None:
        self.assertEqual(self.run_kit("install", "--list", self.list)[0], 0)
        log = self.provider.log
        writes = [n for n, (method, path) in enumerate(log) if method != "GET"]
        proven = [n for n in writes if log[n - 1] == ("GET", "/v1/projects")]
        questions = [n for n in writes if n not in proven]
        # What is not proven directly before is a question of the kit (SELECT).
        self.assertTrue(all(log[n][1].endswith("/database/query") for n in questions))
        # Default rights, migrations, functions; and the first question of the
        # installation and of the read-back.
        self.assertEqual(len(proven), 1 + len(source.migrations()) + len(source.functions()) + 2)

    def test_the_sign_in_settings_are_only_read(self) -> None:
        # Writing them needs a permission that can also delete the project.
        self.provider.auth["uri_allow_list"] = ""
        code, out = self.run_kit("check")
        self.assertEqual(code, 0, out)
        self.assertIn("open, a person enters it in the panel: uri_allow_list", out)
        code, out = self.run_kit("install", "--list", self.list)
        self.assertEqual(code, 1, out)
        self.assertIn("sign-in setting differs: uri_allow_list", out)
        self.provider.auth.update(source.sign_in_settings())
        typed = ", ".join(reversed(source.sign_in_settings()["uri_allow_list"].split(",")))
        self.provider.auth["uri_allow_list"] = typed  # another order is the same list
        self.assertEqual(self.run_kit("readback", "--list", self.list)[0], 0)
        self.provider.auth["uri_allow_list"] = typed + ",https://example.com"
        self.assertEqual(self.run_kit("readback", "--list", self.list)[0], 1)
        self.provider.auth["uri_allow_list"] = typed
        code, out = self.run_kit("empty", "--yes")
        self.assertEqual(code, 0, out)
        self.assertEqual({m for m, path in self.provider.log if path.endswith("/config/auth")}, {"GET"})
        self.assertEqual(self.provider.auth["uri_allow_list"], typed)

    def test_a_token_that_grows_during_the_run_stops_it(self) -> None:
        def grow(method: str, path: str) -> None:
            if len(self.db.executed) == 3:
                self.provider.projects = [{"ref": TRIAL, "status": "ACTIVE_HEALTHY"}, {"ref": LIVE}]
        self.provider.after_request = grow
        code, out = self.run_kit("install", "--list", self.list)
        self.assertEqual(code, 2, out)
        self.assertEqual(len(self.db.executed), 3)

    def test_only_a_project_that_the_kit_filled_is_touched(self) -> None:
        # The case behind it: all refs and the token name the live project by
        # mistake. Its tables have the same names; only the mark is missing.
        self.db.state.update(relations=9, functions=9, has_history=True, other_accounts=7)
        self.db.applied = [{"version": m.version, "name": m.name, "md5": m.md5} for m in source.migrations()]
        for args in [*self.each_write(), ["empty", "--yes", "--other-accounts", "7"]]:
            with self.subTest(args):
                self.provider.log.clear()
                code, out = self.run_kit(*args)
                self.assertEqual(code, 2, out)
                self.assertIn("was not filled by this kit", out)
                self.assertEqual(self.db.executed, [])
                self.assertTrue(all(path.endswith("/database/query") for _, path in self.provider.writes()))

    def test_no_proxy_of_the_environment_is_used(self) -> None:
        proxy = {name: "http://127.0.0.1:9" for name in ("http_proxy", "https_proxy", "all_proxy", "HTTPS_PROXY")}
        self.assertEqual(self.run_kit("check", **proxy)[0], 0)

    def test_messages_hide_token_and_ref(self) -> None:
        with mock.patch.object(self.provider, "database",
                               mock.Mock(side_effect=DatabaseError(f"{target.LOOPBACK_TOKEN} at {TRIAL}"))):
            code, out = self.run_kit("check")
        self.assertEqual(code, 1)
        self.assertIn("<token> at <ref>", out)
        self.assertNotIn(target.LOOPBACK_TOKEN, out)
        self.assertNotIn(TRIAL, out)

    def test_questions_are_selects_and_lists_are_local(self) -> None:
        api = target.Api.from_environment(self.env)
        for sql in ("delete from auth.users", "-- select\ndrop table x", ""):
            with self.assertRaises(target.Failure):
                api.rows(sql)
        self.assertEqual(self.provider.log, [])
        with self.assertRaises(target.Refusal):
            kit.make_list(target.Api(TRIAL, target.PROVIDER, "t"), self.list)

    def test_an_answer_of_another_shape_is_a_short_failure(self) -> None:
        with mock.patch.object(self.provider, "database", lambda sql: []):
            code, out = self.run_kit("check")
        self.assertEqual((code, len(out.splitlines())), (1, 1), out)

    def test_an_answer_that_breaks_off_is_a_short_failure(self) -> None:
        api = target.Api.from_environment(self.env)
        with mock.patch.object(api._opener, "open", side_effect=http.client.IncompleteRead(b"x")), \
                self.assertRaisesRegex(target.Failure, "no answer"):
            api.read("/functions")

    def test_wrong_arguments_are_not_repeated(self) -> None:
        out = io.StringIO()
        with contextlib.redirect_stderr(out), self.assertRaises(SystemExit) as caught:
            kit.main(["setting", "MOTION_SMTP_PASSWORD", "aaaa", "bbbb"])
        self.assertEqual(caught.exception.code, 2)
        self.assertNotIn("bbbb", out.getvalue())

    # ----------------------------------------------------------- the token
    def test_the_token_is_read_only_for_the_right_target(self) -> None:
        ask = mock.Mock(return_value="t" * 30)
        env = {k: v for k, v in self.env.items() if k != target.API_ENV}
        for changes in ({target.TARGET_ENV: LIVE}, {target.EXPECTED_ENV: ""}):
            with self.assertRaises(target.Refusal):
                target.Api.from_environment({**env, **changes}, ask)
        ask.assert_not_called()
        target.Api.from_environment(self.env, ask)  # this machine: no keychain
        ask.assert_not_called()
        self.assertEqual(target.Api.from_environment(env, ask)._base, target.PROVIDER)
        ask.assert_called_once()

    def test_only_this_machine_can_stand_in_for_the_provider(self) -> None:
        for base in ("https://example.com", "http://127.0.0.1:80@example.com", "http://localhost:80",
                     "http://127.0.0.1:80/x", "http://127.0.0.1.example.com:80"):
            with self.subTest(base), self.assertRaises(target.Refusal):
                target.read_base({target.API_ENV: base})

    def test_a_missing_or_wide_token_is_refused_and_never_shown(self) -> None:
        def keychain(code: int, out: bytes):
            return lambda *a, **k: types.SimpleNamespace(returncode=code, stdout=out)
        wide = b"sbp_" + b"0" * 40
        for code, out in ((44, b""), (0, b"\n"), (0, wide), (0, b"sbp_fc" + b"x" * 20 + b"\nmore")):
            with self.subTest(out), self.assertRaises(target.Refusal) as caught:
                target.keychain_token(keychain(code, out))
            self.assertNotIn("0" * 40, str(caught.exception))
        self.assertEqual(target.keychain_token(keychain(0, b"sbp_fc" + b"x" * 20 + b"\n")),
                         "sbp_fc" + "x" * 20)

    # -------------------------------------------------------- installation
    def test_install_then_readback_then_empty(self) -> None:
        code, out = self.run_kit("install", "--list", self.list)
        self.assertEqual(code, 0, out)
        self.assertEqual([a["version"] for a in self.db.applied],
                         [m.version for m in source.migrations()])
        self.assertEqual(set(self.provider.functions), {f.slug for f in source.functions()})
        self.assertEqual(self.provider.secrets, {})
        self.assertIn(kit.QUIET_DEFAULTS, self.db.executed[0])
        code, out = self.run_kit("install", "--list", self.list)  # again: nothing twice
        self.assertEqual(code, 0, out)
        self.assertEqual(len(self.db.applied), len(source.migrations()))
        self.provider.secrets["MOTION_SMTP_PASSWORD"] = "entered"
        code, out = self.run_kit("empty")
        self.assertEqual((code, len(self.provider.functions)), (0, len(source.functions())), out)
        code, out = self.run_kit("empty", "--yes")
        self.assertEqual(code, 0, out)
        self.assertEqual((self.provider.functions, self.provider.secrets, self.db.applied), ({}, {}, []))

    def test_install_refuses_a_project_it_did_not_fill(self) -> None:
        for change in ({"foreign_objects": 1}, {"relations": 3}, {"other_accounts": 1}):
            with self.subTest(change), mock.patch.dict(self.db.state, change):
                self.assertEqual(self.run_kit("install", "--list", self.list)[0], 2)
                self.assertEqual(self.db.executed, [])

    def test_install_refuses_a_changed_or_later_filled_history(self) -> None:
        self.db.state["is_ours"] = True
        good = [{"version": m.version, "name": m.name, "md5": m.md5} for m in source.migrations()]
        for applied in ([{**good[0], "md5": "0" * 32}], good[1:2]):
            self.db.applied, self.db.state["has_history"] = applied, True
            self.assertEqual(self.run_kit("install", "--list", self.list)[0], 2)
            self.assertEqual(self.db.executed, [])

    def test_a_list_of_other_migrations_is_refused(self) -> None:
        text = Path(self.list).read_text()
        for wrong in (text.replace(text[25:35], "0" * 10), text.splitlines()[0], "x"):
            Path(self.list).write_text(wrong)
            self.assertEqual(self.run_kit("install", "--list", self.list)[0], 2)
        self.assertEqual(self.provider.log, [])

    def test_readback_is_red_for_every_kind_of_difference(self) -> None:
        self.run_kit("install", "--list", self.list)
        self.assertEqual(self.run_kit("readback", "--list", self.list)[0], 0)
        slug = "motion-delete-account"
        self.provider.secrets["MOTION_CONSENT_ADDRESS_CAP"] = "0"
        code, out = self.run_kit("readback", "--list", self.list)
        self.assertEqual(code, 0)
        self.assertIn("plain settings set (names): MOTION_CONSENT_ADDRESS_CAP", out)
        self.provider.secrets.clear()

        def red(word: str) -> None:
            code, out = self.run_kit("readback", "--list", self.list)
            self.assertEqual(code, 1, word)
            self.assertIn(word, out)
        with mock.patch.object(self.db, "lines", self.db.lines + ["acl|function public.m()|anon=X/p"]):
            red("schema: not expected: acl")
        with mock.patch.object(self.db, "lines", self.db.lines[1:]):
            red("schema: missing: relation")
        with mock.patch.object(self.db, "lines", [x for x in self.db.lines if ".motion_t|" not in x]):
            red("schema: missing: trigger|auth.users.motion_t")
        with mock.patch.object(self.db, "applied", self.db.applied[:-1]):
            red("migration: missing")
        with mock.patch.dict(self.provider.functions[slug], {"verify_jwt": False}):
            red("function: not expected")
        with mock.patch.dict(self.provider.secrets, {"MOTION_OBSERVE_MODE": "all"}):
            red("switch: is on: MOTION_OBSERVE_MODE")
        for host in ("MOTION_SMTP_HOST", "MOTION_AMAZON_SMTP_HOST"):
            with mock.patch.dict(self.provider.secrets, {host: "x"}):
                red("mail is on without MOTION_CONSENT_PAGE_URL")
        with mock.patch.dict(self.provider.functions[slug], {"status": "THROTTLED"}):
            red("function: missing")
        with mock.patch.dict(self.provider.secrets, {"MOTION_NEW_THING": "1"}):
            red("not listed in settings.v1.json: MOTION_NEW_THING")
        with mock.patch.dict(self.provider.auth, {"uri_allow_list": "x://y"}):
            red("sign-in setting differs: uri_allow_list")
        with mock.patch.dict(self.provider.auth, {"disable_signup": True}):
            red("sign-in setting differs: disable_signup")
        with mock.patch.dict(self.provider.auth, {"mailer_autoconfirm": None}):  # null is off
            self.assertEqual(self.run_kit("readback", "--list", self.list)[0], 0)
        with mock.patch.dict(self.provider.auth):
            del self.provider.auth["mailer_autoconfirm"]
            red("sign-in setting differs: mailer_autoconfirm")
        with mock.patch.dict(self.db.state, {"has_cron": 1}), \
                mock.patch.object(self.db, "jobs", [{"jobname": "motion-x"}]):
            red("schedule: is running: motion-x")

    def test_a_failed_migration_stops_the_installation(self) -> None:
        self.db.fail_on = f"'{source.migrations()[4].version}'"
        code, out = self.run_kit("install", "--list", self.list)
        self.assertEqual(code, 1, out)
        self.assertEqual(len(self.db.applied), 4)
        self.assertEqual(self.provider.functions, {})

    def test_empty_stops_at_anything_that_is_not_ours(self) -> None:
        self.run_kit("install", "--list", self.list)
        self.provider.log.clear()
        for change in ({"foreign_objects": 1}, {"other_accounts": 2}):
            with self.subTest(change), mock.patch.dict(self.db.state, change):
                self.assertEqual(self.run_kit("empty", "--yes")[0], 2)
        for slug in ("other", "motion-x/../../y"):
            with mock.patch.dict(self.provider.functions, {slug: {"slug": slug}}):
                self.assertEqual(self.run_kit("empty", "--yes")[0], 2)
                self.assertEqual(self.run_kit("install", "--list", self.list)[0], 2)
        self.assertEqual([w for w in self.provider.writes() if w[0] == "DELETE"], [])

    def test_a_removal_that_left_something_is_a_failure(self) -> None:
        self.run_kit("install", "--list", self.list)
        with mock.patch.dict(self.db.state, {"made_up_accounts": 1}):
            self.assertEqual(self.run_kit("unseed")[0], 1)
        with mock.patch.dict(self.db.state, {"relations": 1}):
            code, out = self.run_kit("empty", "--yes", "--other-accounts", "0")
        self.assertEqual(code, 1, out)
        self.assertIn("sign-in log", out)
        self.assertIn("<> 0 then", self.db.executed[-1])  # counted again while deleting

    def test_both_marks_make_an_account_made_up(self) -> None:
        self.assertRegex(people.MADE_UP, r"^\(u\.id::text like '0a220000-%' and u\.email like '%@")
        self.assertIn(f"delete from auth.users u where {people.MADE_UP};", people.REMOVE)

    # ------------------------------------------------------------ settings
    def test_the_kinds_of_the_settings(self) -> None:
        kinds: dict[str, set[str]] = {}
        for name, about in source.settings().items():
            kinds.setdefault(about["kind"], set()).add(name.removeprefix("MOTION_"))
        self.assertLessEqual({"PLUS_TRIAL_OFFER", "PURCHASE_AGE_RULE", "CONSENT_REFUSAL", "OSTINATO_PROGRESS_MODE",
                              "OBSERVE_MODE"}, kinds["switch"])
        self.assertLessEqual({"SMTP_USER", "SMTP_PASSWORD", "AMAZON_SMTP_USER", "AMAZON_SMTP_PASSWORD", "MAIL_FROM", "CONSENT_DIGEST_KEY",
                              "CONSENT_DIGEST_KEY_PREVIOUS", "APPLE_IAP_KEY_ID", "APPLE_IAP_ISSUER_ID",
                              "APPLE_IAP_PRIVATE_KEY", "GOOGLE_PLAY_SERVICE_ACCOUNT", "RTDN_PUSH_SERVICE_ACCOUNT",
                              "OBSERVE_RECIPIENT_DSN"}, kinds["secret"])

    def test_settings(self) -> None:
        self.db.state["is_ours"] = True
        for args, code in ((("MOTION_SMTP_PASSWORD", "x"), 2), (("MOTION_NEW_THING", "x"), 2),
                           (("MOTION_CONSENT_REFUSAL", "delete"), 2),
                           (("MOTION_OBSERVE_MODE", "maybe"), 2), (("MOTION_OBSERVE_MODE", "all"), 0),
                           (("MOTION_CONSENT_REFUSAL", "keep"), 0)):
            self.assertEqual(self.run_kit("setting", *args)[0], code, args)
        self.assertEqual(self.provider.secrets,
                         {"MOTION_OBSERVE_MODE": "all", "MOTION_CONSENT_REFUSAL": "keep"})
        # The kit adds the project; nobody can name another one.
        self.assertEqual(self.run_kit("setting", "MOTION_TEST_PURCHASES", f"made-up:{LIVE}")[0], 2)
        self.assertEqual(self.run_kit("setting", "MOTION_TEST_PURCHASES", "made-up")[0], 0)
        self.assertEqual(self.provider.secrets.pop("MOTION_TEST_PURCHASES"), f"made-up:{TRIAL}")
        self.run_kit("setting", "MOTION_CONSENT_REFUSAL", "off")
        self.run_kit("setting", "MOTION_OBSERVE_MODE", "off")
        self.assertEqual(self.provider.secrets, {})

    # ------------------------------------------------------------ accounts
    def test_accounts_are_made_up_and_the_password_is_not_shown(self) -> None:
        sql = people.seed(list(people.GROUPS), PASSWORD, 3)
        self.assertEqual(set(re.findall(r"@([A-Za-z0-9.-]+)", sql)), {people.DOMAIN})
        ids = re.findall(r"'([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f-]+)'", sql)
        self.assertTrue(ids and all(i.startswith("0a220000-") for i in ids))
        self.db.state["is_ours"] = True
        self.db.fail_on = "made_up_password"
        with mock.patch.object(self.db, "error", "e" * 270 + f"crypt('{PASSWORD}'"):
            code, out = self.run_kit("seed", "O2-090")  # the answer is cut inside the password
        self.assertEqual(code, 1)
        self.assertNotIn(PASSWORD[:4], out)
        self.assertIn("status 400", out)
        for changes in ({people.PASSWORD_ENV: None}, {people.PASSWORD_ENV: "short"},
                        {people.PASSWORD_ENV: "x" * 12 + "'"}):
            self.assertEqual(self.run_kit("seed", "O2-090", **changes)[0], 2)
        self.assertEqual(self.run_kit("seed", "O2-999")[0], 2)
        self.assertEqual(self.run_kit("seed", "O2-102", "--load-people", "0")[0], 2)

    def test_the_receipts_of_all_made_up_ids_go(self) -> None:
        # Also of an account that a test deleted itself: its id comes back.
        seeded = people.seed(list(people.GROUPS), PASSWORD, 3)
        ids = set(re.findall(r"\('(0a220000-[0-9a-f-]{27})', '", seeded))
        self.assertIn("'no-age-teen', null)", seeded)
        self.assertEqual(ids, set(people.named_ids()))
        self.assertEqual(len(ids), sum(map(len, people.GROUPS.values())))
        for made in ids:
            self.assertIn(f"'{made}'", people.REMOVE)
        self.assertIn(f"select {people.LOAD_ID}, ", seeded)
        self.assertIn(f"select {people.LOAD_ID} from generate_series(1, {people.LOAD_MAX}) n", people.REMOVE)
        self.assertLess(len(people.REMOVE), 4000)  # one request, small

    # ----------------------------------------------------------- the cases
    def test_the_cases_are_whole(self) -> None:
        known, accounts, settings = cases.load(), cases.ids(), source.settings()
        self.assertEqual(set(known["rows"]), {"O2-106", "O2-107", "O2-108", "O2-109"})
        for row in known["rows"].values():
            for name, value in row["settings"].items():
                self.assertIn(value, settings[name]["on"])
        used: list[str] = []
        self.assertEqual(len({c["id"] for c in known["cases"]}), len(known["cases"]))
        for case in known["cases"]:
            with self.subTest(case["id"]):
                stages = [cases.stage(case, name) for name in case["stages"]]
                looks = [s["look"] for s in case["steps"] if "look" in s]
                self.assertEqual(set(looks), set(case["stages"]))
                self.assertTrue(all(("do" in s) != ("look" in s) for s in case["steps"]))
                if not stages:
                    self.assertTrue(case["id"].startswith("device-"))
                    continue
                self.assertEqual((looks[0], looks[-1]), ("before", "after"))
                for facts in stages:
                    self.assertEqual(set(facts), set(stages[0]))
                    self.assertLessEqual(set(facts), set(accounts))
                    self.assertTrue(all(set(f) == set(cases.FRESH) for f in facts.values()))
                # A check that already holds before the first step shows nothing.
                self.assertEqual(stages[0] == stages[-1], case.get("unchanged", False))
                used += stages[0]
        self.assertEqual(len(used), len(set(used)))  # no case spoils another
        mine = {who for who in accounts if who[:6] in known["rows"]} - {"O2-106/member"}
        self.assertEqual(set(used), mine)

    def test_look_only_reads_and_proves_the_target(self) -> None:
        self.assertEqual(self.run_kit("look", "buy-apple", "before")[0], 2)  # not filled by the kit
        self.db.state["is_ours"] = True
        self.provider.log.clear()
        self.db.held = [{"who": "O2-107/buy-apple", **cases.FRESH}]
        code, out = self.run_kit("look", "buy-apple", "before")
        self.assertEqual((code, "as expected: 1 of 1" in out), (0, True), out)
        self.assertEqual(self.provider.log[0], ("GET", "/v1/projects"))
        self.assertEqual(self.db.executed, [])
        self.assertEqual({p.rsplit("/", 1)[1] for _, p in self.provider.log}, {"projects", "query"})
        code, out = self.run_kit("look", "buy-apple", "after")
        self.assertEqual(code, 1)
        self.assertIn("O2-107/buy-apple: membership is none, expected apple running", out)
        for wrong in (("buy-apple", "bought"), ("nothing", "before"), ("all", "nothing"),
                      ("device-child-refused", "before")):
            self.assertEqual(self.run_kit("look", *wrong)[0], 2, wrong)
        self.db.held = []
        self.assertEqual(self.run_kit("look", "buy-apple", "before")[0], 1)
        self.provider.projects.append({"id": OTHER, "ref": OTHER, "status": "ACTIVE_HEALTHY"})
        self.assertEqual(self.run_kit("look", "buy-apple", "before")[0], 2)

    def test_the_cases_are_listed_without_a_network(self) -> None:
        code, out = self.run_kit("cases", **{target.TARGET_ENV: None})
        self.assertEqual((code, len(out.splitlines())), (0, len(cases.load()["cases"])))
        self.assertIn("look heir-google deleted", self.run_kit("cases", "heir-google")[1])
        self.assertEqual(self.run_kit("cases", "nothing")[0], 2)
        self.assertEqual(self.provider.log, [])

    def test_one_of_several_allowed_answers_counts(self) -> None:
        case = cases.find("refund-google")
        for held, lines in (("google ended", 0), ("google revoked", 0), ("google running", 1),
                            ("google out of date", 1), ("none", 1)):
            rows = [{"who": "O2-107/refund-google", **cases.FRESH, "membership": held}]
            self.assertEqual(len(cases.compare(cases.stage(case, "after"), rows)), lines, held)

    # ---------------------------------------------------------- the source
    def tree(self) -> Path:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        for name in ("supabase/migrations", "supabase/functions/_shared", "supabase/functions/motion-new"):
            (root / name).mkdir(parents=True)
        (root / "supabase/config.toml").write_text("[functions.motion-new]\nverify_jwt = false\n")
        (root / "supabase/migrations/20270101000000_new.sql").write_text("select 1;")
        (root / "supabase/functions/_shared/b.ts").write_text('import x from "./c.json" with {type:"json"};')
        (root / "supabase/functions/_shared/c.json").write_text("{}")
        (root / "supabase/functions/motion-new/index.ts").write_text(
            'import {\n  a,\n} from "../_shared/b.ts";\nDeno.env.get("MOTION_BRAND_NEW");')
        return root

    def test_new_files_are_taken_without_a_change(self) -> None:
        root = self.tree()
        self.assertEqual([m.name for m in source.migrations(root)], ["new"])
        new, = source.functions(root)
        self.assertFalse(new.verify_jwt)
        self.assertEqual(sorted(Path(f).name for f in new.files), ["b.ts", "c.json", "index.ts"])
        self.assertEqual(source.unlisted_settings([new]), ["MOTION_BRAND_NEW"])

    def test_files_that_cannot_be_installed_safely_are_refused(self) -> None:
        root = self.tree()
        folder = root / "supabase/migrations"
        for name, text in (("20270101000000_twice.sql", ""), ("later.sql", ""),
                           ("20270102000000_own.sql", "select 1;\nCOMMIT;\nselect 2;")):
            (folder / name).write_text(text)
            with self.subTest(name), self.assertRaises(target.Refusal):
                source.migrations(root)
            (folder / name).unlink()
        for text in ("commit work;", "begin transaction;", "end;", "abort;", "select 1; commit;",
                     "/* x */ commit;", "START TRANSACTION ISOLATION LEVEL SERIALIZABLE;", "rollback to x;"):
            (folder / "20270102000000_own.sql").write_text("select 1;\n" + text)
            with self.subTest(text), self.assertRaises(target.Refusal):
                source.migrations(root)
        for text in ("/*\nbegin;\n*/ select 1;", "-- commit;\nselect 1;", "select 'a; commit;';",
                     "do $x$ begin perform 1; end; $x$;", "do $$ begin perform 1;\nend $$;"):
            (folder / "20270102000000_own.sql").write_text(text)
            with self.subTest(text):
                self.assertEqual(len(source.migrations(root)), 2)
        (root / "outside.ts").write_text("")
        (root / "supabase/functions/_shared/b.ts").write_text('import "../../../outside.ts";')
        with self.assertRaises(target.Refusal):
            source.functions(root)
        (root / "supabase/functions/_shared/b.ts").unlink()
        with self.assertRaises(target.Refusal):
            source.functions(root)

    def test_no_project_id_stands_in_the_kit(self) -> None:
        for path in [*HERE.glob("*.py"), *HERE.glob("*.json"), *source.ROOT.glob("docs/93-*")]:
            text = path.read_text(encoding="utf-8")
            self.assertEqual(re.findall(r"(?<![a-z_])[a-z]{20}(?![a-z_])", text), [], path.name)


if __name__ == "__main__":
    unittest.main()
