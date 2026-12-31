#!/usr/bin/env python3
"""OST-CORE-004: backward-compatibility gate for the frozen consumer apps.

Four apps are frozen on an older Core pin and must keep working against any
Core change that lands on main. This gate fails a Core PR when:

  1. a public type that a frozen app uses is no longer exported
     (names come from frozen_consumers.v1.json, extracted from the apps by
     extract_used_types.py at their pin);
  2. the server contract the client packages depend on shrinks: a table is
     dropped / renamed / loses a column, an RPC is dropped and not recreated,
     an edge function directory is gone;
  3. a NEW migration (newer than the manifest baseline) is anything but a few
     coarse, file-level forms (Orchestration K-1, 2026-12-03). EVERY statement
     must be one of: (i) CREATE TABLE <new name> with plain columns and literal
     defaults; (ii) ALTER TABLE ... ADD COLUMN, nullable, no default, no
     reference; (iii) CREATE INDEX on plain column names, not unique; (iv) on a
     table created in the same file: ENABLE ROW LEVEL SECURITY and REVOKE ALL
     FROM anon, authenticated, and GRANT select/insert/update/delete TO
     service_role. The one reference out of the file is auth.users (id) ON
     DELETE CASCADE (O2-081). Every created table must enable row level
     security, be revoked from anon and authenticated, and be deleted with
     the account (check_new_tables). Everything else, and everything not
     understood, is red; the gate never reads a function body. A deliberate
     break or a wider rule is an Orchestration decision and a separate PR that
     carries the baseline.
     There is NO in-file escape;
  4. the manifest shrinks: floors for the used names, the baseline listing and
     the server contract live in this file (MIN_*), like EXPECTED_APPS.

What it does NOT prove (stays with tools/consumer_matrix.sh, run locally on a
pin bump and attached as evidence): method signatures, constructor parameters,
runtime behavior. See docs/85-GERIYE-UYUM-KAPISI.md.

Usage: python3 tools/consumer_contract/contract_check.py [--root DIR]
           [--manifest FILE] [--check-pins]
Exit: 0 green, 1 violations (one `FAIL:` line each). Stdlib only, offline.
"""
import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

MANIFEST_RELATIVE = Path("tools/consumer_contract/frozen_consumers.v1.json")
# The frozen apps are fixed HERE, not only in the manifest: shrinking the manifest to
# fewer apps cannot make the gate green. Changing this list is a governance decision (docs/85).
EXPECTED_APPS = ("choreia", "gravita", "jablab", "lissom")
# Floors (K-1 add-on): the manifest may grow, never shrink. Numbers are what the generator
# (extract_used_types.py) extracts at each app's pin; raising them is a normal edit, lowering
# them is an Orchestration decision. `MIN_BASELINE_MIGRATIONS` = migration files on main at the
# moment the baseline was last moved.
MIN_USED_TYPES = {"choreia": 60, "gravita": 89, "jablab": 104, "lissom": 72}
MIN_BASELINE_MIGRATIONS = 26
MIN_SERVER_CONTRACT = {"tables": 5, "rpcs": 1, "edge_functions": 5}

K1_DECISION = "Orchestration kararı + tabanı taşıyan ayrı PR"

_DECL = re.compile(
    r"^[ \t]*(?:(?:abstract|sealed|base|final|interface|mixin)[ \t]+)*"
    r"(?:class|mixin|enum|typedef)[ \t]+([A-Z]\w*)",
    re.M,
)
_DECL_EXTENSION = re.compile(r"^[ \t]*extension[ \t]+(?:type[ \t]+)?([A-Z]\w*)", re.M)
# Top-level (column 0) public functions, getters-as-functions and constants:
# `bool isLessonUnlocked(...)`, `const int motionFreeLessonLimit = 3;`.
_DECL_SYMBOL = re.compile(
    r"^(?!(?:import|export|part|library|class|abstract|sealed|base|interface|mixin|enum|"
    r"typedef|extension|final[ \t]+class|return|if|for|while|switch)\b)(?![@/}])"
    r"(?:(?:const|final|late|var)[ \t]+)*(?:[A-Za-z_][\w<>,.?\[\] \t]*?[ \t]+)?"
    r"([a-z]\w*)[ \t]*(?:\(|=(?!=))",
    re.M,
)
_EXPORT = re.compile(r"^[ \t]*export[ \t]+'([^']+)'([^;]*);", re.M)
_PART = re.compile(r"^[ \t]*part[ \t]+'([^']+)'[ \t]*;", re.M)


def _dart_scan(text, i, out, keep_strings, in_interpolation):
    """Copy Dart code from `i` into `out` without comments (block comments nest, `//` runs to the line end).

    Strings are opaque: a comment opener inside a string opens nothing. `keep_strings`: single-line
    strings are copied (export/part targets are strings), triple-quoted ones always become `''`.
    With `in_interpolation` the scan stops after the `}` that closes a `${...}`. Returns the next index.
    """
    n, depth = len(text), 0
    while i < n:
        char = text[i]
        if text.startswith("//", i):
            end = text.find("\n", i)
            i = n if end < 0 else end
        elif text.startswith("/*", i):
            level, i = 1, i + 2
            while i < n and level:
                if text.startswith("/*", i):
                    level, i = level + 1, i + 2
                elif text.startswith("*/", i):
                    level, i = level - 1, i + 2
                else:
                    i += 1
            out.append(" ")
        elif char in "'\"":
            raw = bool(out) and out[-1] == "r" and (len(out) < 2 or not (out[-2].isalnum() or out[-2] in "_$"))
            i = _dart_string(text, i, out, keep_strings, raw)
        elif in_interpolation and char == "{":
            depth += 1
            out.append(char)
            i += 1
        elif in_interpolation and char == "}":
            if depth == 0:
                return i + 1
            depth -= 1
            out.append(char)
            i += 1
        else:
            out.append(char)
            i += 1
    return i


def _dart_string(text, i, out, keep_strings, raw):
    quote = text[i]
    triple = text.startswith(quote * 3, i)
    delimiter = quote * 3 if triple else quote
    n, i, body = len(text), i + len(delimiter), [delimiter]
    while i < n:
        if text.startswith(delimiter, i):
            body.append(delimiter)
            i += len(delimiter)
            break
        char = text[i]
        if char == "\n" and not triple:
            break  # an unterminated single-line string must not swallow the rest of the file
        if not raw and char == "\\":
            body.append(text[i : i + 2])
            i += 2
        elif not raw and char == "$" and text.startswith("${", i):
            inner = []
            i = _dart_scan(text, i + 2, inner, keep_strings, True)
            body.append("${" + "".join(inner) + "}")
        else:
            body.append(char)
            i += 1
    out.append("".join(body) if keep_strings and not triple else quote * 2)
    return i


def _strip_dart_comments(text):
    """Dart source without comments (nested block comments too); single-line strings stay, triple-quoted ones blank."""
    out = []
    _dart_scan(text, 0, out, True, False)
    return "".join(out)


def _dart_code(text):
    """Dart source with comments AND every string blanked: nothing a string says is a declaration."""
    out = []
    _dart_scan(text, 0, out, False, False)
    return "".join(out)


# NARROW grammar (Orchestration H-27 add-on 3, "unreadable or ambiguous is red"): ASCII only
# outside strings, comments and dollar bodies. We do not imitate every PostgreSQL lexer corner;
# whatever is outside this grammar raises ValueError and the whole migration is red.
_WORD = re.compile(r"[A-Za-z_][A-Za-z0-9_$]*")
_NUMBER = re.compile(r"[0-9][A-Za-z0-9_$.]*")
_DOLLAR_TAG = re.compile(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$")  # `$$`, `$tag$`; never a non-ASCII or odd tag
_PLAIN_QUOTED = re.compile(r"[A-Za-z0-9_]+")
_STRING_PREFIXES = ("e", "b", "x", "n", "u")  # E'..' B'..' X'..' N'..' U&'..' are outside the grammar


def _scan_quoted(text, start, quote, backslash=False):
    """Content and end index of a quoted run; a doubled quote is one quote. Unterminated: ValueError."""
    i, n, out = start + 1, len(text), []
    while i < n:
        c = text[i]
        if backslash and c == "\\" and i + 1 < n:
            out.append(text[i : i + 2])
            i += 2
        elif c == quote:
            if text[i + 1 : i + 2] == quote:
                out.append(quote)
                i += 2
            else:
                return "".join(out), i + 1
        else:
            out.append(c)
            i += 1
    raise ValueError(f"unterminated {quote} quote at offset {start}")


def _plain_quoted_identifier(content):
    """A quoted name stays one token, case kept, but only with [A-Za-z0-9_]: a bracket, comma, quote,
    semicolon, space or non-ASCII character inside a name is outside the grammar (red)."""
    if not _PLAIN_QUOTED.fullmatch(content):
        raise ValueError(f"quoted name with a character outside [A-Za-z0-9_]: {content[:20]!r}")
    return f'"{content}"'


def _lex(text):
    """Tokens (kind, value) of a migration under the NARROW grammar. ValueError = red.

    Comments (nested too) vanish; plain '..' strings become ''; dollar-quoted bodies with an ASCII
    tag become $$$$ (a function body is runtime logic, not a migration statement); unquoted words
    are lower-cased; quoted names keep their case. Red (ValueError): an unterminated string,
    comment, quote or dollar quote; any non-ASCII character outside strings/comments/bodies; a
    string prefix (E, B, X, N, U&); a quoted name with a character outside [A-Za-z0-9_]. A prefix
    counts only as a whole word, so `a$e'x'` is the name `a$e` followed by a string.
    """
    tokens, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if c in " \t\n\r\f":  # PostgreSQL's whitespace; NBSP, VT, NEL and Unicode spaces are not
            i += 1
        elif text.startswith("--", i):
            j = text.find("\n", i)
            i = n if j < 0 else j
        elif text.startswith("/*", i):
            depth, i = 1, i + 2
            while i < n and depth:
                if text.startswith("/*", i):
                    depth, i = depth + 1, i + 2
                elif text.startswith("*/", i):
                    depth, i = depth - 1, i + 2
                else:
                    i += 1
            if depth:
                raise ValueError("unterminated block comment")
        elif c == "'":
            _, i = _scan_quoted(text, i, "'")
            tokens.append(("str", "''"))
        elif c == '"':
            content, i = _scan_quoted(text, i, '"')
            tokens.append(("ident", _plain_quoted_identifier(content)))
        elif c == "$":
            tag = _DOLLAR_TAG.match(text, i)
            if tag:
                close = text.find(tag.group(0), i + len(tag.group(0)))
                if close < 0:
                    raise ValueError(f"unterminated dollar quote {tag.group(0)}")
                tokens.append(("str", "$$$$"))
                i = close + len(tag.group(0))
            elif text[i + 1 : i + 2].isdigit():  # a parameter: $1
                tokens.append(("op", "$"))
                i += 1
            else:
                raise ValueError("a `$` that is neither a plain dollar-quote tag nor a parameter")
        else:
            word = _WORD.match(text, i)
            if word:
                lowered, end = word.group(0).lower(), word.end()
                following = text[end : end + 2]
                if lowered in _STRING_PREFIXES and (following.startswith("'") or following in ("&'", '&"')):
                    raise ValueError(f"string or identifier prefix {lowered.upper()} is outside the grammar")
                tokens.append(("word", lowered))
                i = end
            else:
                number = _NUMBER.match(text, i)
                if number:
                    tokens.append(("word", number.group(0).lower()))
                    i = number.end()
                elif ord(c) > 127:
                    raise ValueError(f"non-ASCII character U+{ord(c):04X} outside a string or comment")
                else:
                    tokens.append(("op", c))
                    i += 1
    return tokens


def _join_tokens(tokens):
    """Tokens joined by single spaces (none around `.` or before `;`), so `public.motion_profiles` stays whole."""
    out, previous = [], None
    for _, value in tokens:
        if out and value not in (".", ";") and previous != ".":
            out.append(" ")
        out.append(value)
        previous = value
    return "".join(out)


def mask_sql(text):
    """The migration as one lower-case string where nothing executable hides in comments or quotes.

    Raises ValueError for an unterminated string, comment or quote.
    """
    return _join_tokens(_lex(text))


def _statements(text):
    return [s.strip() for s in mask_sql(text).split(";") if s.strip()]


_AFTER_PARAMETERS = re.compile(r"\s*(?:async\*?|sync\*|\{|=>)")


def _declared_symbols(code):
    """Top-level function and constant names. A call at column 0 (`ghost(1);`) is not a declaration:
    a function needs a body (`{`, `=>`, `async`) after its balanced parameter list."""
    names = set()
    for match in _DECL_SYMBOL.finditer(code):
        if code[match.end() - 1] == "(":
            depth, position = 0, match.end() - 1
            while position < len(code):
                depth += {"(": 1, ")": -1}.get(code[position], 0)
                position += 1
                if depth == 0:
                    break
            if depth or not _AFTER_PARAMETERS.match(code, position):
                continue
        names.add(match.group(1))
    return names


def _declared_in_file(path):
    code = _dart_code(path.read_text(encoding="utf-8"))
    return set(_DECL.findall(code)) | set(_DECL_EXTENSION.findall(code)) | _declared_symbols(code)


def _library_names(path, seen):
    """Public type names of one library file plus what it re-exports."""
    path = path.resolve()
    if path in seen or not path.is_file():
        return set()
    seen.add(path)
    names = _declared_in_file(path)
    code = _strip_dart_comments(path.read_text(encoding="utf-8"))
    # `part 'x.dart';` files belong to this library: what they declare is exported with it.
    for target in _PART.findall(code):
        part_path = (path.parent / target).resolve()
        if part_path.is_file():
            names |= _declared_in_file(part_path)
    for target, combinators in _EXPORT.findall(code):
        if target.startswith("package:") or target.startswith("dart:"):
            continue
        exported = _library_names(path.parent / target, seen)
        # Combinators apply left to right, each one to what the previous left (`show A show B` is the
        # intersection, empty; review #7 K2).
        for kind, listed in re.findall(r"\b(show|hide)\b(.*?)(?=\b(?:show|hide)\b|$)", combinators, re.S):
            wanted = set(re.findall(r"\w+", listed))
            exported = exported & wanted if kind == "show" else exported - wanted
        names |= exported
    return names


def declared_types(root):
    """package -> public type names reachable from the MAIN entry file lib/<package>.dart.

    Apps import `package:<name>/<name>.dart` only; a second file in lib/ is not what they see, so a
    name that is exported there alone must not keep a dropped export alive (review #6 E1).
    """
    result = {}
    for package in sorted((Path(root) / "packages").glob("*")):
        lib = package / "lib"
        if not lib.is_dir():
            continue
        result[package.name] = _library_names(lib / f"{package.name}.dart", set())
    return result


def check_surface(root, manifest):
    declared = declared_types(root)
    problems = []
    for entry in manifest["frozen"]:
        for package, used in sorted(entry["used_types"].items()):
            have = declared.get(package, set())
            for name in sorted(used):
                if name not in have:
                    problems.append(
                        f"frozen app '{entry['app']}' (pin {entry['pin'][:7]}) uses "
                        f"{package}.{name}, which is no longer exported"
                    )
    return problems


def _migrations(root):
    folder = Path(root) / "supabase" / "migrations"
    return sorted(folder.glob("*.sql")) if folder.is_dir() else []


def _ident(name):
    """`name`, `public.name`, `"public"."name"`; case already folded by mask_sql."""
    return r"(?:\"?public\"?\s*\.\s*)?\"?" + re.escape(name) + r"\"?(?![\w])"


def check_server_contract(root, manifest):
    contract = manifest["server_contract"]
    sql = [(m.name, _statements(m.read_text(encoding="utf-8"))) for m in _migrations(root)]
    problems = []

    for table in contract["tables"]:
        ident = _ident(table)
        created = False
        for name, statements in sql:
            for stmt in statements:
                if re.match(r"create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?" + ident, stmt):
                    created = True
                if re.match(r"drop\s+table\b", stmt) and re.search(ident, stmt):
                    problems.append(f"table {table} is dropped in {name}")
                if re.match(r"alter\s+publication\b.*\bdrop\s+table\b", stmt, re.S) and re.search(ident, stmt):
                    problems.append(f"table {table} is removed from a publication in {name}")
                alter = re.match(r"alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?" + ident + r"(.*)", stmt, re.S)
                if alter:
                    body = alter.group(1)
                    if re.search(r"\brename\s+to\b", body):
                        problems.append(f"table {table} is renamed in {name}")
                    if re.search(
                        r"\bdrop\s+(?:column\s+)?(?!not\s+null\b|default\b|constraint\b|identity\b|expression\b)\"?\w+"
                        r"|\brename\s+(?:column\s+)?\"?\w+\"?\s+to\b",
                        body,
                    ):
                        problems.append(f"a column of table {table} is dropped or renamed in {name}")
        if not created:
            problems.append(f"table {table} is listed in the server contract but no migration creates it")

    for rpc in contract["rpcs"]:
        ident = _ident(rpc)
        state = None
        for _, statements in sql:
            for stmt in statements:
                if re.match(r"create\s+(?:or\s+replace\s+)?function\s+" + ident + r"\s*\(", stmt):
                    state = "present"
                elif re.match(r"drop\s+function\s+(?:if\s+exists\s+)?" + ident + r"\s*\(", stmt):
                    state = "absent"
                elif re.match(r"alter\s+function\s+" + ident + r"\s*\([^)]*\)\s+(?:rename\s+to|set\s+schema)\b", stmt):
                    state = "absent"
        if state != "present":
            problems.append(f"rpc {rpc} does not exist after the last migration")

    for function in contract["edge_functions"]:
        if not (Path(root) / "supabase" / "functions" / function / "index.ts").is_file():
            problems.append(f"edge function {function} has no supabase/functions/{function}/index.ts")
    return problems


# Names only: what a red statement does, for the message (the verdict comes from the coarse rule below).
_DESTRUCTIVE = (
    ("drop", r"drop\b"),
    ("rename", r"alter\b.*\brename\b"),
    ("alter table drop", r"alter\s+table\b.*\bdrop\b"),
    ("column type change", r"alter\s+table\b.*\balter\s+(?:column\s+)?\S+\s+(?:set\s+data\s+)?type\b"),
    ("set not null", r"alter\s+table\b.*\bset\s+not\s+null\b"),
    ("disable row level security", r"alter\s+table\b.*\b(?:disable|no\s+force)\s+row\s+level\s+security\b"),
    ("detach partition", r"alter\s+table\b.*\bdetach\s+partition\b"),
    ("set schema", r"alter\b.*\bset\s+schema\b"),
    ("delete", r"delete\s+from\b"),
    ("merge", r"merge\b"),
    ("truncate", r"truncate\b"),
    ("dynamic sql (do/execute)", r"(?:do|execute)\b"),
    ("policy change", r"alter\s+policy\b"),
    ("owner change", r"alter\b.*\bowner\s+to\b"),
    ("security mode change", r"alter\s+(?:function|procedure|routine)\b.*\bsecurity\s+(?:invoker|definer)\b"),
    ("default privileges revoke", r"alter\s+default\s+privileges\b.*\brevoke\b"),
    ("disable trigger/rule", r"alter\s+table\b.*\bdisable\s+(?:trigger|rule)\b"),
    ("create rule", r"create\s+(?:or\s+replace\s+)?rule\b"),
)

# Name of a table/function/type: `x`, `public.x`, `"public"."x"` (case already folded by mask_sql).
_NAME = r"(?:\"[^\"]+\"|[\w$]+)(?:\s*\.\s*(?:\"[^\"]+\"|[\w$]+))?"
_CREATE_OBJECT = re.compile(
    r"create\s+(?:or\s+replace\s+)?(?:(?:global\s+|local\s+)?(?:temp|temporary)\s+|unlogged\s+)?"
    r"(?:recursive\s+)?(?:materialized\s+)?(?:table|view|function|procedure|sequence|type|domain)\s+"
    r"(?:if\s+not\s+exists\s+)?(" + _NAME + r")"
)


def _norm_name(raw):
    """`public.x`, `"public"."x"`, `x(uuid)` -> `x`; another schema stays qualified (`other.x`)."""
    name = re.sub(r"\(.*$", "", raw.strip(), flags=re.S)
    name = re.sub(r"\s*\.\s*", ".", name.replace('"', "")).strip()
    return name[len("public.") :] if name.startswith("public.") else name


def _plain(stmt):
    """The statement with every quoted name blanked, so a keyword-looking name (`"default"`) is not a keyword."""
    return re.sub(r'"[A-Za-z0-9_]*"', '"q"', stmt)


def _split_top_level(text, separator=","):
    """Split on a top-level separator. Unbalanced brackets: ValueError (the migration is red)."""
    parts, depth, current = [], 0, []
    for char in text:
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth < 0:
                raise ValueError("unbalanced brackets")
        if char == separator and depth == 0:
            parts.append("".join(current))
            current = []
        else:
            current.append(char)
    if depth:
        raise ValueError("unbalanced brackets")
    parts.append("".join(current))
    return [p.strip() for p in parts if p.strip()]


def _table_columns(stmt):
    """Column definitions of a CREATE TABLE statement: [(name, rest)], constraints skipped."""
    start = stmt.find("(")
    if start < 0:
        return []
    depth = 0
    for end in range(start, len(stmt)):
        depth += {"(": 1, ")": -1}.get(stmt[end], 0)
        if depth == 0:
            break
    else:
        raise ValueError("unbalanced brackets")
    columns = []
    for definition in _split_top_level(stmt[start + 1 : end]):
        match = re.match(r"(\"[A-Za-z0-9_]+\"|[A-Za-z_][A-Za-z0-9_$]*)\s*(.*)", definition, re.S)
        if match and match.group(1) not in ("constraint", "primary", "unique", "check", "foreign", "exclude", "like"):
            columns.append((match.group(1).strip('"'), match.group(2)))
    return columns


def _implicit_sequences(table, stmt):
    """`<table>_<column>_seq` for each serial / identity column: PostgreSQL creates these itself."""
    prefix = table.rpartition(".")[0]
    prefix = prefix + "." if prefix else ""
    base = table.rpartition(".")[2]
    names = []
    for name, rest in _table_columns(stmt):
        plain_rest = _plain(rest)
        if re.match(r"(?:small|big)?serial\b", plain_rest) or re.search(
            r"\bgenerated\s+(?:always|by\s+default)\s+as\s+identity\b", plain_rest
        ):
            names.append(f"{prefix}{base}_{name}_seq")
    return names


def _created_names(statements):
    """Names that CREATE statements introduce, in file order: [(index, name)]."""
    found = []
    for index, stmt in enumerate(statements):
        match = _CREATE_OBJECT.match(stmt)
        if match:
            name = _norm_name(match.group(1))
            found.append((index, name))
            if re.match(r"create\s+(?:(?:global\s+|local\s+)?(?:temp|temporary)\s+|unlogged\s+)?table\b", stmt):
                found.extend((index, seq) for seq in _implicit_sequences(name, stmt))
    return found


# ---------------------------------------------------------------------------------------------
# K-1 coarse rule, on tokens (see the module docstring). Everything not recognised is red.
# ---------------------------------------------------------------------------------------------
class _Red(Exception):
    """A statement outside the four permitted forms; the text says why."""


# Built-in column types only: a user-defined type, domain or extension type may run code (input
# function, domain check) and the migrations cannot see what the platform created.
_TYPE_WORDS = frozenset(
    "smallint integer int int2 int4 int8 bigint numeric decimal real double precision float float4 float8 "
    "boolean bool text varchar character char varying uuid date time timetz timestamp timestamptz with without "
    "zone interval json jsonb bytea".split()
)
# Words that cannot be an unquoted column name (a column of this name would not even parse).
_RESERVED = frozenset(
    "not and or in is null true false default check constraint primary unique references foreign key select "
    "from where on as user current_user session_user system_user current_role current_date current_time "
    "current_timestamp "
    "localtime localtimestamp current_catalog current_schema table create alter all any array case cast "
    "collate column grant group having into like limit offset order returning then to union using when".split()
)
_NUMBER_LITERAL = re.compile(r"[0-9]+(?:\.[0-9]+)?")
_COMPARISONS = ("=", "<>", "!=", "<", "<=", ">", ">=")
_INDEX_METHODS = ("btree", "hash", "gin", "gist", "brin")
_ACTIONS = (("cascade",), ("restrict",), ("no", "action"), ("set", "null"))


class _Reader:
    """A cursor over the tokens of ONE statement."""

    def __init__(self, tokens):
        self.tokens = tokens
        self.index = 0

    def peek(self, offset=0):
        position = self.index + offset
        return self.tokens[position] if position < len(self.tokens) else (None, None)

    def is_word(self, *values):
        kind, value = self.peek()
        return kind == "word" and (not values or value in values)

    def is_op(self, *values):
        kind, value = self.peek()
        return kind == "op" and (not values or value in values)

    def accept(self, *values):
        if self.is_word(*values):
            self.index += 1
            return True
        return False

    def accept_words(self, *words):
        """All the given words in a row, or nothing consumed."""
        for offset, word in enumerate(words):
            if self.peek(offset) != ("word", word):
                return False
        self.index += len(words)
        return True

    def need(self, *values):
        if not self.accept(*values):
            raise _Red(f"expected `{'` or `'.join(values)}`")

    def need_op(self, value):
        if not self.is_op(value):
            raise _Red(f"expected `{value}`")
        self.index += 1

    def accept_op(self, value):
        if self.is_op(value):
            self.index += 1
            return True
        return False

    @property
    def done(self):
        return self.index >= len(self.tokens)

    def end(self):
        if not self.done:
            raise _Red("unexpected text after the permitted form")

    def group(self):
        """After a `(`: the tokens up to the matching `)` (consumed), without the outer pair."""
        depth, start = 1, self.index
        while self.index < len(self.tokens):
            kind, value = self.tokens[self.index]
            if kind == "op" and value == "(":
                depth += 1
            elif kind == "op" and value == ")":
                depth -= 1
                if depth == 0:
                    inner = self.tokens[start : self.index]
                    self.index += 1
                    return inner
            self.index += 1
        raise _Red("unbalanced brackets")


def _key(token):
    """The identity of a name token: an unquoted word is lower-case, a quoted name keeps its case."""
    kind, value = token
    if kind == "ident":
        return value[1:-1]
    if kind == "word" and not _NUMBER_LITERAL.fullmatch(value) and _WORD.fullmatch(value):
        return value
    raise _Red("a name was expected")


def _split_tokens(tokens, separator=","):
    """Split a token list on a top-level separator."""
    parts, current, depth = [], [], 0
    for token in tokens:
        if token == ("op", "("):
            depth += 1
        elif token == ("op", ")"):
            depth -= 1
        if token == ("op", separator) and depth == 0:
            parts.append(current)
            current = []
        else:
            current.append(token)
    parts.append(current)
    return parts


def _table_name(reader):
    """`x`, `public.x`, `"public"."x"` -> `x`. Another schema is red: the migrations cannot see it."""
    parts = [_key(reader.peek())]
    reader.index += 1
    if reader.accept_op("."):
        parts.append(_key(reader.peek()))
        reader.index += 1
    if len(parts) == 2 and parts[0] != "public":
        raise _Red("a table outside the public schema")
    if parts[-1].lower().startswith("pg_"):
        # PostgreSQL looks in pg_catalog before public: after `create table public.pg_class`, a plain
        # `pg_class` in a revoke or grant is still the system table (O2-081 separate reviewer).
        raise _Red("a table name starting with pg_ (a plain name would mean the system table)")
    return parts[-1]


def _literal(reader):
    """A NARROW constant: number, plain single-quoted string, true, false, null."""
    kind, value = reader.peek()
    if kind == "str":
        if value != "''":
            raise _Red("a dollar-quoted string is not a plain constant")
        reader.index += 1
        return
    negative = reader.accept_op("-")
    kind, value = reader.peek()
    if kind == "word" and _NUMBER_LITERAL.fullmatch(value):
        reader.index += 1
        return
    if not negative and kind == "word" and value in ("true", "false", "null"):
        reader.index += 1
        return
    raise _Red("only a number, a plain string, true, false or null is a constant")


def _column_type(reader):
    """A built-in type, optional `(n[, m])` and `[]` parts."""
    words = 0
    while True:
        if reader.is_word(*_TYPE_WORDS):
            reader.index += 1
            words += 1
        elif words and reader.is_op("("):
            reader.index += 1
            inner = reader.group()
            numbers = [t for t in _split_tokens(inner)]
            if not 1 <= len(numbers) <= 2 or any(
                len(part) != 1 or part[0][0] != "word" or not part[0][1].isdigit() for part in numbers
            ):
                raise _Red("a type modifier must be one or two plain numbers")
        elif words and reader.is_op("["):
            reader.index += 1
            if reader.peek()[0] == "word" and reader.peek()[1].isdigit():
                reader.index += 1
            reader.need_op("]")
        else:
            break
    if not words:
        raise _Red("a column type outside the built-in list (serial, a custom type or an extension type)")


class _Check:
    """CHECK (…): this table's column compared with a constant, joined by AND/OR/NOT and brackets."""

    def __init__(self, tokens, columns):
        self.reader = _Reader(tokens)
        self.columns = columns

    def parse(self):
        self.expression()
        self.reader.end()

    def expression(self):
        self.conjunction()
        while self.reader.accept("or"):
            self.conjunction()

    def conjunction(self):
        self.negation()
        while self.reader.accept("and"):
            self.negation()

    def negation(self):
        if self.reader.accept("not"):
            self.negation()
        elif self.reader.accept_op("("):
            inner = _Check(self.reader.group(), self.columns)
            inner.parse()
        else:
            self.comparison()

    def comparison(self):
        reader = self.reader
        if _key(reader.peek()) not in self.columns:
            raise _Red("a check may only name columns of the table being created")
        if reader.peek()[0] == "word" and reader.peek()[1] in _RESERVED:
            raise _Red("a keyword is not a column")
        reader.index += 1
        if reader.accept("is"):
            reader.accept("not")
            reader.need("null")
        elif reader.is_word("in", "not"):
            reader.accept("not")
            reader.need("in")
            reader.need_op("(")
            for part in _split_tokens(reader.group()):
                item = _Reader(part)
                _literal(item)
                item.end()
        else:
            operator = ""
            while reader.peek()[0] == "op" and reader.peek()[1] in "<>=!" and len(operator) < 2:
                operator += reader.peek()[1]
                reader.index += 1
            if operator not in _COMPARISONS:
                raise _Red("only a built-in comparison with a constant is allowed in a check")
            _literal(reader)


ACCOUNT_TABLE = "auth.users"  # cannot collide: a table name of this file never holds a dot


class _Created(dict):
    """Tables of this file -> row level security enabled; plus what O2-081 needs to know about them."""

    def __init__(self):
        super().__init__()
        self.account_key = False  # some table hangs on auth.users
        self.blocking_reference = False  # some reference to a table of this file does not cascade on delete
        self.revoked = set()  # tables taken away from anon, authenticated
        self.parents = {}  # table -> tables whose deleted row always takes this table's row with it

    def deleted_with_account(self):
        """Tables that reach auth.users over cascading references on columns that cannot be null."""
        reached = {ACCOUNT_TABLE}
        while True:
            more = {table for table, parents in self.parents.items() if parents & reached} - reached
            if not more:
                return reached - {ACCOUNT_TABLE}
            reached |= more


def _references(reader, created):
    """`references <table of this file> [(column)] [on delete|update <action>]...`.

    Returns the table whose deleted row takes the referencing row with it, or None.
    """
    if reader.accept_words("auth"):
        # O2-081: exactly `auth.users (id) on delete cascade`. The account deletion test demands this key
        # on every motion_* table with a user_id; any other action could block or outlive a deletion.
        reader.need_op(".")
        reader.need("users")
        reader.need_op("(")
        if reader.group() != [("word", "id")] or not reader.accept_words("on", "delete", "cascade"):
            raise _Red("a reference to auth other than auth.users (id) on delete cascade")
        if reader.is_word("on"):
            raise _Red("a second action on the reference to auth.users")
        created.account_key = True
        return ACCOUNT_TABLE
    target = _table_name(reader)
    if target not in created:
        raise _Red("a reference to a table this file did not create")
    if reader.accept_op("("):
        inner = reader.group()
        if len(inner) != 1:
            raise _Red("a reference names one plain column")
        _key(inner[0])
    actions = {}
    while reader.accept("on"):
        event = reader.peek()[1]
        reader.need("delete", "update")
        if event in actions:
            raise _Red("the same reference action twice")
        actions[event] = next((action for action in _ACTIONS if reader.accept_words(*action)), None)
        if actions[event] is None:
            raise _Red("a reference action outside cascade/restrict/no action/set null")
    if actions.get("delete") != ("cascade",):
        created.blocking_reference = True
        return None
    return target


def _column_constraints(reader, created, columns):
    """Returns (the column cannot be null, the tables its references cascade from)."""
    filled, parents = False, set()
    while not reader.done:
        if reader.accept_words("not", "null") or reader.accept_words("primary", "key"):
            filled = True
        elif reader.accept("null") or reader.accept("unique"):
            continue
        elif reader.accept("default"):
            _literal(reader)
        elif reader.accept("check"):
            reader.need_op("(")
            _Check(reader.group(), columns).parse()
        elif reader.accept("references"):
            parents.add(_references(reader, created))
        else:
            raise _Red("a column constraint outside not null / default constant / primary key / unique / check / references")
    return filled, parents - {None}


def _table_constraint(reader, created, columns):
    """Returns (columns this constraint makes not null, foreign key columns, the table they cascade from)."""
    filled, keyed, parent = set(), set(), None
    if reader.accept("constraint"):
        _key(reader.peek())
        reader.index += 1
    primary = reader.accept_words("primary", "key")
    if primary or reader.accept("unique"):
        reader.need_op("(")
        for part in _split_tokens(reader.group()):
            if len(part) != 1 or _key(part[0]) not in columns:
                raise _Red("a key names plain columns of the table")
            if primary:
                filled.add(_key(part[0]))
    elif reader.accept("check"):
        reader.need_op("(")
        _Check(reader.group(), columns).parse()
    elif reader.accept_words("foreign", "key"):
        reader.need_op("(")
        for part in _split_tokens(reader.group()):
            if len(part) != 1 or _key(part[0]) not in columns:
                raise _Red("a foreign key names plain columns of the table")
            keyed.add(_key(part[0]))
        reader.need("references")
        parent = _references(reader, created)
    else:
        raise _Red("a table constraint outside primary key / unique / check / foreign key")
    reader.end()
    return filled, keyed, parent


def _create_table(reader, created, earlier):
    if reader.is_word("if"):
        raise _Red("create table if not exists")
    name = _table_name(reader)
    if name in earlier or name in created:
        raise _Red("create table on a name that already exists")
    if name.lower() in _TYPE_WORDS:
        raise _Red("a table named like a type word (its row type could stand in for a built-in type)")
    reader.need_op("(")
    body = reader.group()
    reader.end()
    elements = [part for part in _split_tokens(body) if part]
    if not elements:
        raise _Red("a table without columns")
    created[name] = False  # visible to its own references; row level security still missing
    is_constraint = lambda part: part[0][0] == "word" and part[0][1] in ("constraint", "primary", "unique", "check", "foreign")  # noqa: E731
    columns = set()
    definitions = []
    for part in elements:
        if is_constraint(part):
            continue
        column_reader = _Reader(part)
        kind, value = column_reader.peek()
        if kind == "word" and value in _RESERVED:
            raise _Red("a keyword used as a column name")
        key = _key((kind, value))
        if key in columns:
            raise _Red("the same column twice")
        columns.add(key)
        definitions.append((key, column_reader))
        column_reader.index += 1
    filled, links = set(), []  # links: (columns of a cascading reference, the table it points to)
    for key, column_reader in definitions:
        _column_type(column_reader)
        not_null, parents = _column_constraints(column_reader, created, columns)
        if not_null:
            filled.add(key)
        links += [({key}, parent) for parent in parents]
    for part in elements:
        if is_constraint(part):
            not_null, keyed, parent = _table_constraint(_Reader(part), created, columns)
            filled |= not_null
            if parent:
                links.append((keyed, parent))
    created.parents[name] = {parent for keyed, parent in links if keyed <= filled}


def _alter_table(reader, created):
    if reader.is_word("if", "only"):
        raise _Red("alter table with if exists / only")
    name = _table_name(reader)
    if reader.accept_words("enable", "row", "level", "security"):
        reader.end()
        if name not in created:
            raise _Red("row level security on a table this file did not create")
        created[name] = True
        return
    if name not in created:
        # Orchestration H-27 add-on 6: a new column on an EXISTING table can shadow an unqualified
        # parameter of an existing function (p_user_id in motion_was_account_deleted), silently.
        raise _Red(
            "add column on an existing table (a new column can shadow an unqualified function parameter; "
            "only a table created in the same file may grow)"
        )
    actions = _split_tokens(reader.tokens[reader.index :])
    for action in actions:
        step = _Reader(action)
        if not step.accept("add"):
            raise _Red("an alter table action other than add column")
        step.accept("column")
        if step.is_word("if"):
            raise _Red("add column if not exists")
        kind, value = step.peek()
        if kind == "word" and value in _RESERVED:
            raise _Red("a keyword used as a column name")
        _key((kind, value))
        step.index += 1
        _column_type(step)
        step.accept("null")
        step.end()


def _create_index(reader):
    if reader.is_word("unique"):
        raise _Red("a unique index is a hidden constraint")
    reader.need("index")
    if reader.is_word("concurrently", "if"):
        raise _Red("create index concurrently / if not exists")
    if not reader.is_word("on"):
        _key(reader.peek())  # an optional plain index name
        reader.index += 1
    reader.need("on")
    if reader.is_word("only"):
        raise _Red("create index on only")
    _table_name(reader)
    if reader.accept("using"):
        if not reader.is_word(*_INDEX_METHODS):
            raise _Red("an index method outside btree/hash/gin/gist/brin")
        reader.index += 1
    reader.need_op("(")
    elements = _split_tokens(reader.group())
    reader.end()
    if not elements or any(len(part) != 1 for part in elements):
        raise _Red("an index on anything but plain column names (expression, order, operator class)")
    for part in elements:
        _key(part[0])


def _revoke(reader, created):
    reader.need("all")
    reader.accept("privileges")
    reader.need("on")
    reader.accept("table")
    name = _table_name(reader)
    reader.need("from")
    roles = []
    while True:
        kind, value = reader.peek()
        if kind != "word":
            raise _Red("a role name was expected")
        roles.append(value)
        reader.index += 1
        if not reader.accept_op(","):
            break
    reader.end()
    if sorted(roles) != ["anon", "authenticated"]:
        raise _Red("revoke from anything but exactly anon, authenticated")
    if name not in created:
        raise _Red("revoke on a table this file did not create")
    created.revoked.add(name)


def _grant(reader, created):
    """O2-081: select/insert/update/delete on a table of this file, to service_role and nobody else."""
    while True:
        if not reader.is_word("select", "insert", "update", "delete"):
            raise _Red("a grant other than select, insert, update, delete")
        reader.index += 1
        if not reader.accept_op(","):
            break
    reader.need("on")
    reader.accept("table")
    name = _table_name(reader)
    reader.need("to")
    reader.need("service_role")
    reader.end()
    if name not in created:
        raise _Red("grant on a table this file did not create")


def _judge(tokens, created, earlier):
    """None when the statement is one of the four permitted forms, else why not."""
    reader = _Reader(tokens)
    try:
        if reader.accept("create"):
            if reader.accept("table"):
                _create_table(reader, created, earlier)
            elif reader.is_word("index", "unique"):
                _create_index(reader)
            else:
                raise _Red("a create statement other than table / index")
        elif reader.accept("alter"):
            if not reader.accept("table"):
                raise _Red("an alter statement other than alter table")
            _alter_table(reader, created)
        elif reader.accept("revoke"):
            _revoke(reader, created)
        elif reader.accept("grant"):
            _grant(reader, created)
        else:
            raise _Red("statement is not one of the four permitted forms")
    except _Red as red:
        return str(red)
    return None


def _coarse_labels(text, earlier):
    """Labels of what a NEW migration does that the K-1 rule does not permit. ValueError: unreadable."""
    return _judge_file(text, earlier)[0]


def _judge_file(text, earlier):
    """(labels of `_coarse_labels`, the `_Created` tables of the file). ValueError: unreadable."""
    tokens = _lex(text)
    statements, current = [], []
    for token in tokens:
        if token == ("op", ";"):
            if current:
                statements.append(current)
            current = []
        else:
            current.append(token)
    if current:
        statements.append(current)
    labels = []

    def add(label):
        if label not in labels:
            labels.append(label)

    created = _Created()
    for statement in statements:
        reason = _judge(statement, created, earlier)
        if reason:
            masked = _join_tokens(statement)
            named = [label for label, pattern in _DESTRUCTIVE if re.match(pattern, masked, re.S)]
            for label in named:
                add(label)
            add(reason)
    if created.account_key and created.blocking_reference:
        add("a reference without on delete cascade in a file that hangs on auth.users (it can block an account deletion)")
    for table, enabled in created.items():
        if not enabled:
            add(f"create table {table} without enable row level security")
    return labels, created


def _stamp(migration):
    return migration.name.split("_", 1)[0]


def _new_migrations(root, manifest):
    baseline = manifest["migration_baseline"]
    return [m for m in _migrations(root) if _stamp(m) > baseline]


def baseline_hashes(root, baseline):
    """name -> sha256 of every migration at or before the baseline stamp."""
    return {
        m.name: hashlib.sha256(m.read_bytes()).hexdigest()
        for m in _migrations(root)
        if _stamp(m) <= baseline
    }


def check_baseline_migrations(root, manifest):
    """Applied migrations are immutable: edit, delete or a backdated file is red."""
    baseline = manifest["migration_baseline"]
    listed = manifest["baseline_migrations"]
    present = {m.name: m for m in _migrations(root)}
    problems = []
    for name, digest in sorted(listed.items()):
        if name.split("_", 1)[0] > baseline:
            problems.append(f"baseline listing names {name}, which is newer than the baseline {baseline}")
        elif name not in present:
            problems.append(f"baseline migration {name} is missing")
        elif hashlib.sha256(present[name].read_bytes()).hexdigest() != digest:
            problems.append(f"baseline migration {name} changed after it was applied (migrations are immutable)")
    for name, migration in sorted(present.items()):
        if _stamp(migration) <= baseline and name not in listed:
            problems.append(
                f"migration {name} is at or before the baseline stamp {baseline} but not in the baseline listing "
                "(backdated or unregistered)"
            )
    return problems


def check_new_migrations(root, manifest):
    """No in-file escape: a comment cannot excuse a statement outside the four permitted forms."""
    problems = []
    baseline = manifest["migration_baseline"]
    earlier = set()  # names every older migration (baseline included) created
    for migration in _migrations(root):
        text = migration.read_text(encoding="utf-8")
        try:
            statements = _statements(text)
            labels = [] if _stamp(migration) <= baseline else _coarse_labels(text, frozenset(earlier))
        except ValueError as error:
            if _stamp(migration) > baseline:
                problems.append(
                    _new_migration_problem(migration.name, [f"unreadable under the narrow SQL grammar ({error})"])
                )
            continue
        earlier |= {name for _, name in _created_names(statements)}
        if labels:
            problems.append(_new_migration_problem(migration.name, labels))
    return problems


def check_new_tables(root, manifest):
    """Founder's DECISION 2026-12-22 10:44 (O2-081): a new table is server-only and dies with the account.

    Server only: no accepted statement can give a client role a right, and `revoke all ... from anon,
    authenticated` takes the platform's default rights away. With the account: a cascading reference
    on columns that cannot be null leads to auth.users, directly or over tables of the same file.
    """
    problems = []
    earlier = set()
    for migration in _migrations(root):
        text = migration.read_text(encoding="utf-8")
        try:
            names = {name for _, name in _created_names(_statements(text))}
            is_new = _stamp(migration) > manifest["migration_baseline"]
            created = _judge_file(text, frozenset(earlier))[1] if is_new else _Created()
        except ValueError:
            continue  # check_new_migrations reports an unreadable new file
        earlier |= names
        bound = created.deleted_with_account()
        for table in created:
            missing = []
            if table not in created.revoked:
                missing.append("not server-only: no `revoke all ... from anon, authenticated`")
            if table not in bound:
                missing.append(
                    "not deleted with the account: no not-null column that references auth.users (id) "
                    "on delete cascade, directly or over a table of this file"
                )
            if missing:
                problems.append(
                    f"new migration {migration.name} creates table {table}: {'; '.join(missing)} "
                    f"({K1_DECISION}; founder's decision of 2026-12-22, docs/85-GERIYE-UYUM-KAPISI.md)"
                )
    return problems


def _new_migration_problem(name, labels):
    return (
        f"new migration {name} is destructive or not on the allow-list ({'; '.join(labels)}); "
        "only the four K-1 forms pass (create table with RLS / add nullable column / plain index / "
        "RLS+revoke+service_role grant on a new table; fail-closed). An unrecognised or ambiguous statement, a "
        "deliberate break or a wider list needs an Orchestration decision and a separate PR that "
        f"carries the baseline ({K1_DECISION}; docs/85-GERIYE-UYUM-KAPISI.md)"
    )


def pin_is_ancestor(repo, sha):
    result = subprocess.run(
        ["git", "-C", str(repo), "merge-base", "--is-ancestor", sha, "HEAD"],
        capture_output=True,
        text=True,
    )
    return result.returncode == 0


def check_pins(root, manifest):
    problems = []
    for entry in manifest["frozen"]:
        if not pin_is_ancestor(root, entry["pin"]):
            problems.append(
                f"frozen app '{entry['app']}' pin {entry['pin'][:7]} is not an ancestor of HEAD "
                "(history rewritten or shallow checkout)"
            )
    return problems


def load_manifest(root, path=None):
    manifest_path = Path(path) if path else Path(root) / MANIFEST_RELATIVE
    return json.loads(manifest_path.read_text(encoding="utf-8"))


def check_not_vacuous(root, manifest):
    """A gate that checks nothing looks exactly like a gate that passes."""
    problems = []
    if manifest.get("schema") != 1:
        problems.append("manifest schema is not 1")
    frozen = manifest.get("frozen") or []
    if not frozen:
        problems.append("manifest lists no frozen app")
    for entry in frozen:
        if not re.fullmatch(r"[0-9a-f]{40}", str(entry.get("pin", ""))):
            problems.append(f"frozen app '{entry.get('app')}' has no full 40-hex pin")
        used = entry.get("used_types") or {}
        if not used or not all(used.values()):
            problems.append(f"frozen app '{entry.get('app')}' lists no used type")
    contract = manifest.get("server_contract") or {}
    for key in ("tables", "rpcs", "edge_functions"):
        if not contract.get(key):
            problems.append(f"server_contract.{key} is empty")
    if not re.fullmatch(r"[0-9]{14}", str(manifest.get("migration_baseline", ""))):
        problems.append("migration_baseline is not a 14-digit migration version")
    listing = manifest.get("baseline_migrations")
    if not isinstance(listing, dict) or not listing:
        problems.append("baseline_migrations is empty, applied migrations would not be pinned")
    elif not all(re.fullmatch(r"[0-9a-f]{64}", str(digest)) for digest in listing.values()):
        problems.append("baseline_migrations holds a value that is not a sha256")
    if not _migrations(root):
        problems.append("no migration file found, the server contract checked nothing")
    if not declared_types(root):
        problems.append("no Core package found, the type surface checked nothing")
    return problems


def check_expected_apps(manifest):
    """The manifest must list exactly the four frozen apps (see EXPECTED_APPS)."""
    listed = sorted(str(entry.get("app")) for entry in manifest.get("frozen") or [])
    if listed != sorted(EXPECTED_APPS):
        return [f"manifest lists frozen apps {listed}, the gate expects {sorted(EXPECTED_APPS)}"]
    return []


def check_manifest_floor(manifest):
    """The manifest may grow, never shrink (MIN_* above): a smaller manifest checks less and looks green."""
    problems = []
    for entry in manifest.get("frozen") or []:
        app = str(entry.get("app"))
        distinct = set()
        for package, names in (entry.get("used_types") or {}).items():
            if len(names) != len(set(names)):
                problems.append(f"manifest floor: frozen app '{app}' lists a name twice in {package}")
            distinct |= {(package, name) for name in names}
        # DISTINCT names count: one name repeated up to the floor must not satisfy it
        if app in MIN_USED_TYPES and len(distinct) < MIN_USED_TYPES[app]:
            problems.append(
                f"manifest floor: frozen app '{app}' lists {len(distinct)} distinct used names, the floor is "
                f"{MIN_USED_TYPES[app]} (a shrinking manifest is an {K1_DECISION})"
            )
    count = len(manifest.get("baseline_migrations") or {})
    if count < MIN_BASELINE_MIGRATIONS:
        problems.append(f"manifest floor: baseline lists {count} migrations, the floor is {MIN_BASELINE_MIGRATIONS}")
    contract = manifest.get("server_contract") or {}
    for key, floor in MIN_SERVER_CONTRACT.items():
        listed = contract.get(key) or []
        if len(listed) != len(set(listed)):
            problems.append(f"manifest floor: server_contract.{key} lists a name twice")
        if len(set(listed)) < floor:
            problems.append(
                f"manifest floor: server_contract.{key} lists {len(set(listed))} distinct names, the floor is {floor}"
            )
    return problems


SHADOW_FOLDERS = ("tools/tests", "tools/consumer_contract")


def check_shadowing(root):
    """A file or folder named like a standard-library module, in a folder Python puts on sys.path.

    `unittest discover -s tools/tests` makes that folder sys.path[0]: a `hashlib.py` there replaces the
    standard module for the gate's own test (review #7 A1). The gate itself runs with `python3 -I`.
    """
    names = getattr(sys, "stdlib_module_names", None)
    if names is None:
        return ["shadowing check: this Python has no sys.stdlib_module_names (needs 3.10 or newer)"]
    problems = []
    for relative in SHADOW_FOLDERS:
        folder = Path(root) / relative
        if not folder.is_dir():
            continue
        for entry in sorted(folder.iterdir()):
            stem = entry.name.split(".")[0]
            if stem in names and (entry.is_dir() or entry.suffix in (".py", ".pyc", ".pyw", ".pyd", ".so")):
                problems.append(
                    f"shadowing: {relative}/{entry.name} is named like the standard-library module '{stem}' "
                    f"and would replace it when this folder is on sys.path"
                )
    return problems


# Exact text (comments and blank lines aside) of everything that decides how the consumer-contract
# job runs: the workflow header (name, trigger, concurrency, permissions) and the job itself. Not a key list:
# a key list misses quoted keys, flow style, continuation lines (review #8 E1) and anything around
# the job such as top-level `defaults:`/`env:` or a checkout `ref:` (E2). Changing a pinned action
# or a command is a gate change (docs/85: ci.yml is a protected file).
CI_JOB_HEADER = "  consumer-contract:"
CI_TOP_KEYS = ["name", "on", "concurrency", "permissions", "jobs"]
CI_PREAMBLE = [
    "name: ci",
    "on:",
    "  push:",
    '    branches: ["main"]',
    "  pull_request:",
    "concurrency:",
    "  group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}",
    "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
    "permissions:",
    "  contents: read",
]
CI_JOB = [
    CI_JOB_HEADER,
    "    name: Geriye uyum kapısı (donuk dört uygulama, OST-CORE-004)",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
    "        with:",
    "          persist-credentials: false",
    "          fetch-depth: 0",
    "      - uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0",
    "        with:",
    '          python-version: "3.12"',
    "      - name: Kapının kendisi çalışıyor mu (kasıtlı kırıcı değişiklikte kırmızı)",
    "        run: python3 -I -m unittest discover -s tools/tests -p test_consumer_contract.py -v",
    "      - name: Donuk uygulamaların tip yüzeyi, sunucu sözleşmesi ve yeni migration'lar",
    "        run: python3 -I tools/consumer_contract/contract_check.py --check-pins",
]


def _yaml_code(text):
    """Non-blank, non-comment lines, trailing space removed."""
    return [line.rstrip() for line in text.splitlines() if line.strip() and not line.lstrip().startswith("#")]


def check_ci_workflow(text):
    """ci.yml: header and consumer-contract job are exactly CI_PREAMBLE / CI_JOB, nothing else is top-level.

    The gate is stdlib-only (no YAML parser), so it compares text: comment and blank lines are ignored,
    every other line of the pinned parts must match, the top-level keys are exactly CI_TOP_KEYS (once each,
    in that order), and the job header occurs once (review #7 A2, #8 E1/E2).
    """
    code = _yaml_code(text)
    problems = []
    keys = [line.split(":", 1)[0] for line in code if not line[0].isspace()]
    if keys != CI_TOP_KEYS:
        problems.append(f"ci.yml: top-level keys are {keys}, they must be exactly {CI_TOP_KEYS}")
    head = code[: code.index("jobs:")] if "jobs:" in code else code
    if head != CI_PREAMBLE:
        problems.append("ci.yml: the workflow header (name, on, concurrency, permissions) is not the pinned text")
    starts = [i for i, line in enumerate(code) if line == CI_JOB_HEADER]
    if len(starts) != 1:
        return problems + [f"ci.yml: the job `{CI_JOB_HEADER.strip()}` is missing or defined twice"]
    job = [code[starts[0]]]
    for line in code[starts[0] + 1 :]:
        if len(line) - len(line.lstrip()) <= len(CI_JOB_HEADER) - len(CI_JOB_HEADER.lstrip()):
            break
        job.append(line)
    if job != CI_JOB:
        runs = [line.strip() for line in job if line.strip().lstrip("- ").startswith("run:")]
        problems.append(
            "ci.yml: the consumer-contract job is not the pinned text (it must run exactly the two "
            f"`python3 -I` gate commands, nothing around them); its run lines: {runs}"
        )
    return problems


def summary(root, manifest):
    types = {(p, n) for e in manifest["frozen"] for p, v in e["used_types"].items() for n in v}
    contract = manifest["server_contract"]
    return (
        f"{len(manifest['frozen'])} frozen apps, {len(types)} used types, "
        f"{len(contract['tables'])} tables, {len(contract['rpcs'])} rpcs, "
        f"{len(contract['edge_functions'])} edge functions, "
        f"{len(_migrations(root))} migrations ({len(_new_migrations(root, manifest))} new)"
    )


def run_all(root, manifest, pins=False):
    problems = check_not_vacuous(root, manifest)
    if problems:
        return problems
    problems = check_surface(root, manifest)
    problems += check_server_contract(root, manifest)
    problems += check_baseline_migrations(root, manifest)
    problems += check_new_migrations(root, manifest)
    problems += check_new_tables(root, manifest)
    if pins:
        problems += check_pins(root, manifest)
    return problems


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", default=str(Path(__file__).resolve().parents[2]))
    parser.add_argument("--manifest")
    parser.add_argument("--check-pins", action="store_true")
    args = parser.parse_args(argv)
    try:
        manifest = load_manifest(args.root, args.manifest)
        problems = check_expected_apps(manifest) + check_manifest_floor(manifest)
        problems += run_all(Path(args.root), manifest, pins=args.check_pins)
        # The tree THIS gate file lives in (not --root, which tests point at scratch trees): its own
        # folders must not shadow the standard library and its CI job must run the two commands.
        own = Path(__file__).resolve().parents[2]
        problems += check_shadowing(own)
        workflow = own / ".github" / "workflows" / "ci.yml"
        if workflow.is_file():
            problems += check_ci_workflow(workflow.read_text(encoding="utf-8"))
        else:
            problems.append("ci.yml: .github/workflows/ci.yml is missing, nothing runs the gate")
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        print(f"FAIL: manifest or tree unreadable ({type(error).__name__}: {error})")
        return 1
    for problem in problems:
        print(f"FAIL: {problem}")
    if problems:
        print(f"consumer contract: {len(problems)} violation(s)")
        return 1
    print(f"consumer contract OK: {summary(Path(args.root), manifest)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
