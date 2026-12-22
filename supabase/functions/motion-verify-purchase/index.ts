import { createClient } from "npm:@supabase/supabase-js@2.117.1";
import {
  rateLimitRefusal,
  VERIFY_PURCHASE_RATE,
} from "../_shared/motion_edge_rate_limit.ts";
import {
  type EntitlementWrite,
  entitlementWriteFromProvider,
  isMotionAppId,
} from "../_shared/motion_purchase_claim.ts";
import {
  StoreConfigurationError,
  type StoreEvidence,
  verifyApplePurchase,
  verifyGooglePurchase,
} from "../_shared/motion_store_provider.ts";
import {
  type EntitlementTable,
  refreshStoredEntitlement,
} from "../_shared/motion_entitlement_refresh.ts";
import {
  storeNewRight,
  type StoreRightResult,
} from "../_shared/motion_purchase_order.ts";
import { INCOMPLETE_VERIFICATION } from "../_shared/motion_membership_ttl.ts";
import { admitPurchase } from "../_shared/motion_test_purchase.ts";
import { recordMotionPlusTrial } from "../_shared/motion_trial_ledger.ts";
import { resolveOstinatoRestore } from "../_shared/motion_ostinato_restore.ts";
import { newPurchaseAnswer } from "../_shared/motion_purchase_age.ts";

type PurchaseRequest = StoreEvidence & {
  store: "apple" | "google";
  /** Did the person press "Restore purchases"? Not sent before 2.0. */
  restoreRequested?: boolean;
};

function readPurchaseRequest(value: unknown): PurchaseRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const body = value as Record<string, unknown>;
  if (
    !isMotionAppId(body.originatingAppId) ||
    (body.store !== "apple" && body.store !== "google") ||
    typeof body.productId !== "string" ||
    body.productId.length < 1 || body.productId.length > 160 ||
    typeof body.verificationData !== "string" ||
    body.verificationData.length > 200000 ||
    (body.transactionId !== undefined &&
      typeof body.transactionId !== "string") ||
    (body.restoreRequested !== undefined &&
      typeof body.restoreRequested !== "boolean")
  ) return null;
  return {
    originatingAppId: body.originatingAppId,
    store: body.store,
    productId: body.productId,
    verificationData: body.verificationData,
    transactionId: body.transactionId as string | undefined,
    restoreRequested: body.restoreRequested as boolean | undefined,
  };
}

/** Null when the row went to another purchase in the meantime. */
async function updateOwnRow(
  admin: EntitlementTable,
  row: EntitlementWrite,
): Promise<StoreRightResult | null> {
  const { data, error } = await admin.from("motion_entitlements")
    .update(row)
    .eq("store", row.store)
    .eq("original_transaction_id", row.original_transaction_id)
    .eq("user_id", row.user_id)
    .select("user_id");
  if (error) return { ok: false, code: error.code };
  return data?.length ? { ok: true, kept: false } : null;
}

function verifiedAnswer(row: EntitlementWrite): Response {
  return Response.json({
    userId: row.user_id,
    appId: row.app_id,
    productId: row.product_id,
    state: row.state,
    expiresAt: row.expires_at,
    lastVerifiedAt: row.verified_at,
  });
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") {
    return Response.json({ error: "method_not_allowed" }, { status: 405 });
  }
  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const url = Deno.env.get("SUPABASE_URL");
  const publishable = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !publishable || !serviceKey) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  let body: PurchaseRequest | null;
  try {
    const raw = await request.text();
    if (raw.length > 220000) {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }
    body = readPurchaseRequest(JSON.parse(raw));
  } catch {
    body = null;
  }
  if (!body) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }

  const auth = createClient(url, publishable, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error: authError } = await auth.auth.getUser(
    authorization.slice("Bearer ".length),
  );
  if (authError || !data.user) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  // Per-user limit (OST-054): before the store is asked or a table is read.
  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const refused = await rateLimitRefusal(
    admin,
    data.user.id,
    VERIFY_PURCHASE_RATE,
  );
  if (refused) return refused;

  // O2-046: may this account make a NEW purchase? Asked only of a version that
  // says nobody pressed "Restore purchases"; "allowed" while the rule is off.
  const mayBuy = body.restoreRequested === false
    ? await newPurchaseAnswer(admin, data.user.id)
    : "allowed";

  let verified;
  try {
    verified = body.store === "apple"
      ? await verifyApplePurchase(body)
      // Not acknowledged before the rule is met. A purchase that already has
      // its row is acknowledged by the next membership refresh.
      : await verifyGooglePurchase(body, {
        acknowledge: mayBuy === "allowed",
      });
  } catch (error) {
    // Never treat provider timeouts, configuration faults or invalid signed
    // data as an unverified but usable purchase.
    const code = error instanceof StoreConfigurationError
      ? "store_not_configured"
      : "store_unavailable";
    return Response.json({ error: code }, { status: 503 });
  }
  const matching = verified.filter((claim) =>
    claim.productId === body.productId
  );
  if (matching.length !== 1) {
    return Response.json({ error: "purchase_not_verified" }, { status: 403 });
  }
  // O2-048: a test purchase counts only within a running review grant; on any
  // other account it is answered like a purchase the store does not confirm.
  const admission = await admitPurchase(
    admin,
    matching[0],
    data.user.id,
    new Date(),
  );
  if (admission.kind === "unavailable") {
    return Response.json({ error: "verification_write_failed" }, {
      status: 503,
    });
  }
  if (admission.kind === "refused") {
    return Response.json({ error: "purchase_not_verified" }, { status: 403 });
  }
  const claim = admission.purchase;
  let row = await entitlementWriteFromProvider(
    claim,
    data.user.id,
    new Date(),
  );
  // OST-056 (H-2): an Ostinato subscription bought by an account that has
  // since been deleted is restored on the new account; while that account (or
  // any other account) still owns it, it is "bound to another account".
  // Ostinato scope only: Motion+ and the frozen four apps keep the 403 below.
  let restored = false;
  if (!row) {
    const outcome = await resolveOstinatoRestore(
      admin,
      claim,
      data.user.id,
      new Date(),
      body.restoreRequested !== false,
    );
    // Only a version that sent the mark can get this answer. The purchase
    // stays unfinished in the app and can be restored with the button.
    if (outcome.kind === "not_requested") {
      return Response.json({ error: "purchase_restore_required" }, {
        status: 409,
      });
    }
    if (outcome.kind === "ended") return verifiedAnswer(outcome.row);
    if (outcome.kind === "conflict") {
      return Response.json({ error: "purchase_account_conflict" }, {
        status: 409,
      });
    }
    if (outcome.kind === "unavailable") {
      return Response.json({ error: "verification_write_failed" }, {
        status: 503,
      });
    }
    if (outcome.kind === "row") {
      row = outcome.row;
      restored = true;
    }
  }
  if (!row) {
    return Response.json({ error: "purchase_not_verified" }, { status: 403 });
  }

  const { data: existing, error: lookupError } = await admin
    .from("motion_entitlements")
    .select("user_id,app_id,product_id")
    .eq("store", row.store)
    .eq("original_transaction_id", row.original_transaction_id)
    .maybeSingle();
  if (lookupError) {
    return Response.json({ error: "verification_write_failed" }, {
      status: 503,
    });
  }
  if (existing && existing.user_id !== data.user.id) {
    return Response.json({ error: "purchase_account_conflict" }, {
      status: 409,
    });
  }
  // O2-046: a purchase without a row that would give a right counts as new. It
  // stays unfinished in the app; the same event is accepted once an age is
  // stated. A purchase with a row and an ended one pass as before.
  if (
    !existing && mayBuy !== "allowed" &&
    (row.state === "active" || row.state === "grace")
  ) {
    return mayBuy === "unavailable"
      ? Response.json({ error: "verification_write_failed" }, { status: 503 })
      : Response.json({ error: "purchase_age_required" }, { status: 409 });
  }
  // A Motion+ purchase that started a free trial is recorded once per
  // account, before the entitlement row (O2-047-F): a row with a fresh
  // `verified_at` always has its trial recorded. When the record fails the row
  // is stored as due for another check and the verification stays retryable.
  const trialRecorded = await recordMotionPlusTrial(
    admin,
    data.user.id,
    claim,
  );
  if (!trialRecorded) {
    row = { ...row, verified_at: INCOMPLETE_VERIFICATION };
  }
  // A purchase without a row may meet another purchase of the same product
  // (O2-052): the better right stays, the answer is about the one that was sent.
  const stored = (existing ? await updateOwnRow(admin, row) : null) ??
    await storeNewRight(
      admin,
      row,
      claim,
      new Date(),
      (held) => refreshStoredEntitlement(admin, held, new Date()),
    );
  // A second account restoring the same subscription at the same moment loses
  // on the unique (store, original_transaction_id) key: "bound to another
  // account", not a server fault. Restore path only; every other path keeps
  // its 503.
  if (restored && !stored.ok && stored.code === "23505") {
    return Response.json({ error: "purchase_account_conflict" }, {
      status: 409,
    });
  }
  if (!stored.ok || !trialRecorded) {
    return Response.json({ error: "verification_write_failed" }, {
      status: 503,
    });
  }
  return verifiedAnswer(row);
});
