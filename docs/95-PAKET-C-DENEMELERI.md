# Package C: the cases on two phones (O2-106 to O2-109)

Prepared 2026-12-23, **not run**: no case below has been seen on a phone, a simulator or against a store. List: `tools/trial_project/cases.v1.json`. Trial project and its rules: `docs/93-DENEME-PROJESI-KURULUMU.md`.

    trial_project.py cases            all cases (no network)
    trial_project.py cases heir-apple one case: accounts, settings, needs, numbered steps with the expected result
    trial_project.py look heir-apple before      compares the server with the list; reads only
    trial_project.py look all before             every case after a fresh seed

`look` proves the target like every other command, asks one SELECT about the accounts of the case, and names each difference. It cannot see the screen: that part is written down by the person who looks. A case has passed when every `look` says OK and every "see" was seen; otherwise write what was seen.

## Before
1. The trial project is installed from the tree that is tried (`readback` OK), and `seed O2-106 O2-107 O2-108 O2-109` has run; `look all before` is OK. Nobody runs `tools/two_phones` or `unseed` meanwhile: both remove all made-up accounts.
2. The package is built for the trial project: `--dart-define=MOTION_SUPABASE_URL=…` and `--dart-define=MOTION_SUPABASE_PUBLISHABLE_KEY=…` with the values of the trial project, never a secret key. O2-108 and O2-109 also need the app switches that `cases.v1.json` names under `rows`. They are changed in a throw-away worktree and never committed.
3. Set the settings of the row with `trial_project.py setting NAME VALUE`, and take them away with `off` afterwards.
4. One case, one account. A case that broke off starts again only after `unseed` and `seed`, which reset ALL cases.

5. "running" holds only inside the paid period, and a test month is about 5 minutes. When a slow person gets "out of date", press Refresh status and look again: the server has not asked the store since the period ended. After a cancellation it then says "ended": go on with the next step.

## MOTION_TEST_PURCHASES
Needed by every case of O2-107, by none of O2-106, O2-108 and O2-109. A store's test purchase counts only for an account with a running review grant (O2-048), and such an account is a member anyway, so nothing could be seen. `setting MOTION_TEST_PURCHASES made-up` makes one exception: accounts with a fixed id of this kit, in the project that the value names (the kit adds it). In every other project, and with any other value, it is off. **Never set it in the live project;** a list of the live settings must not contain the name.

## Stores (O2-107)
- The server asks the stores itself. Without these every purchase fails after the payment (`store_not_configured`): Apple `MOTION_APPLE_ROOT_CAS_BASE64`, and entered by a person in the panel `MOTION_APPLE_IAP_KEY_ID`, `MOTION_APPLE_IAP_ISSUER_ID`, `MOTION_APPLE_IAP_PRIVATE_KEY`; Google, also by a person, `MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT`.
- Not known: whether a sandbox purchase works on the iPhone simulator. Apple's help page speaks of devices with a development-signed app. Until it is tried, these cases need an iPhone. StoreKit testing in Xcode is no proof here: our server refuses its receipts.
- Times by Google's page (read 2026-12-23): a month is 5 minutes, a year 30, at most six renewals, grace 5 minutes, hold 10. Apple's help page: a month is 5 minutes by default, up to 12 renewals.
- A store account can hold one Ostinato subscription at a time. Between two cases let it end, or on Apple clear the purchase history of the sandbox account.
- `wait` and `declined` need the settings named under "needs". How a refund is made in Apple's sandbox was not read: look it up first.
- `notice-google` is not run before the founder has decided it: a push subscription for the trial project would also receive the messages about real purchases.
- Not in the list: the free trial of Motion+ (closed), an old Apple purchase without an account mark (O2-049), and seven days without a connection (the founder's own list).

## Parents (O2-108)
(Google's settings; the backup sender has its own, `docs/94`.) The mail leaves only with `MOTION_SMTP_HOST` and what a person enters in the panel: `MOTION_SMTP_USER`, `MOTION_SMTP_PASSWORD`, `MOTION_MAIL_FROM`, `MOTION_CONSENT_DIGEST_KEY`. The page behind the link (`MOTION_CONSENT_PAGE_URL`) must ask the trial project; at another address than ours it also needs `MOTION_CONSENT_ALLOWED_ORIGINS`. Without such a page send the page's own requests by hand; the token is the last part of the link in the mail:

    printf '{"action":"view","token":"%s"}' "$TOKEN" | curl -sS -X POST -H 'Content-Type: application/json' --data @- "https://$MOTION_TRIAL_REF.supabase.co/functions/v1/motion-parental-consent"

The same with `{"action":"decide","token":"…","decision":"approve"}` or `"deny"`, and `{"action":"withdraw","token":"…"}`. Then the page itself has not been looked at; write that down. The made-up link that ran out is `EXPIRED_LINK["O2-108"]` in `people.py`.

The two `device-` cases begin without an account, so `look` has nothing to compare; the number of other accounts in `check` shows whether one was made.

## Two phones (O2-109)
The server side has a test of its own, `tools/two_phones/run.py trial` in the app repository (in the app after O2-090 is merged; not yet run against the trial project). These cases are the look at the screens. Backup on an Android emulator, with the emulator's own store for backups:

    adb shell bmgr enable true
    adb shell bmgr transport com.android.localtransport/.LocalTransport
    adb shell bmgr backupnow com.yulalab.ostinato

After deleting the app, installing the same package brings the backup back. That is not Google's own backup.

## Afterwards
`unseed`, every setting `off`, `readback` OK. The result goes into the row's receipt: case, system, what was seen, what was not shown.
