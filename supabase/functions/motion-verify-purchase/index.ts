import { createClient } from "npm:@supabase/supabase-js@2.117.1";
import {
  rateLimitRefusal,
  VERIFY_PURCHASE_RATE,
} from "../_shared/motion_edge_rate_limit.ts";
import {
  entitlementWriteFromProvider,
  isMotionAppId,
} from "../_shared/motion_purchase_claim.ts";
import {
  StoreConfigurationError,
  type StoreEvidence,
  verifyApplePurchase,
  verifyGooglePurchase,
} from "../_shared/motion_store_provider.ts";
import { recordMotionPlusTrial } from "../_shared/motion_trial_ledger.ts";
import {
  accountMarkerMismatch,
  decideOstinatoRestore,
  isOstinatoRestoreScope,
  markerAccountDeleted,
  restoreWrite,
} from "../_shared/motion_ostinato_restore.ts";

type PurchaseRequest = StoreEvidence & { store: "apple" | "google" };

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
      typeof body.transactionId !== "string")
  ) return null;
  return {
    originatingAppId: body.originatingAppId,
    store: body.store,
    productId: body.productId,
    verificationData: body.verificationData,
    transactionId: body.transactionId as string | undefined,
  };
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

  let verified;
  try {
    verified = body.store === "apple"
      ? await verifyApplePurchase(body)
      : await verifyGooglePurchase(body);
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
  let row = await entitlementWriteFromProvider(
    matching[0],
    data.user.id,
    new Date(),
  );
  // OST-056 (H-2): an Ostinato subscription bought by an account that has
  // since been deleted is restored on the new account; while that account (or
  // any other account) still owns it, it is "bound to another account".
  // Ostinato scope only: Motion+ and the frozen four apps keep the 403 below.
  let restored = false;
  if (
    !row && isOstinatoRestoreScope(matching[0]) &&
    await accountMarkerMismatch(matching[0], data.user.id)
  ) {
    const { data: owner, error: ownerError } = await admin
      .from("motion_entitlements")
      .select("user_id")
      .eq("store", matching[0].store)
      .eq("original_transaction_id", matching[0].reference)
      .maybeSingle();
    const ownerId: string | null | "error" = ownerError
      ? "error"
      : (owner?.user_id ?? null);
    const deleted = ownerId === null
      ? await markerAccountDeleted(
        admin,
        matching[0].store,
        matching[0].accountMarker,
      )
      : null;
    const decision = decideOstinatoRestore({
      owner: ownerId,
      userId: data.user.id,
      deleted,
    });
    if (decision === "conflict") {
      return Response.json({ error: "purchase_account_conflict" }, {
        status: 409,
      });
    }
    if (decision === "unavailable") {
      return Response.json({ error: "verification_write_failed" }, {
        status: 503,
      });
    }
    if (decision === "restore") {
      row = await restoreWrite(matching[0], data.user.id, new Date());
      restored = row !== null;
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
  const write = existing
    ? admin.from("motion_entitlements")
      .update(row)
      .eq("store", row.store)
      .eq("original_transaction_id", row.original_transaction_id)
      .eq("user_id", data.user.id)
    : admin.from("motion_entitlements")
      .upsert(row, { onConflict: "user_id,app_id,store,product_id" });
  const { error: writeError } = await write;
  // A second account restoring the same subscription at the same moment loses
  // on the unique (store, original_transaction_id) key: "bound to another
  // account", not a server fault. Restore path only; every other path keeps
  // its 503.
  if (restored && writeError?.code === "23505") {
    return Response.json({ error: "purchase_account_conflict" }, {
      status: 409,
    });
  }
  // A Motion+ purchase that started a free trial is recorded once per
  // account; a failed record keeps the verification retryable.
  if (
    writeError ||
    !await recordMotionPlusTrial(admin, data.user.id, matching[0])
  ) {
    return Response.json({ error: "verification_write_failed" }, {
      status: 503,
    });
  }
  return Response.json({
    userId: row.user_id,
    appId: row.app_id,
    productId: row.product_id,
    state: row.state,
    expiresAt: row.expires_at,
    lastVerifiedAt: row.verified_at,
  });
});
