# O2-082 and O2-083: progress table and write service (design)

Status: design of 2026-12-22. O2-082 (the table) and O2-083 (the service) are built, see sections 0 and 0.1. Nothing here is live.
Base: core `main` at `3ed2312`. O2-082 can start when the `docs/85` rule of O2-081 is merged; O2-083 starts after O2-082.
Paths without a prefix are in this repo. `app:` means the Ostinato app repo, `main` at `9735e83a`.

## Summary

- One new table, `motion_ostinato_progress`. One row is one lesson of one account.
- Only the server function `motion-ostinato-progress` reads and writes it. Phones never reach the table directly.
- The owner is the user of the verified session. The body can never choose an owner.
- Every write names the version it is based on. The database compares and writes in one statement.
- The rows go with the account. A late write leaves nothing behind.
- No new database function is needed.
- Without a stated age, and with a parent's approval, an account does not sync (founder, 2026-12-22, section 8).

## 0. As built by O2-082 (2026-12-22)

The table is `supabase/migrations/20261222140000_motion_ostinato_progress.sql`, statement for statement as in section 1. It is not live. Three points differ from the text below:

- **Return note: data-loss risk `var`, not `yok` (section 5).** `docs/88` keeps `yok` for functions, rights and throw-away counters. Dropping this table later would erase people's progress, as with the other lasting tables.
- **`service_role` can hold more than the three granted rights (section 2).** On the local Supabase stack it also has truncate, references, trigger and maintain from the platform's defaults, but no delete. The disposable database of section 2 did not show that. `docs/85` allows no `revoke` from `service_role`, so the migration cannot take them away. PostgREST offers no truncate. The live rights are read back after the migration is applied.
- **More tests than section 6 asks:** the client roles' rights are also read directly, no column has a default, and the largest allowed values are accepted.

## 0.1 As built by O2-083 (2026-12-22)

The function is `supabase/functions/motion-ostinato-progress/index.ts`. `_shared/motion_ostinato_progress_table.ts` is the only code that names the table; `_shared/motion_ostinato_progress.ts` holds the checks and the decision order. No database function was needed. Section 3 is the contract; this is what it left open or what differs:

- **Field names (3.6, test 26).** O2-085-T1 left no example file for the wire, so it is made here: `supabase/functions/tests/fixtures/ostinato_progress_format2.v1.json`. The names are those of the app's `ProgressRecord` in camel case. Shares are whole millionths (`bestAccuracyMillionths`, `bestHeardMillionths`), instants whole UTC milliseconds, `runsByDevice` is an object keyed by device id. O2-088 uses the same file on the app side.
- **`updatedAt` is a field of the payload.** The merge needs it and the outer record has no place for it. A deletion mark has none.
- **Which payload fields may be missing.** `updatedAt`, `runsBase`, `runsByDevice`, `bests` and `parts` are required. The others may be missing or `null` and come back as they were sent. Two entries of `bests` with one `criteria`, or of `parts` with one `index`, are `invalid`.
- **More than 256 device ids is `too_large`.**
- **Order of the reads in 3.7.** The age is read first, then the restriction, then the approval, one after the other; the order of the answers is unchanged. The restriction is computed from the age and the approval. Read the other way round, a child's age stated between two reads could pass once.
- **Error codes.** The switch answers 503 `sync_off`, also for `push` on `read`. Other 503 answers are `server_unavailable`. An unreadable request is 400 `invalid_request`, a large one 413 `payload_too_large`.
- **An empty page asks Auth again.** Without that, a `pull` during the deletion of the account could answer "nothing stored" with 200. It is 401 now, as for operations.
- **A body whose connection breaks is 503,** not 400: the phone must send the same request again and not set an operation aside.
- **`operationId` in an answer** is `null` when the one sent was not a UUID. Answers come in the order of the request in any case.
- **Account totals are read once per request** and carried along, and read again after a lost race. Pages hold 500 rows, below `max_rows`.
- **Every returned row is checked against the session's user** in the table module as well; a foreign one is 503.
- **The pause point of tests 10 and 11** is the test's own `fetch`. The function has no test switch.
- **The rate limit** (60 in 10 minutes, an estimate) is a constant beside the service. Its row in `docs/92` is still to be added.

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
| `seq` | Order of accepted writes within the account: highest so far plus one. It decides the last opened lesson, by arrival at the server: a phone that was offline for long counts from the moment it sends. Two parallel writes may get the same number; the larger device id then wins, then the lesson id. It must not be used as a "changed since" cursor. |
| `device_id` | Random id of the writing installation, as in `app:docs/sync/O2-086-D-record-fields.md`. |
| `written_at` | Server time of the write, for operations only. It never decides a conflict. |
| `format`, `payload` | The progress as JSON text, with the format number the phone wrote. |
| `payload_chars` | Length of `payload`, so the account total can be added up without reading the contents. |

Choices, each with its reason:

- **No `app` column.** The app note puts the app name in the key. Here the table itself is the boundary: this progress is Ostinato's only and is not in a table shared by the family. That is a deliberate difference from section 7 of the app note, and O2-086 must follow this one.
- **`payload` is limited text, not `jsonb`.** `varchar(16384)` is a hard limit in the database. The rule in `docs/85` allows no length function in a check. A full map of 256 devices takes 11,777 characters with six-digit counters and 12,801 with ten-digit ones (measured), which leaves about 3,500 for the other fields. A phone keeps 64 devices. O2-085-T1 measures a complete record.
- **The first shape must be right.** `docs/85` does not let a later migration add a column to an existing table. New fields go into the payload under a new format number.
- **No defaults.** The service names every value, so a forgotten value is an error and not a silent guess.

**Proof with the gate.** Run in a throw-away clone, on the exact statements above:

| Gate | Result |
|---|---|
| `main` today | red, as expected: the account link and the grant are not permitted yet |
| O2-081 rule, commit `b61b78d` (not merged, still being worked on) | green: "4 frozen apps, 139 used types, 5 tables, 1 rpcs, 5 edge functions, 21 migrations (1 new)" |
| Same rule, nine wrong variants | all red: no cascade, grant to `authenticated`, `grant all`, no row security, `default now()`, identity column, `length()` in a check, bare boolean in a check, revoke also from `public` |

The gate's own tests at that commit, with the file present: 186 run, 185 pass, and `test_hiding_a_grant_is_red` errors. It errors in the same way without the file, so the cause is in the unfinished rule branch. The `tools/migration_order` tests pass (38, 1 skipped). O2-082 must run the merged rule again; this result does not replace that.

`tools/check_migration_notes.py` is red until the migration has its entry in `docs/migration-geri-donus-notlari.v1.json`. The entry belongs in the same pull request (`docs/88-MIGRATION-ILERI-DUZELTME.md`).

## 2. Rights

- `anon` and `authenticated` have no right on the table. Row security is on and there is no policy, so even a grant made by mistake shows no row.
- `service_role` may select, insert and update. It gets no delete: rows leave only through the account.
- `supabase/config.toml:23` sets `auto_expose_new_tables = false`, so a local stack gives no rights by itself. The rights in the live project are read back as part of the live step. Client roles are closed by the `revoke` in any case.
- `service_role` passes over row security. The database therefore does not separate people on this path; the function does (section 3.1). The same is true of the existing server-only table in `supabase/migrations/20261202150000_motion_edge_rate_limit.sql`.

How it is tested:

- `supabase/tests/motion_function_privileges.sql` already checks row security on every public table and the exact rights of `authenticated` (block 1c), and that `anon` has none (block 1b). It covers the new table without a change.
- New cases go into `supabase/tests/motion_rls.sql`, which CI already runs. A new SQL file would need a change in the gate file `.github/workflows/rls.yml`.

Tried on a disposable PostgreSQL 18.6 with stand-ins for `auth.users`, `auth.uid()` and the roles. All 21 migrations applied. Three of the existing SQL tests (`motion_account_deletion.sql`, `motion_function_privileges.sql`, `motion_rls.sql`) passed with the table present; the others were not run. Both client roles were refused (42501) for select, insert, update, delete and truncate. `service_role` was refused delete and truncate. **Not run:** the Supabase stack (PostgreSQL 17) and PostgREST; O2-082 does that.

## 3. The write service (O2-083)

Function `supabase/functions/motion-ostinato-progress/index.ts`; section 0.1 lists what was settled while building. The gateway's session check stays on: the function is not added to the `verify_jwt = false` list in `supabase/config.toml`.

Order of steps. Each one can only stop the request:

1. Method is POST and a bearer token is present.
2. The switch `MOTION_OSTINATO_PROGRESS_MODE` is read: `off`, `read` or `on`. Missing or unknown means `off` (503).
3. `auth.getUser(token)`. A refused session is 401; an unreachable Auth is 503 (`supabase/functions/_shared/motion_auth_lookup.ts`).
4. Rate limit (`_shared/motion_edge_rate_limit.ts`). As for the other endpoints, a request goes on when the counter itself fails (`docs/92-HIZ-SINIRI-SAYACI.md`). That is accepted here because the limits in section 3.8 do not depend on the counter.
5. Body read with a size limit (`_shared/motion_body_limit.ts`), then strict parsing of the envelope: an unknown key is 400. Errors inside one operation concern only that operation (section 3.2).
6. `expectedUserId`: missing is 400, different from the session's user is 409 `account_changed`.
7. Age and consent (section 3.7).
8. The action, `pull` or `push`.

Answers carry `Cache-Control: no-store`. Logs contain no user id, device id, lesson id or payload.

### 3.1 Owner

- The owner is `user.id` from step 3. Nothing else is ever used as `user_id` in a statement.
- `expectedUserId` can only refuse. It stops a phone from sending one person's queue under another person's session. `supabase/functions/motion-delete-account/index.ts:62-66` uses the same field, but there it is optional.
- An owner field in an operation is an unknown key, so it is refused and not ignored.
- Every select, insert and update filters by or sets that user id. One small module builds all statements, takes the user id as its first argument, and is the only code that names the table.

### 3.2 Actions

**`pull`**: `{action, expectedUserId, after?}`. `after` is `{courseId, lessonId}`, checked with the same strict patterns as a key. Returns up to 100 records in key order, deletion marks included, and the key to continue from. Paging is always over all records; there is no "changed since".

**`push`**: `{action, expectedUserId, operations}` with 1 to 25 operations. An operation is `{operationId, courseId, lessonId, generation, deleted, format, deviceId, baseTag, payload}`. `payload` is a JSON object, or `null` for a deletion. The same lesson twice in one request is 400. Operations are independent; answers come in the order of the request.

A **record** in an answer is `{courseId, lessonId, generation, deleted, versionTag, seq, deviceId, format, payload}`.

`pull` answers `{records, next}`; `next` is a key, or `null` on the last page. `push` answers `{results}`, each `{operationId, outcome}` with `outcome` from the table below, plus `versionTag` and `seq` for `applied`, `record` for `conflict`, `reason` for `refused`. An error answer is `{error: <code>}`.

| Answer to one operation | Meaning | Phone does |
|---|---|---|
| `applied` + `versionTag`, `seq` | Stored, now or by an earlier identical request | drops the operation, keeps the tag |
| `conflict` + current record, or `null` if there is none | The base or the deletion period was old | merges with `merge.rs`; the higher period replaces the local record. If something is left to send, a new operation on the new tag |
| `refused` + reason | Not storable: `format_unsupported`, `newer_record`, `invalid`, `too_large`, `account_full` | keeps the local record and does not resend it unchanged; tries again after an app update or a later change |

| Answer to the whole request | Phone does |
|---|---|
| 400 | keeps the queue, sends the operations one by one, sets the refused one aside |
| 401 | keeps the queue, waits for a sign-in |
| 403 `age_required` | keeps the queue, sends again after the person has stated their age |
| 403 `sync_closed` | keeps the queue, asks again at most once a day |
| 409 `account_changed` | keeps the queue for its own account, sends again when that account is signed in |
| 413 | keeps the queue, halves the request; a single operation that is still too large is set aside |
| 429, 503, no answer | keeps the queue, sends the same request later with a growing pause |

No request-level answer ever empties the queue. With the switch on `read`, `push` is 503 and `pull` works. If the server cannot tell whether a write happened, the whole request is 503; sending it again is safe, also when some of its operations were stored. A lasting refusal by the database for one operation (a size or range check, 22001 or 23514) is `invalid` for that operation and not 503, so the same batch cannot repeat for ever.

### 3.3 Decision order for one operation

The order is part of the contract, because another order gives other answers.

1. Shape. First the outer fields and the key patterns: `invalid`. Then, with `deleted = false`, a format above N: `format_unsupported`, before the payload is looked at. Then payload fields and sizes: `invalid` or `too_large`.
2. Read the row for this user and key.
3. The stored tag equals the tag of this operation: a repeat, `applied`. This comes before every limit, so a repeat of the write that filled the account is not refused.
4. The stored tag differs from `baseTag`, or exactly one of the two is missing: `conflict`. Before any `conflict` with `null`, Auth is asked again: refused is 401, unreachable is 503.
5. Deletion period (section 3.5).
6. A format older than that of a stored live record of the same generation (section 3.6), only with `deleted = false`: `newer_record`.
7. Limits (section 3.8).
8. Write. Without a row: insert. With a row: one update with `where user_id = … and course_id = … and lesson_id = … and version_tag = <baseTag>`.
9. The insert meets an existing row (23505) or the update changes no row: start again at 2, at most three times, then 503.

The read in step 2 only chooses the answer. Safety comes from step 8, where the check and the write are one statement.

**The tag** is the SHA-256 of a JSON array in fixed order: operation id, course, lesson, generation, deleted, format, device, base tag, payload text. The payload text is written by the server itself from the checked fields, in fixed key order. That text is stored, never the bytes the phone sent, so a doubled or hidden key cannot get in. A returned payload is equal in value, not in bytes.

- A repeat that arrives after another device has written gets `conflict` with the current record. The other device wrote on top of the first write, so nothing is lost; the merge gives the same result when applied twice (`app:rust/src/sync/merge.rs`).
- The same operation id with different content has a different tag. It becomes a conflict and is never reported as stored.
- If a later server version writes the text differently, a repeat across that change is a conflict, which is harmless for the same reason.
- A hash and not a counter: after a restore from a backup, a counter could reach an old number again with different content.

### 3.4 Two devices at once

Both send on the same tag: one update changes a row, the other changes none and gets `conflict`. Both send the first record: one insert succeeds, the other gets 23505 and then `conflict`. The server never merges. The phone does, because the merge rules live in one place (`merge.rs`). Both statement races were tried on the disposable database: one winner each time.

### 3.5 Deletion period

Reached only when the base tag is current. The rule equals `merge.rs`, comparing `(generation, deleted)`:

- no stored row: any period is accepted, also a deletion of a lesson the server has never seen;
- higher than stored: accepted;
- equal, and the stored record is live: accepted (normal progress);
- a second deletion of the same generation: nothing is written, `applied` with the stored tag;
- otherwise (lower, or progress on a deletion mark of the same generation): `conflict` with the current record.

A lesson restarts only with a higher generation. A deletion carries no payload.

**Difference from the roadmap.** Section 5.2 there lets the server raise the period. Here the phone sends the number, because `merge.rs` and section 5 of the app note already work so, and a phone must be able to delete and restart offline. The server only refuses to go back. A faulty app could therefore jump to the highest number and block restarts of that lesson, in its own account only.

### 3.6 Formats

- The server knows the formats 2 to N and has a closed list of fields for each. An unknown field, a fraction or a value outside its range is `invalid`. Numbers on the wire are whole.
- Format above N: `format_unsupported`. Nothing is stored or cut down; the phone keeps the record. So the server learns a format before an app that writes it is released.
- Format below that of the stored live record of the same generation: `newer_record`. An old app cannot erase fields it does not know. A restart with a higher generation is a new record and is accepted.
- A deletion has no payload, so an old app can always delete, and so can an app newer than the server.
- `pull` or a `conflict` may return a format the phone does not know. The phone then leaves its own record alone and sends nothing for that lesson except a deletion.
- The exact field names are fixed by one shared example file from O2-085-T1, used by the tests of both sides.

### 3.7 Age and consent

The service reads three facts and answers 403 for `pull` and `push` if one of them applies. They are checked in this order:

| Fact | Source | Reason | Code |
|---|---|---|---|
| The account is restricted | `motion_account_restricted` (`supabase/migrations/20261029120000_motion_restriction_own_account.sql`) | approval is needed and missing | `sync_closed` |
| The account has a row in `motion_parental_consents`, whatever its status | service role may read it (`20261021190000_motion_age_consent_retention.sql:108-110`) | the approval text says practice history stays on the device | `sync_closed` |
| No row in `motion_age_declarations` | same file | age never stated | `age_required` |

- The second line matters: after an approval the first one no longer applies. The parent's mail says "Practice history stays on their device" (`supabase/functions/_shared/motion_consent_copy.ts:10`). Approvals given on that text do not cover sync. Question 2 in section 8.
- The two lines together cover every child under 13, for whom sync starts closed: such an account is restricted until there is an approval, and has a consent row after it. If question 2 is answered with yes one day, under 13 needs its own check from the birth month, because the approval alone would then let it through.
- An account for which a parent was once asked (it has a consent row) stays closed after the person has grown older. That errs on the closed side and is part of question 2. An account that needed approval but never asked for it opens when the restriction ends; no parent was sent the text.
- Single lessons cannot be deleted on the server while the account is closed in this way. Deleting the whole account always works.
- An account deleted at this point has no age row either. Before `age_required` the service asks Auth again, so a deleted account gets 401.
- If a lookup fails, the answer is 503 and never "allowed".

### 3.8 Limits

| Limit | Value | Where |
|---|---|---|
| Rows per account, deletion marks included | 1,000 (today there are 744 lessons) | service |
| Payload per record | 16,384 characters | database and service |
| Payload per account | 2,000,000 characters | service |
| Device ids in one record | 256 (a phone keeps 64) | service |
| Operations per request, body | 25, 512 KB (25 full records are about 410 KB) | service |
| Requests | 60 in 10 minutes per account, to be measured | existing counter |

- An operation that creates a row counts against the row limit, a deletion too. Otherwise marks for invented lessons could fill the table.
- On an existing row, a deletion always passes, and so does an update whose payload does not grow. An update that grows is `account_full` only if the account total after it would be over the limit. The row limit never applies to an existing row.
- `lessonId` must match the app's pattern `^[a-z]{3}-s\d(-[a-z0-9]{1,8}){1,3}$` and be at most 40 characters.
- The two account limits are read before the write, so they are approximate: parallel requests can go slightly over. The reading must therefore also work above 1,000 rows (see `max_rows` below) and never lock an account.
- The limiter needs no migration: it takes an endpoint name. It needs a row in `docs/92-HIZ-SINIRI-SAYACI.md`.
- `max_rows = 1000` (`supabase/config.toml:18`) cuts long answers silently. Reads over many rows (`pull`, account total) go page by page. Each page asks for the exact count of what remains and must hold the smaller of page size and that count; anything else is 503.

## 4. Deletion and export

**With the account.** `motion-delete-account` calls `auth.admin.deleteUser` (`supabase/functions/motion-delete-account/index.ts:78`). The key on `auth.users` removes the rows in the same transaction. `supabase/tests/motion_account_deletion.sql` already demands this link of every `public.motion_*` table with a `user_id`; O2-082 adds the table to its list and its seed rows. After a restore from a backup, `motion_reapply_deleted_accounts` deletes the accounts again, and these rows with them.

**A late write.** Tried on the disposable database:

| Moment | Result |
|---|---|
| Session checked after the deletion | expected 401 from Auth; not tried here |
| Write not yet committed when the deletion starts | the deletion waits, then removes the row |
| Insert during or after the deletion | refused by the key (23503); the service answers 401 |
| Update after the deletion | changes 0 rows, the re-read finds nothing |

Whenever no row is found for an operation that names a base, the service asks Auth again before it answers `conflict` with `null` (step 4 in section 3.3), so that a phone is not told to insert for an account that is gone. A new account with the same address has a new id; the old queue is stopped by `expectedUserId`.

**Resetting all progress** sends one deletion mark per lesson. Lessons that another phone never sent are unknown to the server and are not covered. "Delete only the cloud copy" is not offered here; it belongs to O2-088 and O2-089.

**Export.** Core has no server export. The app's export (`app:lib/app/progress_export.dart`) reads the phone's own store, so it covers server rows only after a pull. Recommendation for O2-088/O2-089: with sync on, pull first, then export, and say so if the pull failed. Whether that is enough legally is not verified.

## 5. Going back

1. Set the switch to `read` or `off`. Phones keep their queue; no store release is needed.
2. If the function is wrong, deploy the previous one. On the first release there is none; `off` is the way back.
3. The table stays. `docs/88` corrects forward. Dropping it would delete people's data and needs its own decision.
4. Order live: migration, rights read back, function with the switch `off`, then `on`. Each live step needs the founder's word.

Note for the migration register: `ne_degisir` one new server-only table; `geri_alma` switch off, table stays; `veri_kaybi_riski` `yok` for the migration itself, and dropping the table later would lose data; `uygulamalara_etkisi` none.

The frozen apps (Choreia, Gravita, JabLab, Lissom) are not touched: no existing table, function or right changes, and the contract gate stays green for them. The gate's baseline moves from 20 to 21 migrations in its own pull request right after the merge.

## 6. Tests

### O2-082 (SQL, in existing files)

| # | Test | Wrong behaviour it catches |
|---|---|---|
| 1 | `anon` and `authenticated`: select, insert, update, delete, truncate give 42501 | a phone reads or writes the table directly |
| 2 | Inside a rolled-back transaction, grant select and insert to `authenticated`: 0 rows seen, insert refused | row security is off or a policy slipped in |
| 3 | `service_role` can select, insert, update; on the local stack it cannot delete | the function cannot work, or can erase |
| 4 | Each limit once: long course id, lesson id, tag and payload; generation −1 and 1,000,001; format 1; `seq` 0 | a size limit is missing |
| 5 | Deletion mark with a payload, live row without one, wrong zero length | progress survives in a deletion mark |
| 6 | Second row with the same key gives 23505 | two versions of one lesson |
| 7 | Update with the right tag changes 1 row, with an old tag 0; the other person's row is identical | lost update, or reach into another account |
| 8 | Delete account A: A has 0 rows, B's row is unchanged in every column | rows left behind, or a neighbour deleted |
| 9 | Insert for a deleted account gives 23503 | a late write brings data back |
| 10 | Merged contract gate, its unit tests, migration order, note gate, four frozen apps | the migration breaks a rule or an old app |

### O2-083 (Deno: contract tests with a fake database, L = on the local stack)

| # | Test | Wrong behaviour it catches |
|---|---|---|
| 1 | No token, bad token 401; Auth down 503 (L) | an outage signs people out, or lets them in |
| 2 | Two people, same lesson: each pulls and changes only their own (L) | accounts mix |
| 3 | A sends B's id as `expectedUserId` (409), as an extra key in the envelope (400) and in an operation (`invalid`); B unchanged (L) | the body chooses the owner |
| 4 | A uses B's version tag: conflict with A's own record or `null`, never B's (L) | a tag opens another account |
| 5 | Every statement the module builds carries the session's user id | a forgotten filter |
| 6 | Old base tag: conflict with the current record, row unchanged (L) | silent overwrite |
| 7 | Same request three times, and again after a cut connection: one write, same tag and `seq` (L) | counted twice, or a false conflict |
| 8 | Same operation id, other content: conflict | lost work reported as stored |
| 9 | Repeat after another device wrote: conflict, and the current record is returned | the newer write is undone |
| 10 | Two updates and two first writes, both held at a barrier after the read and then released: exactly one `applied` (L) | check and write are separate steps |
| 11 | Account deleted while the request is held (a) before the first read and (b) between read and write, insert and update each: 401, 0 rows (L) | data returns after deletion |
| 12 | Late progress of an old generation gets `conflict` with the mark, and `merge.rs` takes the mark; restart with a higher one; second deletion writes nothing (L) | deleted progress comes back, or stays on one phone |
| 13 | Late repeat of a deletion after a restart: conflict with the restarted record | a restart is wiped out |
| 14 | Row limit reached: progress on an existing row and its deletion pass; total limit reached or exceeded: a same-size or smaller update and a deletion pass, a growing update is `account_full`; repeat of the write that filled it is `applied`; a new row, also a deletion mark, is `account_full` | a person cannot delete, stored work is refused, or marks fill the table |
| 15 | Account above 1,000 rows (made by hand): existing rows can still be written and pulled (L) | an account locks itself out |
| 16 | Format N+1 with a field the server does not know: `format_unsupported`, not `invalid`; lower format over a newer live one: `newer_record`; row unchanged. Deletion in a lower format and in N+1: `applied` | fields lost by an old server or app, or an old app cannot delete |
| 17 | Unknown field, doubled key, fraction, out of range, 257 devices, wrong course prefix, wrong lesson pattern: nothing of it is stored | free storage for anything |
| 18 | One over each limit: record, account total, 26 operations, body; same lesson twice. 25 full records fit in one request. A size or range refusal by the database (22001, 23514) is `invalid` for that operation, the others are stored | limits off by one or in conflict |
| 19 | Batch with one good, one old, one invalid operation: three answers in order, only the good one stored | one bad operation blocks the queue |
| 20 | 503 after some operations were stored, then the same request: all `applied`, no second write | doubled or lost work |
| 21 | Shortened database answer: 503. 101 and 1,001 records over pages: none missing, none twice, marks included (L) | a part is shown as everything |
| 22 | 403 for: restricted; under 13 with approval; 13 or older with approval; approval withdrawn (all `sync_closed`); no age (`age_required`, and the same request passes once the age is stated). 503 when a lookup fails. Adult with a stated age passes (L) | sync opens for a child, against the approval text, or by an outage |
| 23 | Switch missing, unknown, `off`, `read`, `on` for both actions | a deploy opens writing by accident |
| 24 | Rate limit reached: 429 for this account, not for another (L) | one person blocks others |
| 25 | Logs and errors searched for the ids and payload used in the test | personal data in logs |
| 26 | Shared example file from O2-085-T1 accepted and returned equal in value | phone and server disagree on names |

Setting aside a single operation that is too large is the phone's side and is tested in O2-086.

Tests 10 and 11 need a pause point that only tests can set. For 2, 5, 10 and 11 the pull request also shows the test going red against a deliberately broken version; a race test that never races would otherwise stay green.

Gate-file change (the test file is on both test lists since O2-083; the `deno check` entries are still a request): `.github/workflows/ci.yml`, job `motion-purchase-server`, names its Deno files one by one. The function and its test files must be added to `deno check` and `deno test`, and the same names to `CI_DENO_CHECK` and `CI_DENO_FILES` in `tools/local_supabase/run_local_suite.sh:43-46`. Without that, the new contract tests never run in CI.

The L tests do not run in CI today either: `.github/workflows/rls.yml` starts the local runner for SQL only. A fake database cannot prove tests 2, 4, 10 and 11. Until a CI step for them is approved, the full local run (`run_local_suite.sh`) with its result in the pull request is a condition for merging O2-083.

Both items need two independent reviews before merging (decision 10 of the roadmap).

## 7. What waits for whom

| Needed | From |
|---|---|
| Merged `docs/85` rule | O2-081 |
| Field names and example file | O2-085-T1 |
| Course id equals the lesson prefix; no app column | O2-086 |
| Pull before export; wording of reset and cloud copy | O2-088, O2-089 |
| Live migration, deploy, switch | founder |

Draft #67 stays as history. This design does not build on it.

## 8. Questions for the founder

Answered on 2026-12-22, both as recommended: 1. no, not until the age is stated; 2. no for now. These are rules, not defaults. A new text for the parent and a new approval step are a separate task.

1. May an account that has never stated its age sync its progress? **Recommendation: no, not until the age is stated.** Nothing is lost: progress stays on the phone and syncs afterwards.
2. May a teenager whose parent has approved the account sync progress? The approval mail tells the parent that practice history stays on the device. **Recommendation: no for now.** Opening it later needs a new text and a new approval from the parent; under 13 stays closed either way.
