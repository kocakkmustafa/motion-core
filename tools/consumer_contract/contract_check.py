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
  3. a NEW migration (newer than the manifest baseline) contains a destructive
     statement. There is NO in-file escape: a deliberate break is a ticket, an
     Orchestration decision and a separate PR that moves the gate baseline.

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


def _strip_dart_comments(text):
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    return re.sub(r"(?m)^[ \t]*//.*$", "", text)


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
        if c.isspace():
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


def mask_sql(text):
    """The migration as one lower-case string where nothing executable hides in comments or quotes.

    Tokens are joined by single spaces (none around `.` or before `;`), so `public.motion_profiles`
    stays whole. Raises ValueError for an unterminated string, comment or quote.
    """
    out, previous = [], None
    for _, value in _lex(text):
        if out and value not in (".", ";") and previous != ".":
            out.append(" ")
        out.append(value)
        previous = value
    return "".join(out)


def _statements(text):
    return [s.strip() for s in mask_sql(text).split(";") if s.strip()]


def _declared_in_file(path):
    code = _strip_dart_comments(path.read_text(encoding="utf-8"))
    return (
        set(_DECL.findall(code))
        | set(_DECL_EXTENSION.findall(code))
        | set(_DECL_SYMBOL.findall(code))
    )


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
        show = re.search(r"\bshow\b([^;]*?)(?:\bhide\b|$)", combinators)
        hide = re.search(r"\bhide\b([^;]*?)(?:\bshow\b|$)", combinators)
        if show:
            exported &= set(re.findall(r"\w+", show.group(1)))
        if hide:
            exported -= set(re.findall(r"\w+", hide.group(1)))
        names |= exported
    return names


def declared_types(root):
    """package -> public type names reachable from lib/*.dart barrels."""
    result = {}
    for package in sorted((Path(root) / "packages").glob("*")):
        lib = package / "lib"
        if not lib.is_dir():
            continue
        names = set()
        for barrel in sorted(lib.glob("*.dart")):
            names |= _library_names(barrel, set())
        result[package.name] = names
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


# Statement-level (masked SQL, split on top-level `;`). Every `drop` is a break,
# including policy/index/trigger: the contract only grows.
_DESTRUCTIVE = (
    ("drop", r"drop\b"),
    ("rename", r"alter\b.*\brename\b"),
    ("alter table drop", r"alter\s+table\b.*\bdrop\b"),
    # `alter [column] c type t` / `alter c set data type t`, also after `if exists` and next to other actions.
    ("column type change", r"alter\s+table\b.*\balter\s+(?:column\s+)?\S+\s+(?:set\s+data\s+)?type\b"),
    ("set not null", r"alter\s+table\b.*\bset\s+not\s+null\b"),
    ("disable row level security", r"alter\s+table\b.*\b(?:disable|no\s+force)\s+row\s+level\s+security\b"),
    ("detach partition", r"alter\s+table\b.*\bdetach\s+partition\b"),
    ("set schema", r"alter\b.*\bset\s+schema\b"),
    ("delete", r"delete\s+from\b"),
    ("merge", r"merge\b"),
    ("truncate", r"truncate\b"),
    ("dynamic sql (do/execute)", r"(?:do|execute)\b"),
    # Tightening that drops nothing but breaks a client: always red, on any object.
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


_REVOKE = re.compile(r"revoke\b(.*?)\bon\s+(.*?)\s+from\b", re.S)
_REVOKE_KIND = re.compile(r"^(?:table|function|procedure|routine|sequence|type|domain)\b\s*")


def _revoke_hits_existing(stmt, created):
    """True when a revoke touches anything this migration did not itself create."""
    match = _REVOKE.match(stmt)
    if not match:
        return True  # role revoke / unparsable: not provably on a new object
    target = match.group(2).strip()
    if re.match(r"all\s+\w+\s+in\s+schema\b", target):
        return True
    if re.match(r"(?:schema|database|language|foreign|large|tablespace|parameter)\b", target):
        return True
    target = _REVOKE_KIND.sub("", target)
    names = _split_top_level(target)
    return not names or any(_norm_name(n) not in created for n in names)


_CONSTRAINT_ACTION = re.compile(r"add\s+(?:constraint\b|check\b|unique\b|primary\s+key\b|foreign\s+key\b|exclude\b)")
_ADD_COLUMN = re.compile(
    r"add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?(\"[A-Za-z0-9_]+\"|[A-Za-z_][A-Za-z0-9_$]*)\s*(.*)", re.S
)


def _column_gets_a_value(rest):
    """A NOT NULL column is safe for old rows and old writers only with a non-null default or a generated value."""
    return bool(
        re.search(r"\bdefault\s+(?!null\b|\()", rest)
        or re.match(r"(?:small|big)?serial\b", rest)
        or re.search(r"\bgenerated\s+always\s+as\b.*\bstored\b", rest, re.S)
        or re.search(r"\bgenerated\s+(?:always|by\s+default)\s+as\s+identity\b", rest)
    )


def _alter_table_problem(table, body, created):
    """Why an ALTER TABLE is not additive, or None. A table this migration created may grow freely.

    Keywords are read on the text with quoted names blanked, so a column called "default" is a name.
    """
    mine = table in created
    for action in _split_top_level(_plain(body)):
        if mine and re.match(r"(?:enable|force)\s+row\s+level\s+security$", action):
            continue
        if not re.match(r"add\s", action):
            return f"alter table action `{action[:30]}` is not an addition"
        if mine:
            continue
        if _CONSTRAINT_ACTION.match(action):
            return "constraint on an existing table"
        column = _ADD_COLUMN.match(action)
        if not column:
            return f"alter table action `{action[:30]}` is not an added column"
        rest = column.group(2)
        if re.search(r"\b(?:check|unique|primary\s+key|exclude)\b", rest):
            return "inline constraint on a column added to an existing table"
        if re.search(r"\bnot\s+null\b", rest) and not _column_gets_a_value(rest):
            return "NOT NULL column without a value on an existing table"
    return None


def _not_allowed(stmt, created, earlier):
    """None when the statement is on the allow-list, else why not (H-27 add-on 3).

    The list is SHORT on purpose and fail-closed: anything not recognised here
    is red, whatever it does. Widening it is a gate change (ticket, Orchestration
    decision, separate PR). `created`: objects this migration created so far;
    `earlier`: objects older migrations created.
    """
    new = lambda name: name not in earlier and name not in created  # noqa: E731
    plain = _plain(stmt)  # keywords are read here, names above
    # `if not exists` is red everywhere: when the name is already there it silently does nothing and
    # whatever follows (a trigger, an insert, a revoke) lands on an object the gate never saw.
    match = re.match(r"create\s+table\s+(?!if\s+not\s+exists\b)(" + _NAME + r")\s*\(", stmt)
    if match:
        if re.search(r"\binherits\b|\bpartition\s+of\b", plain):
            return "table inheritance: the child rows show up in the parent's selects"
        return None if new(_norm_name(match.group(1))) else "create table on an existing name"
    match = re.match(r"alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(" + _NAME + r")\s+(.*)", stmt, re.S)
    if match:
        return _alter_table_problem(_norm_name(match.group(1)), match.group(2), created)
    match = re.match(
        r"create\s+(unique\s+)?index\s+(?:concurrently\s+)?(?:" + _NAME + r"\s+)?on\s+(?:only\s+)?("
        + _NAME + r")",
        stmt,
    )
    if match:
        if match.group(1) and _norm_name(match.group(2)) not in created:
            return "unique index on an existing table"
        return None
    if re.match(r"create\s+or\s+replace\b", stmt):
        # Not even for a new name: the migrations cannot see what the platform or the dashboard
        # created (auth.uid, public.handle_new_user), so `or replace` could overwrite it.
        return "create or replace is not allowed (use plain create with a new name)"
    match = re.match(r"create\s+(?:function|procedure)\s+(" + _NAME + r")\s*\(", stmt)
    if match:
        if re.search(r"\bbegin\s+atomic\b", plain):
            return "SQL-standard function body (begin atomic) is runtime logic the gate cannot read"
        return None if new(_norm_name(match.group(1))) else "create function on an existing name"
    match = re.match(r"create\s+(?:constraint\s+)?trigger\s+" + _NAME + r"\s+.*?\bon\s+(" + _NAME + r")", stmt, re.S)
    if match:
        return None if _norm_name(match.group(1)) in created else "trigger on an existing table"
    if re.match(r"create\s+policy\s+" + _NAME + r"\s+on\s+" + _NAME, stmt):
        return "restrictive policy" if re.search(r"\bas\s+restrictive\b", plain) else None
    if re.match(r"grant\b", stmt) or re.match(r"comment\s+on\b", stmt):
        return None
    if stmt.startswith("revoke"):
        return "revoke on an object this migration did not create" if _revoke_hits_existing(stmt, created) else None
    match = re.match(r"insert\s+into\s+(?:only\s+)?(" + _NAME + r")", stmt)
    if match:
        return None if _norm_name(match.group(1)) in created else "insert into an existing table"
    match = re.match(r"create\s+(?:sequence|type)\s+(?!if\s+not\s+exists\b)(" + _NAME + r")", stmt)
    if match:
        return None if new(_norm_name(match.group(1))) else "create on an existing name"
    match = re.match(r"alter\s+sequence\s+(?!if\s+exists\b)(" + _NAME + r")\s+(.*)", stmt, re.S)
    if match:
        if re.search(r"\b(?:rename|owner|set\s+schema)\b", plain):
            return "alter sequence rename/owner/set schema"
        return None if _norm_name(match.group(1)) in created else "alter sequence on an existing sequence"
    return "statement is not on the allow-list"


def _call_pattern(name):
    """Regex for `name(` as a call: bare, `public.`-qualified or quoted; never a longer name."""
    parts = [r"\"?" + re.escape(part) + r"\"?" for part in name.split(".")]
    pattern = r"\s*\.\s*".join(parts)
    if len(parts) == 1:
        pattern = r"(?:\"?public\"?\s*\.\s*)?" + pattern
    return re.compile(r"(?<![\w$.\"])" + pattern + r"\s*\(")


def _runs_at_migration_time(stmt, functions, triggered):
    """Why an otherwise allowed statement would run logic during the migration, or None.

    A function this migration created must not appear in any other expression (default, check,
    generated, index, policy, insert values): those evaluate it now or on the first client write.
    Only create/grant/revoke/comment statements may name it, and a trigger may `execute function` it.
    An insert into a table that already has a trigger from this migration fires that trigger now.
    """
    if re.match(r"(?:create\s+(?:function|procedure)\b|grant\b|revoke\b|comment\s+on\b)", stmt):
        return None
    body = stmt
    if re.match(r"create\s+(?:constraint\s+)?trigger\b", stmt):
        body = re.sub(r"\bexecute\s+(?:function|procedure)\s+" + _NAME + r"\s*\([^)]*\)", " ", stmt)
    for name in sorted(functions):
        if _call_pattern(name).search(body):
            return f"uses the function {name} that this migration creates (it would run now or on the first write)"
    insert = re.match(r"insert\s+into\s+(?:only\s+)?(" + _NAME + r")", stmt)
    if insert and _norm_name(insert.group(1)) in triggered:
        return "insert into a table whose trigger this migration creates (the trigger would fire now)"
    return None


def _destructive_labels(root, manifest, statements, earlier_created=frozenset()):
    """Labels of what a NEW migration breaks. `earlier_created`: objects earlier migrations created."""
    labels = []

    def add(label):
        if label not in labels:
            labels.append(label)

    created = set()  # objects this migration creates for the first time, as of the current statement
    functions = set()  # functions/procedures this migration creates: they must not run during it
    triggered = set()  # tables of this migration that already have a trigger: an insert would run it
    creations = {}
    for index, name in _created_names(statements):
        creations.setdefault(index, []).append(name)
    for index, stmt in enumerate(statements):
        try:
            reason = _not_allowed(stmt, created, earlier_created)
            if reason is None:
                reason = _runs_at_migration_time(stmt, functions, triggered)
        except ValueError as error:
            reason = f"unreadable statement ({error})"
        if reason:
            # The old deny-list names what a statement does; the allow-list decides.
            named = [label for label, pattern in _DESTRUCTIVE if re.match(pattern, stmt, re.S)]
            for label in named or [reason]:
                add(label)
            if named and reason != "statement is not on the allow-list":
                add(reason)
        # Created for the first time HERE only if no earlier migration created it too
        # (`create or replace` of an old contract function does not make it new).
        for name in creations.get(index, []):
            if name not in earlier_created:
                created.add(name)
        if re.match(r"create\s+(?:function|procedure)\b", stmt):
            functions.update(name for name in creations.get(index, []) if name not in earlier_created)
        trigger = re.match(r"create\s+(?:constraint\s+)?trigger\s+" + _NAME + r"\s+.*?\bon\s+(" + _NAME + r")", stmt, re.S)
        if trigger:
            triggered.add(_norm_name(trigger.group(1)))
    return labels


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
    """No in-file escape: a comment cannot excuse a destructive statement."""
    problems = []
    baseline = manifest["migration_baseline"]
    earlier = set()  # names every older migration (baseline included) created
    for migration in _migrations(root):
        try:
            statements = _statements(migration.read_text(encoding="utf-8"))
        except ValueError as error:
            if _stamp(migration) > baseline:
                labels = [f"unreadable under the narrow SQL grammar ({error})"]
                problems.append(_new_migration_problem(migration.name, labels))
            continue
        if _stamp(migration) <= baseline:
            earlier |= {name for _, name in _created_names(statements)}
            continue
        labels = _destructive_labels(root, manifest, statements, frozenset(earlier))
        earlier |= {name for _, name in _created_names(statements)}
        if labels:
            problems.append(_new_migration_problem(migration.name, labels))
    return problems


def _new_migration_problem(name, labels):
    return (
        f"new migration {name} is destructive or not on the allow-list ({', '.join(labels)}); "
        "only the listed additive forms pass (fail-closed). An unrecognised or ambiguous statement, a "
        "deliberate break or a wider list needs a ticket, an Orchestration decision and a separate PR "
        "(docs/85-GERIYE-UYUM-KAPISI.md)"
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
        problems = check_expected_apps(manifest) + run_all(Path(args.root), manifest, pins=args.check_pins)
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
