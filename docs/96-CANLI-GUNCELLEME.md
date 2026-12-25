# Updating a running project (O2-111)

Tool: `tools/live_update/live_update.py` (Python 3.12 or newer, standard library only). It brings a project that already has the first migrations up to this tree: the missing migrations in order, then functions by name. It sets no setting, opens no switch, changes no account and deletes nothing by itself. For an empty project with made-up data there is the kit of docs/93.

Why not the Supabase CLI: version 2.117.0 accepts only access tokens of the wide kind (`sbp_` and 40 hexadecimal digits), which reach every project of the account. The provider's limited tokens begin with `sbp_fc`. This tool takes the limited kind only.

## What it needs
- `MOTION_LIVE_REF`: the project to update. `MOTION_LIVE_OTHER_REF`: the one that must not be touched. No project id stands in this repository.
- An access token of the provider limited to that one project, in the Mac's keychain under the service `yula-motion-live-update`, account `motion-live-update`. Permissions: Projects (account-wide) read, Database read and write, Edge Functions read and write. The founder makes it, enters it himself, and deletes it after the update.

## Commands
- `check`: what is applied, what is missing, which functions are deployed in which version. Reads only; exit code 0 also when something is missing.
- `page FILE.sql`: one SELECT from a file, printed as rows. It is sent inside a read-only transaction that is rolled back, so the database refuses a write to its tables. Before that the text is checked: words that write or act are refused, and so is every quote other than plain `'...'` texts and `--` comments, because it could hide a second statement. A function can also act outside the tables (send a request, stop a session), so use only pages that somebody has read, texts included: `query_to_xml('...')` runs its text. The first line shows the names of the columns; give each column its own name, because two of the same name come back as one. A page without rows counts as failed; a page with rows has only been printed, its values are judged by the reader. It prints what the page selects: no page may select personal data.
- `migrations`: the dry run. `migrations --go` asks for the word `UPDATE` on the keyboard (a pipe is refused), then applies. The word guards against a slip; it is not an approval. Each file is one transaction together with its line in the history and gives up after 5 seconds if it has to wait for a lock. The database (PostgreSQL 17 or newer, an older one is refused) gives a file up after 150 seconds, this tool waits 180: after any failure wait 3 minutes, then `check`, then the same command. A file that fails leaves nothing, and the same command goes on from there (seen on a local database behind a made-up provider; what the provider's own service does with a broken file is not seen yet).
- `functions NAME…`: the dry run; with `--go` the same question. They go in the order in which they are named, and only when all migrations of the tree are in. `motion-parental-consent` goes alone.

Exit codes: 0 done or dry run, 1 a step failed or was stopped on the way (the message says how many are in), 2 refused before the first change.

## Way back
- Functions: the same command with `--root <checkout of the earlier commit>`.
- Migrations: none by this tool. `docs/migration-geri-donus-notlari.v1.json` has the note for each file.
- A function that did not exist before is not deleted by this tool; without its switch it does nothing.

## Tests
`python3 -I -m unittest discover -s tools/live_update -p 'test_*.py'` runs without a network. What the provider really answers is only shown by a run against the trial project, which comes before the live one.
