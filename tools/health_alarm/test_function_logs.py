"""Every log line of the server functions is on a list that was read (O2-116, B20).

A server log is kept by the provider and read by people, so a line may hold no
personal data: no account id, name, address, token, purchase reference or text
somebody wrote. The list is ``function_logs.v1.json``: each file with its exact
statements, and the text of every function of ours that a statement calls. A new
or changed one is red until somebody has read what it writes and has put it on
the list (``python3 -I tools/health_alarm/test_function_logs.py --write``). What
each field can hold: ``docs/compliance/SERVER-LOGS.md``.

What this cannot see: another value in a variable that an unchanged statement
writes, and the message of an error nobody catches. Both need a reader.
"""
import json
import re
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FUNCTIONS = ROOT / "supabase" / "functions"
LIST = HERE / "function_logs.v1.json"

# Packages in use. A new one is red until somebody has looked whether it logs.
LIBRARIES = {
    "node:buffer",
    "npm:@apple/app-store-server-library@3.1.0",
    "npm:@supabase/supabase-js@2.117.1",
}
# Ways to write a log without the form `console.<name>(`. Of `Deno` only the
# parts in use are allowed.
HIDDEN = re.compile(
    r"\bconsole\b(?!\s*\.\s*[a-zA-Z]+\s*\()"
    r"|\bDeno\b(?!\.(?:env|serve|connect|connectTls|startTls|Conn|TcpConn|TlsConn)\b)"
    r"|\bprocess\s*\.\s*std(?:out|err)"
)
UNREADABLE = re.compile(r'`|/|\?\.\s*\(|>\s*\(')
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


def closing(text, at, pair):
    """The place after the bracket that closes the one before `at`; brackets
    inside strings do not count."""
    depth = 1
    while depth:
        token = TOKEN.match(text, at)
        if token:
            at = token.end()
            continue
        if at >= len(text):
            raise ValueError("a bracket is never closed")
        depth += {pair[0]: 1, pair[1]: -1}.get(text[at], 0)
        at += 1
    return at


def statements(text):
    """Every log statement up to its closing bracket, blanks made equal."""
    text = without_comments(text)
    return [
        re.sub(r"\s+", " ", text[match.start():closing(text, match.end(), "()")])
        for match in CALL.finditer(text)
    ]


def called(statement):
    """Names of the functions a statement calls, without the two known ones."""
    inner = CALL.sub("", statement, count=1)
    inner = re.sub(r"\bJSON\.stringify\(", "", inner)
    return set(re.findall(r"([A-Za-z_$][\w$]*)\s*\(", inner))


def body(name, texts):
    """The text of our function `name`; it has to exist exactly once."""
    found = []
    for text in map(without_comments, texts):
        for match in re.finditer(rf"\bfunction {re.escape(name)}\(", text):
            head = closing(text, match.end(), "()")
            start = text.index("{\n", head) + 1
            end = closing(text, start, "{}")
            found.append(re.sub(r"\s+", " ", text[match.start():end]))
    if len(found) != 1:
        raise ValueError(f"{name}: {len(found)} functions of this name")
    return found[0]


def libraries(text):
    """Every imported package; files of ours begin with a dot."""
    named = re.findall(r"\b(?:from|import)\s*\(?\s*[\"']([^\"']+)[\"']", text)
    # `.from("motion_...")` names a table.
    return {n for n in named if not n.startswith((".", "motion_"))}


def sources():
    for path in sorted(FUNCTIONS.rglob("*.ts")):
        relative = path.relative_to(FUNCTIONS)
        if relative.parts[0] == "tests" or path.name.endswith("_test.ts"):
            continue
        yield relative.as_posix(), path.read_text(encoding="utf-8")


def current():
    texts = dict(sources())
    listed = {name: statements(text) for name, text in texts.items()}
    names = {n for found in listed.values() for line in found for n in called(line)}
    return {
        "statements": {name: found for name, found in listed.items() if found},
        "called": {name: body(name, texts.values()) for name in sorted(names)},
    }


class FunctionLogs(unittest.TestCase):
    maxDiff = None

    def test_every_log_statement_was_read(self):
        now = current()
        self.assertGreater(len(now["statements"]), 5, "the search finds nothing")
        self.assertEqual(
            json.loads(LIST.read_text(encoding="utf-8")),
            now,
            "A log line is new, changed or gone. Read what it can write, then "
            "change function_logs.v1.json and docs/compliance/SERVER-LOGS.md.",
        )

    def test_no_other_way_to_write_a_log(self):
        for name, text in sources():
            self.assertIsNone(HIDDEN.search(without_comments(text)), name)

    def test_every_mail_leaves_through_the_one_sender(self):
        # One place opens a mail connection and reads the mail settings, so the
        # switch to the backup sender holds for every mail.
        mail = re.compile(
            r"\bDeno\s*\.\s*(?:connect|connectTls|startTls)\b|MOTION_(?:AMAZON_)?SMTP_|MOTION_MAIL_"
            r"|\b(?:resend|sendgrid|mailgun|postmarkapp|amazonaws)\.(?:com|net)\b"
        )
        using = [name for name, text in sources() if mail.search(without_comments(text))]
        self.assertEqual(["_shared/motion_smtp.ts"], using)

    def test_only_the_known_packages(self):
        found = set().union(*(libraries(text) for _, text in sources()))
        self.assertEqual(LIBRARIES, found)

    def test_a_statement_holds_nothing_the_search_cannot_read(self):
        # Templates, regular expressions and calls such as `f?.()` or `f<T>()`.
        for name, found in current()["statements"].items():
            for line in found:
                self.assertIsNone(UNREADABLE.search(line), name)

    def test_every_mention_of_console_is_a_statement_that_was_found(self):
        # The word itself, in comments and strings too: whatever the search
        # above takes for a comment by mistake is red here.
        for name, text in sources():
            self.assertEqual(
                len(re.findall(r"\bconsole\b", text)), len(statements(text)), name
            )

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
            'Deno["stderr"].writeSync(user)',
            "const { stderr } = Deno;",
        ):
            self.assertIsNotNone(HIDDEN.search(hidden), hidden)
        self.assertIsNone(HIDDEN.search("console.error(line)"))
        self.assertEqual(
            libraries('import * as l from "jsr:@std/log"; import a from "./a.ts"'),
            {"jsr:@std/log"},
        )
        for unread in (
            'console.error(a.replace(/\\)/g, ""), user)',
            "console.error(`${user}`)",
            "console.error(f?.(user))",
            "console.error(f<string>(user))",
        ):
            self.assertIsNotNone(UNREADABLE.search(unread), unread)
        bracket = 'console.log(")", user); next()'
        self.assertEqual(statements(bracket), ['console.log(")", user)'])
        self.assertEqual(called('console.error(JSON.stringify({ a: f(b) }))'), {"f"})
        two = ["function f(\n  a: string,\n): string {\n  return a;\n}\nlet b;"]
        self.assertEqual(
            body("f", two), "function f( a: string, ): string { return a; }"
        )


if __name__ == "__main__":
    if sys.argv[1:] == ["--write"]:
        LIST.write_text(json.dumps(current(), indent=2) + "\n", encoding="utf-8")
        sys.exit()
    unittest.main()
