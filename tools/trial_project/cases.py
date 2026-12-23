"""The cases of package C (O2-106 to O2-109) and what the server must hold.

`cases.v1.json` names for each case the made-up accounts, the steps, what the
screen says and the stages at which `trial_project.py look` compares the server.
Only reads: one SELECT over accounts of the kit, never over anybody else.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import people
from target import Refusal

FILE = Path(__file__).resolve().parent / "cases.v1.json"
# What the server holds of an account that signed up and did nothing else. A
# stage names only what differs. A list in place of a value: each of them counts.
FRESH: dict[str, Any] = {
    "account": True, "receipt": False, "age_stated": True, "restricted": False,
    "consent": "none", "membership": "none", "lessons": 0, "deleted_lessons": 0}


def load() -> dict[str, Any]:
    return json.loads(FILE.read_text(encoding="utf-8"))


def ids() -> dict[str, str]:
    """`O2-107/buy-apple` and so on: every named account of the kit."""
    return {f"{row}/{name}": people.account_id(row, n)
            for row, names in people.GROUPS.items() for n, (name, _) in enumerate(names, 1)}


def find(case_id: str) -> dict[str, Any]:
    for case in load()["cases"]:
        if case["id"] == case_id:
            return case
    raise Refusal("this case is not in cases.v1.json; `cases` lists them")


def stage(case: dict[str, Any], name: str) -> dict[str, dict[str, Any]]:
    """Account of the kit -> what it must hold at this stage."""
    if not case["stages"]:
        raise Refusal(f"{case['id']} has no made-up account: only the screen is looked at")
    if name not in case["stages"]:
        raise Refusal(f"{case['id']} has the stages {', '.join(case['stages'])}")
    return {f"{case['row']}/{who}": {**FRESH, **facts}
            for who, facts in case["stages"][name].items()}


def question(accounts: list[str]) -> str:
    known = ids()
    values = ", ".join(f"('{who}', '{known[who]}'::uuid)" for who in accounts)
    return f"""with made_up(who, id) as (values {values})
select m.who,
  exists (select 1 from auth.users u where u.id = m.id) as account,
  exists (select 1 from public.motion_deleted_account_receipts r where r.user_id_digest
    = encode(sha256(convert_to(m.id::text, 'UTF8')), 'hex')) as receipt,
  exists (select 1 from public.motion_age_declarations d where d.user_id = m.id) as age_stated,
  public.motion_account_restricted(m.id) as restricted,
  coalesce((select case when c.status = 'pending' and c.expires_at < now() then 'expired'
    else c.status end from public.motion_parental_consents c where c.user_id = m.id), 'none') as consent,
  coalesce((select string_agg(case e.app_id when 'ostinato' then '' else e.app_id || ' ' end
      || e.store || ' ' || case when e.state = 'revoked' then 'revoked'
        when e.state in ('active', 'grace') and e.expires_at > now() then 'running'
        when e.state in ('active', 'grace') then 'out of date'
        else 'ended' end, ', ' order by e.app_id, e.store, e.product_id)
    from public.motion_entitlements e where e.user_id = m.id), 'none') as membership,
  (select count(*) from public.motion_ostinato_progress p
    where p.user_id = m.id and not p.deleted)::int as lessons,
  (select count(*) from public.motion_ostinato_progress p
    where p.user_id = m.id and p.deleted)::int as deleted_lessons
from made_up m order by m.who"""


def compare(want: dict[str, dict[str, Any]], rows: list[dict[str, Any]]) -> list[str]:
    """One line for each difference; empty: all as expected."""
    have = {row["who"]: row for row in rows}
    if set(have) != set(want):
        raise LookupError("the answer names other accounts than the question")
    found = []
    for who, facts in want.items():
        for name, value in facts.items():
            allowed = value if isinstance(value, list) else [value]
            if have[who][name] not in allowed:
                found.append(f"{who}: {name} is {have[who][name]}, expected "
                             f"{' or '.join(map(str, allowed))}")
    return found


def text(case_id: str | None) -> str:
    """The list, or one case as numbered steps."""
    known = load()
    if case_id is None:
        return "\n".join(f"{c['id']:22} {c['on']:16} {c['what']}" for c in known["cases"])
    case = find(case_id)
    row = known["rows"][case["row"]]
    lines = [f"{case['id']} · {case['row']} · {case['on']} · {case['what']}",
             "accounts: " + (", ".join(
                 f"{case['row'].lower()}-{who}@{people.DOMAIN}" for who in next(iter(case["stages"].values()))
             ) if case["stages"] else "none of the kit"),
             "settings: " + (", ".join(f"{k}={v}" for k, v in row["settings"].items()) or "none")]
    lines += [f"needs: {need}" for need in case["needs"]]
    number = 0
    for step in case["steps"]:
        number += 1
        if "look" in step:
            lines.append(f"{number}. trial_project.py look {case['id']} {step['look']}  -> OK")
        else:
            lines.append(f"{number}. {step['do']}" + (f"  -> {step['see']}" if step.get("see") else ""))
    return "\n".join(lines)
