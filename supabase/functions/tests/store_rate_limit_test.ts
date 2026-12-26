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
import { RATE_SLOT_TIMEOUT_MS } from "../_shared/motion_edge_rate_limit.ts";
import { INCOMPLETE_VERIFICATION } from "../_shared/motion_membership_ttl.ts";
import { TRIAL_LEDGER_TIMEOUT_MS } from "../_shared/motion_trial_ledger.ts";
import { fixtureGoogleServiceAccount, loadHandler } from "./local/support.ts";

const USER_A = "00000000-0000-4000-8000-0000000000a1";
const USER_B = "00000000-0000-4000-8000-0000000000a2";
const TOKENS: Record<string, string> = { "tok-a": USER_A, "tok-b": USER_B };
const MEMBERSHIP_LIMIT = 90;
const PURCHASE_LIMIT = 30;
// OST-199: the two endpoints that had no limit.
const OFFER_LIMIT = 30;
const DELETE_LIMIT = 5;
const DELETE_BODY_MAX = 1024;
const CONSENT_BODY_MAX = 8192;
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
const writeCount = () => entitlementWrites;
let tableReads: string[] = [];
let adminDeletes = 0;
let playCalls = 0;
let entitlementRows: Record<string, unknown>[] = [];
let playAnswer: () => Response = () => new Response(null, { status: 404 });
let entitlementWrites = 0;
// verify-purchase paths below the limit: the row looked up by transaction id,
// and faults on that lookup / on the write.
let lookupRows: Record<string, unknown>[] = [];
let lookupFault = false;
let writeFault = false;

function reset() {
  lookupRows = [];
  lookupFault = false;
  writeFault = false;
  clock = Date.now();
  windows.clear();
  slotCalls = [];
  slotFault = false;
  slotOverride = null;
  tableReads = [];
  adminDeletes = 0;
  playCalls = 0;
  entitlementRows = [];
  playAnswer = () => new Response(null, { status: 404 });
  entitlementWrites = 0;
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

// The real fetch, for the tests that need a real connection to 127.0.0.1.
const networkFetch = globalThis.fetch;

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
  if (url.pathname.endsWith("/rpc/motion_note_app_day")) {
    return new Response(null, { status: 204 });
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
  if (url.pathname.startsWith("/auth/v1/admin/users/") && method === "DELETE") {
    adminDeletes++;
    return Response.json({ id: url.pathname.split("/").pop() });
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
      if (url.searchParams.has("original_transaction_id")) {
        if (lookupFault) {
          return Response.json({ message: "lookup fault" }, { status: 500 });
        }
        return Response.json(lookupRows);
      }
      return Response.json(entitlementRows);
    }
    entitlementWrites++;
    if (writeFault) {
      return Response.json({ message: "write fault" }, { status: 500 });
    }
    // The database names the written row when it is asked to.
    return headers.get("prefer")?.includes("return=representation")
      ? Response.json([body], { status: 201 })
      : new Response(null, { status: 201 });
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

const offerHandler = await loadHandler(
  () => import("../motion-offer-eligibility/index.ts"),
);
const deleteHandler = await loadHandler(
  () => import("../motion-delete-account/index.ts"),
);
const consentHandler = await loadHandler(
  () => import("../motion-parental-consent/index.ts"),
);

const OFFER = {
  appId: "jablab",
  productId: "com.yulalab.jablab.motionplus.monthly",
  appTransactionId: "tx-1",
};

function offerEligibility(token: string | null, body: unknown = OFFER) {
  return offerHandler(
    new Request("http://127.0.0.1/motion-offer-eligibility", {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
}

function deleteAccount(
  token: string | null,
  body: unknown = { confirmation: "DELETE" },
) {
  return deleteHandler(
    new Request("http://127.0.0.1/motion-delete-account", {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

function consent(body: string) {
  return consentHandler(
    new Request("http://127.0.0.1/motion-parental-consent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    }),
  );
}

/** A JSON body of exactly `bytes` UTF-8 bytes (ASCII padding). */
function jsonOfBytes(base: Record<string, unknown>, bytes: number): string {
  const empty = JSON.stringify({ ...base, pad: "" });
  const text = JSON.stringify({
    ...base,
    pad: "a".repeat(bytes - empty.length),
  });
  assert(
    new TextEncoder().encode(text).length === bytes,
    "test body has the exact size",
  );
  return text;
}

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

// OST-199 / OST-201: the line names the endpoint (a fixed name, no data), so
// the operator can tell which limiter is down.
const UNAVAILABLE_LINE = (endpoint: string) =>
  `{"event":"motion_rate_limit_unavailable","endpoint":"${endpoint}"}`;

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
    [UNAVAILABLE_LINE("check-membership")],
    "one data-free line naming the endpoint",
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
    [UNAVAILABLE_LINE("verify-purchase")],
    "one data-free line naming the endpoint",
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
      [UNAVAILABLE_LINE("check-membership")],
      `${label}: one data-free line naming the endpoint`,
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

// ------------------------------------------------------------------ OST-204
// "Recommended minimum version": an optional, additive field of the 200
// answers of check-membership, read from the function environment
// (MOTION_RECOMMENDED_MIN_VERSIONS, JSON: {"<appId>":{"ios":"x.y.z",
// "android":"x.y.z"}}; no default in code). Contract pinned here:
//   * no configuration: the answer is byte for byte the old one;
//   * only the REQUESTED app's entry is ever added (another app's answer is
//     byte for byte unchanged, nothing of another app's entry leaks);
//   * values are "x.y.z" (no build suffix, no leading zeros); anything else in
//     the requested app's entry adds no field at all and writes one log line
//     that names the app and no value; the membership answer stays 200;
//   * no extra table read; error answers (401/400/429) never carry the field.
const MIN_VERSION_ENV = "MOTION_RECOMMENDED_MIN_VERSIONS";

async function withMinVersions<T>(
  value: string | null,
  work: () => Promise<T>,
): Promise<T> {
  if (value === null) Deno.env.delete(MIN_VERSION_ENV);
  else Deno.env.set(MIN_VERSION_ENV, value);
  try {
    return await work();
  } finally {
    Deno.env.delete(MIN_VERSION_ENV);
  }
}

async function membershipText(
  config: string | null,
  token = "tok-a",
  body: unknown = { appId: "jablab" },
) {
  reset();
  return await withMinVersions(config, async () => {
    const { result, logged } = await capturingErrors(() =>
      checkMembership(token, body)
    );
    return {
      status: result.status,
      text: await result.text(),
      logged: logged.filter((line) => line.includes("min_version")),
      reads: [...tableReads],
    };
  });
}

const OLD_MEMBERSHIP_TEXT =
  '{"active":false,"anyActive":false,"motionPlusTrialAvailable":true}';
const BOTH = { ios: "2.0.0", android: "2.1.3" };

Deno.test("OST-204: without configuration the answer is byte for byte the old one", async () => {
  const none = await membershipText(null);
  assert(none.status === 200, `status ${none.status}`);
  assert(none.text === OLD_MEMBERSHIP_TEXT, `old answer: ${none.text}`);
  assert(none.logged.length === 0, "no log line");
  const empty = await membershipText("");
  assert(empty.text === OLD_MEMBERSHIP_TEXT, "empty value: old answer");
  const emptyObject = await membershipText("{}");
  assert(emptyObject.text === OLD_MEMBERSHIP_TEXT, "{}: old answer");
});

Deno.test("OST-204: the requested app's entry is added to the 200 answer; the old fields stay", async () => {
  const got = await membershipText(JSON.stringify({ jablab: BOTH }));
  assert(got.status === 200, `status ${got.status}`);
  same(JSON.parse(got.text), {
    active: false,
    anyActive: false,
    motionPlusTrialAvailable: true,
    recommendedMinVersion: BOTH,
  }, "answer with the field");
  assert(got.logged.length === 0, "no log line");
  const one = await membershipText(
    JSON.stringify({ jablab: { android: "3.0.0" } }),
  );
  same(
    JSON.parse(one.text).recommendedMinVersion,
    { android: "3.0.0" },
    "one platform only",
  );
});

Deno.test("OST-204: another app's answer is byte for byte unchanged and nothing of its entry leaks", async () => {
  const other = await membershipText(
    JSON.stringify({ ostinato: { ios: "9.9.9", android: "9.9.9" } }),
  );
  assert(other.text === OLD_MEMBERSHIP_TEXT, `jablab unchanged: ${other.text}`);
  assert(other.logged.length === 0, "no log line for an absent entry");
  const both = await membershipText(
    JSON.stringify({ ostinato: { ios: "9.9.9" }, jablab: BOTH }),
  );
  assert(!both.text.includes("9.9.9"), "ostinato's value does not leak");
  same(JSON.parse(both.text).recommendedMinVersion, BOTH, "jablab's own value");
  // A broken entry of ANOTHER app does not touch this app's answer or log.
  const brokenOther = await membershipText(
    JSON.stringify({ ostinato: { ios: "bad" }, jablab: BOTH }),
  );
  assert(brokenOther.text === both.text, "same bytes as with a good entry");
  assert(brokenOther.logged.length === 0, "no log line for another app");
  same(
    JSON.parse(brokenOther.text).recommendedMinVersion,
    BOTH,
    "jablab's value",
  );
});

Deno.test("OST-204: a malformed configuration adds no field, logs one line naming the app and no value", async () => {
  const bad: Array<[string, string]> = [
    ["not JSON", "{oops 2.0.0"],
    ["array", "[]"],
    ["string", '"2.0.0"'],
    ["entry is a string", '{"jablab":"2.0.0"}'],
    ["entry is an array", '{"jablab":[]}'],
    ["two parts", '{"jablab":{"ios":"2.0"}}'],
    ["build suffix", '{"jablab":{"ios":"2.0.0+5"}}'],
    ["pre-release", '{"jablab":{"ios":"2.0.0-beta"}}'],
    ["leading zero", '{"jablab":{"ios":"01.0.0"}}'],
    ["number", '{"jablab":{"ios":2}}'],
    ["one good one bad", '{"jablab":{"ios":"2.0.0","android":"bad"}}'],
    [
      "huge",
      JSON.stringify({ jablab: { ios: "1.0.0" }, pad: "x".repeat(5000) }),
    ],
  ];
  for (const [label, config] of bad) {
    const got = await membershipText(config);
    assert(got.status === 200, `${label}: status ${got.status}`);
    assert(got.text === OLD_MEMBERSHIP_TEXT, `${label}: old answer`);
    same(
      got.logged,
      ['{"event":"motion_min_version_config_invalid","appId":"jablab"}'],
      `${label}: one value-free line`,
    );
  }
});

Deno.test("OST-204: the field is added to the store-review answer too", async () => {
  reset();
  const base = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname.endsWith("/motion_store_review_access")) {
      return Promise.resolve(Response.json([{
        user_id: USER_A,
        purpose: "store_review",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      }]));
    }
    return base(input, init);
  }) as typeof fetch;
  try {
    const got = await withMinVersions(
      JSON.stringify({ jablab: BOTH }),
      async () => await (await checkMembership("tok-a")).json(),
    );
    same(got, {
      active: true,
      anyActive: true,
      motionPlusTrialAvailable: false,
      recommendedMinVersion: BOTH,
    }, "review answer with the field");
    const plain = await (await checkMembership("tok-a")).json();
    same(
      plain,
      { active: true, anyActive: true, motionPlusTrialAvailable: false },
      "review answer without configuration is the old one",
    );
  } finally {
    globalThis.fetch = base;
  }
});

Deno.test("OST-204: no extra table read, and error answers never carry the field", async () => {
  const config = JSON.stringify({ jablab: BOTH });
  const without = await membershipText(null);
  const withField = await membershipText(config);
  same(withField.reads, without.reads, "the same table reads");
  const unauthorized = await membershipText(config, "nope");
  assert(unauthorized.status === 401, `401: ${unauthorized.status}`);
  assert(!unauthorized.text.includes("recommendedMinVersion"), "401: no field");
  const badBody = await membershipText(config, "tok-a", { appId: "nope" });
  assert(badBody.status === 400, `400: ${badBody.status}`);
  assert(!badBody.text.includes("recommendedMinVersion"), "400: no field");
  reset();
  slotOverride = () => Response.json(5);
  const limited = await withMinVersions(config, async () => {
    const response = await checkMembership("tok-a");
    return { status: response.status, text: await response.text() };
  });
  assert(limited.status === 429, `429: ${limited.status}`);
  assert(!limited.text.includes("recommendedMinVersion"), "429: no field");
});

// The admin client of verify-purchase is created right after authentication
// now (it used to be created after the store check). This test pins every
// answer of the endpoint below the limit; it passes on the old handler too
// (nothing here depends on the slot call), which is the proof that nothing but
// the new 429 changed.
Deno.test("OST-054: verify-purchase keeps every answer below the limit (the admin client is created earlier now)", async () => {
  const answerOf = async (response: Response) => ({
    status: response.status,
    body: await response.json(),
  });
  const active = () =>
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

  reset();
  playAnswer = () => Response.json({ error: "unavailable" }, { status: 503 });
  same(
    await answerOf(await verifyPurchase("tok-a")),
    { status: 503, body: { error: "store_unavailable" } },
    "store unavailable",
  );

  reset();
  same(
    await answerOf(await verifyPurchase("tok-a")),
    { status: 403, body: { error: "purchase_not_verified" } },
    "token unknown to the store",
  );

  reset();
  playAnswer = active;
  lookupFault = true;
  same(
    await answerOf(await verifyPurchase("tok-a")),
    { status: 503, body: { error: "verification_write_failed" } },
    "transaction lookup fails",
  );
  assert(writeCount() === 0, "nothing written after a failed lookup");

  reset();
  playAnswer = active;
  lookupRows = [{
    user_id: USER_B,
    app_id: "jablab",
    product_id: "jablab_individual",
  }];
  same(
    await answerOf(await verifyPurchase("tok-a")),
    { status: 409, body: { error: "purchase_account_conflict" } },
    "transaction belongs to another account",
  );
  assert(writeCount() === 0, "nothing written on a conflict");

  reset();
  playAnswer = active;
  writeFault = true;
  same(
    await answerOf(await verifyPurchase("tok-a")),
    { status: 503, body: { error: "verification_write_failed" } },
    "the write fails",
  );

  reset();
  playAnswer = active;
  const ok = await answerOf(await verifyPurchase("tok-a"));
  assert(ok.status === 200, `a good purchase: ${ok.status}`);
  assert(writeCount() === 1, "one write for a good purchase");

  // Missing server configuration answers before anything else, as before.
  reset();
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
  try {
    same(
      await answerOf(await verifyPurchase("tok-a")),
      { status: 503, body: { error: "server_unavailable" } },
      "server key missing",
    );
  } finally {
    if (serviceKey !== undefined) {
      Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", serviceKey);
    }
  }
  assert(playCalls === 0 && slotCount() === 0, "no store call, no slot");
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

// ------------------------------------------------------------------ OST-199
// The two endpoints that had no limit (motion-offer-eligibility 30 / 10 min,
// motion-delete-account 5 / 10 min; same slot function and window as OST-054),
// and request-body ceilings: delete-account 1 KiB and parental-consent 8 KiB
// answer 413 {"error":"payload_too_large"}. Only 429 and 413 are new; every
// other answer the frozen apps see stays as it was.

Deno.test("OST-199: offer-eligibility answers 429 rate_limited after 30 calls and reads no ledger for the refused call", async () => {
  reset();
  for (let i = 1; i <= OFFER_LIMIT; i++) {
    const response = await offerEligibility("tok-a");
    assert(response.status === 200, `call ${i} is let through`);
    same(await response.json(), { trialAvailable: true }, `call ${i} body`);
  }
  const readsBefore = tableReads.length;
  const over = await offerEligibility("tok-a");
  assert(over.status === 429, `the 31st call: ${over.status}`);
  const seconds = retryAfter(over);
  assert(seconds >= 1 && seconds <= WINDOW_SECONDS, `Retry-After ${seconds}`);
  same(await over.json(), { error: "rate_limited" }, "429 body (no user data)");
  assert(tableReads.length === readsBefore, "no ledger read when refused");
  const last = slotCalls[slotCalls.length - 1];
  same(
    last,
    {
      p_user_id: USER_A,
      p_endpoint: "offer-eligibility",
      p_limit: OFFER_LIMIT,
      p_window_seconds: WINDOW_SECONDS,
    },
    "the slot is keyed by the authenticated user and the endpoint",
  );
});

Deno.test("OST-199: delete-account answers 429 rate_limited after 5 calls and deletes nothing for the refused call", async () => {
  reset();
  for (let i = 1; i <= DELETE_LIMIT; i++) {
    const response = await deleteAccount("tok-a");
    assert(response.status === 200, `call ${i} is let through`);
    same(
      await response.json(),
      { deleted: true, userId: USER_A },
      `call ${i} receipt`,
    );
  }
  assert(adminDeletes === DELETE_LIMIT, `deletions so far: ${adminDeletes}`);
  const over = await deleteAccount("tok-a");
  assert(over.status === 429, `the 6th call: ${over.status}`);
  const seconds = retryAfter(over);
  assert(seconds >= 1 && seconds <= WINDOW_SECONDS, `Retry-After ${seconds}`);
  same(await over.json(), { error: "rate_limited" }, "429 body (no user data)");
  assert(adminDeletes === DELETE_LIMIT, "the refused call deleted nothing");
  same(
    slotCalls[slotCalls.length - 1],
    {
      p_user_id: USER_A,
      p_endpoint: "delete-account",
      p_limit: DELETE_LIMIT,
      p_window_seconds: WINDOW_SECONDS,
    },
    "the slot is keyed by the authenticated user and the endpoint",
  );
});

Deno.test("OST-199: another user and the other endpoints are not affected", async () => {
  reset();
  for (let i = 0; i < DELETE_LIMIT; i++) {
    await (await deleteAccount("tok-a")).body?.cancel();
  }
  assert((await deleteAccount("tok-a")).status === 429, "A is over on delete");
  const b = await deleteAccount("tok-b");
  assert(b.status === 200, `user B on delete: ${b.status}`);
  await drain(b);
  const offer = await offerEligibility("tok-a");
  assert(offer.status === 200, `A on offer-eligibility: ${offer.status}`);
  await drain(offer);
});

Deno.test("OST-199: a bad token or a bad body consumes no slot", async () => {
  reset();
  const offerBadToken = await offerEligibility("nope");
  assert(
    offerBadToken.status === 401,
    `offer bad token: ${offerBadToken.status}`,
  );
  await drain(offerBadToken);
  const offerNoToken = await offerEligibility(null);
  assert(offerNoToken.status === 401, `offer no token: ${offerNoToken.status}`);
  await drain(offerNoToken);
  const offerBadBody = await offerEligibility("tok-a", { appId: "jablab" });
  assert(offerBadBody.status === 400, `offer bad body: ${offerBadBody.status}`);
  await drain(offerBadBody);
  const deleteBadToken = await deleteAccount("nope");
  assert(deleteBadToken.status === 401, `delete: ${deleteBadToken.status}`);
  await drain(deleteBadToken);
  const deleteNoConfirm = await deleteAccount("tok-a", { confirmation: "no" });
  assert(deleteNoConfirm.status === 400, `delete: ${deleteNoConfirm.status}`);
  await drain(deleteNoConfirm);
  assert(slotCount() === 0, `no slot was taken: ${slotCount()}`);
  assert(adminDeletes === 0, "nothing deleted");
});

Deno.test("OST-199: a failing slot call lets offer-eligibility and delete-account through and names the endpoint in the one data-free line", async () => {
  reset();
  slotFault = true;
  const offer = await capturingErrors(() => offerEligibility("tok-a"));
  assert(
    offer.result.status === 200,
    `offer fail-open: ${offer.result.status}`,
  );
  same(await offer.result.json(), { trialAvailable: true }, "offer answer");
  same(
    offer.logged.filter((line) => line.includes("rate_limit")),
    [UNAVAILABLE_LINE("offer-eligibility")],
    "offer: one data-free line naming the endpoint",
  );
  const del = await capturingErrors(() => deleteAccount("tok-a"));
  assert(del.result.status === 200, `delete fail-open: ${del.result.status}`);
  same(
    await del.result.json(),
    { deleted: true, userId: USER_A },
    "delete answer",
  );
  assert(adminDeletes === 1, "the deletion went through");
  same(
    del.logged.filter((line) => line.includes("rate_limit")),
    [UNAVAILABLE_LINE("delete-account")],
    "delete: one data-free line naming the endpoint",
  );
  assert(
    [...offer.logged, ...del.logged].every((line) =>
      !line.includes(USER_A) && !line.includes("tok-a") &&
      !line.includes("example.invalid")
    ),
    "no user id, token or e-mail in any log line",
  );
});

Deno.test("OST-199: delete-account refuses a body over 1 KiB with 413 before authentication, slot and deletion", async () => {
  reset();
  const over = await deleteAccount(
    "tok-a",
    jsonOfBytes({ confirmation: "DELETE" }, DELETE_BODY_MAX + 1),
  );
  assert(over.status === 413, `1025 bytes: ${over.status}`);
  same(await over.json(), { error: "payload_too_large" }, "413 body");
  assert(slotCount() === 0, "no slot taken");
  assert(adminDeletes === 0, "nothing deleted");
  // Bytes, not characters: 600 two-byte characters are ~1.2 KB but ~640 chars.
  const multibyte = await deleteAccount(
    "tok-a",
    JSON.stringify({ confirmation: "DELETE", pad: "ü".repeat(600) }),
  );
  assert(multibyte.status === 413, `multi-byte body: ${multibyte.status}`);
  await drain(multibyte);
  const exact = await deleteAccount(
    "tok-a",
    jsonOfBytes({ confirmation: "DELETE" }, DELETE_BODY_MAX),
  );
  assert(exact.status === 200, `exactly 1024 bytes passes: ${exact.status}`);
  await drain(exact);
});

Deno.test("OST-199: delete-account stops reading an endless body (bounded read)", async () => {
  reset();
  let pulled = 0;
  const chunk = new TextEncoder().encode("x".repeat(512));
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += chunk.length;
      controller.enqueue(chunk);
    },
  });
  const response = await deleteHandler(
    new Request("http://127.0.0.1/motion-delete-account", {
      method: "POST",
      headers: { Authorization: "Bearer tok-a" },
      body: endless,
      // deno-lint-ignore no-explicit-any
      duplex: "half",
    } as any),
  );
  assert(response.status === 413, `endless body: ${response.status}`);
  await drain(response);
  assert(pulled < 64 * 1024, `the read stopped early: ${pulled} bytes pulled`);
  assert(adminDeletes === 0 && slotCount() === 0, "nothing happened");
});

Deno.test("OST-199: parental-consent refuses a body over 8 KiB with 413 for every action", async () => {
  reset();
  for (
    const action of [
      "request",
      "view",
      "decide",
      "request_device",
      "status",
      "withdraw",
      "unknown",
    ]
  ) {
    const over = await consent(jsonOfBytes({ action }, CONSENT_BODY_MAX + 1));
    assert(over.status === 413, `${action} at 8193 bytes: ${over.status}`);
    same(await over.json(), { error: "payload_too_large" }, `${action} body`);
    const exact = await consent(jsonOfBytes({ action }, CONSENT_BODY_MAX));
    assert(exact.status !== 413, `${action} at 8192 bytes passes the cap`);
    await drain(exact);
  }
});

// Review finding (independent review of this PR): a body stream that breaks
// (dropped connection, bad chunk) answered 400 invalid_request before the
// bounded read existed (request.json() threw inside the try). It must still.
function brokenBody(): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode('{"confirmation":'));
      } else {
        controller.error(new Error("connection reset"));
      }
    },
  });
}

Deno.test("OST-199: a body stream that breaks answers 400 invalid_request on delete-account and parental-consent (as before)", async () => {
  reset();
  const del = await deleteHandler(
    new Request("http://127.0.0.1/motion-delete-account", {
      method: "POST",
      headers: { Authorization: "Bearer tok-a" },
      body: brokenBody(),
      // deno-lint-ignore no-explicit-any
      duplex: "half",
    } as any),
  );
  assert(del.status === 400, `delete-account: ${del.status}`);
  same(await del.json(), { error: "invalid_request" }, "delete-account body");
  assert(adminDeletes === 0 && slotCount() === 0, "nothing happened");
  const parental = await consentHandler(
    new Request("http://127.0.0.1/motion-parental-consent", {
      method: "POST",
      body: brokenBody(),
      // deno-lint-ignore no-explicit-any
      duplex: "half",
    } as any),
  );
  assert(parental.status === 400, `parental-consent: ${parental.status}`);
  same(
    await parental.json(),
    { error: "invalid_request" },
    "parental-consent body",
  );
});

// ------------------------------------------------------------------- O2-047
// Storage failure on the four account endpoints. One step (or every table and
// RPC call, or Auth) fails in three ways: an error answer, an unavailable
// answer, no connection. A quota call that never answers: O2-047-F below.
// Pinned here:
//   * the quota store alone never decides: all four endpoints go on (fail-open)
//     and give their normal answer;
//   * the steps after it: the answer each endpoint gives today when that step
//     fails;
//   * the failing step's own message is full of private values here, and none
//     of them reaches an error answer or a log line.
type Step =
  | "auth"
  | "slot"
  | "appDay"
  | "review"
  | "rowRead"
  | "rowWrite"
  | "ledgerRead"
  | "ledgerWrite"
  | "receipt"
  | "authDelete"
  | "storeToken"
  | "store";

function stepOf(url: URL, method: string): Step | null {
  const path = url.pathname;
  if (url.hostname === "androidpublisher.googleapis.com") return "store";
  if (url.hostname === "oauth2.googleapis.com") return "storeToken";
  if (path === "/auth/v1/user") return "auth";
  if (path.startsWith("/auth/v1/admin/users/")) return "authDelete";
  if (path.endsWith("/rpc/motion_edge_rate_slot")) return "slot";
  if (path.endsWith("/rpc/motion_note_app_day")) return "appDay";
  if (path.endsWith("/rpc/motion_marker_account_deleted")) return "receipt";
  if (path.endsWith("/motion_store_review_access")) return "review";
  if (path.endsWith("/motion_entitlements")) {
    return method === "GET" ? "rowRead" : "rowWrite";
  }
  if (path.endsWith("/motion_trial_ledger")) {
    return method === "GET" ? "ledgerRead" : "ledgerWrite";
  }
  return null;
}

const APPLE_TRANSACTION = "1000000000000047";
const MARKER_B = await sha256Hex(USER_B);
const PLAY_ACCOUNT_ENV = "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT";
// Another account than the one above: the access token is cached per account,
// so only a new one makes the function ask Google for a token.
const OTHER_PLAY_ACCOUNT = (await fixtureGoogleServiceAccount())
  .replace("fixture@", "o2-047@");
const PRIVATE_VALUES = [
  USER_A,
  USER_B,
  MARKER_A,
  MARKER_B,
  "tok-a",
  "a1@example.invalid",
  JSON.parse(OTHER_PLAY_ACCOUNT).client_email,
  JSON.parse(OTHER_PLAY_ACCOUNT).private_key.split("\n")[1],
  "purchase-token-1",
  "stored-token",
  APPLE_TRANSACTION,
  OFFER.appTransactionId,
  "fixture-server",
  "fixture-access",
  PLAY_ACCOUNT_ENV,
  "MOTION_APPLE_IAP",
];
const SPILL = `Key (user_id, token)=(${PRIVATE_VALUES.join(", ")})`;

type Fault = (
  init?: RequestInit,
  url?: URL,
) => Response | Promise<Response>;
const databaseError = (status: number, code: string): Fault => () =>
  Response.json({ message: SPILL, details: SPILL, hint: SPILL, code }, {
    status,
  });
const FAULTS: Record<string, Fault> = {
  "error answer": databaseError(500, "XX000"),
  "unavailable answer": databaseError(503, "PGRST001"),
  "no connection": () => {
    throw new TypeError(`error sending request for url (${SPILL})`);
  },
};
const DATABASE_STEPS: Step[] = [
  "slot",
  "appDay",
  "review",
  "rowRead",
  "rowWrite",
  "ledgerRead",
  "ledgerWrite",
  "receipt",
];

type Seen = {
  status: number;
  body: Record<string, unknown>;
  logged: string[];
  steps: Step[];
  /** Milliseconds the client library would have waited between read retries. */
  waited: number;
};

/**
 * One call while the given steps answer something else than the fixture above.
 * Every console method is recorded, the retry waits of the database client are
 * skipped (and added up), and no private value may appear in a log line or in
 * an answer that is not a 200.
 */
async function callWith(
  answers: Partial<Record<Step, Fault>>,
  call: () => Promise<Response>,
): Promise<Seen> {
  const steps: Step[] = [];
  const logged: string[] = [];
  let waited = 0;
  const base = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const out = console as unknown as Record<string, unknown>;
  const realConsole = Object.entries(out).filter(([, method]) =>
    typeof method === "function"
  );
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const step = stepOf(url, init?.method ?? "GET");
    if (step) steps.push(step);
    const answer = step ? answers[step] : undefined;
    return answer ? await answer(init, url) : await base(input, init);
  }) as typeof fetch;
  globalThis.setTimeout = ((work: () => void, ms?: number) => {
    waited += ms ?? 0;
    return realTimeout(work, 0);
  }) as typeof setTimeout;
  for (const [name] of realConsole) {
    out[name] = (...args: unknown[]) => {
      logged.push(
        args.map((a) => typeof a === "string" ? a : Deno.inspect(a)).join(" "),
      );
    };
  }
  let response: Response;
  let text: string;
  try {
    response = await call();
    text = await response.text();
  } finally {
    globalThis.fetch = base;
    globalThis.setTimeout = realTimeout;
    for (const [name, method] of realConsole) out[name] = method;
  }
  const visible = [...logged];
  if (response.status !== 200) {
    visible.push(text, JSON.stringify([...response.headers]));
  }
  for (const value of PRIVATE_VALUES) {
    assert(
      !visible.some((line) => line.includes(value)),
      `a private value reached an answer or a log line (HTTP ${response.status})`,
    );
  }
  return {
    status: response.status,
    body: JSON.parse(text),
    logged,
    steps,
    waited,
  };
}

function playPurchase(line: Record<string, unknown> = {}, marker = MARKER_A) {
  return () =>
    Response.json({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      externalAccountIdentifiers: { obfuscatedExternalAccountId: marker },
      lineItems: [{
        productId: "jablab_individual",
        expiryTime: new Date(Date.now() + 86_400_000).toISOString(),
        offerDetails: { basePlanId: "monthly", offerTags: [] },
        ...line,
      }],
    });
}

function refusedWith(seen: Seen, status: number, error: string, label: string) {
  same(
    { status: seen.status, body: seen.body },
    { status, body: { error } },
    label,
  );
}

const callCheck = () => checkMembership("tok-a");
const callPurchase = () => verifyPurchase("tok-a");
const callOffer = () => offerEligibility("tok-a");
const callDelete = () => deleteAccount("tok-a");
const ENDPOINTS: [string, () => Promise<Response>][] = [
  ["check-membership", callCheck],
  ["verify-purchase", callPurchase],
  ["offer-eligibility", callOffer],
  ["delete-account", callDelete],
];

for (const [endpoint, call] of ENDPOINTS) {
  Deno.test(`O2-047: ${endpoint} gives its normal answer when only the quota store fails`, async () => {
    const withoutTimes = (seen: Seen) => {
      const { expiresAt: _e, lastVerifiedAt: _l, ...rest } = seen.body;
      // The store token is cached after its first use, whichever test that is.
      const steps = seen.steps.filter((step) => step !== "storeToken");
      return { status: seen.status, body: rest, steps };
    };
    reset();
    playAnswer = playPurchase();
    const healthy = await callWith({}, call);
    assert(healthy.status === 200, `healthy: ${healthy.status}`);
    same(healthy.logged, [], "healthy: no log line");
    for (const [kind, fault] of Object.entries(FAULTS)) {
      reset();
      playAnswer = playPurchase();
      const seen = await callWith({ slot: fault }, call);
      same(withoutTimes(seen), withoutTimes(healthy), `${kind}: same answer`);
      same(seen.logged, [UNAVAILABLE_LINE(endpoint)], `${kind}: one line`);
      assert(seen.waited === 0, `${kind}: the quota call is not repeated`);
    }
  });
}

Deno.test("O2-047: every table and RPC call fails while Auth works: three endpoints refuse and write nothing, deletion goes on", async () => {
  for (const [kind, fault] of Object.entries(FAULTS)) {
    const down = Object.fromEntries(
      DATABASE_STEPS.map((step) => [step, fault]),
    );

    reset();
    withStoredRow();
    const check = await callWith(down, callCheck);
    refusedWith(check, 503, "membership_unavailable", `${kind}: membership`);
    assert(!check.steps.includes("store"), `${kind}: the store is not asked`);

    reset();
    playAnswer = playPurchase();
    const purchase = await callWith(down, callPurchase);
    refusedWith(purchase, 503, "verification_write_failed", `${kind}: buy`);
    assert(!purchase.steps.includes("rowWrite"), `${kind}: no write tried`);

    reset();
    const offer = await callWith(down, callOffer);
    refusedWith(offer, 503, "server_unavailable", `${kind}: offer`);

    // The client library repeats a failed READ (1 + 2 + 4 s) before it gives
    // up. The first failed read ends the call, so the waits never add up.
    for (const seen of [check, purchase, offer]) {
      assert(seen.waited <= 7000, `${kind}: waited ${seen.waited} ms`);
    }

    reset();
    const deletion = await callWith(down, callDelete);
    same(
      { status: deletion.status, body: deletion.body, steps: deletion.steps },
      {
        status: 200,
        body: { deleted: true, userId: USER_A },
        steps: ["auth", "slot", "authDelete"],
      },
      `${kind}: deletion`,
    );
  }
});

Deno.test("O2-054: check-membership gives its normal answer when the app day cannot be stored", async () => {
  reset();
  playAnswer = playPurchase();
  const healthy = await callWith({}, callCheck);
  same(healthy.status, 200, "healthy");
  for (const [kind, fault] of Object.entries(FAULTS)) {
    reset();
    playAnswer = playPurchase();
    const seen = await callWith({ appDay: fault }, callCheck);
    same([seen.status, seen.body], [healthy.status, healthy.body], kind);
    same(
      seen.steps.filter((step) => step === "appDay").length,
      2,
      `${kind}: one retry`,
    );
    same(
      seen.logged,
      ['{"event":"motion_app_day_not_stored"}'],
      `${kind}: one line`,
    );
  }
});

Deno.test("O2-047: Auth fails: every endpoint refuses, takes no slot and does nothing", async () => {
  // Today's answers: check-membership says 503 (OST-155), the other three 401.
  const refusals: Record<string, [number, string]> = {
    "check-membership": [503, "server_unavailable"],
    "verify-purchase": [401, "unauthorized"],
    "offer-eligibility": [401, "unauthorized"],
    "delete-account": [401, "unauthorized"],
  };
  for (const [kind, fault] of Object.entries(FAULTS)) {
    for (const [endpoint, call] of ENDPOINTS) {
      reset();
      playAnswer = playPurchase();
      const seen = await callWith({ auth: fault }, call);
      refusedWith(seen, ...refusals[endpoint], `${kind}: ${endpoint}`);
      same(seen.steps, ["auth"], `${kind}: ${endpoint} stops at Auth`);
    }
  }
});

Deno.test("O2-047: check-membership does not answer active for the asked app when a review, row or store step failed", async () => {
  for (const [kind, fault] of Object.entries(FAULTS)) {
    // The store confirms the subscription; one database step fails.
    for (const step of ["review", "rowRead", "rowWrite"] as const) {
      reset();
      withStoredRow();
      playAnswer = playPurchase();
      const seen = await callWith({ [step]: fault }, callCheck);
      refusedWith(seen, 503, "membership_unavailable", `${kind}: ${step}`);
    }
    // The trial ledger is no membership evidence: the answer stays, and an
    // unknown trial is not offered.
    reset();
    withStoredRow();
    playAnswer = playPurchase();
    const ledger = await callWith({ ledgerRead: fault }, callCheck);
    same(
      { status: ledger.status, body: ledger.body },
      {
        status: 200,
        body: {
          active: true,
          anyActive: true,
          motionPlusTrialAvailable: false,
        },
      },
      `${kind}: ledger`,
    );
    // The store cannot be asked: refused, although a row is stored.
    reset();
    withStoredRow();
    const store = await callWith({ store: fault }, callCheck);
    refusedWith(store, 503, "store_unavailable", `${kind}: store`);
    same(store.logged, [], `${kind}: a store failure logs nothing`);
  }
});

Deno.test("O2-047: verify-purchase answers 503 until every write is stored, and a retry then succeeds", async () => {
  const trial = {
    productId: "jablab_motion_plus",
    offerDetails: { basePlanId: "monthly", offerTags: ["motion-plus-trial"] },
  };
  const buyTrial = () =>
    verifyPurchase("tok-a", { ...PURCHASE, productId: "jablab_motion_plus" });
  const writeFaults = {
    ...FAULTS,
    "unique key taken": databaseError(409, "23505"),
  };
  for (const [kind, fault] of Object.entries(writeFaults)) {
    for (const step of ["rowRead", "rowWrite", "ledgerWrite"] as const) {
      reset();
      playAnswer = playPurchase(trial);
      const seen = await callWith({ [step]: fault }, buyTrial);
      refusedWith(seen, 503, "verification_write_failed", `${kind}: ${step}`);
      same(seen.logged, [], `${kind}: ${step} logs nothing`);
      const retry = await callWith(
        { ledgerWrite: () => new Response(null, { status: 201 }) },
        buyTrial,
      );
      assert(retry.status === 200, `${kind}: ${step} retry ${retry.status}`);
      assert(retry.steps.includes("ledgerWrite"), "the trial is recorded");
    }
  }
});

Deno.test("O2-047: an Ostinato restore answers unavailable when the owner or the deletion receipt cannot be read", async () => {
  const restore = () =>
    verifyPurchase("tok-a", {
      ...PURCHASE,
      originatingAppId: "ostinato",
      productId: "ostinato_individual",
    });
  for (const [kind, fault] of Object.entries(FAULTS)) {
    for (const step of ["rowRead", "receipt"] as const) {
      reset();
      playAnswer = playPurchase(
        { productId: "ostinato_individual" },
        MARKER_B,
      );
      const seen = await callWith({ [step]: fault }, restore);
      refusedWith(seen, 503, "verification_write_failed", `${kind}: ${step}`);
      same(seen.logged, [], `${kind}: ${step} logs nothing`);
      assert(seen.steps.includes(step), `${kind}: ${step} was reached`);
      assert(!seen.steps.includes("rowWrite"), `${kind}: ${step} no write`);
    }
  }
});

Deno.test("O2-047: a store failure on verify-purchase leaks neither the receipt nor a setting name", async () => {
  for (const [kind, fault] of Object.entries(FAULTS)) {
    reset();
    const seen = await callWith({ store: fault }, callPurchase);
    refusedWith(seen, 503, "store_unavailable", kind);
    same(seen.logged, [], `${kind}: no log line`);
  }
  const playAccount = Deno.env.get(PLAY_ACCOUNT_ENV)!;
  try {
    Deno.env.set(PLAY_ACCOUNT_ENV, OTHER_PLAY_ACCOUNT);
    for (const [kind, fault] of Object.entries(FAULTS)) {
      reset();
      const seen = await callWith({ storeToken: fault }, callPurchase);
      refusedWith(seen, 503, "store_unavailable", `${kind}: store token`);
      same(seen.logged, [], `${kind}: store token: no log line`);
      assert(seen.steps.includes("storeToken"), `${kind}: token was asked`);
      assert(!seen.steps.includes("store"), `${kind}: no lookup without it`);
    }
    Deno.env.delete(PLAY_ACCOUNT_ENV);
    const google = await callWith({}, callPurchase);
    refusedWith(google, 503, "store_not_configured", "Play account missing");
    same(google.logged, [], "Play account missing: no log line");
  } finally {
    Deno.env.set(PLAY_ACCOUNT_ENV, playAccount);
  }
  reset();
  const apple = await callWith({}, () =>
    verifyPurchase("tok-a", {
      originatingAppId: "jablab",
      store: "apple",
      productId: "com.yulalab.jablab.individual.monthly",
      verificationData: "",
      transactionId: APPLE_TRANSACTION,
    }));
  refusedWith(apple, 503, "store_not_configured", "Apple keys missing");
  same(apple.logged, [], "Apple keys missing: no log line");
});

Deno.test("O2-047: offer-eligibility never offers a trial it could not check or a denial it could not sign", async () => {
  for (const [kind, fault] of Object.entries(FAULTS)) {
    reset();
    const seen = await callWith({ ledgerRead: fault }, callOffer);
    refusedWith(seen, 503, "server_unavailable", kind);
  }
  reset();
  const unsigned = await callWith(
    { ledgerRead: () => Response.json([{ user_id: USER_A }]) },
    callOffer,
  );
  refusedWith(unsigned, 503, "store_not_configured", "signing key missing");
  same(unsigned.logged, [], "signing key missing: no log line");
});

Deno.test("O2-047: a deletion that Auth did not confirm gives no receipt and still counts against the quota", async () => {
  for (const [kind, fault] of Object.entries(FAULTS)) {
    reset();
    for (let i = 1; i <= DELETE_LIMIT; i++) {
      const seen = await callWith({ authDelete: fault }, callDelete);
      refusedWith(seen, 500, "deletion_failed", `${kind}: attempt ${i}`);
      same(seen.logged, [], `${kind}: no log line`);
    }
    const over = await callWith({}, callDelete);
    refusedWith(over, 429, "rate_limited", `${kind}: over the quota`);
    assert(!over.steps.includes("authDelete"), `${kind}: Auth is not asked`);
    clock += WINDOW_SECONDS * 1000;
    const later = await callWith({}, callDelete);
    same(
      { status: later.status, body: later.body },
      { status: 200, body: { deleted: true, userId: USER_A } },
      `${kind}: the next window deletes`,
    );
  }
});

// ----------------------------------------------------------------- O2-047-F
const TRIAL_LINE = {
  productId: "jablab_motion_plus",
  offerDetails: { basePlanId: "monthly", offerTags: ["motion-plus-trial"] },
};
const buyMotionPlusTrial = () =>
  verifyPurchase("tok-a", { ...PURCHASE, productId: "jablab_motion_plus" });

/** The entitlement row and the trial ledger as a small store with a memory:
 * a read returns what the writes before it have left. */
function rememberedTables(row: Record<string, unknown> | null) {
  const tables = {
    row,
    ledger: null as Record<string, unknown> | null,
    ledgerWorks: true,
    /** Runs once, right after the next row write has been stored. */
    afterRowWrite: null as (() => Promise<void>) | null,
  };
  const answers: Partial<Record<Step, Fault>> = {
    rowRead: () => Response.json(tables.row ? [tables.row] : []),
    rowWrite: async (init) => {
      tables.row = { ...tables.row, ...JSON.parse(String(init?.body)) };
      const next = tables.afterRowWrite;
      tables.afterRowWrite = null;
      await next?.();
      // The database names the written row when it is asked to.
      return new Headers(init?.headers).get("prefer")
          ?.includes("return=representation")
        ? Response.json([tables.row], { status: 201 })
        : new Response(null, { status: 201 });
    },
    ledgerRead: () => Response.json(tables.ledger ? [tables.ledger] : []),
    ledgerWrite: (init) => {
      if (!tables.ledgerWorks) return databaseError(500, "XX000")();
      tables.ledger ??= JSON.parse(String(init?.body));
      return new Response(null, { status: 201 });
    },
  };
  return { tables, answers };
}

const staleTrialRow = () => ({
  user_id: USER_A,
  app_id: "motion_plus",
  store: "google",
  product_id: "jablab_motion_plus",
  original_transaction_id: "purchase-token-1",
  state: "active",
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  verified_at: new Date(Date.now() - 7_200_000).toISOString(),
});

const MEMBER_WITHOUT_TRIAL = {
  status: 200,
  body: { active: true, anyActive: true, motionPlusTrialAvailable: false },
};

function sameAnswer(seen: Seen, label: string) {
  same({ status: seen.status, body: seen.body }, MEMBER_WITHOUT_TRIAL, label);
}

Deno.test("O2-047-F: check-membership gives the same answer, first and repeated, until the trial is recorded", async () => {
  reset();
  playAnswer = playPurchase(TRIAL_LINE);
  const { tables, answers } = rememberedTables(staleTrialRow());
  tables.ledgerWorks = false;
  for (const label of ["first", "repeated"]) {
    const seen = await callWith(answers, callCheck);
    sameAnswer(seen, `${label}: trial not recorded`);
    assert(seen.steps.includes("store"), `${label}: the store is asked`);
    assert(seen.steps.includes("ledgerWrite"), `${label}: the write is tried`);
    assert(tables.ledger === null, `${label}: nothing is recorded`);
  }
  tables.ledgerWorks = true;
  sameAnswer(await callWith(answers, callCheck), "recorded now");
  assert(tables.ledger?.user_id === USER_A, "the trial is recorded");
  const fresh = await callWith(answers, callCheck);
  sameAnswer(fresh, "from the stored row");
  assert(!fresh.steps.includes("store"), "a complete row is not asked again");
});

Deno.test("O2-047-F: after a purchase whose trial was not recorded, check-membership asks the store and offers no trial", async () => {
  reset();
  playAnswer = playPurchase(TRIAL_LINE);
  const { tables, answers } = rememberedTables(null);
  tables.ledgerWorks = false;
  const bought = await callWith(answers, buyMotionPlusTrial);
  refusedWith(bought, 503, "verification_write_failed", "purchase");
  assert(tables.row?.state === "active", "the verified purchase is stored");
  sameAnswer(await callWith(answers, callCheck), "check after the purchase");
  tables.ledgerWorks = true;
  const again = await callWith(answers, buyMotionPlusTrial);
  assert(again.status === 200, `the purchase is repeated: ${again.status}`);
  assert(
    again.body.lastVerifiedAt === tables.row?.verified_at,
    "the answer names the stored verification time",
  );
  assert(tables.ledger?.user_id === USER_A, "the trial is recorded");
  sameAnswer(await callWith(answers, callCheck), "check after the retry");
});

Deno.test("O2-047-F: a check that runs in parallel sees the trial as soon as it sees the verified row", async () => {
  for (const ledgerWorks of [true, false]) {
    for (
      const [name, stored, first] of [
        ["check-membership", staleTrialRow(), callCheck],
        ["verify-purchase", null, buyMotionPlusTrial],
      ] as const
    ) {
      reset();
      playAnswer = playPurchase(TRIAL_LINE);
      const { tables, answers } = rememberedTables(stored);
      tables.ledgerWorks = ledgerWorks;
      let parallel: { status: number; body: unknown } | null = null;
      tables.afterRowWrite = async () => {
        const response = await callCheck();
        parallel = { status: response.status, body: await response.json() };
      };
      await callWith(answers, first);
      same(
        parallel,
        MEMBER_WITHOUT_TRIAL,
        `during ${name}, ledger ${ledgerWorks ? "works" : "fails"}`,
      );
    }
  }
});

/** The call's answer, or an error when it is still open after `ms`. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`open after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

Deno.test("O2-047-F: a quota store that does not answer in time counts as failed on all four endpoints", async () => {
  // A real connection: a server that stays silent, or stops inside its answer.
  const release = Promise.withResolvers<void>();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    async (request) => {
      if (new URL(request.url).pathname === "/silent") {
        await release.promise;
        return new Response("0");
      }
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode(" "));
            await release.promise;
            try {
              controller.close();
            } catch { /* the caller has gone */ }
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    },
  );
  const stop = new AbortController();
  const base = globalThis.fetch;
  const realError = console.error;
  const logged: string[] = [];
  try {
    for (const path of ["silent", "unfinished"]) {
      reset();
      playAnswer = playPurchase();
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          String(input instanceof Request ? input.url : input),
        );
        if (stepOf(url, init?.method ?? "GET") !== "slot") {
          return base(input, init);
        }
        const signals = [stop.signal, ...(init?.signal ? [init.signal] : [])];
        return networkFetch(`http://127.0.0.1:${server.addr.port}/${path}`, {
          signal: AbortSignal.any(signals),
        });
      }) as typeof fetch;
      console.error = (...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      };
      const started = performance.now();
      const answers = await within(
        RATE_SLOT_TIMEOUT_MS + 5000,
        Promise.all(ENDPOINTS.map(([, call]) => call())),
      );
      const took = performance.now() - started;
      assert(
        took >= RATE_SLOT_TIMEOUT_MS - 50,
        `${path}: the quota store gets its time: ${took} ms`,
      );
      for (const [i, response] of answers.entries()) {
        await drain(response);
        assert(
          response.status === 200,
          `${path}: ${ENDPOINTS[i][0]} goes on: ${response.status}`,
        );
      }
      same(
        logged.splice(0).sort(),
        ENDPOINTS.map(([endpoint]) => UNAVAILABLE_LINE(endpoint)).sort(),
        `${path}: one line for each endpoint`,
      );
    }
  } finally {
    globalThis.fetch = base;
    console.error = realError;
    stop.abort();
    release.resolve();
    await server.shutdown();
  }
});

Deno.test("P2-23 c: the stamp of a failed retry does not overwrite what was written since the row was read", async () => {
  const read = "2026-12-20T10:00:00.123456+00:00";
  const since = "2026-12-26T09:00:00.654321+00:00";
  // [what another request writes meanwhile, whether the stamp may land]
  for (
    const [meanwhile, stamps] of [
      [null, true],
      [INCOMPLETE_VERIFICATION, false],
      [since, false],
    ] as const
  ) {
    reset();
    const row: Record<string, unknown> = {
      ...staleTrialRow(),
      state: "revoked",
      verified_at: read,
    };
    playAnswer = () => {
      if (meanwhile) row.verified_at = meanwhile;
      return Response.json({ error: "unavailable" }, { status: 503 });
    };
    const seen = await callWith({
      rowRead: () => Response.json([{ ...row }]),
      // Like the database: only a row that meets every filter is written.
      rowWrite: (init, url) => {
        const met = [...url!.searchParams].every(([column, filter]) =>
          !filter.startsWith("eq.") || String(row[column]) === filter.slice(3)
        );
        if (met) Object.assign(row, JSON.parse(String(init?.body)));
        return new Response(null, { status: 204 });
      },
    }, callCheck);
    same(seen.status, 200, "a revoked row is no 503");
    assert(seen.steps.includes("rowWrite"), "the stamp is tried");
    const age = Date.now() - Date.parse(String(row.verified_at));
    if (stamps) assert(age >= 0 && age < 30_000, "the quiet row is stamped");
    else same(row.verified_at, meanwhile, "the newer value stays");
  }
});

Deno.test("P2-23 f: a trial ledger that does not answer in time counts as failed", async () => {
  const later = globalThis.setTimeout;
  // Silent until the caller gives up; without a limit it answers far too late.
  const silent: Fault = (init) =>
    new Promise((resolve, reject) => {
      // The library repeats a read at once after the limit; fetch refuses it.
      if (init?.signal?.aborted) return reject(init.signal.reason);
      const timer = later(
        () => resolve(Response.json([], { status: 200 })),
        TRIAL_LEDGER_TIMEOUT_MS + 3000,
      );
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal!.reason);
      });
    });
  const timed = async (step: Step, call: () => Promise<Response>) => {
    reset();
    playAnswer = playPurchase(TRIAL_LINE);
    const { tables, answers } = rememberedTables(staleTrialRow());
    const started = performance.now();
    const seen = await callWith({ ...answers, [step]: silent }, call);
    const took = performance.now() - started;
    assert(took >= TRIAL_LEDGER_TIMEOUT_MS - 50, `${step}: has its time`);
    assert(took < TRIAL_LEDGER_TIMEOUT_MS + 1500, `${step}: ${took} ms`);
    same(seen.logged, [], `${step}: no log line`);
    return { seen, row: tables.row };
  };
  const check = await timed("ledgerWrite", callCheck);
  sameAnswer(check.seen, "check, write");
  same(check.row?.verified_at, INCOMPLETE_VERIFICATION, "the row stays due");
  const buy = await timed("ledgerWrite", buyMotionPlusTrial);
  refusedWith(buy.seen, 503, "verification_write_failed", "purchase, write");
  same(buy.row?.verified_at, INCOMPLETE_VERIFICATION, "the row stays due");
  sameAnswer((await timed("ledgerRead", callCheck)).seen, "check, read");
  const offer = await timed("ledgerRead", callOffer);
  refusedWith(offer.seen, 503, "server_unavailable", "offer, read");
});
