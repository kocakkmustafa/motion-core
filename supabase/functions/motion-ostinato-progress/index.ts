import {
  clientOptions,
  publishableKey,
  secretKey,
} from "../_shared/motion_api_keys.ts";
import {
  createClient,
  type SupabaseClient,
} from "npm:@supabase/supabase-js@2.117.1";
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
  AccountGone,
  MAX_BODY_BYTES,
  OSTINATO_PROGRESS_RATE,
  parseEnvelope,
  pull,
  push,
  TooBusy,
} from "../_shared/motion_ostinato_progress.ts";
import {
  errorCode,
  progressTable,
  ProgressUnavailable,
} from "../_shared/motion_ostinato_progress_table.ts";

// Ostinato lesson progress of the signed-in account (O2-083).
// POST {action: "pull", expectedUserId, after?} -> {records, next}
// POST {action: "push", expectedUserId, operations} -> {results}
// Contract: docs/sync/O2-082-D-progress-table-and-service.md, section 3.
//
// The owner is ALWAYS the user of the verified session. `expectedUserId` can
// only refuse. Logs name a step and an error code: no user, device or lesson
// id and no payload.

/** A finished answer that ends the request from inside a step. */
class Answer extends Error {
  constructor(readonly response: Response) {
    super("answer");
  }
}

const fail = (error: string, status: number) =>
  new Answer(Response.json({ error }, { status }));

/** Unknown values close the service: a deploy alone never opens it. */
function mode(): "off" | "read" | "on" {
  const value = Deno.env.get("MOTION_OSTINATO_PROGRESS_MODE");
  return value === "read" || value === "on" ? value : "off";
}

/** The user id of the session; 401 when refused, 503 when Auth is silent. */
async function sessionUser(
  auth: SupabaseClient,
  token: string,
): Promise<string> {
  let answer: { data: { user: unknown } | null; error: unknown };
  try {
    answer = await auth.auth.getUser(token);
  } catch (error) {
    answer = { data: null, error: error ?? new Error() };
  }
  const outcome = classifyAuthLookup(answer.data?.user, answer.error);
  if (outcome === "ok") return (answer.data!.user as { id: string }).id;
  if (outcome === "unauthorized") throw fail("unauthorized", 401);
  console.error(JSON.stringify({
    event: "motion_auth_lookup_unavailable",
    endpoint: OSTINATO_PROGRESS_RATE.endpoint,
    status: authLookupStatus(answer.error),
  }));
  throw fail("server_unavailable", 503);
}

/**
 * Whether this account may sync (section 3.7; founder, 2026-12-22): not before
 * an age is stated, not while it needs a parent's approval, and not when a
 * parent was ever asked for one.
 *
 * The reads go one after the other and the age comes first. The restriction is
 * computed from the age and the approval, so read this way a statement or an
 * approval that arrives in between can only close the answer, never open it.
 */
async function syncRefusal(
  admin: SupabaseClient,
  userId: string,
): Promise<"sync_closed" | "age_required" | null> {
  const hasRow = async (table: string) => {
    const { data, error } = await admin.from(table).select("user_id")
      .eq("user_id", userId);
    if (error || !Array.isArray(data)) {
      throw new ProgressUnavailable("age", errorCode(error));
    }
    return data.length > 0;
  };
  const ageStated = await hasRow("motion_age_declarations");
  const { data: restricted, error } = await admin.rpc(
    "motion_account_restricted",
    { p_user_id: userId },
  );
  if (error || typeof restricted !== "boolean") {
    throw new ProgressUnavailable("restriction", errorCode(error));
  }
  if (restricted || await hasRow("motion_parental_consents")) {
    return "sync_closed";
  }
  return ageStated ? null : "age_required";
}

async function handle(request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ error: "method_not_allowed" }, {
      status: 405,
      headers: { Allow: "POST" },
    });
  }
  const token = /^Bearer (\S+)$/.exec(
    request.headers.get("Authorization") ?? "",
  )?.[1];
  if (!token) throw fail("unauthorized", 401);
  const open = mode();
  if (open === "off") throw fail("sync_off", 503);

  const url = Deno.env.get("SUPABASE_URL");
  const publishable = publishableKey();
  const serviceKey = secretKey();
  if (!url || !publishable || !serviceKey) {
    throw fail("server_unavailable", 503);
  }
  const auth = createClient(url, publishable, clientOptions(publishable));
  const admin = createClient(url, serviceKey, clientOptions(serviceKey));

  const userId = await sessionUser(auth, token);
  const limited = await rateLimitRefusal(admin, userId, OSTINATO_PROGRESS_RATE);
  if (limited) return limited;

  let raw: string | null;
  try {
    raw = await readBoundedText(request, MAX_BODY_BYTES);
  } catch {
    // Only a broken stream ends here. It says nothing about the operations, so
    // the phone sends the same request again (503) instead of splitting it.
    throw new ProgressUnavailable("body");
  }
  if (raw === null) return payloadTooLarge();
  const body = parseEnvelope(raw);
  if (!body) throw fail("invalid_request", 400);
  if (body.expectedUserId !== userId) throw fail("account_changed", 409);
  if (body.action === "push" && open !== "on") throw fail("sync_off", 503);

  // Also catches an account that was deleted, or replaced, in the meantime.
  const confirmAccount = async () => {
    if (await sessionUser(auth, token) !== userId) {
      throw fail("unauthorized", 401);
    }
  };
  const refusal = await syncRefusal(admin, userId);
  if (refusal) {
    // A deleted account has no age row either; it is not asked for its age.
    if (refusal === "age_required") await confirmAccount();
    throw fail(refusal, 403);
  }
  const table = progressTable(userId, admin);
  return Response.json(
    body.action === "pull"
      ? await pull(table, body.after, confirmAccount)
      : await push(table, body.operations, confirmAccount),
  );
}

Deno.serve(async (request: Request) => {
  let response: Response;
  try {
    response = await handle(request);
  } catch (error) {
    if (error instanceof Answer) {
      response = error.response;
    } else if (error instanceof AccountGone) {
      response = fail("unauthorized", 401).response;
    } else {
      const known = error instanceof ProgressUnavailable ? error : null;
      console.error(JSON.stringify({
        event: "motion_ostinato_progress_unavailable",
        step: known?.step ??
          (error instanceof TooBusy ? "write_race" : "unexpected"),
        code: known?.code ?? null,
      }));
      response = fail("server_unavailable", 503).response;
    }
  }
  response.headers.set("Cache-Control", "no-store");
  return response;
});
