// OST-083 against the real local stack: the server TTL reads the REAL
// `verified_at` column. A store lookup that succeeds writes `verified_at`
// (the existing refresh); inside 60 s of it the next call is answered from the
// stored row without a lookup; once the column is older than the TTL the store
// is asked again. A failed lookup never marks the row verified.
// The store is a counted stub (installFetchGuard); no real store is contacted.
import {
  assertEquals,
  createTestUser,
  deleteTestUser,
  fixtureGoogleServiceAccount,
  installFetchGuard,
  loadHandler,
  localEnv,
  rest,
  useHandlerEnv,
} from "./support.ts";

const env = localEnv();
useHandlerEnv(env);
Deno.env.set(
  "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
  await fixtureGoogleServiceAccount(),
);
const guard = installFetchGuard();
const handler = await loadHandler(
  () => import("../../motion-check-membership/index.ts"),
);

const PLAY = "androidpublisher.googleapis.com";
const DAY = 24 * 3600 * 1000;

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function call(token: string, appId = "jablab"): Promise<Response> {
  return handler(
    new Request("http://127.0.0.1/motion-check-membership", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ appId }),
    }),
  );
}

async function storedVerifiedAt(userId: string): Promise<number> {
  const rows = await rest(
    env,
    "GET",
    `motion_entitlements?user_id=eq.${userId}&select=verified_at`,
  ) as { verified_at: string }[];
  assertEquals(rows.length, 1, "one stored row");
  return Date.parse(rows[0].verified_at);
}

Deno.test("membership TTL: a verification is reused for 60 s, then the store is asked again", async () => {
  const user = await createTestUser(env);
  guard.calls.clear();
  const token = `ttl-token-${crypto.randomUUID()}`;
  const marker = await sha256Hex(user.id.toLowerCase());
  // A genuine active answer for the stored row (the account marker matches).
  guard.stub(PLAY, () =>
    Response.json({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      externalAccountIdentifiers: { obfuscatedExternalAccountId: marker },
      lineItems: [{
        productId: "jablab_individual",
        expiryTime: new Date(Date.now() + 7 * DAY).toISOString(),
        offerDetails: { basePlanId: "monthly" },
      }],
    }));
  try {
    await rest(env, "POST", "motion_entitlements", {
      user_id: user.id,
      app_id: "jablab",
      store: "google",
      product_id: "jablab_individual",
      original_transaction_id: token,
      state: "active",
      expires_at: new Date(Date.now() + 7 * DAY).toISOString(),
      verified_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
    });
    const expected = {
      active: true,
      anyActive: true,
      motionPlusTrialAvailable: true,
    };

    const first = await call(user.accessToken);
    assertEquals(first.status, 200, "first call status");
    assertEquals(await first.json(), expected, "first call body");
    assertEquals(guard.calls.get(PLAY), 1, "first call asks the store");
    const verifiedAt = await storedVerifiedAt(user.id);
    assertEquals(
      Math.abs(Date.now() - verifiedAt) < 30_000,
      true,
      "the refresh wrote the real verified_at column",
    );

    const second = await call(user.accessToken);
    assertEquals(second.status, 200, "second call status");
    assertEquals(await second.json(), expected, "second call, same answer");
    assertEquals(guard.calls.get(PLAY), 1, "inside the TTL: no store lookup");
    assertEquals(
      await storedVerifiedAt(user.id),
      verifiedAt,
      "and verified_at was not rewritten",
    );

    // The column ages past the TTL (61 s): the store is asked again.
    await rest(
      env,
      "PATCH",
      `motion_entitlements?user_id=eq.${user.id}`,
      { verified_at: new Date(Date.now() - 61_000).toISOString() },
    );
    const third = await call(user.accessToken);
    assertEquals(third.status, 200, "third call status");
    assertEquals(guard.calls.get(PLAY), 2, "past the TTL: the store again");
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("membership TTL: a failed store lookup does not mark the row verified", async () => {
  const user = await createTestUser(env);
  guard.calls.clear();
  guard.stub(
    PLAY,
    () => Response.json({ error: "fixture_unavailable" }, { status: 503 }),
  );
  try {
    const old = new Date(Date.now() - 2 * 3600 * 1000);
    await rest(env, "POST", "motion_entitlements", {
      user_id: user.id,
      app_id: "jablab",
      store: "google",
      product_id: "jablab_individual",
      original_transaction_id: `ttl-fail-${crypto.randomUUID()}`,
      state: "active",
      expires_at: new Date(Date.now() + 7 * DAY).toISOString(),
      verified_at: old.toISOString(),
    });
    for (const round of [1, 2]) {
      const response = await call(user.accessToken);
      assertEquals(response.status, 503, `round ${round} status`);
      assertEquals(
        await response.json(),
        { error: "store_unavailable" },
        `round ${round} body`,
      );
      assertEquals(guard.calls.get(PLAY), round, `round ${round} asks again`);
    }
    assertEquals(
      await storedVerifiedAt(user.id),
      old.getTime(),
      "verified_at is still the old value",
    );
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("membership TTL: a row verified moments ago answers from the database with no store at all", async () => {
  const user = await createTestUser(env);
  guard.calls.clear();
  try {
    await rest(env, "POST", "motion_entitlements", {
      user_id: user.id,
      app_id: "jablab",
      store: "google",
      product_id: "jablab_individual",
      original_transaction_id: `ttl-fresh-${crypto.randomUUID()}`,
      state: "active",
      expires_at: new Date(Date.now() + 7 * DAY).toISOString(),
      verified_at: new Date().toISOString(),
    });
    const own = await call(user.accessToken, "jablab");
    assertEquals(await own.json(), {
      active: true,
      anyActive: true,
      motionPlusTrialAvailable: true,
    }, "the row's own app");
    const other = await call(user.accessToken, "gravita");
    assertEquals(await other.json(), {
      active: false,
      anyActive: true,
      motionPlusTrialAvailable: true,
    }, "another app: the account has a membership, this app does not");
    assertEquals(guard.calls.get(PLAY), undefined, "no store lookup at all");
  } finally {
    await deleteTestUser(env, user);
  }
});
