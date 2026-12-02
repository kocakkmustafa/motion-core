// OST-054: per-user rate limit on the two store verification endpoints
// (motion-check-membership 90 / 10 min, motion-verify-purchase 30 / 10 min).
// The handlers run in-process against a fetch fixture; the fixture mirrors the
// SQL slot function (motion_edge_rate_slot) in JS: synchronous, so atomic like
// the row lock. The real database is covered by the local and SQL tests.
//
// Contract pinned here:
//   * the slot step runs right after authentication and BEFORE any table read
//     or store call; an over-limit call answers 429 {"error":"rate_limited"}
//     with a whole-second Retry-After and costs the store nothing;
//   * the key is the AUTHENTICATED user and the endpoint (never the body);
//   * bad token / bad body consume no slot;
//   * a failing slot call lets the request through (fail-open) and leaves one
//     log line without any data;
//   * the 200 answers stay exactly as they were.
import { fixtureGoogleServiceAccount, loadHandler } from "./local/support.ts";

const USER_A = "00000000-0000-4000-8000-0000000000a1";
const USER_B = "00000000-0000-4000-8000-0000000000a2";
const TOKENS: Record<string, string> = { "tok-a": USER_A, "tok-b": USER_B };
const MEMBERSHIP_LIMIT = 90;
const PURCHASE_LIMIT = 30;
const WINDOW_SECONDS = 600;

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

// Google's account marker for user A (what the purchase endpoint expects).
const MARKER_A = await sha256Hex(USER_A);

// ------------------------------------------------------------- fixture state
let clock = Date.now();
const windows = new Map<string, { start: number; count: number }>();
let slotCalls: Record<string, unknown>[] = [];
let slotFault = false;
// When set, the slot call answers whatever this returns (or throws) instead of
// the mirror below: used to feed the limiter answers a real database never
// gives.
let slotOverride: (() => Response) | null = null;
const slotCount = () => slotCalls.length;
let tableReads: string[] = [];
let playCalls = 0;
let entitlementRows: Record<string, unknown>[] = [];
let playAnswer: () => Response = () => new Response(null, { status: 404 });
let entitlementWrites = 0;

function reset() {
  clock = Date.now();
  windows.clear();
  slotCalls = [];
  slotFault = false;
  slotOverride = null;
  tableReads = [];
  playCalls = 0;
  entitlementRows = [];
  playAnswer = () => new Response(null, { status: 404 });
  entitlementWrites = 0;
}

Deno.env.set("SUPABASE_URL", "http://127.0.0.1:54321");
Deno.env.set("SUPABASE_ANON_KEY", "fixture-public");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-server");
Deno.env.set(
  "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
  await fixtureGoogleServiceAccount(),
);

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
    const id = TOKENS[token];
    if (!id) return Response.json({ message: "invalid JWT" }, { status: 401 });
    return Response.json({
      id,
      aud: "authenticated",
      email: `${id.slice(-2)}@example.invalid`,
      created_at: "2026-10-21T00:00:00Z",
      app_metadata: {},
      user_metadata: {},
    });
  }
  if (url.pathname.endsWith("/rpc/motion_edge_rate_slot")) {
    // Mirrors the SQL: one row per (user, endpoint); a fixed window that
    // restarts when it has elapsed; 0 = allowed, else seconds until the window
    // ends. No positive limit or window: never allowed.
    slotCalls.push(body);
    if (slotOverride) return slotOverride();
    if (slotFault) {
      return Response.json({ message: "slot fault" }, { status: 500 });
    }
    const seconds = Number(body.p_window_seconds);
    if (!(Number(body.p_limit) > 0) || !(seconds > 0)) {
      return Response.json(seconds > 0 ? seconds : 1);
    }
    const key = `${body.p_user_id}|${body.p_endpoint}`;
    const current = windows.get(key);
    if (!current || current.start + seconds * 1000 <= clock) {
      windows.set(key, { start: clock, count: 1 });
      return Response.json(0);
    }
    if (current.count < Number(body.p_limit)) {
      current.count++;
      return Response.json(0);
    }
    return Response.json(
      Math.max(1, Math.ceil((current.start + seconds * 1000 - clock) / 1000)),
    );
  }
  if (url.pathname.endsWith("/motion_store_review_access")) {
    tableReads.push("review");
    return Response.json([]);
  }
  if (url.pathname.endsWith("/motion_trial_ledger")) {
    tableReads.push("ledger");
    return Response.json([]);
  }
  if (url.pathname.endsWith("/motion_entitlements")) {
    if (method === "GET") {
      tableReads.push("entitlements");
      // The purchase endpoint asks for one row by transaction id: none yet.
      const byTransaction = url.searchParams.has("original_transaction_id");
      return Response.json(byTransaction ? [] : entitlementRows);
    }
    entitlementWrites++;
    return new Response(null, { status: 201 });
  }
  return Response.json({ message: `unexpected ${method} ${url}` }, {
    status: 500,
  });
}) as typeof fetch;

const checkHandler = await loadHandler(
  () => import("../motion-check-membership/index.ts"),
);
const purchaseHandler = await loadHandler(
  () => import("../motion-verify-purchase/index.ts"),
);

function checkMembership(
  token: string | null,
  body: unknown = { appId: "jablab" },
) {
  return checkHandler(
    new Request("http://127.0.0.1/motion-check-membership", {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
}

const PURCHASE = {
  originatingAppId: "jablab",
  store: "google",
  productId: "jablab_individual",
  verificationData: "purchase-token-1",
};

function verifyPurchase(token: string | null, body: unknown = PURCHASE) {
  return purchaseHandler(
    new Request("http://127.0.0.1/motion-verify-purchase", {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
}

function withStoredRow() {
  entitlementRows = [{
    user_id: USER_A,
    app_id: "jablab",
    store: "google",
    product_id: "jablab_individual",
    original_transaction_id: "stored-token",
  }];
  playAnswer = () => Response.json({ error: "unavailable" }, { status: 503 });
}

async function drain(response: Response) {
  await response.body?.cancel();
}

async function capturingErrors<T>(work: () => Promise<T>) {
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    return { result: await work(), logged };
  } finally {
    console.error = original;
  }
}

function retryAfter(response: Response): number {
  const value = response.headers.get("Retry-After") ?? "";
  assert(/^\d+$/.test(value), `Retry-After is whole seconds: "${value}"`);
  return Number(value);
}

// ------------------------------------------------------------------- tests

Deno.test("OST-054: check-membership answers 429 rate_limited after 90 calls and asks neither store nor table", async () => {
  reset();
  withStoredRow(); // a stored row: every let-through call WOULD ask the store
  for (let i = 1; i <= MEMBERSHIP_LIMIT; i++) {
    const response = await checkMembership("tok-a");
    assert(
      response.status === 503,
      `call ${i} is let through: ${response.status}`,
    );
    await drain(response);
  }
  assert(
    playCalls === MEMBERSHIP_LIMIT,
    `one Play lookup per let-through call: ${playCalls}`,
  );
  const readsBefore = tableReads.length;
  const over = await checkMembership("tok-a");
  assert(over.status === 429, `the 91st call: ${over.status}`);
  const seconds = retryAfter(over);
  assert(seconds >= 1 && seconds <= WINDOW_SECONDS, `Retry-After ${seconds}`);
  same(await over.json(), { error: "rate_limited" }, "429 body (no user data)");
  assert(
    playCalls === MEMBERSHIP_LIMIT,
    "no store lookup for the refused call",
  );
  assert(
    tableReads.length === readsBefore,
    "no table read for the refused call",
  );
});

Deno.test("OST-054: verify-purchase answers 429 rate_limited after 30 calls and never asks the store", async () => {
  reset();
  for (let i = 1; i <= PURCHASE_LIMIT; i++) {
    const response = await verifyPurchase("tok-a");
    assert(
      response.status === 403,
      `call ${i} is let through: ${response.status}`,
    );
    await drain(response);
  }
  assert(
    playCalls === PURCHASE_LIMIT,
    `one Play lookup per let-through call: ${playCalls}`,
  );
  const readsBefore = tableReads.length;
  const over = await verifyPurchase("tok-a");
  assert(over.status === 429, `the 31st call: ${over.status}`);
  const seconds = retryAfter(over);
  assert(seconds >= 1 && seconds <= WINDOW_SECONDS, `Retry-After ${seconds}`);
  same(await over.json(), { error: "rate_limited" }, "429 body (no user data)");
  assert(playCalls === PURCHASE_LIMIT, "no store lookup for the refused call");
  assert(
    tableReads.length === readsBefore,
    "no table read for the refused call",
  );
  assert(entitlementWrites === 0, "nothing written");
});

Deno.test("OST-054: the slot is keyed by the authenticated user and the endpoint", async () => {
  reset();
  await drain(await checkMembership("tok-a"));
  await drain(await verifyPurchase("tok-b"));
  same(slotCalls[0], {
    p_user_id: USER_A,
    p_endpoint: "check-membership",
    p_limit: MEMBERSHIP_LIMIT,
    p_window_seconds: WINDOW_SECONDS,
  }, "check-membership slot call");
  same(slotCalls[1], {
    p_user_id: USER_B,
    p_endpoint: "verify-purchase",
    p_limit: PURCHASE_LIMIT,
    p_window_seconds: WINDOW_SECONDS,
  }, "verify-purchase slot call");
});

Deno.test("OST-054: another user and the other endpoint are not affected", async () => {
  reset();
  for (let i = 1; i <= MEMBERSHIP_LIMIT; i++) {
    await drain(await checkMembership("tok-a"));
  }
  const refused = await checkMembership("tok-a");
  assert(refused.status === 429, "user A is at the limit on check-membership");
  await drain(refused);
  const other = await checkMembership("tok-b");
  assert(other.status === 200, `user B is not affected: ${other.status}`);
  await drain(other);
  const purchase = await verifyPurchase("tok-a");
  assert(
    purchase.status === 403,
    `verify-purchase has its own counter: ${purchase.status}`,
  );
  await drain(purchase);
});

Deno.test("OST-054: a bad token or a bad body consumes no slot", async () => {
  reset();
  for (let i = 0; i < 5; i++) {
    const noToken = await checkMembership(null);
    assert(noToken.status === 401, "no token");
    await drain(noToken);
    const forged = await checkMembership("forged");
    assert(forged.status === 401, "forged token");
    await drain(forged);
    const badBody = await checkMembership("tok-a", { appId: "nope" });
    assert(badBody.status === 400, "bad body");
    await drain(badBody);
    const forgedPurchase = await verifyPurchase("forged");
    assert(forgedPurchase.status === 401, "forged token on verify-purchase");
    await drain(forgedPurchase);
    const badPurchase = await verifyPurchase("tok-a", { store: "google" });
    assert(badPurchase.status === 400, "bad body on verify-purchase");
    await drain(badPurchase);
  }
  assert(slotCount() === 0, `no slot was taken: ${slotCount()}`);
  // Not vacuous: a valid call takes exactly one slot.
  await drain(await checkMembership("tok-a"));
  assert(
    slotCount() === 1,
    `a valid call takes exactly one slot: ${slotCount()}`,
  );
});

Deno.test("OST-054: Retry-After counts down and the window restarts when it has elapsed", async () => {
  reset();
  for (let i = 1; i <= MEMBERSHIP_LIMIT; i++) {
    await drain(await checkMembership("tok-a"));
  }
  clock += 300_000;
  const half = await checkMembership("tok-a");
  assert(half.status === 429, "still inside the window");
  const seconds = retryAfter(half);
  assert(seconds >= 299 && seconds <= 300, `about 300 s left: ${seconds}`);
  await drain(half);
  clock += 301_000;
  const fresh = await checkMembership("tok-a");
  assert(fresh.status === 200, `the window restarted: ${fresh.status}`);
  await drain(fresh);
  for (let i = 2; i <= MEMBERSHIP_LIMIT; i++) {
    const response = await checkMembership("tok-a");
    assert(
      response.status === 200,
      `call ${i} of the new window: ${response.status}`,
    );
    await drain(response);
  }
  const again = await checkMembership("tok-a");
  assert(again.status === 429, "the new window has the same limit");
  await drain(again);
});

Deno.test("OST-054: a failing slot call lets the request through and logs one line without data", async () => {
  reset();
  slotFault = true;
  const { result, logged } = await capturingErrors(() =>
    checkMembership("tok-a")
  );
  assert(result.status === 200, `fail-open: ${result.status}`);
  same(await result.json(), {
    active: false,
    anyActive: false,
    motionPlusTrialAvailable: true,
  }, "the normal answer");
  const lines = logged.filter((line) => line.includes("rate_limit"));
  same(
    lines,
    ['{"event":"motion_rate_limit_unavailable"}'],
    "one data-free line",
  );
  assert(
    logged.every((line) =>
      !line.includes(USER_A) && !line.includes("tok-a") &&
      !line.includes("example.invalid")
    ),
    "no user id, token or e-mail in any log line",
  );
});

Deno.test("OST-054: a failing slot call on verify-purchase lets the request through too", async () => {
  reset();
  slotFault = true;
  const { result, logged } = await capturingErrors(() =>
    verifyPurchase("tok-a")
  );
  // Without a limiter answer the call behaves as it always did: the store
  // does not know the token (404), so the endpoint answers 403.
  assert(result.status === 403, `fail-open: ${result.status}`);
  await drain(result);
  assert(playCalls === 1, `the store was asked once: ${playCalls}`);
  same(
    logged.filter((line) => line.includes("rate_limit")),
    ['{"event":"motion_rate_limit_unavailable"}'],
    "one data-free line",
  );
});

Deno.test("OST-054: a limiter answer that is not a whole number >= 0 counts as a failure (let through, one data-free line)", async () => {
  const badAnswers: Array<[string, () => Response]> = [
    ["null", () => Response.json(null)],
    ["number as text", () => Response.json("5")],
    ["fraction", () => Response.json(1.5)],
    ["negative", () => Response.json(-1)],
    ["object", () => Response.json({ seconds: 5 })],
    ["boolean", () => Response.json(true)],
    ["network failure", () => {
      throw new TypeError("connection reset");
    }],
  ];
  for (const [label, answer] of badAnswers) {
    reset();
    slotOverride = answer;
    const { result, logged } = await capturingErrors(() =>
      checkMembership("tok-a")
    );
    assert(
      result.status === 200,
      `${label}: let through, got ${result.status}`,
    );
    await drain(result);
    same(
      logged.filter((line) => line.includes("rate_limit")),
      ['{"event":"motion_rate_limit_unavailable"}'],
      `${label}: one data-free line`,
    );
  }
});

Deno.test("OST-054: Retry-After never exceeds the window, whatever the database answers", async () => {
  reset();
  slotOverride = () => Response.json(99_999);
  const response = await checkMembership("tok-a");
  assert(response.status === 429, `refused: ${response.status}`);
  assert(retryAfter(response) === WINDOW_SECONDS, "capped at the window");
  same(await response.json(), { error: "rate_limited" }, "429 body");
  reset();
  slotOverride = () => Response.json(1);
  const last = await checkMembership("tok-a");
  assert(last.status === 429, `refused: ${last.status}`);
  assert(retryAfter(last) === 1, "one second left");
  await drain(last);
});

Deno.test("OST-054: below the limit the 200 answers are exactly the old ones", async () => {
  reset();
  const check = await checkMembership("tok-a");
  assert(check.status === 200, `check-membership: ${check.status}`);
  same(await check.json(), {
    active: false,
    anyActive: false,
    motionPlusTrialAvailable: true,
  }, "check-membership body");

  playAnswer = () =>
    Response.json({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      externalAccountIdentifiers: { obfuscatedExternalAccountId: MARKER_A },
      lineItems: [{
        productId: "jablab_individual",
        expiryTime: new Date(Date.now() + 86_400_000).toISOString(),
        autoRenewingPlan: { autoRenewEnabled: true },
        offerDetails: { basePlanId: "monthly", offerTags: [] },
      }],
    });
  const purchase = await verifyPurchase("tok-a");
  assert(purchase.status === 200, `verify-purchase: ${purchase.status}`);
  const answer = await purchase.json() as Record<string, unknown>;
  same(Object.keys(answer).sort(), [
    "appId",
    "expiresAt",
    "lastVerifiedAt",
    "productId",
    "state",
    "userId",
  ], "verify-purchase keys");
  assert(answer.userId === USER_A && answer.appId === "jablab", "ids");
  assert(
    answer.productId === "jablab_individual" && answer.state === "active",
    "state",
  );
});
