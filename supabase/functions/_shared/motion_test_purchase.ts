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
//
// One more way in exists for the trial project only (O2-107): a running grant
// already answers "member" by itself, so with it buying, refund and expiry
// could never be seen. `MOTION_TEST_PURCHASES=made-up:<project>` admits a test
// purchase without a grant for the accounts of tools/trial_project, known by
// their fixed ids. The sign-in service draws the ids of real accounts, so the
// setting gives them nothing. The value must name the project in which the
// function runs (SUPABASE_URL, set by the provider): copied into another project
// it is off, like every other value, an empty one and a missing one. A running
// grant decides first, so the rule above it stays as it is.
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

export const TEST_PURCHASES_ENV = "MOTION_TEST_PURCHASES";
// Same rule as tools/trial_project/people.py `account_id`.
const MADE_UP_ACCOUNT = /^0a220000-\d{4}-4000-8000-\d{12}$/;
const HOSTED_PROJECT = /^https:\/\/([a-z]{20})\.supabase\.co$/;

function madeUpPurchasesCount(
  env: (name: string) => string | undefined,
): boolean {
  const project = HOSTED_PROJECT.exec(env("SUPABASE_URL") ?? "")?.[1];
  return project !== undefined &&
    env(TEST_PURCHASES_ENV) === `made-up:${project}`;
}

export async function admitPurchase(
  admin: ReviewGrantTable,
  purchase: ProviderVerifiedPurchase,
  userId: string,
  now: Date,
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): Promise<PurchaseAdmission> {
  // A real purchase costs no extra read and changes in nothing.
  if (!purchase.testPurchase) return { kind: "admitted", purchase };
  const { data: grant, error } = await admin
    .from("motion_store_review_access")
    .select("user_id,purpose,expires_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) return { kind: "unavailable" };
  if (!reviewGrantIsActive(grant, userId, now)) {
    return MADE_UP_ACCOUNT.test(userId) && madeUpPurchasesCount(env)
      ? { kind: "admitted", purchase }
      : { kind: "refused" };
  }
  const grantEnd = Date.parse(grant.expires_at);
  const expiresAt = Date.parse(purchase.expiresAt) > grantEnd
    ? new Date(grantEnd).toISOString()
    : purchase.expiresAt;
  return { kind: "admitted", purchase: { ...purchase, expiresAt } };
}
