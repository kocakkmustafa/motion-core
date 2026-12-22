// O2-048 (OST-084, decision 28): a test purchase is not a paid right.
//
// Both stores let a tester buy without paying (Apple: the sandbox environment;
// Google Play: `testPurchase` on the purchase), and such a purchase renews and
// verifies like a real one. It may count only for an account that holds a
// running, server-issued review grant (`motion_store_review_access`, at most 90
// days), and never longer than that grant. For every other account the store's
// confirmation gives nothing.
//
// The store names the environment in every answer, so nothing about it is
// stored: a purchase is judged again each time it is verified. Both ways into
// `motion_entitlements` (purchase and refresh) pass through here first.
import type { ProviderVerifiedPurchase } from "./motion_purchase_claim.ts";
import { reviewGrantIsActive } from "./motion_review_access.ts";

/** The minimal admin-client surface the grant is read with. */
export interface ReviewGrantTable {
  // deno-lint-ignore no-explicit-any
  from(table: "motion_store_review_access"): any;
}

export type PurchaseAdmission =
  /** Go on with this purchase (a test purchase ends with the grant). */
  | { kind: "admitted"; purchase: ProviderVerifiedPurchase }
  /** A test purchase on an account without a running review grant. */
  | { kind: "refused" }
  /** The grant could not be read: no verdict. */
  | { kind: "unavailable" };

export async function admitPurchase(
  admin: ReviewGrantTable,
  purchase: ProviderVerifiedPurchase,
  userId: string,
  now: Date,
): Promise<PurchaseAdmission> {
  // A real purchase costs no extra read and changes in nothing.
  if (!purchase.testPurchase) return { kind: "admitted", purchase };
  const { data: grant, error } = await admin
    .from("motion_store_review_access")
    .select("user_id,purpose,expires_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) return { kind: "unavailable" };
  if (!reviewGrantIsActive(grant, userId, now)) return { kind: "refused" };
  const grantEnd = Date.parse(grant.expires_at);
  const expiresAt = Date.parse(purchase.expiresAt) > grantEnd
    ? new Date(grantEnd).toISOString()
    : purchase.expiresAt;
  return { kind: "admitted", purchase: { ...purchase, expiresAt } };
}
