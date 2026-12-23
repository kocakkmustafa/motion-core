"""Every log line of the server functions is on a list that was read (O2-116, B20).

A server log is kept by the provider and read by people, so a line may hold no
personal data: no account id, name, address, token, purchase reference or text
somebody wrote. The list is ``function_logs.v1.json``: the file and the exact
statement. A new or changed statement is red until somebody has read what it
writes and has put it on the list. What each field can hold:
``docs/compliance/SERVER-LOGS.md``.
"""
import json
import re
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FUNCTIONS = ROOT / "supabase" / "functions"
LIST = HERE / "function_logs.v1.json"

# Ways to write a log without the form `console.<name>(`.
HIDDEN = re.compile(
    r"\bconsole\b(?!\s*\.\s*[a-zA-Z]+\s*\()"
    r"|Deno\s*\.\s*(?:stdout|stderr)|process\s*\.\s*std(?:out|err)"
)
CALL = re.compile(r"\bconsole\s*\.\s*[a-zA-Z]+\s*\(")
TOKEN = re.compile(
    r'"(?:\\.|[^"\\\n])*"'
    r"|'(?:\\.|[^'\\\n])*'"
    r"|`(?:\\.|[^`\\])*`"
    r"|//[^\n]*"
    r"|/\*.*?\*/",
    re.S,
)


def without_comments(text):
    """Comments removed; strings and templates stay as they are."""

    def keep(match):
        return " " if match.group().startswith(("//", "/*")) else match.group()

    return TOKEN.sub(keep, text)


def statements(text):
    """Every log statement up to its closing bracket, blanks made equal."""
    text = without_comments(text)
    found = []
    for match in CALL.finditer(text):
        depth, at = 1, match.end()
        while depth and at < len(text):
            depth += {"(": 1, ")": -1}.get(text[at], 0)
            at += 1
        found.append(re.sub(r"\s+", " ", text[match.start():at]))
    return found


def sources():
    for path in sorted(FUNCTIONS.rglob("*.ts")):
        relative = path.relative_to(FUNCTIONS)
        if relative.parts[0] == "tests" or path.name.endswith("_test.ts"):
            continue
        yield relative.as_posix(), path.read_text(encoding="utf-8")


def current():
    listed = {name: statements(text) for name, text in sources()}
    return {name: found for name, found in listed.items() if found}


class FunctionLogs(unittest.TestCase):
    maxDiff = None

    def test_every_log_statement_was_read(self):
        now = current()
        self.assertGreater(len(now), 5, "the search finds nothing")
        self.assertEqual(
            json.loads(LIST.read_text(encoding="utf-8")),
            now,
            "A log line is new, changed or gone. Read what it can write, then "
            "change function_logs.v1.json and docs/compliance/SERVER-LOGS.md.",
        )

    def test_no_other_way_to_write_a_log(self):
        for name, text in sources():
            self.assertIsNone(HIDDEN.search(without_comments(text)), name)

    def test_the_search_sees_what_it_should(self):
        line = "console.warn(\n  `${mail(user)}`, // note\n);"
        self.assertEqual(statements(line), ["console.warn( `${mail(user)}`, )"])
        self.assertEqual(statements("// console.log(user)"), [])
        after_address = 'fail("https://a"); console.log(user)'
        self.assertEqual(statements(after_address), ["console.log(user)"])
        for hidden in (
            "console[kind](user)",
            "const log = console;",
            "work.catch(console.error)",
            "Deno.stderr.write(user)",
        ):
            self.assertIsNotNone(HIDDEN.search(hidden), hidden)
        self.assertIsNone(HIDDEN.search("console.error(line)"))


if __name__ == "__main__":
    unittest.main()
