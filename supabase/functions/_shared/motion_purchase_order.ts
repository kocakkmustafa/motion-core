// O2-052: two purchases of one product share one row of `motion_entitlements`
// (primary key user, app, store, product), and the store may deliver an older
// purchase after a newer one. Which of the two stays?
//
// - A purchase that no longer gives access never replaces one that does.
// - Between two that seem to give access, the store is asked again about the
//   stored one: a right that has ended in the meantime gives way. Of two real
//   (or two test) purchases the later end stays; a real one always comes before
//   a test one (O2-048).
//
// The write names the row it decided about, so a parallel request that changed
// it in between is noticed and the decision is made again.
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

function givesAccess(
  row: { state?: string; expires_at: string },
  now: Date,
): boolean {
  return (row.state === "active" || row.state === "grace") &&
    Date.parse(row.expires_at) > now.getTime();
}

function heldStays(
  held: ProviderVerifiedPurchase,
  incoming: ProviderVerifiedPurchase,
): boolean {
  const heldTest = held.testPurchase === true;
  const incomingTest = incoming.testPurchase === true;
  if (heldTest !== incomingTest) return incomingTest;
  return Date.parse(held.expiresAt) >= Date.parse(incoming.expiresAt);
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
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { data: held, error } = await table()
      .select(`${KEY},original_transaction_id,state,expires_at`)
      .eq("user_id", row.user_id)
      .eq("app_id", row.app_id)
      .eq("store", row.store)
      .eq("product_id", row.product_id)
      .maybeSingle();
    if (error) return { ok: false };
    if (
      held && held.original_transaction_id !== row.original_transaction_id &&
      givesAccess(held, now)
    ) {
      if (!givesAccess(row, now)) return { ok: true, kept: true };
      const current = await refresh(held as StoredEntitlement);
      if (!current.ok) return { ok: false };
      if (
        current.granting && current.claim && heldStays(current.claim, purchase)
      ) return { ok: true, kept: true };
    }
    const write = held
      ? table().update(row)
        .eq("store", row.store)
        .eq("original_transaction_id", held.original_transaction_id)
        .eq("user_id", row.user_id)
      : table().upsert(row, { onConflict: KEY, ignoreDuplicates: true });
    const { data: written, error: writeError } = await write.select("user_id");
    if (writeError) return { ok: false, code: writeError.code };
    if (written?.length === 1) return { ok: true, kept: false };
  }
  return { ok: false };
}
