// OST-056 (H-2): an Ostinato subscription belongs to the store account, not to
// the Motion account. When the Motion account that bought it has been deleted,
// the subscription is restored on the new account; while that account still
// stands it is "bound to another account".
//
// Rules (decision H-2, Yönetim 2026-12-03):
// - Ostinato only: originatingAppId "ostinato" AND the Ostinato scope. Motion+
//   and the frozen four apps keep the shared claim logic untouched.
// - "Deleted" is a fact of the SERVER's deletion receipt, never the client's.
// - One subscription, one account: an existing row for the transaction decides
//   first; the receipt is asked only when there is no owner.
// - Nothing here relaxes scope, reference, expiry or state checks: a restore
//   still goes through `entitlementWriteFromProvider`, with the new account's
//   own marker in place of the old one.
import {
  type EntitlementWrite,
  entitlementWriteFromProvider,
  expectedAccountMarker,
  type MotionStore,
  type ProviderVerifiedPurchase,
  purchaseScope,
} from "./motion_purchase_claim.ts";

/** An Ostinato purchase in the Ostinato scope (not Motion+, not another app). */
export function isOstinatoRestoreScope(
  purchase: ProviderVerifiedPurchase,
): boolean {
  return purchase.originatingAppId === "ostinato" &&
    purchaseScope(
        purchase.store,
        purchase.originatingAppId,
        purchase.productId,
        purchase.basePlanId,
      ) === "ostinato";
}

/** The purchase is bound to an account marker other than this account's. */
export async function accountMarkerMismatch(
  purchase: ProviderVerifiedPurchase,
  userId: string,
): Promise<boolean> {
  const expected = await expectedAccountMarker(purchase.store, userId);
  return expected !== null && purchase.accountMarker !== expected;
}

/** The entitlement row of the NEW account, written from the verified purchase. */
export async function restoreWrite(
  purchase: ProviderVerifiedPurchase,
  userId: string,
  now: Date,
): Promise<EntitlementWrite | null> {
  if (!isOstinatoRestoreScope(purchase)) return null;
  const expected = await expectedAccountMarker(purchase.store, userId);
  if (expected === null) return null;
  return entitlementWriteFromProvider(
    { ...purchase, accountMarker: expected },
    userId,
    now,
  );
}

export type MarkerDeletedAnswer = "deleted" | "not_deleted" | "error";

/** The minimal admin-client surface the receipt lookup goes through. */
export interface MarkerRpc {
  rpc?(
    fn: "motion_marker_account_deleted",
    args: { p_store: string; p_marker: string },
  ): PromiseLike<{ data: unknown; error: unknown }>;
}

/** Has the account behind this purchase marker been deleted (server receipt)? */
export async function markerAccountDeleted(
  admin: MarkerRpc,
  store: MotionStore,
  marker: string,
): Promise<MarkerDeletedAnswer> {
  if (!marker) return "not_deleted";
  if (typeof admin.rpc !== "function") return "error";
  try {
    const { data, error } = await admin.rpc("motion_marker_account_deleted", {
      p_store: store,
      p_marker: marker,
    });
    if (error) return "error";
    if (data === true) return "deleted";
    if (data === false) return "not_deleted";
    return "error";
  } catch {
    return "error";
  }
}

export type RestoreDecision =
  | "restore"
  | "conflict"
  | "not_verified"
  | "unavailable";

/**
 * One subscription, one account. `owner` is the user the transaction's stored
 * row belongs to (null: none, "error": the lookup failed); `deleted` is the
 * receipt answer, asked only when there is no owner.
 */
export function decideOstinatoRestore(input: {
  owner: string | null | "error";
  userId: string;
  deleted: MarkerDeletedAnswer | null;
}): RestoreDecision {
  if (input.owner === "error") return "unavailable";
  if (input.owner !== null) {
    return input.owner === input.userId ? "restore" : "conflict";
  }
  if (input.deleted === "deleted") return "restore";
  if (input.deleted === "error" || input.deleted === null) {
    return "unavailable";
  }
  return "not_verified";
}
