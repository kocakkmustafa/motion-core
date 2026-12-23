"""Made-up accounts for the trial project. No real person, no real address.

Every account has a fixed id (0a220000-<row>-...) and an address under
trial.example.com, a domain that is reserved for examples and receives no mail.
Both marks are needed before the kit removes an account.
"""
from __future__ import annotations

import re

from target import Refusal

DOMAIN = "trial.example.com"
PASSWORD_ENV = "MOTION_TRIAL_ACCOUNT_PASSWORD"
# The one rule for "made up", for counting and for removing.
MADE_UP = f"(u.id::text like '0a220000-%' and u.email like '%@{DOMAIN}')"
LOAD_MAX = 5000

ADULT, TEEN = "34 years", "14 years"
NO_AGE = None  # an account that never stated one
# row: (name, age). Germany asks for a parent's approval below 16. One account
# for each case of cases.v1.json: what a case leaves behind spoils no other.
GROUPS: dict[str, list[tuple[str, str | None]]] = {
    "O2-045": [("teen-approve", TEEN), ("teen-deny", TEEN), ("teen-repeat", TEEN),
               ("teen-withdraw", TEEN), ("teen-expired", TEEN)],
    "O2-049": [("buyer-android", ADULT), ("buyer-apple", ADULT), ("other", ADULT)],
    "O2-090": [("person-a", ADULT), ("person-b", ADULT)],
    "O2-102": [],  # numbered accounts, see seed()
    "O2-106": [("member", ADULT), ("free", ADULT), ("teen-approved", TEEN)],
    "O2-107": [(f"{name}-{store}", age) for store in ("apple", "google") for name, age in (
        ("buy", ADULT), ("end", ADULT), ("refund", ADULT), ("notice", ADULT), ("reinstall", ADULT),
        ("deleted", ADULT), ("heir", ADULT), ("owner", ADULT), ("stranger", ADULT),
        ("no-age", NO_AGE), ("wait", ADULT), ("declined", ADULT),
        ("gone", ADULT), ("late", ADULT))],
    "O2-108": [("approve", TEEN), ("refuse", TEEN), ("withdraw", TEEN), ("expired", TEEN),
               ("used", TEEN), ("replaced", TEEN), ("no-age-adult", NO_AGE),
               ("no-age-teen", NO_AGE), ("no-age-child", NO_AGE)],
    "O2-109": [("offline", ADULT), ("again", ADULT), ("deleted", ADULT), ("next", ADULT),
               ("backup", ADULT)],
}


def account_id(row: str, number: int) -> str:
    return f"0a220000-{row[3:].zfill(4)}-4000-8000-{number:012d}"


def _person(row: str, values: str) -> str:
    """Accounts as a sign-up leaves them: the age goes through the trigger."""
    return f"""
insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
    confirmation_token, recovery_token, email_change, email_change_token_new)
select '00000000-0000-0000-0000-000000000000', v.id::uuid, 'authenticated', 'authenticated',
    '{row.lower()}-' || v.name || '@{DOMAIN}', p.hash, now(),
    '{{"provider":"email","providers":["email"]}}'::jsonb,
    case when v.age is null then '{{}}'::jsonb else
      jsonb_build_object('motion_age', jsonb_build_object('country', 'DE',
      'birth_year_month', to_char(now() - v.age::interval - interval '6 months', 'YYYY-MM'),
      'policy_version', 'trial-made-up')) end,
    now(), now(), '', '', '', ''
from ({values}) as v(id, name, age), made_up_password p;
insert into auth.identities (provider_id, user_id, identity_data, provider,
    last_sign_in_at, created_at, updated_at)
select u.id::text, u.id, jsonb_build_object('sub', u.id::text, 'email', u.email,
    'email_verified', true), 'email', now(), now(), now()
from auth.users u where u.id::text like '{account_id(row, 0)[:14]}%';
"""


# row: number of the account whose link ran out, and that link. Of no use: it is
# made up, stands only in the trial project and is out of date there from the start.
EXPIRED_LINK = {"O2-045": (5, "made-up-link"), "O2-108": (4, "made-up-expired-link-" + "a" * 20)}


def _data(row: str) -> str:
    if row in EXPIRED_LINK:  # a question to a parent that ran out yesterday
        return f"""
insert into public.motion_parental_consents
    (user_id, status, parent_email_digest, token_digest, requested_at, expires_at)
values ('{account_id(row, EXPIRED_LINK[row][0])}', 'pending', encode(sha256('made-up-parent'), 'hex'),
    encode(sha256('{EXPIRED_LINK[row][1]}'), 'hex'), now() - interval '8 days', now() - interval '1 day');
"""
    if row == "O2-106":
        return f"""
insert into public.motion_entitlements (user_id, app_id, store, product_id,
    original_transaction_id, state, expires_at, verified_at)
values ('{account_id(row, 1)}', 'ostinato', 'apple', 'made.up.product',
    'made-up-transaction-1', 'active', now() + interval '30 days', now());
insert into public.motion_parental_consents
    (user_id, status, parent_email_digest, requested_at, expires_at, decided_at)
values ('{account_id(row, 3)}', 'approved', '', now(), now() + interval '7 days', now());
"""
    return ""


def seed(rows: list[str], password: str, load_people: int) -> str:
    """The SQL for these rows, as one transaction of the caller."""
    if not re.fullmatch(r"[A-Za-z0-9._-]{12,72}", password):
        raise Refusal(f"{PASSWORD_ENV} is missing or not 12 to 72 of A-Z a-z 0-9 . _ -")
    if not 1 <= load_people <= LOAD_MAX:
        raise Refusal(f"the number of load accounts must be 1 to {LOAD_MAX}")
    sql = [f"create temporary table made_up_password on commit drop as select "
           f"extensions.crypt('{password}', extensions.gen_salt('bf', 10)) as hash;"]
    for row in rows:
        if row not in GROUPS:
            raise Refusal(f"no made-up accounts for {row}; known: {', '.join(GROUPS)}")
        if row == "O2-102":
            values = (f"select {LOAD_ID}, "
                      f"'load-' || lpad(n::text, 4, '0'), '{ADULT}' "
                      f"from generate_series(1, {load_people}) n")
        else:
            values = "values " + ", ".join(
                f"('{account_id(row, n)}', '{name}', " + (f"'{age}')" if age else "null)")
                for n, (name, age) in enumerate(GROUPS[row], 1))
        sql.append(_person(row, values) + _data(row))
    return "\n".join(sql)


def named_ids() -> list[str]:
    return [account_id(row, n) for row, names in GROUPS.items() for n in range(1, len(names) + 1)]


# The numbered ids of O2-102, made by the database.
LOAD_ID = f"'{account_id('O2-102', 0)[:24]}' || lpad(n::text, 12, '0')"


# The receipts of deleted accounts go too: they are made by a trigger and would
# otherwise stay for years. By all ids, not only by the accounts still there: a
# test may have deleted one itself, and its id comes back with the next seed.
# Rows that name no account (counters, consents of a device) stay until the
# project is emptied.
REMOVE = f"""
delete from auth.users u where {MADE_UP};
delete from public.motion_deleted_account_receipts r
  using (select unnest(array['{"','".join(named_ids())}']) as id
         union all select {LOAD_ID} from generate_series(1, {LOAD_MAX}) n) as made_up
  where r.user_id_digest = encode(sha256(convert_to(made_up.id, 'UTF8')), 'hex');
"""
