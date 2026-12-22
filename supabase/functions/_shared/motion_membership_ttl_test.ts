// OST-083: server TTL short-circuit of motion-check-membership.
//
// Rule pinned here (decision 2026-12-01: server 60 s):
//   * a stored entitlement row whose `verified_at` is younger than the TTL is
//     answered from the stored row: NO store lookup, NO row write;
//   * a row verified at or beyond the TTL, with a missing / unreadable /
//     implausibly future `verified_at`, is asked of the store exactly as before;
//   * a store failure still answers 503 and leaves `verified_at` untouched, so
//     the next call asks again (a failed lookup never counts as verified);
//   * the stored answer uses the refresh rule: state active or grace AND a
//     future expiry grants; an expired / lapsed row does not;
//   * the review-access path and the 200 answer shape do not change.
// The handler runs in-process against a fetch fixture (the real database is
// covered by tests/local/membership_ttl_local_test.ts).
import {
  fixtureGoogleServiceAccount,
  loadHandler,
} from "../tests/local/support.ts";
import {
  decideMembershipRow,
  MEMBERSHIP_TTL_SECONDS,
} from "./motion_membership_ttl.ts";

const USER_A = "00000000-0000-4000-8000-0000000000b1";
const TOKEN_A = "tok-a";
const SECOND = 1000;
const HOUR = 3600 * SECOND;
const DAY = 24 * HOUR;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function same(actual: unknown, expected: unknown, label: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Google's account marker for user A: what a genuine store answer carries.
const MARKER_A = await sha256Hex(USER_A);

// ------------------------------------------------------------- fixture state
interface Row {
  user_id: string;
  app_id: string;
  store: string;
  product_id: string;
  original_transaction_id: string;
  state: string;
  expires_at: string;
  verified_at: string | null;
}

let rows: Row[] = [];
let playCalls = 0;
const playCount = () => playCalls; // accessor: keeps TS from narrowing the literal
let playAnswer: () => Response = () => new Response(null, { status: 404 });
let patchBodies: Record<string, unknown>[] = [];
const patchCount = () => patchBodies.length;
let reviewRows: Record<string, unknown>[] = [];
let entitlementReads = 0;

function isoAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function isoIn(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

function row(over: Partial<Row> = {}): Row {
  return {
    user_id: USER_A,
    app_id: "jablab",
    store: "google",
    product_id: "jablab_individual",
    original_transaction_id: "stored-token-1",
    state: "active",
    expires_at: isoIn(7 * DAY),
    verified_at: isoAgo(2 * HOUR),
    ...over,
  };
}

/** A genuine Google answer for the stored row: active, renewing in 7 days. */
function activePlayAnswer(): Response {
  return Response.json({
    subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
    externalAccountIdentifiers: { obfuscatedExternalAccountId: MARKER_A },
    lineItems: [{
      productId: "jablab_individual",
      expiryTime: isoIn(7 * DAY),
      offerDetails: { basePlanId: "monthly" },
    }],
  });
}

function reset() {
  rows = [];
  playCalls = 0;
  playAnswer = activePlayAnswer;
  patchBodies = [];
  reviewRows = [];
  entitlementReads = 0;
}

Deno.env.set("SUPABASE_URL", "http://127.0.0.1:54321");
Deno.env.set("SUPABASE_ANON_KEY", "fixture-public");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-server");
// The shared trial is off by default (O2-051, entitlement_owner_contract_test);
// here it is on, so that the per-account rule stays covered and an unverified
// row still shows in `motionPlusTrialAvailable`.
Deno.env.set("MOTION_PLUS_TRIAL_OFFER", "on");
Deno.env.set(
  "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
  await fixtureGoogleServiceAccount(),
);

const STATES_SELECTED = ["active", "grace", "expired"];

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = input instanceof Request ? input : null;
  const url = new URL(String(request ? request.url : input));
  const method = init?.method ?? request?.method ?? "GET";
  const headers = new Headers(init?.headers ?? request?.headers);
  const raw = init?.body ?? null;
  const body = typeof raw === "string" && raw !== ""
    ? JSON.parse(raw)
    : undefined;

  if (url.hostname === "oauth2.googleapis.com") {
    return Response.json({ access_token: "fixture-access", expires_in: 3599 });
  }
  if (url.hostname === "androidpublisher.googleapis.com") {
    playCalls++;
    return playAnswer();
  }
  if (url.pathname === "/auth/v1/user") {
    const token = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
    if (token !== TOKEN_A) {
      return Response.json({ message: "invalid JWT" }, { status: 401 });
    }
    return Response.json({
      id: USER_A,
      aud: "authenticated",
      email: "a@example.invalid",
      created_at: "2026-10-21T00:00:00Z",
      app_metadata: {},
      user_metadata: {},
    });
  }
  if (url.pathname.endsWith("/rpc/motion_edge_rate_slot")) {
    return Response.json(0); // the OST-054 limiter: always a free slot here
  }
  if (url.pathname.endsWith("/motion_store_review_access")) {
    return Response.json(reviewRows);
  }
  if (url.pathname.endsWith("/motion_trial_ledger")) {
    return Response.json([]);
  }
  if (url.pathname.endsWith("/motion_entitlements")) {
    if (method === "GET") {
      entitlementReads++;
      // PostgREST answers only the selected columns and only the states the
      // handler asked for: a handler that does not SELECT `verified_at` gets
      // rows without it (and so can never short-circuit on it).
      const select = (url.searchParams.get("select") ?? "*").split(",");
      return Response.json(
        rows
          .filter((r) => STATES_SELECTED.includes(r.state))
          .map((r) =>
            select.includes("*") ? r : Object.fromEntries(
              Object.entries(r).filter(([key]) => select.includes(key)),
            )
          ),
      );
    }
    // PATCH from the refresh: apply the values to the rows the eq filters hit.
    patchBodies.push(body);
    for (const r of rows) {
      const hit = [...url.searchParams.entries()].every(([key, value]) =>
        !value.startsWith("eq.") ||
        String((r as unknown as Record<string, unknown>)[key]) ===
          value.slice(3)
      );
      if (hit) Object.assign(r, body);
    }
    return new Response(null, { status: 204 });
  }
  return Response.json({ message: `unexpected ${method} ${url}` }, {
    status: 500,
  });
}) as typeof fetch;

const checkHandler = await loadHandler(
  () => import("../motion-check-membership/index.ts"),
);

async function check(appId = "jablab") {
  const response = await checkHandler(
    new Request("http://127.0.0.1/motion-check-membership", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN_A}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ appId }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

// ------------------------------------------- the pure decision (no I/O at all)

const NOW = new Date("2026-12-02T12:00:00.000Z");

function stored(over: Record<string, unknown> = {}) {
  return {
    app_id: "jablab",
    state: "active",
    expires_at: "2026-12-09T12:00:00.000Z",
    verified_at: "2026-12-02T11:59:30.000Z", // 30 s old
    ...over,
  };
}

Deno.test("OST-083: the server TTL is 60 seconds", () => {
  assert(MEMBERSHIP_TTL_SECONDS === 60, `TTL: ${MEMBERSHIP_TTL_SECONDS}`);
});

Deno.test("OST-083: a row verified inside the TTL is answered from the stored row", () => {
  same(decideMembershipRow(stored(), NOW), {
    action: "use_stored",
    granting: true,
    appId: "jablab",
  }, "30 s old active row");
  same(
    decideMembershipRow(
      stored({ verified_at: "2026-12-02T11:59:00.001Z" }),
      NOW,
    )
      .action,
    "use_stored",
    "59.999 s old",
  );
});

Deno.test("OST-083: a row verified at or beyond the TTL goes back to the store", () => {
  same(
    decideMembershipRow(
      stored({ verified_at: "2026-12-02T11:59:00.000Z" }),
      NOW,
    ),
    { action: "refresh" },
    "exactly 60 s old",
  );
  same(
    decideMembershipRow(
      stored({ verified_at: "2026-12-02T10:00:00.000Z" }),
      NOW,
    ),
    { action: "refresh" },
    "two hours old",
  );
});

Deno.test("OST-083: a missing, unreadable or implausibly future verified_at never short-circuits", () => {
  for (
    const verified of [
      undefined,
      null,
      "",
      "not a date",
      12345,
      "2026-12-02T13:00:00.000Z", // one hour in the future
      "2026-12-02T12:00:05.001Z", // just beyond the 5 s clock-skew allowance
    ]
  ) {
    same(
      decideMembershipRow(stored({ verified_at: verified }), NOW),
      { action: "refresh" },
      `verified_at ${JSON.stringify(verified)}`,
    );
  }
  // A few seconds ahead is another isolate's clock, not a reason to ask again.
  same(
    decideMembershipRow(
      stored({ verified_at: "2026-12-02T12:00:05.000Z" }),
      NOW,
    ).action,
    "use_stored",
    "5 s ahead (skew allowance)",
  );
});

Deno.test("OST-083: the stored answer follows the refresh rule (state and expiry)", () => {
  const grants = (over: Record<string, unknown>) => {
    const decision = decideMembershipRow(stored(over), NOW);
    assert(decision.action === "use_stored", `stored: ${JSON.stringify(over)}`);
    return decision.granting;
  };
  assert(grants({ state: "active" }) === true, "active");
  assert(grants({ state: "grace" }) === true, "grace");
  assert(grants({ state: "expired" }) === false, "expired never grants");
  assert(
    grants({ expires_at: "2026-12-02T12:00:00.001Z" }) === true,
    "expiry one millisecond ahead grants",
  );
  // An expired row stays "no" (the store itself just said so) whatever its date.
  assert(
    grants({ state: "expired", expires_at: "2026-12-02T11:00:00.000Z" }) ===
      false,
    "an expired row past its expiry",
  );
  assert(
    grants({ state: "expired", expires_at: "2026-12-09T12:00:00.000Z" }) ===
      false,
    "an expired row never grants, even with a future date",
  );
});

Deno.test("OST-083: an active or grace row past its expiry goes back to the store", () => {
  // The row contradicts itself (renewal due, not yet recorded): only the store
  // can tell a renewal from a lapse, so a stored "no" is not trusted.
  for (const state of ["active", "grace"]) {
    for (
      const expires of [
        "2026-12-02T11:59:59.000Z", // a second ago
        "2026-12-02T12:00:00.000Z", // exactly now (the refresh rule is a strict future)
      ]
    ) {
      same(
        decideMembershipRow(stored({ state, expires_at: expires }), NOW),
        { action: "refresh" },
        `${state} expiring ${expires}`,
      );
    }
  }
});

Deno.test("OST-083: anything unexpected about the row goes to the store", () => {
  for (
    const bad of [
      { state: "revoked" },
      { state: "refunded" },
      { state: undefined },
      { state: 3 },
      { expires_at: undefined },
      { expires_at: "garbage" },
      { app_id: undefined },
      { app_id: 7 },
    ]
  ) {
    same(
      decideMembershipRow(stored(bad), NOW),
      { action: "refresh" },
      JSON.stringify(bad),
    );
  }
});

Deno.test("OST-083: the TTL argument is honoured", () => {
  const ninetySecondsOld = stored({ verified_at: "2026-12-02T11:58:30.000Z" });
  same(
    decideMembershipRow(ninetySecondsOld, NOW, 120).action,
    "use_stored",
    "TTL 120",
  );
  same(
    decideMembershipRow(ninetySecondsOld, NOW, 60).action,
    "refresh",
    "TTL 60",
  );
});

// ------------------------------------------------- the handler, end to end

Deno.test("OST-083: two calls inside the TTL ask the store once", async () => {
  reset();
  rows = [row()]; // verified two hours ago: the first call must ask the store
  const first = await check();
  same(first, {
    status: 200,
    body: { active: true, anyActive: true, motionPlusTrialAvailable: true },
  }, "first call");
  assert(playCount() === 1, `first call asks the store: ${playCount()}`);
  assert(patchCount() === 1, "the refresh recorded the verification");
  const second = await check();
  same(second, first, "second call answers the same");
  assert(playCount() === 1, `second call inside the TTL: ${playCount()}`);
  assert(patchCount() === 1, "and writes nothing");
});

Deno.test("OST-083: after the TTL the store is asked again", async () => {
  reset();
  rows = [row()];
  await check();
  assert(playCount() === 1, "first call");
  // 61 s later (the fixture row ages instead of sleeping).
  rows[0].verified_at = isoAgo(61 * SECOND);
  await check();
  assert(playCount() === 2, `past the TTL: ${playCount()}`);
  await check();
  assert(playCount() === 2, `and inside the new TTL again: ${playCount()}`);
});

Deno.test("OST-083: a row verified moments ago costs the store nothing", async () => {
  reset();
  rows = [row({ verified_at: isoAgo(10 * SECOND) })];
  const { status, body } = await check();
  same({ status, body }, {
    status: 200,
    body: { active: true, anyActive: true, motionPlusTrialAvailable: true },
  }, "stored answer");
  assert(playCount() === 0, `no store lookup: ${playCount()}`);
  assert(patchCount() === 0, "no write");
});

Deno.test("OST-083: the stored answer respects the requested app", async () => {
  reset();
  rows = [row({ verified_at: isoAgo(10 * SECOND) })]; // a jablab-only right
  const other = await check("gravita");
  same(other.body, {
    active: false,
    anyActive: true,
    motionPlusTrialAvailable: true,
  }, "another app: not active, but the account has a membership");
  rows = [row({ app_id: "motion_plus", verified_at: isoAgo(10 * SECOND) })];
  const plus = await check("gravita");
  assert(plus.body.active === true, "Motion+ covers every app");
  assert(playCount() === 0, `no store lookup: ${playCount()}`);
});

Deno.test("OST-083: an expired row inside the TTL answers inactive without the store", async () => {
  reset();
  rows = [
    row({
      state: "expired",
      expires_at: isoAgo(DAY),
      verified_at: isoAgo(5 * SECOND),
    }),
  ];
  same((await check()).body, {
    active: false,
    anyActive: false,
    motionPlusTrialAvailable: true,
  }, "expired row");
  assert(playCount() === 0, `no store lookup: ${playCount()}`);
});

Deno.test("OST-083: an active row past its expiry is asked of the store, so a renewal is seen", async () => {
  reset();
  // Renewal due a second ago, verified 30 s ago, the notification not yet in:
  // the store knows the subscription renewed.
  rows = [
    row({ expires_at: isoAgo(SECOND), verified_at: isoAgo(30 * SECOND) }),
  ];
  const { status, body } = await check();
  assert(status === 200, `status ${status}`);
  assert(playCount() === 1, `the store is asked: ${playCount()}`);
  assert(body.active === true, "the renewal is seen, the paying user stays in");
});

Deno.test("OST-083: a missing or implausible verified_at still asks the store", async () => {
  for (const verified of [null, "garbage", isoIn(HOUR)]) {
    reset();
    rows = [row({ verified_at: verified })];
    const { status } = await check();
    assert(status === 200, `status for ${verified}`);
    assert(playCount() === 1, `verified_at ${verified}: ${playCount()}`);
  }
});

Deno.test("OST-083: with two rows only the stale one asks the store", async () => {
  reset();
  rows = [
    row({
      original_transaction_id: "fresh-1",
      verified_at: isoAgo(5 * SECOND),
    }),
    row({
      original_transaction_id: "stale-1",
      app_id: "motion_plus",
      product_id: "jablab_motion_plus",
      verified_at: isoAgo(HOUR),
    }),
  ];
  const { status } = await check();
  assert(status === 200, `status ${status}`);
  assert(playCount() === 1, `one lookup for the stale row: ${playCount()}`);
  assert(patchCount() === 1, "one write for the stale row");
});

Deno.test("OST-083: a store failure answers 503 and does not count as verified", async () => {
  reset();
  rows = [row()];
  playAnswer = () => Response.json({ error: "unavailable" }, { status: 503 });
  const first = await check();
  same(first, { status: 503, body: { error: "store_unavailable" } }, "first");
  assert(
    rows[0].verified_at !== null &&
      Date.parse(rows[0].verified_at) < Date.now() - HOUR,
    "verified_at untouched",
  );
  const second = await check();
  same(second.status, 503, "second");
  assert(playCount() === 2, `the next call asks again: ${playCount()}`);
});

Deno.test("OST-083: the review-access answer comes first and is unchanged", async () => {
  reset();
  rows = [row({ verified_at: isoAgo(5 * SECOND) })];
  reviewRows = [{
    user_id: USER_A,
    purpose: "store_review",
    expires_at: isoIn(HOUR),
  }];
  same(await check(), {
    status: 200,
    body: { active: true, anyActive: true, motionPlusTrialAvailable: false },
  }, "review grant");
  assert(entitlementReads === 0, "review access never reads entitlements");
  assert(playCount() === 0, "nor the store");
});

Deno.test("OST-083: the 200 answer keeps exactly its three keys", async () => {
  reset();
  for (
    const set of [
      [],
      [row({ verified_at: isoAgo(5 * SECOND) })],
      [row()],
    ]
  ) {
    rows = set;
    const { status, body } = await check();
    assert(status === 200, `status ${status}`);
    same(
      Object.keys(body).sort(),
      ["active", "anyActive", "motionPlusTrialAvailable"],
      "answer keys",
    );
  }
});
