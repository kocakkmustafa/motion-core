// OST-083: server-side TTL for the membership check.
//
// `motion-check-membership` re-verifies every stored entitlement row with its
// store. A verification already happened moments ago when the row's
// `verified_at` (written by every successful refresh, store notification and
// purchase verification) is younger than the TTL: the stored row answers and
// the store is not asked again. Anything unexpected about the row goes back to
// the store, exactly as before. The decision is pure: it reads the row and the
// clock it is given, nothing else.
//
// Worst-case staleness of a cancellation whose store notification was missed:
// this TTL plus the client cache (60 s + 10 min, decision 2026-12-01).

/** How long a store verification (`verified_at`) answers for the store. */
export const MEMBERSHIP_TTL_SECONDS = 60;

/**
 * `verified_at` of a row whose verification could not be recorded completely
 * (O2-047-F: the trial record is missing). The time is a mark, not a moment:
 * it is older than every window in which a stored row answers for the store,
 * so each check asks the store again and repeats the missing write, and only a
 * complete verification replaces it.
 */
export const INCOMPLETE_VERIFICATION = "1970-01-01T00:00:00.000Z";

export function isIncompleteVerification(verifiedAt: string): boolean {
  return Date.parse(verifiedAt) === Date.parse(INCOMPLETE_VERIFICATION);
}

/** Another isolate's clock may run a little ahead of this one. */
const FUTURE_SKEW_MS = 5000;

/** The states the membership query selects; a stored answer only for these. */
const STORED_STATES = ["active", "grace", "expired"];

/** The columns of a stored entitlement row this decision reads. */
export interface MembershipTtlRow {
  app_id?: unknown;
  state?: unknown;
  expires_at?: unknown;
  verified_at?: unknown;
}

export type MembershipRowDecision =
  | {
    action: "use_stored";
    /** Same rule as the refresh: active or grace AND a future expiry (a row
     * past its expiry is never "stored": it goes back to the store). */
    granting: boolean;
    /** The row's scope: an app ID or "motion_plus". */
    appId: string;
  }
  | { action: "refresh" };

export function decideMembershipRow(
  row: MembershipTtlRow,
  now: Date,
  ttlSeconds: number = MEMBERSHIP_TTL_SECONDS,
): MembershipRowDecision {
  const refresh: MembershipRowDecision = { action: "refresh" };
  const {
    app_id: appId,
    state,
    expires_at: expiresAt,
    verified_at: verifiedAt,
  } = row;
  if (
    typeof appId !== "string" || typeof state !== "string" ||
    typeof expiresAt !== "string" || typeof verifiedAt !== "string" ||
    !STORED_STATES.includes(state)
  ) return refresh;
  const verified = Date.parse(verifiedAt);
  const expires = Date.parse(expiresAt);
  if (!Number.isFinite(verified) || !Number.isFinite(expires)) return refresh;
  const age = now.getTime() - verified;
  // Not yet old enough to ask again, and not implausibly far in the future
  // (a corrupt or tampered value must never keep the store out for good).
  if (age < -FUTURE_SKEW_MS || age >= ttlSeconds * 1000) return refresh;
  // An active or grace row past its expiry contradicts itself (a renewal due
  // that the store notification has not recorded yet): only the store can tell
  // a renewal from a lapse, so such a row goes back to it. Only a row the store
  // itself just marked "expired" is trusted as "no".
  const granting = state === "active" || state === "grace";
  if (granting && expires <= now.getTime()) return refresh;
  return { action: "use_stored", granting, appId };
}
