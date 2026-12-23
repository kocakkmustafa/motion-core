# Trial project: installing, trying, emptying (O2-022)

Tool: `tools/trial_project/trial_project.py` (Python 3.12 or newer, standard library only). It puts the Motion server into an empty hosted project that holds made-up data only, and empties it again. It is not a way to deploy the live project.

## What it needs
- `MOTION_TRIAL_REF` (where to), `MOTION_TRIAL_EXPECTED_REF` (the only allowed project), `MOTION_TRIAL_FORBIDDEN_REF` (the live one). No project id stands in this repository.
- An access token of the provider that is limited to this one project, in the Mac's keychain. The founder makes it and enters it himself. The kit reads it into its own process, never prints or stores it, and accepts only the limited kind (`sbp_fc…`).
- Permissions of the token: Projects (account-wide) read, which lists only the projects the token can reach and can be chosen together with one project; Database, Edge Functions and Edge function secrets read and write; Auth config read. Nothing else is used. Writing the sign-in settings would need Project settings read and write, which can also pause and delete the project, so the kit only reads them and a person enters them in the panel.

## When it refuses (exit code 2, nothing written by that step)
- a ref is missing, malformed, the live one, or not the expected one: before any request and before the keychain is read;
- the token is missing or of the wide kind; the list of projects cannot be read, is empty, or names any other project; the project is not running. This is asked again **before every write**, so a token that is widened later stops the run;
- the project holds tables or functions that the kit did not put there, or accounts before the first installation, or a history that is not the beginning of this tree's migrations;
- the project does not carry the mark of the kit (an empty schema `trial_project_kit`, made by `install`): `seed`, `unseed`, `setting` and `empty` touch nothing without it, because the live project has tables of the same names.

## Order
1. `python3 tools/trial_project/local_run.py --out-dir <new folder>`: the whole kit on the local stack. It writes `schema-list.txt`, the list of all tables, columns, functions, rights and triggers, from an installation made by the Supabase CLI. The list belongs to exactly these migrations; with others the kit refuses it.
2. `trial_project.py plan` and `check`: what would go in, where, and what is there now.
3. `trial_project.py install --list <folder>/schema-list.txt`: narrow default rights, all migrations by version (each one a transaction together with its line in the history), all functions with exactly the files they import; then the read-back. The sign-in settings of `supabase/config.toml` are entered in the panel before; `check` names what is still open there. A stopped installation goes on where it stopped when it is started again.
4. `trial_project.py seed O2-045 …`, `unseed`. The accounts are made up, under `trial.example.com`; the password comes from `MOTION_TRIAL_ACCOUNT_PASSWORD`; use one made for this only, because it stands in the statement and the provider may log a failed one. `O2-102` makes 1,000 (`--load-people N`). The load run (`tools/load_run`, docs/91) makes and removes its own 2,000 and refuses to start while accounts of `O2-102` are there: do not seed that row before it.
   The cases of package C and the check `look`: docs/95.
5. `trial_project.py setting NAME VALUE`, `setting NAME off`: a switch for a test. Secrets are refused here; a person enters them in the provider's panel.
6. `trial_project.py empty`, then `empty --yes`: the way back. It takes away functions, all `MOTION_*` settings with the entered secrets, tables, database functions, schedules, accounts and the project's sign-in log. Accounts that the kit did not make up stop it until their number is named.

New migrations and functions need no change in the kit: it reads the folders. A new setting that `settings.v1.json` does not know is named by `plan`, stays unset, and makes the read-back red if somebody sets it.

## Read-back
Compared: versions and text of the migrations; the lines of the list; deployed functions with their gateway session check; names of the settings (every switch must be missing, which is its off state); running schedules (none); five sign-in settings (return addresses, shortest password, anonymous sign-in, confirmation of the address, open sign-up). Not compared: other sign-in settings, the text of a deployed function, the provider's own schemas, the rights on the schema `public` itself, default rights, extensions. Secrets and plain settings that are set are shown by name only; mail without the address of the trial's own consent page is red.

## Not shown by the local run
- The provider's real interface: its answers are made up after its published description (read 2026-12-23). The first `check` and `install` show whether they hold; a difference stops the kit.
- The functions that the run calls are served from the tree by the local stack; the uploaded copies are only checked for completeness.
- `unseed` leaves rows that name no account (the mail counters of the day, consents of a device) and the provider's sign-in log.
- Emptying does not clear the provider's own logs or records of open sign-ins and past schedules, keeps the empty table of the history, and leaves the default rights for new tables narrow and the sign-in settings as entered. Deleting the project does both.
- The free plan's limits. The kit makes nothing that costs money; the load run of `O2-102` looks at the limits first.
