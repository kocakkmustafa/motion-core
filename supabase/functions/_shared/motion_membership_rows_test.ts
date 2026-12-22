// OST-118: the membership check's row handling. One unrelated row that cannot
// be verified must not reject a subscriber whose own row is active; an unknown
// store answer never turns into a denial; a revoked row is asked again (not on
// every call); the rows are refreshed in parallel.
import {
  evaluateMembership,
  MAX_MEMBERSHIP_ROWS,
  type MembershipRow,
  REVOKED_RETRY_SECONDS,
} from "./motion_membership_rows.ts";
import type { RefreshResult } from "./motion_entitlement_refresh.ts";
import { INCOMPLETE_VERIFICATION } from "./motion_membership_ttl.ts";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

const now = new Date("2026-12-03T12:00:00Z");
const userId = "11111111-1111-4111-8111-111111111111";
const old = "2026-12-03T10:00:00Z"; // verified two hours ago: the store is asked

function row(
  appId: string,
  state: string,
  overrides: Partial<MembershipRow> = {},
): MembershipRow {
  return {
    user_id: userId,
    app_id: appId,
    store: "google",
    product_id: `${appId}_individual`,
    original_transaction_id: `token-${appId}-${state}`,
    state,
    expires_at: "2027-01-03T12:00:00Z",
    verified_at: old,
    ...overrides,
  };
}

const granting = (appId: string): RefreshResult => ({
  ok: true,
  granting: true,
  appId,
  claim: null,
  trialRecorded: true,
});
const denied: RefreshResult = {
  ok: true,
  granting: false,
  appId: null,
  claim: null,
  trialRecorded: true,
};
const failed = (
  error:
    | "membership_unavailable"
    | "store_unavailable"
    | "store_response_unknown",
): RefreshResult => ({ ok: false, error });

function byApp(
  answers: Record<string, RefreshResult>,
  seen: string[] = [],
): (r: MembershipRow) => Promise<RefreshResult> {
  return (r) => {
    seen.push(`${r.app_id}:${r.state}`);
    return Promise.resolve(answers[`${r.app_id}:${r.state}`] ?? denied);
  };
}

Deno.test("OST-118: an unrelated row failure does not reject an active Ostinato row", async () => {
  const answer = await evaluateMembership(
    [row("gravita", "active"), row("ostinato", "active")],
    "ostinato",
    now,
    byApp({
      "gravita:active": failed("store_unavailable"),
      "ostinato:active": granting("ostinato"),
    }),
  );
  assert(answer.ok, "answered, not 503");
  assert(answer.ok && answer.active && answer.anyActive, "subscriber accepted");
});

Deno.test("OST-118: a Motion+ row also answers for the asked app", async () => {
  const answer = await evaluateMembership(
    [row("gravita", "active"), row("motion_plus", "active")],
    "ostinato",
    now,
    byApp({
      "gravita:active": failed("membership_unavailable"),
      "motion_plus:active": granting("motion_plus"),
    }),
  );
  assert(answer.ok && answer.active, "Motion+ grants");
});

Deno.test("OST-118: a failing row of the asked app without any grant is a 503", async () => {
  const answer = await evaluateMembership(
    [row("ostinato", "active")],
    "ostinato",
    now,
    byApp({ "ostinato:active": failed("store_unavailable") }),
  );
  assert(!answer.ok && answer.error === "store_unavailable", "kept error");
});

Deno.test("OST-118: an unknown store answer reaches the client as membership_unavailable", async () => {
  const answer = await evaluateMembership(
    [row("ostinato", "active")],
    "ostinato",
    now,
    byApp({ "ostinato:active": failed("store_response_unknown") }),
  );
  assert(
    !answer.ok && answer.error === "membership_unavailable",
    "same 503 body as before",
  );
});

Deno.test("OST-118: only an unrelated row fails and the asked app has no row: answered, not active", async () => {
  const answer = await evaluateMembership(
    [row("gravita", "active"), row("ostinato", "expired")],
    "ostinato",
    now,
    byApp({
      "gravita:active": failed("store_unavailable"),
      "ostinato:expired": denied,
    }),
  );
  assert(answer.ok && !answer.active, "not active, no 503");
});

Deno.test("OST-118: when no row decides, the answer is a 503", async () => {
  const answer = await evaluateMembership(
    [row("gravita", "active"), row("choreia", "grace")],
    "ostinato",
    now,
    byApp({
      "gravita:active": failed("store_unavailable"),
      "choreia:grace": failed("store_response_unknown"),
    }),
  );
  assert(!answer.ok, "nothing decided");
});

Deno.test("OST-118: no rows at all is an ordinary 'not active'", async () => {
  const answer = await evaluateMembership([], "ostinato", now, byApp({}));
  assert(answer.ok && !answer.active && !answer.anyActive, "empty");
});

Deno.test("OST-118: a thrown refresh is isolated to its row", async () => {
  const answer = await evaluateMembership(
    [row("gravita", "active"), row("ostinato", "active")],
    "ostinato",
    now,
    (r) =>
      r.app_id === "gravita"
        ? Promise.reject(new Error("boom"))
        : Promise.resolve(granting("ostinato")),
  );
  assert(answer.ok && answer.active, "other row still decides");
});

Deno.test("OST-118: a revoked row is asked again only when its last check is old enough", async () => {
  const seen: string[] = [];
  const recent = new Date(now.getTime() - (REVOKED_RETRY_SECONDS - 60) * 1000)
    .toISOString();
  const due = new Date(now.getTime() - (REVOKED_RETRY_SECONDS + 60) * 1000)
    .toISOString();
  const early = await evaluateMembership(
    [row("ostinato", "revoked", { verified_at: recent })],
    "ostinato",
    now,
    byApp({}, seen),
  );
  assert(early.ok && !early.active && seen.length === 0, "not asked yet");
  const later = await evaluateMembership(
    [row("ostinato", "revoked", { verified_at: due })],
    "ostinato",
    now,
    byApp({ "ostinato:revoked": granting("ostinato") }, seen),
  );
  assert(seen.length === 1, "asked once");
  assert(later.ok && later.active, "a wrongly revoked row grants again");
});

Deno.test("OST-118: a failing revoked row never turns a granting answer into a 503", async () => {
  const answer = await evaluateMembership(
    [row("ostinato", "revoked"), row("ostinato", "active")],
    "ostinato",
    now,
    byApp({
      "ostinato:revoked": failed("store_unavailable"),
      "ostinato:active": granting("ostinato"),
    }),
  );
  assert(answer.ok && answer.active, "granted");
  const none = await evaluateMembership(
    [row("ostinato", "revoked")],
    "ostinato",
    now,
    byApp({ "ostinato:revoked": failed("store_unavailable") }),
  );
  assert(none.ok && !none.active, "revoked stays a plain no");
});

Deno.test("OST-118: a row verified moments ago answers without asking the store", async () => {
  const seen: string[] = [];
  const answer = await evaluateMembership(
    [row("ostinato", "active", { verified_at: "2026-12-03T11:59:30Z" })],
    "ostinato",
    now,
    byApp({}, seen),
  );
  assert(seen.length === 0, "TTL kept (OST-083)");
  assert(answer.ok && answer.active, "stored row grants");
});

Deno.test("OST-118: rows are refreshed in parallel, independent of how many there are", async () => {
  const delayMs = 100;
  const rows = Array.from(
    { length: MAX_MEMBERSHIP_ROWS },
    (_, i) => row(`app${i}`, "active"),
  );
  const started = performance.now();
  const answer = await evaluateMembership(
    rows,
    "ostinato",
    now,
    () => new Promise((resolve) => setTimeout(() => resolve(denied), delayMs)),
  );
  const elapsed = performance.now() - started;
  assert(answer.ok, "answered");
  // Sequential would take 20 x 100 ms = 2 s.
  assert(elapsed < delayMs * 5, `parallel, took ${Math.round(elapsed)} ms`);
});

Deno.test("OST-118: more than 20 rows process the 20 most relevant ones instead of failing", async () => {
  const seen: string[] = [];
  const rows = [
    ...Array.from({ length: 25 }, (_, i) => row(`other${i}`, "active")),
    row("ostinato", "active"),
  ];
  const originalError = console.error;
  const alarms: string[] = [];
  console.error = (...args: unknown[]) => alarms.push(String(args[0]));
  try {
    const answer = await evaluateMembership(
      rows,
      "ostinato",
      now,
      byApp({ "ostinato:active": granting("ostinato") }, seen),
    );
    assert(answer.ok && answer.active, "the asked app's row was not dropped");
  } finally {
    console.error = originalError;
  }
  assert(seen.length === MAX_MEMBERSHIP_ROWS, "exactly the cap was processed");
  assert(
    alarms.some((a) => a.includes("motion_membership_rows_truncated")),
    "alarm for the dropped rows",
  );
});

// ---- Yönetim additions (2026-12-03): last stored state, trial caution,
// retry bookkeeping.

Deno.test("OST-118: an unverifiable unrelated row still counts for anyActive by its last stored state", async () => {
  const stored = await evaluateMembership(
    [row("gravita", "active"), row("ostinato", "expired")],
    "ostinato",
    now,
    byApp({
      "gravita:active": failed("store_unavailable"),
      "ostinato:expired": denied,
    }),
  );
  assert(stored.ok, "answered");
  assert(stored.ok && stored.anyActive, "known subscription not denied");
  assert(stored.ok && !stored.active, "active stays fresh-verification only");
  const grace = await evaluateMembership(
    [row("gravita", "grace"), row("ostinato", "expired")],
    "ostinato",
    now,
    byApp({ "gravita:grace": failed("store_response_unknown") }),
  );
  assert(grace.ok && grace.anyActive, "grace counts");
  for (const state of ["expired", "revoked"]) {
    const none = await evaluateMembership(
      [row("gravita", state), row("ostinato", "active")],
      "ostinato",
      now,
      byApp({
        "gravita:expired": failed("store_unavailable"),
        "gravita:revoked": failed("store_unavailable"),
        "ostinato:active": denied,
      }),
    );
    assert(none.ok && !none.anyActive, `${state} is not counted`);
  }
  const lapsed = await evaluateMembership(
    [
      row("gravita", "active", { expires_at: "2026-12-01T00:00:00Z" }),
      row("ostinato", "expired"),
    ],
    "ostinato",
    now,
    byApp({ "gravita:active": failed("store_unavailable") }),
  );
  assert(lapsed.ok && !lapsed.anyActive, "a stored row past expiry is no");
});

Deno.test("OST-118: any failed or unknown row is reported so the trial is never offered on it", async () => {
  const clean = await evaluateMembership(
    [row("ostinato", "active")],
    "ostinato",
    now,
    byApp({ "ostinato:active": granting("ostinato") }),
  );
  assert(clean.ok && !clean.anyFailed, "clean run");
  const dirty = await evaluateMembership(
    [row("gravita", "active"), row("ostinato", "active")],
    "ostinato",
    now,
    byApp({
      "gravita:active": failed("store_response_unknown"),
      "ostinato:active": granting("ostinato"),
    }),
  );
  assert(dirty.ok && dirty.anyFailed, "failure is visible to the caller");
});

Deno.test("OST-118: at most three revoked rows are retried per call, after every other row", async () => {
  const seen: string[] = [];
  const due = "2026-12-03T00:00:00Z";
  const rows = [
    ...Array.from(
      { length: 5 },
      (_, i) =>
        row("ostinato", "revoked", {
          original_transaction_id: `revoked-${i}`,
          verified_at: due,
        }),
    ),
    row("ostinato", "active"),
  ];
  const answer = await evaluateMembership(
    rows,
    "ostinato",
    now,
    (r) => {
      seen.push(r.state);
      return Promise.resolve(denied);
    },
  );
  assert(answer.ok, "answered");
  assert(seen.filter((s) => s === "revoked").length === 3, "three retries");
  assert(seen.includes("active"), "the active row was asked");
});

Deno.test("OST-118: a failed revoked retry stamps verified_at, so the next call inside 15 minutes asks no store", async () => {
  const stamped: string[] = [];
  const stale = row("ostinato", "revoked", { verified_at: old });
  const first = await evaluateMembership(
    [stale],
    "ostinato",
    now,
    byApp({ "ostinato:revoked": failed("store_response_unknown") }),
    {
      touch: (
        r,
      ) => (stamped.push(r.original_transaction_id), Promise.resolve()),
    },
  );
  assert(first.ok && !first.active, "plain no");
  assert(stamped.length === 1, "verified_at written after the failed retry");
  // The database now holds the stamp: the same row, checked a minute later.
  const seen: string[] = [];
  const later = new Date(now.getTime() + 60_000);
  await evaluateMembership(
    [{ ...stale, verified_at: now.toISOString() }],
    "ostinato",
    later,
    byApp({}, seen),
    { touch: () => Promise.resolve() },
  );
  assert(seen.length === 0, "not asked again inside the retry window");
  // A stamp failure never breaks the answer.
  const survived = await evaluateMembership(
    [stale, row("ostinato", "active")],
    "ostinato",
    now,
    byApp({
      "ostinato:revoked": failed("store_unavailable"),
      "ostinato:active": granting("ostinato"),
    }),
    { touch: () => Promise.reject(new Error("db")) },
  );
  assert(survived.ok && survived.active, "stamp failure is isolated");
});

Deno.test("OST-118: a granting revoked retry and a non-revoked failure never stamp", async () => {
  const stamped: string[] = [];
  const touch = (r: MembershipRow) => {
    stamped.push(r.state);
    return Promise.resolve();
  };
  await evaluateMembership(
    [row("ostinato", "revoked"), row("gravita", "active")],
    "ostinato",
    now,
    byApp({
      "ostinato:revoked": granting("ostinato"),
      "gravita:active": failed("store_unavailable"),
    }),
    { touch },
  );
  assert(stamped.length === 0, "only failed revoked retries are stamped");
});

Deno.test("O2-047-F: a trial that could not be recorded is reported and changes nothing else", async () => {
  const unrecorded: RefreshResult = {
    ok: true,
    granting: true,
    appId: "motion_plus",
    claim: null,
    trialRecorded: false,
  };
  for (const state of ["active", "expired", "revoked"]) {
    const touched: string[] = [];
    const answer = await evaluateMembership(
      [row("motion_plus", state)],
      "ostinato",
      now,
      byApp({ [`motion_plus:${state}`]: unrecorded }),
      {
        touch: (r) => {
          touched.push(r.state);
          return Promise.resolve();
        },
      },
    );
    assert(
      answer.ok && answer.active && answer.anyActive,
      `${state}: the membership answer stays`,
    );
    assert(answer.ok && answer.anyFailed, `${state}: visible to the caller`);
    assert(touched.length === 0, `${state}: no retry stamp`);
  }
});

Deno.test("O2-047-F: a row stored as incompletely verified is asked again in every state", async () => {
  for (const state of ["active", "grace", "expired", "revoked"]) {
    const seen: string[] = [];
    await evaluateMembership(
      [row("ostinato", state, {
        verified_at: INCOMPLETE_VERIFICATION,
      })],
      "ostinato",
      now,
      byApp({}, seen),
    );
    assert(seen.join() === `ostinato:${state}`, `${state} is asked again`);
  }
});

Deno.test("O2-047-F: an incompletely verified revoked row stays reported and due, asked or not", async () => {
  // As the database returns the mark.
  const mark = "1970-01-01T00:00:00+00:00";
  const touched: string[] = [];
  const touch = (r: MembershipRow) => {
    touched.push(r.original_transaction_id);
    return Promise.resolve();
  };
  const storeDown = await evaluateMembership(
    [
      row("motion_plus", "revoked", { verified_at: mark }),
      row("gravita", "revoked"),
    ],
    "ostinato",
    now,
    () => Promise.resolve(failed("store_unavailable")),
    { touch },
  );
  assert(storeDown.ok && storeDown.anyFailed, "store down: reported");
  assert(
    touched.join() === "token-gravita-revoked",
    "only the completely verified row gets the retry stamp",
  );
  // More rows than are asked in one call: the marked one is the last.
  for (const count of [4, MAX_MEMBERSHIP_ROWS + 1]) {
    const originalError = console.error;
    console.error = () => {};
    try {
      const last = `last-of-${count}`;
      const asked: string[] = [];
      const answer = await evaluateMembership(
        Array.from(
          { length: count },
          (_, i) =>
            row(
              "motion_plus",
              "revoked",
              i === count - 1
                ? { verified_at: mark, original_transaction_id: last }
                : {},
            ),
        ),
        "ostinato",
        now,
        (r) => {
          asked.push(r.original_transaction_id);
          return Promise.resolve(denied);
        },
      );
      assert(!asked.includes(last), `${count} rows: the marked row waits`);
      assert(answer.ok && answer.anyFailed, `${count} rows: still reported`);
    } finally {
      console.error = originalError;
    }
  }
});
