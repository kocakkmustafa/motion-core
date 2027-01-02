import {
  entitlementWriteFromProvider,
  type MotionStore,
  originatingAppForStoredProduct,
  type ProviderVerifiedPurchase,
} from "./motion_purchase_claim.ts";
import {
  lookupApplePurchase,
  lookupGooglePurchase,
  StoreConfigurationError,
  type StoreEvidence,
  type StoreLookup,
} from "./motion_store_provider.ts";
import { INCOMPLETE_VERIFICATION } from "./motion_membership_ttl.ts";
import { admitPurchase } from "./motion_test_purchase.ts";
import { recordMotionPlusTrial } from "./motion_trial_ledger.ts";
import {
  accountMarkerMismatch,
  isOstinatoRestoreScope,
  markerAccountDeleted,
  type MarkerRpc,
  restoreWrite,
} from "./motion_ostinato_restore.ts";

// One stored entitlement row re-verified with its store. Shared by the
// membership check (pull) and the store server notifications (push): a
// notification is only a trigger, the stored row changes only after the
// store itself confirms the current state.

export interface StoredEntitlement {
  user_id: string;
  app_id: string;
  store: MotionStore;
  product_id: string;
  original_transaction_id: string;
  /** Stored state, when the caller has it (membership check). */
  state?: string;
}

export type RefreshError =
  | "membership_unavailable"
  | "store_not_configured"
  | "store_unavailable"
  // OST-118: the store answered, but not in a form this server understands.
  // The row is left as it is (never revoked); callers answer 503.
  | "store_response_unknown";

export type RefreshResult =
  | {
    ok: true;
    /** Active or grace with a future expiry after this refresh. */
    granting: boolean;
    /** Scope of the refreshed row ("motion_plus" or an app ID); null when revoked. */
    appId: string | null;
    /** The store-verified claim the row was written from, if any. */
    claim: ProviderVerifiedPurchase | null;
    /** False when a verified Motion+ trial could not be recorded; the row is
     * then stored as due for another check. */
    trialRecorded: boolean;
  }
  | { ok: false; error: RefreshError };

/** A verifier answers a lookup; a bare claim array is the legacy form
 * (an empty array there means "the store has no such purchase"). */
export type StoreVerifierAnswer = ProviderVerifiedPurchase[] | StoreLookup;

export interface StoreVerifiers {
  apple: (evidence: StoreEvidence) => Promise<StoreVerifierAnswer>;
  google: (evidence: StoreEvidence) => Promise<StoreVerifierAnswer>;
}

const defaultVerifiers: StoreVerifiers = {
  apple: lookupApplePurchase,
  google: lookupGooglePurchase,
};

function asLookup(answer: StoreVerifierAnswer): StoreLookup {
  return Array.isArray(answer) ? { kind: "claims", claims: answer } : answer;
}

/** The minimal admin-client surface this module writes through. */
export interface EntitlementTable {
  from(
    table:
      | "motion_entitlements"
      | "motion_trial_ledger"
      | "motion_store_review_access",
    // deno-lint-ignore no-explicit-any
  ): any;
  /** Present on the real admin client; used by the Ostinato restore only. */
  rpc?: MarkerRpc["rpc"];
}

async function updateRow(
  admin: EntitlementTable,
  row: StoredEntitlement,
  values: Record<string, unknown>,
): Promise<boolean> {
  const { error } = await admin.from("motion_entitlements")
    .update(values)
    .eq("store", row.store)
    .eq("original_transaction_id", row.original_transaction_id)
    .eq("user_id", row.user_id);
  return !error;
}

/**
 * A failed retry of a revoked row stamps verified_at (state untouched), so the
 * store is not asked again on every call. Only while the row is the one that
 * was read: the mark or the time that another request has written since then
 * stays.
 */
export async function stampFailedRetry(
  admin: EntitlementTable,
  row: StoredEntitlement & { verified_at: string },
  now: Date,
): Promise<void> {
  await admin.from("motion_entitlements")
    .update({ verified_at: now.toISOString() })
    .eq("store", row.store)
    .eq("original_transaction_id", row.original_transaction_id)
    .eq("user_id", row.user_id)
    .eq("state", "revoked")
    .eq("verified_at", row.verified_at);
}

export async function refreshStoredEntitlement(
  admin: EntitlementTable,
  row: StoredEntitlement,
  now: Date,
  verifiers: StoreVerifiers = defaultVerifiers,
): Promise<RefreshResult> {
  const fail = (error: RefreshError): RefreshResult => ({ ok: false, error });
  if (row.store !== "apple" && row.store !== "google") {
    return fail("membership_unavailable");
  }
  const origin = originatingAppForStoredProduct(row.store, row.product_id);
  if (!origin || !row.original_transaction_id) {
    return fail("membership_unavailable");
  }
  let lookup: StoreLookup;
  try {
    const evidence: StoreEvidence = {
      originatingAppId: origin,
      productId: row.product_id,
      transactionId: row.store === "apple"
        ? row.original_transaction_id
        : undefined,
      verificationData: row.store === "google"
        ? row.original_transaction_id
        : "",
    };
    lookup = asLookup(
      row.store === "apple"
        ? await verifiers.apple(evidence)
        : await verifiers.google(evidence),
    );
  } catch (error) {
    return fail(
      error instanceof StoreConfigurationError
        ? "store_not_configured"
        : "store_unavailable",
    );
  }
  // A row that is already revoked keeps its expiry (OST-118): re-revoking it
  // must not push it back into the membership query's 45-day window.
  const revoked: Record<string, unknown> = {
    state: "revoked",
    verified_at: now.toISOString(),
    ...(row.state === "revoked" ? {} : { expires_at: now.toISOString() }),
  };
  // Not a denial: the row stays as it is. The alarm carries no identifiers.
  const unknown = (): RefreshResult => {
    console.error(
      JSON.stringify({
        event: "motion_membership_unknown_provider_response",
        store: row.store,
      }),
    );
    return fail("store_response_unknown");
  };
  if (lookup.kind === "unknown") return unknown();
  const claims = lookup.kind === "claims" ? lookup.claims : [];
  const matching = claims.filter(
    (claim) => claim.reference === row.original_transaction_id,
  );
  if (matching.length > 1) return fail("membership_unavailable");
  // The store returned purchases but not this one (its own item may have been
  // dropped by the scope filter): that is not a confirmed absence.
  if (matching.length === 0 && claims.length > 0) return unknown();
  // O2-048: a test purchase counts only within a running review grant.
  const admission = matching.length === 0
    ? null
    : await admitPurchase(admin, matching[0], row.user_id, now);
  if (admission?.kind === "unavailable") return fail("membership_unavailable");
  if (admission?.kind !== "admitted") {
    // A provider-confirmed missing transaction (or a test purchase without a
    // grant) must not retain an older active row until its original expiry or
    // be retried every refresh.
    if (!await updateRow(admin, row, revoked)) {
      return fail("membership_unavailable");
    }
    return {
      ok: true,
      granting: false,
      appId: null,
      claim: null,
      trialRecorded: true,
    };
  }
  const claim = admission.purchase;
  let verified = await entitlementWriteFromProvider(
    claim,
    row.user_id,
    now,
  );
  // OST-056 (H-2): an OSTINATO row whose purchase is bound to another account
  // marker is a subscription restored after that account was deleted. The
  // server's deletion receipt confirms it; the receipt gone or unreadable
  // never revokes (unchanged + alarm, as OST-118). The frozen four apps and
  // Motion+ rows never reach this branch: their mismatch revokes, as before.
  if (
    !verified && row.app_id === "ostinato" &&
    isOstinatoRestoreScope(claim) &&
    await accountMarkerMismatch(claim, row.user_id)
  ) {
    const deleted = await markerAccountDeleted(
      admin,
      row.store,
      claim.accountMarker,
    );
    if (deleted === "error") return fail("membership_unavailable");
    if (deleted !== "deleted") return unknown();
    verified = await restoreWrite(claim, row.user_id, now);
  }
  if (!verified) {
    // Account token mismatch or unsupported product is an explicit denial.
    if (!await updateRow(admin, row, revoked)) {
      return fail("membership_unavailable");
    }
    return {
      ok: true,
      granting: false,
      appId: null,
      claim: null,
      trialRecorded: true,
    };
  }
  // The trial record comes first (O2-047-F): a row that answers for the store
  // without asking it (fresh `verified_at`) always has its trial recorded, for
  // a repeated and for a parallel request too.
  const trialRecorded = await recordMotionPlusTrial(
    admin,
    row.user_id,
    claim,
  );
  const values = trialRecorded
    ? { ...verified }
    : { ...verified, verified_at: INCOMPLETE_VERIFICATION };
  if (!await updateRow(admin, row, values)) {
    return fail("membership_unavailable");
  }
  return {
    ok: true,
    granting: (verified.state === "active" || verified.state === "grace") &&
      new Date(verified.expires_at) > now,
    appId: verified.app_id,
    claim,
    trialRecorded,
  };
}
