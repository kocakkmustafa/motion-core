# Changelog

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

- `MotionAccountRuntime.initialize(..., LocalStorage? sessionStorage)`: null (default) leaves Supabase's default storage untouched; only a host that passes one changes where the session is persisted.
- New pure-Dart `MotionMigratingSessionStorage(primary:, legacy:, onEvent:)` and `MotionSessionMigrationOutcome`: moves a session from the old store to the host's store once (write, read back, compare, only then clear the old copy), discards a corrupt old record, and falls back to the old store when the new one fails so a session is never lost. Core adds no platform dependency; the host supplies the `LocalStorage` (for example Keychain-backed).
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
