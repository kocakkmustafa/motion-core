"""What the kit installs, read from the tree each time.

New migrations and functions need no change here: every file in
supabase/migrations goes in, in the order of its version, and every folder in
supabase/functions with an index.ts is a function.
"""
from __future__ import annotations

import hashlib
import json
import re
import tomllib
from dataclasses import dataclass
from pathlib import Path

from target import Refusal

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
MIGRATION = re.compile(r"([0-9]{14})_([a-z0-9_]+)\.sql")
# Comments, texts, quoted names and dollar-quoted bodies: what stands in them is no statement.
QUOTED = re.compile(r"""--[^\n]*|/\*.*?\*/|\be'(?:[^'\\]|\\.|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|(\$\w*\$).*?\1""",
                    re.I | re.S)
# A file that ends its own transaction would leave half of itself behind.
OWN_TRANSACTION = re.compile(
    r"(?:^|;)\s*(?:begin|commit|end|abort|rollback|start\s+transaction|prepare\s+transaction)\b", re.I)
IMPORT = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}/[^"']+)["']""")
NAMES_SETTING = re.compile(r"""\bconst\s+\w+\s*=\s*["'](MOTION_[A-Z0-9_]+)["']""")
READS_SETTING = re.compile(r"""(?:\benv(?:\.get)?|\bget|\brequiredEnv|\bread)\(\s*["'](MOTION_[A-Z0-9_]+)["']""")


@dataclass(frozen=True)
class Migration:
    version: str
    name: str
    sql: str

    @property
    def md5(self) -> str:
        return hashlib.md5(self.sql.encode()).hexdigest()


@dataclass(frozen=True)
class Function:
    slug: str
    verify_jwt: bool
    entrypoint: str
    files: dict[str, bytes]

    @property
    def metadata(self) -> dict[str, object]:
        return {"name": self.slug, "entrypoint_path": self.entrypoint,
                "verify_jwt": self.verify_jwt}


def migrations(root: Path = ROOT) -> list[Migration]:
    found: dict[str, Migration] = {}
    for path in sorted((root / "supabase/migrations").iterdir()):
        if path.name.startswith("."):
            continue
        match = MIGRATION.fullmatch(path.name)
        if not match:
            raise Refusal(f"not a migration file name: {path.name}")
        version, name = match.groups()
        if version in found:
            raise Refusal(f"two migrations have the version {version}")
        sql = path.read_text(encoding="utf-8")
        if OWN_TRANSACTION.search(QUOTED.sub(" ", sql)):
            raise Refusal(f"{path.name} opens or ends a transaction of its own")
        found[version] = Migration(version, name, sql)
    if not found:
        raise Refusal("no migration found")
    return [found[version] for version in sorted(found)]


def fingerprint(files: list[Migration]) -> str:
    """Ties a list of the schema to the migrations it was made from."""
    text = "".join(f"{m.version}_{m.name} {m.md5}\n" for m in files)
    return hashlib.sha256(text.encode()).hexdigest()


def config(root: Path = ROOT) -> dict:
    with open(root / "supabase/config.toml", "rb") as handle:
        return tomllib.load(handle)


def functions(root: Path = ROOT) -> list[Function]:
    """Every function with exactly the files it imports, over all levels."""
    settings = config(root).get("functions", {})
    base = root.resolve()
    result = []
    for entry in sorted((base / "supabase/functions").glob("*/index.ts")):
        slug = entry.parent.name
        if not re.fullmatch(r"motion-[a-z0-9-]+", slug):
            raise Refusal(f"not a function name of this family: {slug}")
        files: dict[str, bytes] = {}
        waiting = [entry]
        while waiting:
            path = waiting.pop()
            name = path.relative_to(base).as_posix()
            if name in files:
                continue
            files[name] = path.read_bytes()
            if path.suffix not in (".ts", ".js", ".mjs"):
                continue
            for target in IMPORT.findall(files[name].decode("utf-8")):
                other = (path.parent / target).resolve()
                if not other.is_file() or base / "supabase/functions" not in other.parents:
                    raise Refusal(f"{name} imports a file that is not there: {target}")
                waiting.append(other)
        result.append(Function(slug, settings.get(slug, {}).get("verify_jwt", True) is not False,
                               entry.relative_to(base).as_posix(), files))
    if not result:
        raise Refusal("no function found")
    return result


def settings() -> dict[str, dict]:
    return json.loads((HERE / "settings.v1.json").read_text(encoding="utf-8"))["settings"]


def unlisted_settings(all_functions: list[Function]) -> list[str]:
    """Settings the code reads and settings.v1.json does not know. They are left
    unset, and the read-back is red when one of them is set."""
    used: set[str] = set()
    for function in all_functions:
        for content in function.files.values():
            text = content.decode("utf-8")
            used.update(READS_SETTING.findall(text))
            used.update(NAMES_SETTING.findall(text))
    return sorted(used - set(settings()))


def sign_in_settings(root: Path = ROOT) -> dict[str, object]:
    """The sign-in settings that the apps need, from supabase/config.toml, to
    compare with; the kit does not write them. Only
    the return addresses of the apps, not the ones of a local web server."""
    auth = config(root)["auth"]
    addresses = [a for a in auth["additional_redirect_urls"] if not a.startswith("http")]
    return {
        "uri_allow_list": ",".join(addresses),
        "password_min_length": auth["minimum_password_length"],
        "external_anonymous_users_enabled": auth["enable_anonymous_sign_ins"],
        "mailer_autoconfirm": not auth["email"]["enable_confirmations"],
        "disable_signup": not auth["enable_signup"],
    }
