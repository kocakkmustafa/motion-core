// Per-user rate limit of the store verification endpoints (OST-054) and of
// offer-eligibility and delete-account (OST-199).
//
// The limit is checked right after authentication and BEFORE any table read
// or store call, so a refused call costs the stores and the database nothing.
// One fixed window per (account, endpoint); see
// migrations/20261202150000_motion_edge_rate_limit.sql.
import { noteHealth } from "./motion_health_note.ts";

export interface RateLimit {
  /** Stored with the counter; at most 40 characters. */
  readonly endpoint: string;
  /** Calls let through per window. */
  readonly limit: number;
  readonly windowSeconds: number;
}

// THE values, in one place. They come from the call map of the OST-054 ticket
// (ESTIMATES, read from the client code, not measured in production): the
// busiest legitimate flow is about 30 membership checks in 10 minutes (a
// non-member tapping through paid lessons: three checks per tap) and about 10
// purchase verifications (five restore taps, two purchases each). Both limits
// are three times that, because the five apps and a second device of one
// account share the same window and the frozen apps cannot cache. They are a
// brake on abuse and runaway clients, not a quota: watch the 429 rate in
// production and tighten.
export const CHECK_MEMBERSHIP_RATE: RateLimit = {
  endpoint: "check-membership",
  limit: 90,
  windowSeconds: 600,
};
export const VERIFY_PURCHASE_RATE: RateLimit = {
  endpoint: "verify-purchase",
  limit: 30,
  windowSeconds: 600,
};

// OST-199: the two endpoints that had no limit (same slot function and window).
// ESTIMATES, not measured in production, like the two above. One offer check
// precedes each Motion+ purchase attempt, so the busiest legitimate flow is a
// handful of taps in 10 minutes; the limit equals verify-purchase (30), which
// is that flow times several apps and devices. Deleting an account is a single
// tap that is retried only after a failure: 5 in 10 minutes. Watch the 429 rate
// in production and tighten.
export const OFFER_ELIGIBILITY_RATE: RateLimit = {
  endpoint: "offer-eligibility",
  limit: 30,
  windowSeconds: 600,
};
export const DELETE_ACCOUNT_RATE: RateLimit = {
  endpoint: "delete-account",
  limit: 5,
  windowSeconds: 600,
};

/**
 * How long the slot call may take (O2-047-F). A slot answer is one short
 * transaction; a limiter that has not answered by then counts as failed, like
 * one that answers with an error.
 */
export const RATE_SLOT_TIMEOUT_MS = 3000;

/** The minimal admin-client surface used here. */
export interface RateSlotClient {
  // deno-lint-ignore no-explicit-any
  rpc(fn: "motion_edge_rate_slot", args: Record<string, unknown>): any;
}

/**
 * Takes one call for the account. Returns null when the request may go on and
 * the finished 429 response (error "rate_limited" and a whole-second
 * Retry-After) when it may not. When the limiter itself fails or does not
 * answer within RATE_SLOT_TIMEOUT_MS, the request goes on (fail-open: both
 * endpoints depend on the same database anyway, and a broken limiter must not
 * lock paying customers out) and one log line without any data is written.
 */
export async function rateLimitRefusal(
  admin: RateSlotClient,
  userId: string,
  rate: RateLimit,
): Promise<Response | null> {
  let seconds: unknown;
  try {
    const { data, error } = await admin.rpc("motion_edge_rate_slot", {
      p_user_id: userId,
      p_endpoint: rate.endpoint,
      p_limit: rate.limit,
      p_window_seconds: rate.windowSeconds,
    }).abortSignal(AbortSignal.timeout(RATE_SLOT_TIMEOUT_MS));
    seconds = error ? undefined : data;
  } catch {
    seconds = undefined;
  }
  if (
    typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 0
  ) {
    // The endpoint name is a fixed constant, never user data: it tells the
    // operator which limiter is down (OST-201).
    console.error(JSON.stringify({
      event: "motion_rate_limit_unavailable",
      endpoint: rate.endpoint,
    }));
    // For the health alarm (O2-099); does nothing while that is off.
    noteHealth("limiter");
    return null;
  }
  if (seconds === 0) return null;
  return Response.json({ error: "rate_limited" }, {
    status: 429,
    headers: { "Retry-After": String(Math.min(seconds, rate.windowSeconds)) },
  });
}
