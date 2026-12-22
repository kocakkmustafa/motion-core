// OST-054 against the real local stack: the per-user limit of the two store
// verification endpoints is ATOMIC. Concurrent calls from one user let through
// exactly `limit` requests (check-membership 90, verify-purchase 30 per 10
// minutes); every other call answers 429 rate_limited with Retry-After and
// reaches neither the table reads nor the store; another user is unaffected;
// the counter row goes with the account.
import {
  assertEquals,
  createTestUser,
  deleteTestUser,
  fixtureGoogleServiceAccount,
  installFetchGuard,
  loadHandler,
  localEnv,
  rest,
  type TestUser,
  useHandlerEnv,
} from "./support.ts";

const env = localEnv();
useHandlerEnv(env);
Deno.env.set(
  "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
  await fixtureGoogleServiceAccount(),
);
const guard = installFetchGuard();
const checkHandler = await loadHandler(
  () => import("../../motion-check-membership/index.ts"),
);
const purchaseHandler = await loadHandler(
  () => import("../../motion-verify-purchase/index.ts"),
);

const MEMBERSHIP_LIMIT = 90;
const PURCHASE_LIMIT = 30;
const PLAY_HOST = "androidpublisher.googleapis.com";

function checkMembership(token: string): Promise<Response> {
  return checkHandler(
    new Request("http://127.0.0.1/motion-check-membership", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ appId: "jablab" }),
    }),
  );
}

function verifyPurchase(token: string): Promise<Response> {
  return purchaseHandler(
    new Request("http://127.0.0.1/motion-verify-purchase", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        originatingAppId: "jablab",
        store: "google",
        productId: "jablab_individual",
        verificationData: `purchase-token-${crypto.randomUUID()}`,
      }),
    }),
  );
}

type Outcome = { status: number; retryAfter: string | null; body: unknown };

/** `total` calls with at most `inFlight` running at once (all contend). */
async function burst(
  total: number,
  inFlight: number,
  call: () => Promise<Response>,
): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  let started = 0;
  const worker = async () => {
    while (started < total) {
      started++;
      const response = await call();
      const body = await response.json().catch(() => null);
      outcomes.push({
        status: response.status,
        retryAfter: response.headers.get("Retry-After"),
        body,
      });
    }
  };
  await Promise.all(Array.from({ length: inFlight }, worker));
  return outcomes;
}

function count(outcomes: Outcome[], status: number): number {
  return outcomes.filter((o) => o.status === status).length;
}

function assertRefused(outcomes: Outcome[], label: string) {
  for (const refused of outcomes.filter((o) => o.status === 429)) {
    assertEquals(refused.body, { error: "rate_limited" }, `${label}: 429 body`);
    const seconds = Number(refused.retryAfter);
    if (
      !/^\d+$/.test(refused.retryAfter ?? "") || seconds < 1 || seconds > 600
    ) {
      throw new Error(`${label}: Retry-After ${refused.retryAfter}`);
    }
  }
}

async function counterRows(user: TestUser) {
  return await rest(
    env,
    "GET",
    `motion_edge_rate_limits?user_id=eq.${user.id}&select=endpoint,count`,
  ) as { endpoint: string; count: number }[];
}

Deno.test("rate limit: 270 concurrent check-membership calls let exactly 90 through; another user is not affected", async () => {
  const user = await createTestUser(env);
  const other = await createTestUser(env);
  guard.calls.clear();
  try {
    const flood = burst(
      3 * MEMBERSHIP_LIMIT,
      MEMBERSHIP_LIMIT,
      () => checkMembership(user.accessToken),
    );
    const bystander = await checkMembership(other.accessToken);
    assertEquals(bystander.status, 200, "another user during the flood");
    await bystander.body?.cancel();
    const outcomes = await flood;
    assertEquals(count(outcomes, 200), MEMBERSHIP_LIMIT, "200 answers");
    assertEquals(
      count(outcomes, 429),
      2 * MEMBERSHIP_LIMIT,
      "429 answers (nothing else)",
    );
    assertRefused(outcomes, "check-membership");
    assertEquals(
      await counterRows(user),
      [{ endpoint: "check-membership", count: MEMBERSHIP_LIMIT }],
      "the counter stops at the limit (a refused call is not counted)",
    );
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    await deleteTestUser(env, user);
    await deleteTestUser(env, other);
  }
});

Deno.test("rate limit: a refused check-membership call never reaches the store", async () => {
  const user = await createTestUser(env);
  guard.calls.clear();
  guard.stub(
    PLAY_HOST,
    () => Response.json({ error: "fixture_unavailable" }, { status: 503 }),
  );
  try {
    await rest(env, "POST", "motion_entitlements", {
      user_id: user.id,
      app_id: "jablab",
      store: "google",
      product_id: "jablab_individual",
      original_transaction_id: `fixture-token-${crypto.randomUUID()}`,
      state: "active",
      expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      // Older than the 60 s membership TTL (OST-083): a row verified moments
      // ago is answered from the database without asking the store at all.
      verified_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
    });
    const outcomes = await burst(
      3 * MEMBERSHIP_LIMIT,
      MEMBERSHIP_LIMIT,
      () => checkMembership(user.accessToken),
    );
    // Every let-through call asks the store (503 from the stub); every other
    // call is refused before it could.
    assertEquals(count(outcomes, 503), MEMBERSHIP_LIMIT, "let through");
    assertEquals(count(outcomes, 429), 2 * MEMBERSHIP_LIMIT, "refused");
    assertEquals(
      guard.calls.get(PLAY_HOST),
      MEMBERSHIP_LIMIT,
      "exactly one Play lookup per let-through call, none for the refused",
    );
    assertRefused(outcomes, "check-membership with a stored row");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("rate limit: a freshly verified row answers without the store and still counts against the limit (OST-083)", async () => {
  // Design: the per-user limit sits IN FRONT of the 60 s membership TTL. A call
  // the limiter lets through consumes one slot whether the row or the store
  // answers it; a refused call consumes none and reaches neither. The TTL saves
  // store lookups, it does not widen the limit.
  const user = await createTestUser(env);
  guard.calls.clear();
  guard.stub(
    PLAY_HOST,
    () => Response.json({ error: "fixture_unavailable" }, { status: 503 }),
  );
  try {
    await rest(env, "POST", "motion_entitlements", {
      user_id: user.id,
      app_id: "jablab",
      store: "google",
      product_id: "jablab_individual",
      original_transaction_id: `fixture-token-${crypto.randomUUID()}`,
      state: "active",
      expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      verified_at: new Date().toISOString(), // inside the 60 s TTL
    });
    const outcomes = await burst(
      3 * MEMBERSHIP_LIMIT,
      MEMBERSHIP_LIMIT,
      () => checkMembership(user.accessToken),
    );
    assertEquals(
      count(outcomes, 200),
      MEMBERSHIP_LIMIT,
      "let through, answered from the stored row",
    );
    assertEquals(
      count(outcomes, 429),
      2 * MEMBERSHIP_LIMIT,
      "refused (the limiter is still in front)",
    );
    assertEquals(
      outcomes.filter((o) => o.status === 200).every((o) =>
        (o.body as { active?: unknown } | null)?.active === true
      ),
      true,
      "every let-through call answers active from the row",
    );
    assertEquals(
      guard.calls.get(PLAY_HOST) ?? 0,
      0,
      "the store is never asked for a row verified moments ago",
    );
    assertEquals(
      await counterRows(user),
      [{ endpoint: "check-membership", count: MEMBERSHIP_LIMIT }],
      "each answered call consumed one slot, no refused call did",
    );
    assertRefused(outcomes, "check-membership with a fresh row");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("rate limit: 90 concurrent verify-purchase calls let exactly 30 through and ask the store 30 times", async () => {
  const user = await createTestUser(env);
  guard.calls.clear();
  guard.stub(
    PLAY_HOST,
    () => Response.json({ error: "fixture_unavailable" }, { status: 503 }),
  );
  try {
    const outcomes = await burst(
      3 * PURCHASE_LIMIT,
      3 * PURCHASE_LIMIT,
      () => verifyPurchase(user.accessToken),
    );
    assertEquals(count(outcomes, 503), PURCHASE_LIMIT, "let through");
    assertEquals(count(outcomes, 429), 2 * PURCHASE_LIMIT, "refused");
    assertRefused(outcomes, "verify-purchase");
    assertEquals(
      guard.calls.get(PLAY_HOST),
      PURCHASE_LIMIT,
      "one Play lookup per let-through call, none for the refused",
    );
    assertEquals(
      await counterRows(user),
      [{ endpoint: "verify-purchase", count: PURCHASE_LIMIT }],
      "the verify-purchase counter",
    );
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("rate limit: the counter row goes with the account", async () => {
  const user = await createTestUser(env);
  const response = await checkMembership(user.accessToken);
  assertEquals(response.status, 200, "one call");
  await response.body?.cancel();
  assertEquals(
    (await counterRows(user)).length,
    1,
    "one counter row while the account exists",
  );
  await deleteTestUser(env, user);
  assertEquals(await counterRows(user), [], "no counter row after deletion");
});

// ------------------------------------------------------------------- O2-047
// The same proof for offer-eligibility and delete-account (OST-199), and a
// quota function that really fails in the database.
const offerHandler = await loadHandler(
  () => import("../../motion-offer-eligibility/index.ts"),
);
const deleteHandler = await loadHandler(
  () => import("../../motion-delete-account/index.ts"),
);
const OFFER_LIMIT = 30;
const DELETE_LIMIT = 5;

function post(
  handler: (request: Request) => Promise<Response>,
  token: string,
  body: unknown,
): Promise<Response> {
  return handler(
    new Request("http://127.0.0.1/function", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
}

const offerEligibility = (token: string) =>
  post(offerHandler, token, {
    appId: "jablab",
    productId: "com.yulalab.jablab.motionplus.monthly",
    appTransactionId: "tx-1",
  });
const deleteAccount = (token: string) =>
  post(deleteHandler, token, { confirmation: "DELETE" });

/** Answers or alters a request; null leaves it as it is. */
type Interceptor = (
  url: URL,
  init: RequestInit | undefined,
  send: typeof fetch,
) => Promise<Response> | null;

async function withFetch<T>(
  change: Interceptor,
  work: () => Promise<T>,
): Promise<T> {
  const base = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    return change(url, init, base) ?? base(input, init);
  }) as typeof fetch;
  try {
    return await work();
  } finally {
    globalThis.fetch = base;
  }
}

Deno.test("O2-047 local: 90 concurrent offer-eligibility calls let exactly 30 through", async () => {
  const user = await createTestUser(env);
  try {
    const outcomes = await burst(
      3 * OFFER_LIMIT,
      3 * OFFER_LIMIT,
      () => offerEligibility(user.accessToken),
    );
    assertEquals(count(outcomes, 200), OFFER_LIMIT, "let through");
    assertEquals(count(outcomes, 429), 2 * OFFER_LIMIT, "refused");
    assertRefused(outcomes, "offer-eligibility");
    assertEquals(
      await counterRows(user),
      [{ endpoint: "offer-eligibility", count: OFFER_LIMIT }],
      "the offer-eligibility counter",
    );
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("O2-047 local: 15 concurrent delete-account calls ask Auth exactly 5 times", async () => {
  const user = await createTestUser(env);
  let asked = 0;
  try {
    // Auth refuses the deletion, so the account (and its counter) stays.
    const outcomes = await withFetch(
      (url, init) => {
        if (
          init?.method !== "DELETE" ||
          !url.pathname.startsWith("/auth/v1/admin/users/")
        ) return null;
        asked++;
        return Promise.resolve(
          Response.json({ message: "fixture" }, { status: 500 }),
        );
      },
      () =>
        burst(
          3 * DELETE_LIMIT,
          3 * DELETE_LIMIT,
          () => deleteAccount(user.accessToken),
        ),
    );
    assertEquals(count(outcomes, 500), DELETE_LIMIT, "let through");
    assertEquals(count(outcomes, 429), 2 * DELETE_LIMIT, "refused");
    assertRefused(outcomes, "delete-account");
    assertEquals(asked, DELETE_LIMIT, "deletions asked from Auth");
    assertEquals(
      await counterRows(user),
      [{ endpoint: "delete-account", count: DELETE_LIMIT }],
      "the delete-account counter",
    );
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("O2-047 local: when the quota function fails in the database all four endpoints go on, count nothing and write one data-free error line", async () => {
  const user = await createTestUser(env);
  guard.stub(PLAY_HOST, () => new Response(null, { status: 404 }));
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  let databaseErrors = 0;
  try {
    // A window of 0 seconds makes the real function raise 22023.
    await withFetch(
      (url, init, send) => {
        if (!url.pathname.endsWith("/rpc/motion_edge_rate_slot")) return null;
        const args = JSON.parse(String(init?.body));
        return send(url, {
          ...init,
          body: JSON.stringify({ ...args, p_window_seconds: 0 }),
        }).then((response) => {
          if (response.status === 400) databaseErrors++;
          return response;
        });
      },
      async () => {
        const calls: [string, number, () => Promise<Response>][] = [
          ["check-membership", 200, () => checkMembership(user.accessToken)],
          ["verify-purchase", 403, () => verifyPurchase(user.accessToken)],
          ["offer-eligibility", 200, () => offerEligibility(user.accessToken)],
          ["delete-account", 200, () => deleteAccount(user.accessToken)],
        ];
        for (const [endpoint, status, call] of calls) {
          if (endpoint === "delete-account") {
            assertEquals(await counterRows(user), [], "nothing was counted");
          }
          const response = await call();
          await response.body?.cancel();
          assertEquals(response.status, status, endpoint);
          assertEquals(
            logged.splice(0),
            [`{"event":"motion_rate_limit_unavailable","endpoint":"${endpoint}"}`],
            `${endpoint}: the only log line`,
          );
        }
        // The account is really gone: the same token deletes nothing more.
        const again = await deleteAccount(user.accessToken);
        assertEquals(again.status, 401, "a second deletion");
        await again.body?.cancel();
      },
    );
    assertEquals(databaseErrors, 4, "the database refused every quota call");
  } finally {
    console.error = realError;
    await deleteTestUser(env, user);
  }
});
