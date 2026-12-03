# Changelog

## Unreleased (OST-204)

Additive, optional recommended minimum version from the server. Defaults keep today's behavior exactly.

- New `MotionRecommendedMinVersion({ios, android})` (each `x.y.z` or null; `fromJson` returns null for anything malformed) and optional `recommendedMinVersion` on `MotionMembershipStatus` and `MotionMembershipRecord` (named, default null; the record's stored form reads and writes it as an optional key, so an older reader ignores it).
- The server (`motion-check-membership`) adds the field to 200 answers only when `MOTION_RECOMMENDED_MIN_VERSIONS` holds a well-formed entry for the asking app; otherwise the answer is byte-for-byte the old one. It is advisory: the host compares its own version and may show a dismissible prompt; nothing blocks use.
- No existing signature changes and no new dependency.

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
