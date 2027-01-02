import { createClient } from "npm:@supabase/supabase-js@2.117.1";
import {
  clientOptions,
  publishableKey,
  secretKey,
} from "../_shared/motion_api_keys.ts";
import {
  authLookupStatus,
  classifyAuthLookup,
} from "../_shared/motion_auth_lookup.ts";
import {
  payloadTooLarge,
  readBoundedText,
} from "../_shared/motion_body_limit.ts";
import { rateLimitRefusal } from "../_shared/motion_edge_rate_limit.ts";
import {
  FAMILY_RATE,
  familyActions,
  familyPlanOn,
  FamilyRefusal,
  parseFamilyRequest,
} from "../_shared/motion_family_plan.ts";
import { FamilyUnavailable } from "../_shared/motion_family_seats.ts";

// The family plan of the signed-in account: look, invite, join, remove, leave.
// Contract: docs/97-FAMILY-PLAN-CONTRACT.md.
//
// The person is ALWAYS the user of the verified session; `expectedUserId` can
// only refuse. Logs name a step and an error code: no account, place, label or
// code.

const MAX_BODY_BYTES = 1024;

const refuse = (error: string, status: number) =>
  Response.json({ error }, { status });

async function handle(request: Request): Promise<Response> {
  if (request.method !== "POST") return refuse("method_not_allowed", 405);
  const token = /^Bearer (\S+)$/.exec(
    request.headers.get("Authorization") ?? "",
  )?.[1];
  if (!token) return refuse("unauthorized", 401);
  if (!familyPlanOn()) return refuse("family_off", 503);
  const url = Deno.env.get("SUPABASE_URL");
  const publishable = publishableKey();
  const serviceKey = secretKey();
  if (!url || !publishable || !serviceKey) {
    return refuse("server_unavailable", 503);
  }

  const auth = createClient(url, publishable, clientOptions(publishable));
  let lookup: { data: { user: unknown } | null; error: unknown };
  try {
    lookup = await auth.auth.getUser(token);
  } catch (error) {
    lookup = { data: null, error: error ?? new Error() };
  }
  const outcome = classifyAuthLookup(lookup.data?.user, lookup.error);
  if (outcome === "unauthorized") return refuse("unauthorized", 401);
  if (outcome !== "ok") {
    console.error(JSON.stringify({
      event: "motion_auth_lookup_unavailable",
      endpoint: FAMILY_RATE.endpoint,
      status: authLookupStatus(lookup.error),
    }));
    return refuse("server_unavailable", 503);
  }
  const userId = (lookup.data!.user as { id: string }).id;

  const admin = createClient(url, serviceKey, clientOptions(serviceKey));
  const limited = await rateLimitRefusal(admin, userId, FAMILY_RATE);
  if (limited) return limited;

  let raw: string | null;
  try {
    raw = await readBoundedText(request, MAX_BODY_BYTES);
  } catch {
    // A broken stream says nothing about the request: it may be sent again.
    throw new FamilyUnavailable("body");
  }
  if (raw === null) return payloadTooLarge();
  const body = parseFamilyRequest(raw);
  if (!body) return refuse("invalid_request", 400);
  if (body.expectedUserId !== userId) return refuse("account_changed", 409);
  return Response.json(
    await familyActions(admin, userId, body.appId, new Date())
      .run(body, logUnavailable),
  );
}

function logUnavailable(error: unknown): void {
  const known = error instanceof FamilyUnavailable ? error : null;
  console.error(JSON.stringify({
    event: "motion_family_plan_unavailable",
    step: known?.step ?? "unexpected",
    code: known?.code ?? null,
  }));
}

Deno.serve(async (request: Request) => {
  let response: Response;
  try {
    response = await handle(request);
  } catch (error) {
    if (error instanceof FamilyRefusal) {
      response = error.response ?? refuse(error.error, error.status);
    } else {
      logUnavailable(error);
      response = refuse("server_unavailable", 503);
    }
  }
  response.headers.set("Cache-Control", "no-store");
  return response;
});
