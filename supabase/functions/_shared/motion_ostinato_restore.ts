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
// - The right moves only when the person asked for it (founder, 2026-12-22):
//   2.0 says with every purchase whether "Restore purchases" was pressed, and
//   an event the store delivered by itself is refused as "not_requested".
//   With no access left to move it gets the ended state; nothing is written.
//   Versions released before that say nothing and keep their answer. The mark
//   is the app's word, not a proof: leaving it out or forging it gives what a
//   released version gets, never more, because every rule here still applies.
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

/** The admin-client surface the restore flow reads the transaction owner with. */
export interface RestoreAdmin extends MarkerRpc {
  // deno-lint-ignore no-explicit-any
  from(table: "motion_entitlements"): any;
}

export type RestoreOutcome =
  /** Not an Ostinato restore case: the caller's normal answer stands. */
  | { kind: "not_applicable" }
  | { kind: "row"; row: EntitlementWrite }
  | { kind: "conflict" }
  | { kind: "not_verified" }
  /** Would move the right, but the person did not ask for a restore. */
  | { kind: "not_requested" }
  /** Not asked for, and no access is left to move: said, never written. */
  | { kind: "ended"; row: EntitlementWrite }
  | { kind: "unavailable" };

/**
 * The whole restore step of `motion-verify-purchase` for a purchase the shared
 * claim logic refused: only an Ostinato-scope purchase bound to another
 * account marker is considered; the transaction's stored owner decides first,
 * the server receipt only when there is no owner.
 */
export async function resolveOstinatoRestore(
  admin: RestoreAdmin,
  purchase: ProviderVerifiedPurchase,
  userId: string,
  now: Date,
  requested = true,
): Promise<RestoreOutcome> {
  if (
    !isOstinatoRestoreScope(purchase) ||
    !await accountMarkerMismatch(purchase, userId)
  ) return { kind: "not_applicable" };
  const { data: owner, error: ownerError } = await admin
    .from("motion_entitlements")
    .select("user_id")
    .eq("store", purchase.store)
    .eq("original_transaction_id", purchase.reference)
    .maybeSingle();
  const ownerId: string | null | "error" = ownerError
    ? "error"
    : (owner?.user_id ?? null);
  const deleted = ownerId === null
    ? await markerAccountDeleted(admin, purchase.store, purchase.accountMarker)
    : null;
  const decision = decideOstinatoRestore({
    owner: ownerId,
    userId,
    deleted,
    requested,
  });
  if (decision !== "restore" && decision !== "not_requested") {
    return { kind: decision };
  }
  const row = await restoreWrite(purchase, userId, now);
  if (!row) return { kind: "not_verified" };
  if (decision === "restore") return { kind: "row", row };
  // The stores restore only what gives access. Asking for the button here
  // would leave the event unfinished for good, and the store then refuses to
  // sell the same plan again.
  return row.state === "active" || row.state === "grace"
    ? { kind: "not_requested" }
    : { kind: "ended", row };
}

export type RestoreDecision =
  | "restore"
  | "conflict"
  | "not_verified"
  | "not_requested"
  | "unavailable";

/**
 * One subscription, one account. `owner` is the user the transaction's stored
 * row belongs to (null: none, "error": the lookup failed); `deleted` is the
 * receipt answer, asked only when there is no owner; `requested` is false only
 * when the app says that nobody pressed "Restore purchases". A right this
 * account already owns needs no request.
 */
export function decideOstinatoRestore(input: {
  owner: string | null | "error";
  userId: string;
  deleted: MarkerDeletedAnswer | null;
  requested?: boolean;
}): RestoreDecision {
  if (input.owner === "error") return "unavailable";
  if (input.owner !== null) {
    return input.owner === input.userId ? "restore" : "conflict";
  }
  if (input.deleted === "deleted") {
    return input.requested === false ? "not_requested" : "restore";
  }
  if (input.deleted === "error" || input.deleted === null) {
    return "unavailable";
  }
  return "not_verified";
}
