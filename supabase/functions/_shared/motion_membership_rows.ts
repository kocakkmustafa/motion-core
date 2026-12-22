// OST-118: how `motion-check-membership` turns a user's stored entitlement rows
// into one answer.
//
// - Rows are refreshed in parallel, each failure isolated to its own row: an
//   unrelated row that cannot be verified does not reject a subscriber whose own
//   row is active.
// - The rows of the asked app (and of Motion+) come first; revoked rows come
//   last. At most MAX_MEMBERSHIP_ROWS rows are processed (the rest raise an
//   alarm instead of failing the request).
// - A revoked row is asked again, but only when its last check is older than
//   REVOKED_RETRY_SECONDS, at most MAX_REVOKED_RETRIES per call, and a retry that
//   fails stamps `verified_at` so the next call inside the window does not ask
//   the store again. A revoked row never turns an answer into a 503.
// - The TTL of OST-083 (`decideMembershipRow`) is unchanged for the other rows.
// - `active` (the asked app) comes only from a fresh store verification or a
//   TTL-fresh stored row. `anyActive` additionally counts a row the store could
//   not be asked about by its last stored state (a known subscription is not
//   denied because the store was unreachable).
//
// Pure: the caller injects the refresh and the `verified_at` stamp.
import type {
  RefreshError,
  RefreshResult,
} from "./motion_entitlement_refresh.ts";
import {
  decideMembershipRow,
  isIncompleteVerification,
} from "./motion_membership_ttl.ts";
import type { MotionStore } from "./motion_purchase_claim.ts";

/** Rows processed per call; the rest raise an alarm (the query asks 21). */
export const MAX_MEMBERSHIP_ROWS = 20;
/** A revoked row is asked again only when its last check is this old. */
export const REVOKED_RETRY_SECONDS = 15 * 60;
/** Store lookups spent on revoked rows in one call. */
export const MAX_REVOKED_RETRIES = 3;

const FUTURE_SKEW_MS = 5000;

export interface MembershipRow {
  user_id: string;
  app_id: string;
  store: MotionStore;
  product_id: string;
  original_transaction_id: string;
  state: string;
  expires_at: string;
  verified_at: string;
}

export type MembershipAnswer =
  | {
    ok: true;
    active: boolean;
    anyActive: boolean;
    /** Some row could not be verified (even a revoked retry), or its trial
     * could not be recorded. */
    anyFailed: boolean;
  }
  | {
    ok: false;
    error:
      | "membership_unavailable"
      | "store_not_configured"
      | "store_unavailable";
  };

export interface MembershipDeps {
  /** Stamps `verified_at` on a revoked row whose retry failed. */
  touch?: (row: MembershipRow) => Promise<void>;
}

type Outcome =
  | {
    ok: true;
    granting: boolean;
    appId: string | null;
    trialRecorded: boolean;
  }
  | { ok: false; error: RefreshError };

function isRelevantApp(row: MembershipRow, appId: string): boolean {
  return row.app_id === appId || row.app_id === "motion_plus";
}

function rank(row: MembershipRow, appId: string): number {
  if (row.state === "revoked") return isRelevantApp(row, appId) ? 3 : 4;
  if (!isRelevantApp(row, appId)) return 2;
  return row.state === "expired" ? 1 : 0;
}

function revokedRetryDue(row: MembershipRow, now: Date): boolean {
  const verified = Date.parse(row.verified_at);
  if (!Number.isFinite(verified)) return true;
  const age = now.getTime() - verified;
  return age < -FUTURE_SKEW_MS || age >= REVOKED_RETRY_SECONDS * 1000;
}

/** The row's last stored state still says "subscribed". */
function storedGranting(row: MembershipRow, now: Date): boolean {
  const expires = Date.parse(row.expires_at);
  return (row.state === "active" || row.state === "grace") &&
    Number.isFinite(expires) && expires > now.getTime();
}

function publicError(
  error: RefreshError,
): Extract<MembershipAnswer, { ok: false }>["error"] {
  return error === "store_response_unknown" ? "membership_unavailable" : error;
}

export async function evaluateMembership(
  rows: MembershipRow[],
  appId: string,
  now: Date,
  refresh: (row: MembershipRow) => Promise<RefreshResult>,
  deps: MembershipDeps = {},
): Promise<MembershipAnswer> {
  const ordered = rows
    .map((row, index) => ({ row, index, rank: rank(row, appId) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.row);
  if (ordered.length > MAX_MEMBERSHIP_ROWS) {
    console.error(
      JSON.stringify({
        event: "motion_membership_rows_truncated",
        rows: ordered.length,
      }),
    );
  }
  const processed = ordered.slice(0, MAX_MEMBERSHIP_ROWS);

  let revokedRetries = 0;
  const entries = processed.map((row) => {
    const revoked = row.state === "revoked";
    const relevant = !revoked && isRelevantApp(row, appId);
    const stored = (): Promise<Outcome> =>
      Promise.resolve({
        ok: true,
        granting: false,
        appId: null,
        trialRecorded: !isIncompleteVerification(row.verified_at),
      });
    let work: Promise<Outcome>;
    if (revoked) {
      if (revokedRetryDue(row, now) && revokedRetries < MAX_REVOKED_RETRIES) {
        revokedRetries++;
        work = ask(row);
      } else work = stored();
    } else {
      const decision = decideMembershipRow(row, now);
      if (decision.action === "use_stored") {
        work = Promise.resolve({
          ok: true,
          granting: decision.granting,
          appId: decision.appId,
          trialRecorded: true,
        });
      } else work = ask(row);
    }
    return { row, revoked, relevant, work };
  });

  function ask(row: MembershipRow): Promise<Outcome> {
    return refresh(row).then(
      (result): Outcome =>
        result.ok
          ? {
            ok: true,
            granting: result.granting,
            appId: result.appId,
            trialRecorded: result.trialRecorded,
          }
          : { ok: false, error: result.error },
      (): Outcome => ({ ok: false, error: "membership_unavailable" }),
    );
  }

  const outcomes = await Promise.all(entries.map((entry) => entry.work));

  // A failed revoked retry stamps verified_at (isolated: never breaks the
  // answer). An incomplete verification keeps its mark and stays due.
  await Promise.allSettled(
    entries.flatMap((entry, i) =>
      entry.revoked && !outcomes[i].ok && deps.touch &&
        !isIncompleteVerification(entry.row.verified_at)
        ? [deps.touch(entry.row)]
        : []
    ),
  );

  let active = false;
  let anyActive = false;
  let anyFailed = ordered.slice(MAX_MEMBERSHIP_ROWS)
    .some((row) => isIncompleteVerification(row.verified_at));
  let firstRelevantError: RefreshError | null = null;
  let firstError: RefreshError | null = null;
  let liveRows = 0;
  let liveOk = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const outcome = outcomes[i];
    if (!entry.revoked) liveRows++;
    if (outcome.ok) {
      // The membership itself is verified; only no trial is offered.
      if (!outcome.trialRecorded) anyFailed = true;
      if (!entry.revoked) liveOk++;
      if (outcome.granting) {
        anyActive = true;
        if (outcome.appId === appId || outcome.appId === "motion_plus") {
          active = true;
        }
      }
      continue;
    }
    anyFailed = true;
    if (entry.revoked) continue;
    firstError ??= outcome.error;
    if (entry.relevant) firstRelevantError ??= outcome.error;
    // The store could not be asked: the last stored state still counts for
    // "some subscription exists", never for the asked app's `active`.
    if (storedGranting(entry.row, now)) anyActive = true;
  }

  if (!active && firstRelevantError) {
    return { ok: false, error: publicError(firstRelevantError) };
  }
  if (liveRows > 0 && liveOk === 0 && firstError) {
    return { ok: false, error: publicError(firstError) };
  }
  return { ok: true, active, anyActive, anyFailed };
}
