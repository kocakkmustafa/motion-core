import {
  type ProviderVerifiedPurchase,
  purchaseScope,
} from "./motion_purchase_claim.ts";

// One Motion+ free trial per Motion account (migration 20261025120000).
//
// O2-051: the shared trial is not on offer (founder: no new trial at the start,
// Motion+ is not opened for sale). The record lives and dies with the account
// and nothing outlives it. Before the offer is switched on: see "Silip dönen
// kişi ve ücretsiz deneme" in docs/compliance/YAS-VELI-VE-SAKLAMA.md.

/** The server's setting for "the shared Motion+ trial is on offer". */
export const MOTION_PLUS_TRIAL_OFFER_ENV = "MOTION_PLUS_TRIAL_OFFER";

/** Off unless the setting is exactly "on". */
export function motionPlusTrialOffered(
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): boolean {
  return env(MOTION_PLUS_TRIAL_OFFER_ENV) === "on";
}

/**
 * How long one ledger call may take. A call that has not answered by then
 * counts as failed, like one that answers with an error; a write that was
 * stored all the same is met by the repeated one (the first record wins).
 */
export const TRIAL_LEDGER_TIMEOUT_MS = 3000;

/** The minimal admin-client surface used here. */
export interface LedgerTable {
  // deno-lint-ignore no-explicit-any
  from(table: "motion_trial_ledger"): any;
}

/**
 * Records a store-verified Motion+ free-trial purchase for the account. The
 * first record wins (later ones are ignored). Returns false only when the
 * write failed or did not answer in time; non-trial or non-Motion+ claims need no record. A test purchase
 * (O2-048) leaves none: it must not use up the account's real trial.
 */
export async function recordMotionPlusTrial(
  admin: LedgerTable,
  userId: string,
  claim: ProviderVerifiedPurchase,
): Promise<boolean> {
  if (!claim.freeTrial || claim.testPurchase) return true;
  const scope = purchaseScope(
    claim.store,
    claim.originatingAppId,
    claim.productId,
    claim.basePlanId,
  );
  if (scope !== "motion_plus") return true;
  const { error } = await admin.from("motion_trial_ledger").upsert({
    user_id: userId,
    scope: "motion_plus",
    store: claim.store,
    app_id: claim.originatingAppId,
    original_transaction_id: claim.reference,
  }, { onConflict: "user_id", ignoreDuplicates: true })
    .abortSignal(AbortSignal.timeout(TRIAL_LEDGER_TIMEOUT_MS));
  return !error;
}

/**
 * True when the account may not start a Motion+ trial: none is on offer (the
 * ledger is then not read), or it had its one. Null on error.
 */
export async function motionPlusTrialWithheld(
  admin: LedgerTable,
  userId: string,
): Promise<boolean | null> {
  return motionPlusTrialOffered()
    ? await motionPlusTrialUsed(admin, userId)
    : true;
}

/** True when the account already used its Motion+ trial; null on error or
 * when the ledger does not answer in time. */
export async function motionPlusTrialUsed(
  admin: LedgerTable,
  userId: string,
): Promise<boolean | null> {
  const { data, error } = await admin.from("motion_trial_ledger")
    .select("user_id")
    .eq("user_id", userId)
    .abortSignal(AbortSignal.timeout(TRIAL_LEDGER_TIMEOUT_MS))
    .maybeSingle();
  if (error) return null;
  return data !== null;
}
