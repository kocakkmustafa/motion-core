// O2-052: two purchases of one product share one row of `motion_entitlements`
// (primary key user, app, store, product), and the store may deliver an older
// purchase after a newer one. Which of the two stays?
//
// The stored state may be out of date in both directions (ended, or renewed),
// so the store is always asked about the stored purchase first. Then:
// - A purchase that gives access comes before one on hold, and that one before
//   one that has ended.
// - Of two that give access: a real one before a test one (O2-048), one that
//   renews before a canceled one, then the later end.
// - A test purchase never takes the place of a real one that may come back.
// - When the store cannot answer about the stored purchase, a real purchase
//   that renews or ends later is stored all the same: a person who has just paid
//   never waits for an answer about another purchase.
//
// The write names the row and the state it decided about, so a change in
// between (a parallel request, a store notification) is noticed and the
// decision is made again.
import type {
  RefreshResult,
  StoredEntitlement,
} from "./motion_entitlement_refresh.ts";
import type {
  EntitlementWrite,
  ProviderVerifiedPurchase,
} from "./motion_purchase_claim.ts";

/** The minimal admin-client surface used here. */
export interface EntitlementRows {
  // deno-lint-ignore no-explicit-any
  from(table: "motion_entitlements"): any;
}

export type StoreRightResult =
  /** Written, or rightly not written because the stored right stays. */
  | { ok: true; kept: boolean }
  | { ok: false; code?: string };

const KEY = "user_id,app_id,store,product_id";
const MAX_ATTEMPTS = 3;
/** After this long past its end a stored purchase is not expected back. */
const LONG_ENDED_MS = 45 * 24 * 60 * 60 * 1000;

function givesAccess(
  row: { state?: string; expires_at: string },
  now: Date,
): boolean {
  return (row.state === "active" || row.state === "grace") &&
    Date.parse(row.expires_at) > now.getTime();
}

/** 2 gives access, 1 may come back (payment on hold), 0 has ended. */
function rank(
  granting: boolean,
  purchase: ProviderVerifiedPurchase | null,
): number {
  if (granting) return 2;
  return purchase?.state === "hold" ? 1 : 0;
}

/** Both give access: does the stored one stay? */
function heldStays(
  held: ProviderVerifiedPurchase,
  incoming: ProviderVerifiedPurchase,
): boolean {
  const heldTest = held.testPurchase === true;
  if (heldTest !== (incoming.testPurchase === true)) return !heldTest;
  const heldEnds = held.state === "canceled";
  if (heldEnds !== (incoming.state === "canceled")) return !heldEnds;
  return Date.parse(held.expiresAt) >= Date.parse(incoming.expiresAt);
}

/** The store cannot answer about the stored purchase: does it stay? */
function unknownStays(
  held: { state?: string; expires_at: string },
  incoming: ProviderVerifiedPurchase,
  granting: boolean,
  now: Date,
): boolean {
  // Nothing is won by replacing a right nobody can judge now.
  if (!granting) return true;
  return incoming.state === "canceled" && givesAccess(held, now) &&
    Date.parse(held.expires_at) >= Date.parse(incoming.expiresAt);
}

/** Stores a verified right whose purchase has no row yet. */
export async function storeNewRight(
  admin: EntitlementRows,
  row: EntitlementWrite,
  purchase: ProviderVerifiedPurchase,
  now: Date,
  refresh: (held: StoredEntitlement) => Promise<RefreshResult>,
): Promise<StoreRightResult> {
  const table = () => admin.from("motion_entitlements");
  const readHeld = () =>
    table()
      .select(`${KEY},original_transaction_id,state,expires_at`)
      .eq("user_id", row.user_id)
      .eq("app_id", row.app_id)
      .eq("store", row.store)
      .eq("product_id", row.product_id)
      .maybeSingle();
  const granting = givesAccess(row, now);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let { data: held, error } = await readHeld();
    if (error) return { ok: false };
    if (held && held.original_transaction_id !== row.original_transaction_id) {
      const asked = held.original_transaction_id;
      const current = await refresh(held as StoredEntitlement);
      if (current.ok) {
        // Read again: the check has written what the store said.
        ({ data: held, error } = await readHeld());
        if (error) return { ok: false };
        if (
          !held || held.original_transaction_id !== asked ||
          givesAccess(held, now) !== current.granting
        ) continue;
        const heldRank = rank(current.granting, current.claim);
        const newRank = rank(granting, purchase);
        const realMayReturn = heldRank > 0 && purchase.testPurchase &&
          !current.claim?.testPurchase;
        if (
          heldRank > newRank || realMayReturn ||
          (heldRank === 2 && newRank === 2 && current.claim &&
            heldStays(current.claim, purchase))
        ) return { ok: true, kept: true };
      } else if (unknownStays(held, purchase, granting, now)) {
        return { ok: true, kept: true };
      } else if (
        purchase.testPurchase &&
        Date.parse(held.expires_at) > now.getTime() - LONG_ENDED_MS
      ) {
        // It may be a paid right: a test purchase waits for the answer.
        return { ok: false };
      }
    }
    const write = held
      ? table().update(row)
        .eq("user_id", row.user_id)
        .eq("store", row.store)
        .eq("original_transaction_id", held.original_transaction_id)
        .eq("state", held.state)
        .eq("expires_at", held.expires_at)
      : table().upsert(row, { onConflict: KEY, ignoreDuplicates: true });
    const { data: written, error: writeError } = await write.select("user_id");
    if (writeError) return { ok: false, code: writeError.code };
    if (written?.length === 1) return { ok: true, kept: false };
  }
  return { ok: false };
}
