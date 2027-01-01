# Changelog

## Unreleased (a deletion while the app stands still)

Only for hosts that pass a `lastConfirmationStore`. No signature that a host uses changes.

- `deleteCommonAccount`: the five seconds for clearing the record of the last confirmation count only while the app runs. Before, an app that stood still for longer than that (paused, or its thread was busy) ended the wait although the store needed only milliseconds; the deletion was not sent and the page said that the request failed. A store that really hangs still ends it after five seconds.
- Unchanged: the whole operation keeps its 20 seconds by the clock.

## Unreleased (account wording, Turkish and Hindi)

Text only; no API, string id or behaviour change. Hosts show the new sentences after moving their pin.

- Turkish: the sentences for an unanswered age question, the two under-13 account blocks, a parental refusal and an account that waits for a parent now say that the person can keep practising on this device; the old wording could be read as practice going on by itself (`ageLimitedUntilAnswer`, `ageBlockedAccount`, `ageBlockedAccountParentPath`, `consentDecided`, `parentalConsentNeeded`).
- Hindi: the two under-13 account blocks use the same verb for deleting an account as the rest of the page (`ageBlockedAccount`, `ageBlockedAccountParentPath`).

## Unreleased (O2-116, server functions)

No change in the Dart package, no migration, no new answer. What the shared server does differently for every app that uses it:

- Stricter: `motion-parental-consent` sends at most five mails a day to one parent address, whichever accounts ask. The device path had this limit already; both paths now share one count. One more request gets the known `429 daily_limit`, leaves no row and takes nothing from the other limits. An approval by that parent starts the count of the address again, a refusal does not. A family with several children who use the same parent address shares the five. The limit of five a day per account stays.
- `motion-parental-consent`: when the mail server took the whole mail and only its reply was lost, the mail counts as sent: the answer is `pending` and the link in it works. Before, the answer was `503 mail_unavailable` and a mail that did arrive carried a dead link. When the mail did not go out after all, a new one can be asked for after ten minutes, or on the next UTC day when the five of the day are used up; the link of an earlier mail is replaced in this case too. A definite refusal of the mail server answers `503` as before.
- `motion-check-membership`: when the store gives no answer for a revoked purchase, the time of that attempt is written only while the stored row is still the one that was read. What another request has written since then stays.
- The calls of the trial ledger end after three seconds and then count as failed, as an error did before. The answers for a failed ledger are the known ones: `motion-check-membership` offers no trial, `motion-verify-purchase` answers `503 verification_write_failed` and can be repeated, `motion-offer-eligibility` answers `503 server_unavailable`, `motion-store-notifications` answers `503` and the store sends the notice again.

## Unreleased (O2-116, a deletion whose answer is lost)

Only for hosts that pass a `lastConfirmationStore`; for every other host nothing changes. No signature changes.

- `deleteCommonAccount` clears the record of the last confirmation before the deletion request is sent. Before, the record stayed when the answer was lost or the app was closed first, and a start without a network could open the deleted account until the seven days were over. Until the runtime is started again, nothing confirms that person on the device, unless the record could not be cleared, so that the deletion was not sent, or the server definitely refused it (a 4xx other than 401 and 408).
- When the record can neither be cleared nor overwritten within five seconds, the deletion is not sent and `deleteCommonAccount` throws a `StateError`; `MotionAccountPage` says that the request failed. The person can try again; when the store hangs, only after a new start of the app. A `MotionLastConfirmationStore` therefore has to complete a `write` or `clear` only when it is stored, and to throw when it did not work.
- A refused deletion costs only the start without a network: the person stays signed in and keeps everything on the device. The next answer of the server that confirms the person allows such a start again. When the network goes away just before the request leaves, the cost is the same, but only an answer after a new start of the app allows such a start again.
- Known limits: another device learns of a deletion only when it reaches the server, so it can still open without a network until its own seven days, by its own clock, are over; the same holds for an account that is deleted on the server without this device. When the app is closed and started again with a network while the server is still at work on the deletion, that start can confirm the person once more; then starts without a network can open the account for up to seven days from that moment, or until a check gets an answer.

## Unreleased (O2-116, start without a network, password before deletion)

New API, nothing removed. A host that passes nothing new starts as before; the deletion dialog changes for every host that shows `MotionAccountPage`.

- `MotionAccountRuntime.initialize(lastConfirmationStore: …)` with `MotionLastConfirmation`, `MotionLastConfirmationStore` and `motionOfflineStartLimit` (7 days). With a store, a person the server confirmed on this device less than seven days ago is let in when the app starts and the server does not answer. The stored session must belong to the same person. The check is repeated every 30 seconds and on app resume; a refusal closes the account and clears the record. Without a store: as before, a start without a network does not open the account.
- The record holds the account id and the time, no token and no e-mail. The host keeps it outside device backups. Sign-out, the guest choice, a refusal, another person and a deletion clear it. The seven days are counted with the clock of the device: a record from the future counts as none.
- The deletion dialog of `MotionAccountPage` asks for the account password. `MotionAccountClient.confirmPassword` checks it with a sign-in apart from the session of the app; a wrong password throws `MotionPasswordRefused` and no deletion is sent. The server is then asked to end the session of that check (best effort). When the session of the app is renewed while the dialog is open or the check runs, nothing is deleted and the page says that the request failed; before, it said nothing. "Forgot password" in the dialog sends the reset mail. New optional constructor parameter `passwordProof` (for tests and special hosts).
- For every host, about a person who was confirmed before: when the server refuses a token that is past its expiry (`bad_jwt`), the renewal of the session decides; until it is answered the person stays in. Before, the account closed. When the SDK swaps the session during a check that gets no answer, the person stays in after that one wait, and the new session is checked next.
- Known limit: on a device whose clock is behind, the server can refuse a token the device still takes for valid; the account closes as before, and the record is cleared.
- `deleteCommonAccount` and the request to the server are unchanged, so released apps keep working. Hosts whose tests delete through the page have to enter a password there; a fake client overrides `confirmPassword`.

## Unreleased (O2-057, texts of the parent path)

Two appended strings; no signature and no existing text changes.

- `MotionAccountString.ageBlockedParentPath` and `ageBlockedAccountParentPath` (14 languages): "Under 13 an account needs the approval of a parent or guardian." `MotionAccountPage` shows them instead of `ageBlocked` and `ageBlockedAccount` only when the host offers the parent path (`underThirteenConsentEnabled: true` and `onUnderThirteen` set). Every other host keeps "13 and older".
- A host moves its pin to this revision before or together with the switch that opens the parent path; with an older revision a refused child still reads that accounts are for people 13 and older.

## Unreleased (O2-NIGHT-SEEN)

- Layout only: the account page leaves space between the text, the fields and the button of the age question, the parent approval form, sign-in and sign-up, the new password form and the profile name. Before, they touched. No text, key or signature changes; a host with golden images of this page renews them.

## Unreleased (O2-116, legal pages in the reader's language)

No public API change.

- `MotionAccountPage` and `MotionMembershipPage` open the privacy page and the terms in the language their own texts are shown in. Before, both opened the Turkish pages in every language. Turkish keeps its address without a language; a host language without a Core catalog shows English texts and opens the English pages.

## Unreleased (O2-116, no network while signed in)

No public API change except one optional parameter of `forTesting`.

- A person the server confirmed in this run stays signed in when the session cannot be renewed or checked because no answer comes (transport error, 5xx, timeout, 408, 429, a reply that is not the server's). Before, `MotionAccountRuntime` went to `unavailable` and `MotionIdentityGate` covered the app. Phase, `userId` and the screen under the gate stay as they are.
- An unanswered check is repeated every 30 seconds and on app resume. A refusal (revoked session, deleted account, another person) closes the account when it arrives, also when it comes after the wait has ended or after a newer check has begun.
- `isCurrentSessionVerified` therefore also stays true, for the confirmed person only, while the server is out of reach. Requests to the server are still judged by the server. `refreshIdentity()` still completes with the error.
- Known limits: a renewed session is still covered by "Checking account…" while its own check waits (at most 10 seconds when the network hangs at that moment); the screen under it keeps its state. A broken sign-in link that is opened without a network still closes the account until the next check.
- Unchanged: a start without a network does not open the account, a sign-in without a confirmation stays closed, other stream errors close, and the membership grace period keeps its limit.

## Unreleased (O2-116, session restore ordering)

One new optional interface; nothing changes for a host that does not use it.

- `MotionSignOutNote`: a `sessionStorage` that implements it is told when the account reports a sign-out, also while one of its writes is still running. The removal itself keeps its place after that write, and a write that was queued before the sign-out is left out. A store that wraps another has to forward the call; `MotionMigratingSessionStorage` does not.

## Unreleased (O2-058, session restore ordering)

No public API change.

- Writes and removals of a host's `sessionStorage` are applied in their order; a restored record only continues the open session. The restore at the start and the renewal of a record past its expiry work as before.
- `MotionAccountRuntime` applies Auth events in order with sign-in, sign-out, guest choice and account change: after one of these a session starts with a sign-in event. A host that calls `recoverSession`, or `setSession` in a way that refreshes, for a person whose session it has closed has to use a sign-in instead; otherwise the device ends signed out.

## Unreleased (O2-057)

New ages for Denmark and for unknown or unlisted countries; additive options for accounts that never stated an age. No existing signature changes.

- `MotionAgePolicy.version` is `2026-12-22.1`: Denmark 15 (was 13), unknown or unlisted country 18 (was 16). All other ages are unchanged.
- An age is judged by the table it was stated with: `MotionAgePolicy.consentAgeFor(country, policyVersion)`. Declarations with `2026-10-21.1` keep their result in the app and on the server, so no existing account becomes restricted or open. **The server needs migration `20261222180000` before a consumer publishes this revision**; without it a person in Denmark who is 13 or 14 is limited in the app while the server calls the account open, and the request to the parent answers `consent_not_required`. **All five apps move their pin to this revision before the first one with the new table is published**: an older revision ignores the version of a declaration and shows an account as open that the server keeps limited.
- `MotionAccountPage(limitUndeclaredAge: false)`: true keeps the profile of a signed-in account without a stated age closed until it answers. `ageQuestionOnly: false`: true shows nothing but the age question (and the way to a parent, if one is needed), with "Not now". `onAgeQuestionClosed` tells the host when the question is over.
- A signed-in account that answers with an age under 13 is no longer handed to `onUnderThirteen`: that way makes a second account. It gets `onAgeBlocked` and its own text.
- "Refresh account" also reads the age and the parent's answer again. What the page shows stays until the new answer is here, and stays when the read fails; the page then says that the request failed.
- After a parent's refusal or withdrawal the page says so and no longer offers a form that can only fail. `already_decided` has its own text.
- `MotionAgeAnswerRefused`: a host that wraps the client throws it when an earlier answer on the device stands against a new age; the page explains it instead of "request failed".
- Appended strings (14 languages): `ageLimitedUntilAnswer`, `ageBlockedAccount`, `consentDecided`, `answerLater`, `ageAnswerKept`.

## Unreleased (O2-058)

The current session is checked again after a replacement. No public API change except one optional parameter of `forTesting`.

- When the SDK puts a new `Session` object in place while a check runs, the answer is still dropped, and the current session is now checked by itself with its own token, at most three times in a row. After that the phase is `unavailable` (retry, continue as guest). A replaced session inherits no proof, exactly as before; a sign-out, a guest choice or a newer check is never followed by such a check.
- A replacement without an event after a finished check is noticed too: for the first minute after `initialize` with a stored session, when the app is resumed, and when the gate has to wait.
- `refreshIdentity()` does not wait for a check that starts because its own answer was dropped. An explicit check takes over a waiting one.
- `MotionIdentityGate`: once a session that came without an event has its own proof, the gate opens with a fresh scope. The retained State is not shown again. Before, only a new host key opened it; a host that resets its key sees no difference. A token refresh that arrives before that proof also starts a fresh scope. What a person sees: if the replacement comes after the app has opened, the checking screen returns for one request and the content starts again; without a connection at that moment it ends on retry and guest.
- `MotionIdentityGate`: after 15 seconds of "Checking account…" the existing retry and guest choices appear (existing texts, 14 languages). The gate stays closed; a late answer still opens it.

## Unreleased (O2-095-C1)

Texts, one additive option and one layout fix. No key or existing signature changes.

- Additive: `MotionMembershipPage(appBenefit: null)`. A host may pass its own, already translated sentence about what its subscription opens. Without it the page shows the shared `guidedBenefit` text exactly as before. Only a host that builds the page itself can pass it: the default pages opened by `MotionAccountPage` and `requireMotionPaidAccess` keep the shared text. A host with its own membership page is not affected; if that page reads `guidedBenefit`, the host replaces the text there.
- `deleteExplanation` (14 languages) names the Yula Lab account and says that access ends in every Yula Lab app that uses it. The sentence about cancelling the store subscription is unchanged.
- The deletion dialog now always scrolls when it does not fit (before only with `onManageSubscriptionInDeleteDialog`): at large text on a small screen the end of the text was cut off.
- German consent texts say "zustimmen" (approve) instead of "bestätigen" (confirm) and name parents or guardians; the Arabic parent email label names the guardian too. Clearer words in `ageIntro` (Japanese, Korean) and `ageStoreMismatch` (Hindi).
- Consumer tests that contain the old wording must be updated when their pin moves.

## Unreleased (O2-017)

- Dependencies: `supabase_flutter` is pinned exactly to 2.18.5 (was 2.18.4), together with `motion_entitlements`; the two pins must always move in one change. A consumer that moves its pin to this revision must let its own `supabase_flutter` line resolve to 2.18.5 (an exact pin must be moved to it), or version resolution fails. Consumers on an older pin are not affected. The only library change in 2.18.5 is that pausing the app also cancels the pending reconnect of a dropped Realtime socket; this package does not use Realtime.

## Unreleased (OST-061)

- Additive: `MotionAccountString.weakPassword` (14 languages). When sign-up or "save new password" is refused with an `AuthException` whose `code` is `weak_password` (too short, too easy to guess, or found in a known leak), the account page shows it instead of the generic "could not complete" text. The server's raw message is never shown. Every other error keeps its text. The recovery form's local 8-character check is unchanged.

## Unreleased (OST-094)

- Additive: `MotionAuthCallbackFailure` (expired, invalid, accessDenied, unknown), `classifyAuthCallbackFailure`, and `MotionAccountRuntime.callbackFailure` / `clearCallbackFailure()` publish the class of a failed auth-callback link (never the raw server text). Phases and the OST-059 path are unchanged.

## Unreleased (post-review notes for #69, #70)

- Dependencies (#69): `supabase_flutter` is pinned exactly to 2.18.4 and `url_launcher` to 6.3.3. A consumer that pins this revision must pull its own `supabase_flutter` and `url_launcher` lines to the same versions, or version resolution fails.
- OST-093 slice 1: `deleteCommonAccount` refreshes the session before deleting. On a definite 4xx from the refresh the error is surfaced as is; when the outcome is unknown it throws `MotionOperationUnknown` and no delete request is sent. Consumer test fakes must answer the `refresh_token` request.
- YENİ-33: the user-facing account brand is "Yula Lab" in all 14 languages; "Motion+" is unchanged and the string keys are unchanged. Consumer tests that assert on these texts must be updated.

## Unreleased (OST-204)

Additive, optional recommended minimum version from the server. Defaults keep today's behavior exactly.

- New `MotionRecommendedMinVersion({ios, android})` (each `x.y.z` or null; `fromJson` returns null for anything malformed) and optional `recommendedMinVersion` on `MotionMembershipStatus` and `MotionMembershipRecord` (named, default null; the record's stored form reads and writes it as an optional key, so an older reader ignores it).
- The server (`motion-check-membership`) adds the field to 200 answers only when `MOTION_RECOMMENDED_MIN_VERSIONS` holds a well-formed entry for the asking app; otherwise the answer is byte-for-byte the old one. It is advisory: the host compares its own version and may show a dismissible prompt; nothing blocks use.
- No existing signature changes and no new dependency.

## Unreleased (OST-059)

An auth/callback error no longer closes a verified session. No new public API, no schema change.

- supabase_flutter publishes a failed deep-link `?code=` exchange (a foreign or malformed callback link, a missing PKCE verifier) as an `AuthException` on the auth state stream. `MotionAccountRuntime` and `MotionIdentityGate` used to treat every stream error as "identity unavailable", so one stray link locked a signed-in user out.
- Now, when a session exists and the error is an `AuthException` that is not an `AuthRetryableFetchException`, the runtime goes `verifying` and re-checks the session with the server (`getUser`): a sound session ends `verified`, an unreachable or contradicting server ends honestly `unavailable`. The gate shows its neutral "checking" state meanwhile, not the Retry / guest screen.
- Unchanged: non-auth stream errors, `AuthRetryableFetchException` (network) and a signed-out device keep the old behaviour exactly.

## Unreleased (OST-229)

Additive, opt-in store subscription shortcut in the account deletion dialog. Defaults keep today's dialog exactly.

- `MotionAccountPage(onManageSubscriptionInDeleteDialog: null)`: when set, the deletion confirmation dialog also shows the existing translated "Manage store subscription" label as a button that calls it. The dialog stays open; cancel and confirm are unchanged. Without it nothing is shown, so hosts that do not pass it are unaffected. Independent of `onManageSubscription`. No new strings, no new dependency, no pricing or subscription behavior change.

## Unreleased (OST-058)

Additive, opt-in session storage. Defaults keep Supabase's own storage exactly.

- O2-058-T1: `MotionMigratingSessionStorage` keeps the old copy one launch longer: the first later launch that reads a usable session from the primary store removes it. Until then a refresh or a new sign-in is written to both stores; a sign-out clears both. A sign-out always clears the old store, also when that store was unavailable at the start, and throws when it cannot. New event code `legacy_update_failed`. No signature changes. Consumer tests that expect the old store to be empty right after the move must expect it after the next launch. A host creates one instance per process.

- `MotionAccountRuntime.initialize(..., LocalStorage? sessionStorage)`: null (default) leaves Supabase's default storage untouched; only a host that passes one changes where the session is persisted.
- New pure-Dart `MotionMigratingSessionStorage(primary:, legacy:, onEvent:)` and `MotionSessionMigrationOutcome`: moves a session from the old store to the host's store once (write, read back, compare; O2-058-T1 above says when the old copy is cleared), discards a corrupt old record, and falls back to the old store when the new one fails so a session is never lost. Core adds no platform dependency; the host supplies the `LocalStorage` (for example Keychain-backed).
- When both stores hold a usable session (a fallback write can leave the primary copy older, even revoked), the later `expires_at` wins; a garbage record never overrides a usable one; a sign-out that starts while a persist is failing wins; `primary_remove_failed` is reported.
- `motionLegacySessionKey(url)`: the key Supabase's default storage uses (`sb-<first host label>-auth-token`), for hosts that build their own legacy store.
- Not covered: the PKCE code verifier (short-lived, single use) keeps its Supabase default storage.

## 0.9.0

Additive, opt-in under-13 parental consent (ADR-008 / VELI-01). Defaults keep
the first-release behavior exactly.

- `MotionAgeBand.underThirteenConsentRequired` (appended); `MotionAgePolicy.bandFor(..., underThirteenConsent: false)`.
- `MotionParentalConsent.withdrawn` (appended).
- `MotionAgeStatus.bandOn/restrictedOn`, `purchaseRestrictedOn`, `storeDecidesPurchaseOn` take `underThirteenConsent` (default false).
- `MotionConsentRequestError.invalidDeviceToken`, `alreadyDecided` (appended after `mailUnavailable`; existing indexes unchanged).
- New `MotionDeviceConsentToken`, `MotionDeviceConsentStatus`, `MotionParentalConsentMachine`, `MotionConsentEvent`.
- `MotionAccountClient.requestDeviceConsent`, `deviceConsentStatus`, `signUpUnderThirteen`.
- `MotionAccountOperation.deviceConsent` (appended).
- `MotionAccountPage(underThirteenConsentEnabled: false, onUnderThirteen)` and `MotionMembershipPage(underThirteenConsentEnabled: false)`. With the flag on but no `onUnderThirteen`, the page keeps the permanent block.

Consumer note: exhaustive `switch` over `MotionAgeBand`, `MotionParentalConsent`,
`MotionConsentRequestError` or `MotionAccountOperation` must handle the new
values before pinning 0.9.0.

## 0.8.1 and earlier

See git history.
