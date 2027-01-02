import { createClient } from "npm:@supabase/supabase-js@2.117.1";
import {
  clientOptions,
  publishableKey,
  secretKey,
} from "../_shared/motion_api_keys.ts";
import {
  isMotionAppId,
  type MotionAppId,
} from "../_shared/motion_purchase_claim.ts";
import {
  refreshStoredEntitlement,
  stampFailedRetry,
  type StoredEntitlement,
} from "../_shared/motion_entitlement_refresh.ts";
import {
  CHECK_MEMBERSHIP_RATE,
  rateLimitRefusal,
} from "../_shared/motion_edge_rate_limit.ts";
import {
  evaluateMembership,
  type MembershipRow,
} from "../_shared/motion_membership_rows.ts";
import {
  authLookupStatus,
  classifyAuthLookup,
} from "../_shared/motion_auth_lookup.ts";
import { familyPlanOn, familyRight } from "../_shared/motion_family_plan.ts";
import { noteAppDay } from "../_shared/motion_app_day.ts";
import { recommendedMinVersion } from "../_shared/motion_recommended_version.ts";
import { reviewGrantIsActive } from "../_shared/motion_review_access.ts";
import { motionPlusTrialWithheld } from "../_shared/motion_trial_ledger.ts";
import { newPurchaseAnswer } from "../_shared/motion_purchase_age.ts";

function response(error: string, status: number): Response {
  return Response.json({ error }, { status });
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") return response("method_not_allowed", 405);
  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return response("unauthorized", 401);
  }
  let appId: MotionAppId;
  let newPurchase = false;
  try {
    const raw = await request.text();
    if (raw.length > 200) return response("invalid_request", 400);
    const body: unknown = JSON.parse(raw);
    if (
      typeof body !== "object" || body === null ||
      !("appId" in body) || !isMotionAppId(body.appId)
    ) return response("invalid_request", 400);
    appId = body.appId;
    newPurchase = "newPurchase" in body && body.newPurchase === true;
  } catch {
    return response("invalid_request", 400);
  }
  const url = Deno.env.get("SUPABASE_URL");
  const publishable = publishableKey();
  const serviceKey = secretKey();
  if (!url || !publishable || !serviceKey) {
    return response("server_unavailable", 503);
  }
  const auth = createClient(url, publishable, clientOptions(publishable));
  let lookup: Awaited<ReturnType<typeof auth.auth.getUser>>;
  try {
    lookup = await auth.auth.getUser(authorization.slice("Bearer ".length));
  } catch {
    // Auth did not answer at all: not a verdict on the token.
    console.error(JSON.stringify({
      event: "motion_auth_lookup_unavailable",
      endpoint: "check-membership",
      status: null,
      threw: true,
    }));
    return response("server_unavailable", 503);
  }
  const { data, error: authError } = lookup;
  const outcome = classifyAuthLookup(data?.user, authError);
  if (outcome === "unavailable") {
    console.error(JSON.stringify({
      event: "motion_auth_lookup_unavailable",
      endpoint: "check-membership",
      status: authLookupStatus(authError),
      threw: false,
    }));
    return response("server_unavailable", 503);
  }
  if (outcome !== "ok" || !data.user) return response("unauthorized", 401);
  const admin = createClient(url, serviceKey, clientOptions(serviceKey));
  // Per-user limit (OST-054): before any table read or store call.
  const refused = await rateLimitRefusal(
    admin,
    data.user.id,
    CHECK_MEMBERSHIP_RATE,
  );
  if (refused) return refused;
  // May a new purchase start (O2-046)? A question of its own: a paying person
  // does not wait for an answer about another purchase or for a store.
  if (newPurchase) {
    return Response.json({
      newPurchase: await newPurchaseAnswer(admin, data.user.id),
    });
  }
  // The app this account is used in (O2-054); a failure changes nothing here.
  await noteAppDay(admin, data.user.id, appId);
  // Advisory field of the 200 answers (OST-204); null adds nothing.
  const recommended = recommendedMinVersion(
    (name) => Deno.env.get(name),
    appId,
  );
  const advisory = recommended ? { recommendedMinVersion: recommended } : {};
  const now = new Date();
  const { data: reviewGrant, error: reviewLookupError } = await admin
    .from("motion_store_review_access")
    .select("user_id,purpose,expires_at")
    .eq("user_id", data.user.id)
    .maybeSingle();
  if (reviewLookupError) return response("membership_unavailable", 503);
  if (reviewGrantIsActive(reviewGrant, data.user.id, now)) {
    return Response.json({
      active: true,
      anyActive: true,
      motionPlusTrialAvailable: false,
      ...advisory,
    });
  }
  const recentExpiry = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000);
  const { data: rows, error: lookupError } = await admin
    .from("motion_entitlements")
    .select(
      "user_id,app_id,store,product_id,original_transaction_id,state,expires_at,verified_at",
    )
    .eq("user_id", data.user.id)
    // "revoked" rows are read too (OST-118): a row revoked by an unrecognised
    // store answer can recover; they are asked again only rarely (see
    // motion_membership_rows.ts). More rows than are processed are fetched so
    // the evaluation (not the query) picks the most relevant ones; newest
    // expiry first so that, past 60 rows, the oldest are the ones left out.
    .in("state", ["active", "grace", "expired", "revoked"])
    .gte("expires_at", recentExpiry.toISOString())
    .order("expires_at", { ascending: false })
    .limit(60);
  if (lookupError || !rows) {
    return response("membership_unavailable", 503);
  }

  // Rows refresh in parallel, each failure isolated to its row (OST-118);
  // the OST-083 TTL decision is applied per row inside the evaluation.
  const answer = await evaluateMembership(
    (rows as MembershipRow[]).map((row) => ({
      ...row,
      user_id: data.user.id,
    })),
    appId,
    now,
    (row) => refreshStoredEntitlement(admin, row as StoredEntitlement, now),
    { touch: (row) => stampFailedRetry(admin, row, now) },
  );
  // A place in somebody else's family plan (docs/97): asked only when the
  // person's own rows give no access, and only while the plan is switched on.
  let familyMember = false;
  if (familyPlanOn() && !(answer.ok && answer.active)) {
    const family = await familyRight(admin, data.user.id, appId, now);
    familyMember = family.kind === "active";
    // Not knowing is no "no"; a fault of the person's own row comes first.
    if (family.kind === "unknown" && answer.ok) {
      return response(family.error, 503);
    }
  }
  if (!answer.ok) {
    if (!familyMember) return response(answer.error, 503);
    return Response.json({
      active: true,
      anyActive: true,
      motionPlusTrialAvailable: false,
      familyMember,
      ...advisory,
    });
  }
  // No shared trial is on offer unless it is switched on (O2-051). Then: one
  // Motion+ free trial per account (read after the refresh above, which
  // records a newly verified trial). Unknown → no trial is offered; a row that
  // could not be verified (OST-118), or whose trial could not be recorded
  // (O2-047-F), also means no trial is offered.
  const withheld = await motionPlusTrialWithheld(admin, data.user.id);
  return Response.json({
    active: answer.active || familyMember,
    anyActive: answer.anyActive || familyMember,
    motionPlusTrialAvailable: withheld === false && !answer.anyFailed,
    ...(familyMember ? { familyMember } : {}),
    ...advisory,
  });
});
