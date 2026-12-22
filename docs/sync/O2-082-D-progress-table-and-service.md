# O2-082 and O2-083: progress table and write service (design)

Status: design, 2026-12-22. Nothing here is built, merged or live. No migration, function or test comes with this note.
Base: core `main` at `3ed2312`. O2-082 can start when the `docs/85` rule of O2-081 is merged; O2-083 starts after O2-082.
Paths without a prefix are in this repo. `app:` means the Ostinato app repo, `main` at `9735e83a`.

## Summary

- One new table, `motion_ostinato_progress`. One row is one lesson of one account.
- Only the server function `motion-ostinato-progress` reads and writes it. Phones never reach the table directly.
- The owner is the user of the verified session. The body can never choose an owner.
- Every write names the version it is based on. The database compares and writes in one statement.
- The rows go with the account. A late write leaves nothing behind.
- No new database function is needed.
- One question is open for the founder (section 8).

## 1. The table (O2-082)

```sql
create table public.motion_ostinato_progress (
  user_id uuid not null references auth.users (id) on delete cascade,
  course_id varchar(8) not null,
  lesson_id varchar(40) not null,
  generation integer not null check (generation >= 0 and generation <= 1000000),
  deleted boolean not null,
  version_tag varchar(64) not null,
  seq bigint not null check (seq >= 1),
  device_id uuid not null,
  written_at timestamptz not null,
  format integer not null check (format >= 2 and format <= 1000),
  payload_chars integer not null check (payload_chars >= 0 and payload_chars <= 16384),
  payload varchar(16384),
  primary key (user_id, course_id, lesson_id),
  constraint motion_ostinato_progress_shape check (
    (deleted = true and payload is null and payload_chars = 0)
    or (deleted = false and payload is not null and payload_chars > 0)
  )
);
alter table public.motion_ostinato_progress enable row level security;
revoke all on public.motion_ostinato_progress from anon, authenticated;
grant select, insert, update on public.motion_ostinato_progress to service_role;
```

The migration's time stamp must be later than the newest one on `main` on the day it is written.

| Column | Meaning |
|---|---|
| `user_id` | The account. Set by the service from the session. |
| `course_id`, `lesson_id` | The lesson. `course_id` is the prefix of the lesson id (`gtr`, `ear`, `pno`, `voc`). The service requires `lesson_id` to start with `course_id` and a hyphen. |
| `generation`, `deleted` | The deletion period. A row with `deleted = true` is a deletion mark and holds no progress. |
| `version_tag` | SHA-256 (hex) of the accepted operation, computed by the server. It is the version check, and it recognises a repeated request (section 3.3). Phones treat it as opaque. |
| `seq` | Order of accepted writes within the account: highest so far plus one. It decides the last opened lesson. Two parallel writes may get the same number; the larger device id then wins, then the lesson id. It must not be used as a "changed since" cursor. |
| `device_id` | Random id of the writing installation, as in `app:docs/sync/O2-086-D-record-fields.md`. |
| `written_at` | Server time of the write, for operations only. It never decides a conflict. |
| `format`, `payload` | The progress as JSON text, with the format number the phone wrote. |
| `payload_chars` | Length of `payload`, so the account total can be added up without reading the contents. |

Choices, each with its reason:

- **No `app` column.** The app note puts the app name in the key. Here the table itself is the boundary: this progress is Ostinato's only and is not in a table shared by the family. That is a deliberate difference from section 7 of the app note, and O2-086 must follow this one.
- **`payload` is limited text, not `jsonb`.** `varchar(16384)` is a hard limit in the database. The rule in `docs/85` allows no length function in a check. The largest expected record, a map of 256 devices, is 11,777 characters (measured).
- **The first shape must be right.** `docs/85` does not let a later migration add a column to an existing table. New fields go into the payload under a new format number.
- **No defaults.** The service names every value, so a forgotten value is an error and not a silent guess.

**Proof with the gate.** Run in a throw-away clone, on the exact statements above:

| Gate | Result |
|---|---|
| `main` today | red, as expected: the account link and the grant are not permitted yet |
| O2-081 rule, commit `b61b78d` (reviewed or merged later, may still change) | green: "4 frozen apps, 139 used types, 5 tables, 1 rpcs, 5 edge functions, 21 migrations (1 new)" |
| Same rule, nine wrong variants | all red: no cascade, grant to `authenticated`, `grant all`, no row security, `default now()`, identity column, `length()` in a check, bare boolean in a check, revoke also from `public` |

With an earlier draft of that rule in the clone, `test_consumer_contract.py` (173 tests) and the `tools/migration_order` tests (38, 1 skipped) passed with the file present. O2-082 must run the merged rule again; this result does not replace that.

`tools/check_migration_notes.py` is red until the migration has its entry in `docs/migration-geri-donus-notlari.v1.json`. The entry belongs in the same pull request (`docs/88-MIGRATION-ILERI-DUZELTME.md`).

## 2. Rights

- `anon` and `authenticated` have no right on the table. Row security is on and there is no policy, so even a grant made by mistake shows no row.
- `service_role` may select, insert and update. It gets no delete: rows leave only through the account.
- `supabase/config.toml:23` sets `auto_expose_new_tables = false`, so a local stack gives no rights by itself. **The live project may have wider defaults for `service_role`; not verified.** The rule lets a migration neither revoke from that role nor hide it, so the actual rights are read as part of the live step. Client roles are safe either way through the `revoke`.
- `service_role` passes over row security. The database therefore does not separate people on this path; the function does (section 3.1). The same is true of the existing server-only table in `supabase/migrations/20261202150000_motion_edge_rate_limit.sql`.

How it is tested:

- `supabase/tests/motion_function_privileges.sql` (block 1c) already checks row security on every public table and the exact rights of `authenticated` and `anon`. It covers the new table without a change.
- New cases go into `supabase/tests/motion_rls.sql`, which CI already runs. A new SQL file would need a change in the gate file `.github/workflows/rls.yml`.

Tried on a disposable PostgreSQL 18.6 with stand-ins for `auth.users`, `auth.uid()` and the roles. All 21 migrations applied. The three existing SQL tests passed with the table present. Both client roles were refused (42501) for select, insert, update, delete and truncate. `service_role` was refused delete and truncate. **Not run:** the Supabase stack (PostgreSQL 17) and PostgREST; O2-082 does that.

## 3. The write service (O2-083)

Function `supabase/functions/motion-ostinato-progress/index.ts`. The gateway's session check stays on: the function is not added to the `verify_jwt = false` list in `supabase/config.toml`.

Order of steps. Each one can only stop the request:

1. Method is POST and a bearer token is present.
2. The switch `MOTION_OSTINATO_PROGRESS_MODE` is read: `off`, `read` or `on`. Missing or unknown means `off` (503).
3. `auth.getUser(token)`. A refused session is 401; an unreachable Auth is 503 (`supabase/functions/_shared/motion_auth_lookup.ts`).
4. Rate limit (`_shared/motion_edge_rate_limit.ts`).
5. Body read with a size limit (`_shared/motion_body_limit.ts`), then strict parsing: an unknown key is 400.
6. `expectedUserId` must be present and equal the session's user, otherwise 409 `account_changed`.
7. Age and consent (section 3.7).
8. The action, `pull` or `push`.

Answers carry `Cache-Control: no-store`. Logs contain no user id, device id, lesson id or payload.

### 3.1 Owner

- The owner is `user.id` from step 3. Nothing else is ever used as `user_id` in a statement.
- `expectedUserId` can only refuse. It stops a phone from sending one person's queue under another person's session. `supabase/functions/motion-delete-account/index.ts:62-66` does the same.
- An owner field in an operation is an unknown key, so it is refused and not ignored.
- Every select, insert and update filters by or sets that user id. One small module builds all statements, takes the user id as its first argument, and is the only code that names the table.

### 3.2 Actions

**`pull`**: `{action, expectedUserId, after?}`. Returns up to 100 records in key order, deletion marks included, and the key to continue from. Paging is always over all records; there is no "changed since".

**`push`**: `{action, expectedUserId, operations}` with 1 to 25 operations. An operation is `{operationId, courseId, lessonId, generation, deleted, format, deviceId, baseTag, payload}`. The same lesson twice in one request is 400. Operations are independent; each gets its own answer:

| Answer | Meaning | Phone does |
|---|---|---|
| `applied` + `versionTag`, `seq` | Stored, now or by an earlier identical request | drops the operation, keeps the tag |
| `conflict` + current record, or `null` if there is none | The base was old | merges, then sends a new operation on the new tag |
| `refused` + reason | Not storable: `generation_old`, `format_unsupported`, `newer_record`, `invalid`, `too_large`, `account_full` | keeps the local record, does not retry unchanged |

If the server cannot tell whether a write happened, the whole request is 503. Sending it again is safe.

### 3.3 Version check and the same request twice

- `version_tag` = SHA-256 over a fixed serialisation of the whole operation: operation id, key, generation, deleted, format, device, base tag, payload.
- With `baseTag: null` the service inserts. Otherwise it runs one update with `where user_id = … and course_id = … and lesson_id = … and version_tag = <baseTag>`. Check and write are one statement.
- If the insert meets an existing row (23505) or the update changes no row, the service reads the row again. If the stored tag equals the tag of this operation, it is a repeat and the answer is `applied`. Otherwise it is `conflict`.
- A repeat that arrives after another device has written gets `conflict` with the current record. The other device wrote on top of the first write, so nothing is lost; the merge gives the same result when applied twice (`app:rust/src/sync/merge.rs`).
- The same operation id with different content has a different tag. It becomes a conflict and is never reported as stored.
- A hash and not a counter: after a restore from a backup, a counter could reach an old number again with different content.

### 3.4 Two devices at once

Both send on the same tag: one update changes a row, the other changes none and gets `conflict`. Both send the first record: one insert succeeds, the other gets 23505 and then `conflict`. The server never merges. The phone does, because the merge rules live in one place (`merge.rs`). Both cases were tried on the disposable database: one winner each time.

### 3.5 Deletion period

The rule equals `merge.rs`, comparing `(generation, deleted)`:

- higher than stored: accepted;
- equal, and the stored record is live: accepted (normal progress);
- lower: `generation_old`, returned with the current record;
- the stored record is a deletion mark of the same generation: nothing is written. A second deletion is answered with the stored tag; progress is `generation_old`.

A lesson restarts only with a higher generation. A deletion is accepted regardless of the account limits and carries no payload.

### 3.6 Formats

- The server knows the formats 2 to N and has a closed list of fields for each. An unknown field, a fraction or a value outside its range is `invalid`. Numbers on the wire are whole.
- Format above N: `format_unsupported`. Nothing is stored or cut down; the phone keeps the record. So the server learns a format before an app that writes it is released.
- Format below that of the stored live record: `newer_record`. An old app cannot erase fields it does not know.
- The exact field names are fixed by one shared example file from O2-085-T1, used by the tests of both sides.

### 3.7 Age and consent

- `motion_account_restricted` true (`supabase/migrations/20261029120000_*.sql`): 403, read and write.
- Under 13: 403, also with a parent's approval, because sync for children starts closed. `motion_account_restricted` returns false after an approval, so the service must read `motion_age_declarations` itself. Only a birth month is stored; the birthday counts as not yet reached during that month.
- No age stated: open question, section 8. The build follows the recommendation (403 `age_required`) until it is answered.
- If the lookup fails, the answer is 503 and never "allowed".

### 3.8 Limits

| Limit | Value | Where |
|---|---|---|
| Lessons per account | 1,000 (today there are 744) | service |
| Payload per record | 16,384 characters | database and service |
| Payload per account | 2,000,000 characters | service |
| Device ids in one record | 256 (a phone keeps 64) | service |
| Operations per request, body | 25, 256 KB | service |
| Requests | 60 in 10 minutes per account, to be measured | existing counter |

- The limiter needs no migration: it takes an endpoint name. It needs a row in `docs/92-HIZ-SINIRI-SAYACI.md`.
- `max_rows = 1000` (`supabase/config.toml:18`) cuts long answers silently. The service asks for the exact count with the rows and answers 503 if they differ.

## 4. Deletion and export

**With the account.** `motion-delete-account` calls `auth.admin.deleteUser` (`supabase/functions/motion-delete-account/index.ts:78`). The key on `auth.users` removes the rows in the same transaction. `supabase/tests/motion_account_deletion.sql` already demands this link of every `public.motion_*` table with a `user_id`; O2-082 adds the table to its list and its seed rows. After a restore from a backup, `motion_reapply_deleted_accounts` deletes the accounts again, and these rows with them.

**A late write.** Tried on the disposable database:

| Moment | Result |
|---|---|
| Session checked after the deletion | expected 401 from Auth; not tried here |
| Write not yet committed when the deletion starts | the deletion waits, then removes the row |
| Insert after or during the deletion | refused by the key (23503); the service answers 401 |
| Update after the deletion | changes 0 rows, the re-read finds nothing |

After 0 rows and an empty re-read the service asks Auth again before it answers `conflict: null`, so that a phone is not told to insert for an account that is gone. A new account with the same address has a new id; the old queue is stopped by `expectedUserId`.

**Resetting all progress** sends one deletion mark per lesson. Lessons that another phone never sent are unknown to the server and are not covered. "Delete only the cloud copy" is not offered here; it belongs to O2-088 and O2-089.

**Export.** Core has no server export. The app's export (`app:lib/app/progress_export.dart`) reads the phone's own store, so it covers server rows only after a pull. Recommendation for O2-088/O2-089: with sync on, pull first, then export, and say so if the pull failed. Whether that is enough legally is not verified.

## 5. Going back

1. Set the switch to `read` or `off`. Phones keep their queue; no store release is needed.
2. If the function is wrong, deploy the previous one. On the first release there is none; `off` is the way back.
3. The table stays. `docs/88` corrects forward. Dropping it would delete people's data and needs its own decision.
4. Order live: migration, rights read back, function with the switch `off`, then `on`. Each live step needs the founder's word.

Note for the migration register: `ne_degisir` one new server-only table; `geri_alma` switch off, table stays; `veri_kaybi_riski` `yok` for the migration itself, and dropping the table later would lose data; `uygulamalara_etkisi` none.

The frozen apps (Choreia, Gravita, JabLab, Lissom) are not touched: no existing table, function or right changes, and the contract gate stays green for them. The gate's baseline moves from 20 to 21 migrations in its own later pull request.

## 6. Tests

### O2-082 (SQL, in existing files)

| # | Test | Wrong behaviour it catches |
|---|---|---|
| 1 | `anon` and `authenticated`: select, insert, update, delete, truncate give 42501 | a phone reads or writes the table directly |
| 2 | Inside a rolled-back transaction, grant select and insert to `authenticated`: 0 rows seen, insert refused | row security is off or a policy slipped in |
| 3 | `service_role` can select, insert, update and cannot delete | the function cannot work, or can erase |
| 4 | Each limit once: long course id, lesson id, tag and payload; generation −1 and 1,000,001; format 1; `seq` 0 | a size limit is missing |
| 5 | Deletion mark with a payload, live row without one, wrong zero length | progress survives in a deletion mark |
| 6 | Second row with the same key gives 23505 | two versions of one lesson |
| 7 | Update with the right tag changes 1 row, with an old tag 0; the other person's row is identical | lost update, or reach into another account |
| 8 | Delete account A: A has 0 rows, B's row is unchanged in every column | rows left behind, or a neighbour deleted |
| 9 | Insert for a deleted account gives 23503 | a late write brings data back |
| 10 | Merged contract gate, its unit tests, migration order, note gate, four frozen apps | the migration breaks a rule or an old app |

### O2-083 (Deno: contract tests with a fake database, L = also on the local stack)

| # | Test | Wrong behaviour it catches |
|---|---|---|
| 1 | No token, bad token 401; Auth down 503 (L) | an outage signs people out, or lets them in |
| 2 | Two people, same lesson: each pulls and changes only their own (L) | accounts mix |
| 3 | A sends B's id as `expectedUserId`, and as an extra key in the body and in an operation: 409, 400, 400; B unchanged (L) | the body chooses the owner |
| 4 | A uses B's version tag: conflict with A's own record or `null`, never B's (L) | a tag opens another account |
| 5 | Every statement the module builds carries the session's user id | a forgotten filter |
| 6 | Old base tag: conflict with the current record, row unchanged (L) | silent overwrite |
| 7 | Same request three times, and again after a cut connection: one write, same tag and `seq` (L) | counted twice, or a false conflict |
| 8 | Same operation id, other content: conflict | lost work reported as stored |
| 9 | Repeat after another device wrote: conflict, and the current record is returned | the newer write is undone |
| 10 | Two parallel updates and two parallel first writes: exactly one `applied` (L) | check and write are separate steps |
| 11 | Account deleted between session check and write, insert and update: 401, 0 rows (L) | data returns after deletion |
| 12 | Old generation after a deletion; restart with a higher one; second deletion writes nothing (L) | deleted progress comes back |
| 13 | Deletion with the account full | a person cannot delete |
| 14 | Format N+1: `format_unsupported`, row unchanged; lower format over a newer one: `newer_record` | fields lost by an old server or old app |
| 15 | Unknown field, fraction, out of range, 257 devices, wrong course prefix: `invalid` | free storage for anything |
| 16 | 1,001st lesson, payload and account total one over, 26 operations, body one byte over, same lesson twice | limits off by one or missing |
| 17 | Shortened database answer (rows fewer than count): 503 | a part is shown as everything |
| 18 | 101 or more records pulled over pages: none missing, none twice, deletion marks included (L) | records lost at a page edge |
| 19 | Restricted, under 13 with approval, birth month edge, no age, lookup failure | sync opens for a child or by an outage |
| 20 | Switch missing, unknown, `off`, `read`, `on` | a deploy opens writing by accident |
| 21 | Rate limit reached: 429 for this account, not for another (L) | one person blocks others |
| 22 | Logs and errors searched for the ids and payload used in the test | personal data in logs |
| 23 | Shared example file from O2-085-T1 accepted and returned unchanged | phone and server disagree on names |

Gate-file change that O2-083 needs, as a request and not made here: `.github/workflows/ci.yml`, job `motion-purchase-server`, names its Deno files one by one. The function and its test files must be added to `deno check` and `deno test`, and the same names to `CI_DENO_CHECK` and `CI_DENO_FILES` in `tools/local_supabase/run_local_suite.sh:43-46`. Without that, the new tests never run in CI.

## 7. What waits for whom

| Needed | From |
|---|---|
| Merged `docs/85` rule | O2-081 |
| Field names and example file | O2-085-T1 |
| Course id equals the lesson prefix; no app column | O2-086 |
| Pull before export; wording of reset and cloud copy | O2-088, O2-089 |
| Live migration, deploy, switch | founder |

Draft #67 stays as history. This design does not build on it.

## 8. Question for the founder

May an account that has never stated its age sync its progress? **Recommendation: no, not until the age is stated.** Nothing is lost: progress stays on the phone and syncs afterwards.
