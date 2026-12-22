// O2-046 (OST-085): the age rule before a NEW purchase. On only while
// MOTION_PURCHASE_AGE_RULE is exactly "on"; it is set nowhere.
//
// Founder's rule: a person who has not stated their age makes no new purchase;
// a right that exists and "Restore purchases" stay as they are. The approval of
// a parent is not asked for here: the store's family approval covers a purchase.
//
// Two places use it:
// - before the payment: the app asks `motion-check-membership` with
//   `newPurchase: true` and starts no purchase without "allowed";
// - behind it: `motion-verify-purchase` does not turn a purchase it has no row
//   for into a right while no age is stated. The purchase stays unfinished:
//   stating the age and sending it again give the right. On Google Play it is
//   not acknowledged either, so Play pays the money back if that does not
//   happen within its three days.
//
// A subscription with a row is never held back, also when it ended and starts
// again under the same number (App Store): there the question before the
// payment is the rule.
//
// Only a version that says whether a restore was asked for (`restoreRequested`,
// 2.0) is asked: for older ones nothing is read and every answer stays as it
// was.

export const PURCHASE_AGE_RULE_ENV = "MOTION_PURCHASE_AGE_RULE";

export type NewPurchaseAnswer =
  | "allowed"
  | "age_required"
  /** The rule could not be checked: no verdict. */
  | "unavailable";

/** The minimal admin-client surface used here. */
export interface PurchaseAgeClient {
  // deno-lint-ignore no-explicit-any
  from(table: "motion_age_declarations"): any;
}

export function purchaseAgeRuleOn(
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): boolean {
  return env(PURCHASE_AGE_RULE_ENV) === "on";
}

/** May this account make a new purchase? Reads nothing while the rule is off. */
export async function newPurchaseAnswer(
  admin: PurchaseAgeClient,
  userId: string,
): Promise<NewPurchaseAnswer> {
  if (!purchaseAgeRuleOn()) return "allowed";
  try {
    // Only whether there is a declaration; the age itself is not read.
    const { data, error } = await admin.from("motion_age_declarations")
      .select("user_id")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) return "unavailable";
    return data ? "allowed" : "age_required";
  } catch {
    return "unavailable";
  }
}
