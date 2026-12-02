// OST-083: server-side TTL for the membership check.
//
// SKELETON (red commit): the decision always asks the store, which is how
// `motion-check-membership` behaves today. The green commit replaces the body.

/** How long a store verification (`verified_at`) answers for the store. */
export const MEMBERSHIP_TTL_SECONDS = 60;

/** The columns of a stored entitlement row this decision reads. */
export interface MembershipTtlRow {
  app_id?: unknown;
  state?: unknown;
  expires_at?: unknown;
  verified_at?: unknown;
}

export type MembershipRowDecision =
  | { action: "use_stored"; granting: boolean; appId: string }
  | { action: "refresh" };

export function decideMembershipRow(
  _row: MembershipTtlRow,
  _now: Date,
  _ttlSeconds: number = MEMBERSHIP_TTL_SECONDS,
): MembershipRowDecision {
  return { action: "refresh" };
}
