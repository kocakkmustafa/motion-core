// OST-118 against the real local stack: the membership check's row handling.
// - an unrelated row that the store cannot answer does not reject the
//   subscriber whose own row is active;
// - an answer the server does not recognise never revokes the stored row;
// - a revoked row is asked again once, and a failed retry stamps `verified_at`
//   so the next call does not ask the store again.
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

function activeAnswer(marker: string, productId: string): Response {
  return Response.json({
    subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
    externalAccountIdentifiers: { obfuscatedExternalAccountId: marker },
    lineItems: [{
      productId,
      expiryTime: new Date(Date.now() + 7 * DAY).toISOString(),
      offerDetails: { basePlanId: "monthly" },
    }],
  });
}

async function stored(userId: string) {
  return await rest(
    env,
    "GET",
    `motion_entitlements?user_id=eq.${userId}&select=app_id,state,verified_at,original_transaction_id`,
  ) as {
    app_id: string;
    state: string;
    verified_at: string;
    original_transaction_id: string;
  }[];
}

function insertRow(
  userId: string,
  appId: string,
  token: string,
  state: string,
  expiresAt: number,
  verifiedAt: number,
) {
  return rest(env, "POST", "motion_entitlements", {
    user_id: userId,
    app_id: appId,
    store: "google",
    product_id: `${appId}_individual`,
    original_transaction_id: token,
    state,
    expires_at: new Date(expiresAt).toISOString(),
    verified_at: new Date(verifiedAt).toISOString(),
  });
}

Deno.test("OST-118 local: an unrelated row the store cannot answer does not reject an active row", async () => {
  const user = await createTestUser(env);
  guard.calls.clear();
  const failing = `rows-failing-${crypto.randomUUID()}`;
  const good = `rows-good-${crypto.randomUUID()}`;
  const marker = await sha256Hex(user.id.toLowerCase());
  guard.stub(
    PLAY,
    (url) =>
      url.pathname.endsWith(failing)
        ? Response.json({ error: "fixture_unavailable" }, { status: 503 })
        : activeAnswer(marker, "jablab_individual"),
  );
  try {
    const twoHoursAgo = Date.now() - 2 * 3600 * 1000;
    await insertRow(
      user.id,
      "gravita",
      failing,
      "active",
      Date.now() + 7 * DAY,
      twoHoursAgo,
    );
    await insertRow(
      user.id,
      "jablab",
      good,
      "active",
      Date.now() + 7 * DAY,
      twoHoursAgo,
    );
    const response = await call(user.accessToken, "jablab");
    assertEquals(response.status, 200, "not a 503");
    assertEquals(
      await response.json(),
      { active: true, anyActive: true, motionPlusTrialAvailable: false },
      "subscriber accepted; no trial offered while a row is unverified",
    );
    assertEquals(guard.calls.get(PLAY), 2, "both rows were asked");
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("OST-118 local: an unrecognised store answer leaves the stored row active and answers 503", async () => {
  const user = await createTestUser(env);
  guard.calls.clear();
  const token = `rows-unknown-${crypto.randomUUID()}`;
  guard.stub(PLAY, () => Response.json({}));
  try {
    await insertRow(
      user.id,
      "jablab",
      token,
      "active",
      Date.now() + 7 * DAY,
      Date.now() - 2 * 3600 * 1000,
    );
    const response = await call(user.accessToken, "jablab");
    assertEquals(response.status, 503, "unknown answer is a 503");
    assertEquals(
      await response.json(),
      { error: "membership_unavailable" },
      "same 503 body as before",
    );
    const rows = await stored(user.id);
    assertEquals(rows.length, 1, "one row");
    assertEquals(rows[0].state, "active", "the row was NOT revoked");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("OST-118 local: a revoked row recovers when the store confirms it", async () => {
  const user = await createTestUser(env);
  guard.calls.clear();
  const token = `rows-recover-${crypto.randomUUID()}`;
  const marker = await sha256Hex(user.id.toLowerCase());
  guard.stub(PLAY, () => activeAnswer(marker, "jablab_individual"));
  try {
    await insertRow(
      user.id,
      "jablab",
      token,
      "revoked",
      Date.now() - DAY,
      Date.now() - 2 * 3600 * 1000,
    );
    const response = await call(user.accessToken, "jablab");
    assertEquals(response.status, 200, "answered");
    const body = await response.json();
    assertEquals(body.active, true, "a wrongly revoked row grants again");
    const rows = await stored(user.id);
    assertEquals(rows[0].state, "active", "row recovered");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("OST-118 local: a failed revoked retry stamps verified_at and is not repeated inside 15 minutes", async () => {
  const user = await createTestUser(env);
  guard.calls.clear();
  const token = `rows-stamp-${crypto.randomUUID()}`;
  guard.stub(
    PLAY,
    () => Response.json({ error: "fixture_unavailable" }, { status: 503 }),
  );
  try {
    await insertRow(
      user.id,
      "jablab",
      token,
      "revoked",
      Date.now() - DAY,
      Date.now() - 2 * 3600 * 1000,
    );
    const first = await call(user.accessToken, "jablab");
    assertEquals(first.status, 200, "a failing revoked row is no 503");
    assertEquals((await first.json()).active, false, "still a plain no");
    assertEquals(guard.calls.get(PLAY), 1, "asked once");
    const rows = await stored(user.id);
    assertEquals(rows[0].state, "revoked", "state untouched");
    assertEquals(
      Math.abs(Date.now() - Date.parse(rows[0].verified_at)) < 30_000,
      true,
      "verified_at stamped by the failed retry",
    );
    const second = await call(user.accessToken, "jablab");
    assertEquals(second.status, 200, "second call answered");
    assertEquals(guard.calls.get(PLAY), 1, "not asked again inside 15 min");
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("O2-047-F local: a trial the database refuses is not stored, the row stays due, and the next check records it", async () => {
  const user = await createTestUser(env);
  guard.calls.clear();
  const token = `rows-trial-${crypto.randomUUID()}`;
  const marker = await sha256Hex(user.id.toLowerCase());
  guard.stub(PLAY, () =>
    Response.json({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      externalAccountIdentifiers: { obfuscatedExternalAccountId: marker },
      lineItems: [{
        productId: "jablab_motion_plus",
        expiryTime: new Date(Date.now() + 7 * DAY).toISOString(),
        offerDetails: {
          basePlanId: "monthly",
          offerTags: ["motion-plus-trial"],
        },
      }],
    }));
  const ledger = () =>
    rest(env, "GET", `motion_trial_ledger?user_id=eq.${user.id}&select=scope`);
  const member = {
    active: true,
    anyActive: true,
    motionPlusTrialAvailable: false,
  };
  const base = globalThis.fetch;
  try {
    await rest(env, "POST", "motion_entitlements", {
      user_id: user.id,
      app_id: "motion_plus",
      store: "google",
      product_id: "jablab_motion_plus",
      original_transaction_id: token,
      state: "active",
      expires_at: new Date(Date.now() + DAY).toISOString(),
      verified_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
    });
    // An unknown store name breaks the table's own check constraint.
    let refused = 0;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (
        !url.pathname.endsWith("/motion_trial_ledger") ||
        init?.method !== "POST"
      ) return await base(input, init);
      const response = await base(url, {
        ...init,
        body: JSON.stringify({
          ...JSON.parse(String(init.body)),
          store: "none",
        }),
      });
      if (response.status === 400) refused++;
      return response;
    }) as typeof fetch;
    for (const label of ["first", "repeated"]) {
      const response = await call(user.accessToken);
      assertEquals(response.status, 200, `${label}: status`);
      assertEquals(await response.json(), member, `${label}: answer`);
    }
    assertEquals(refused, 2, "the database refused both records");
    assertEquals(guard.calls.get(PLAY), 2, "the store was asked both times");
    assertEquals(await ledger(), [], "no trial is stored");
    globalThis.fetch = base;
    const later = await call(user.accessToken);
    assertEquals(await later.json(), member, "recorded: answer");
    assertEquals(
      await ledger(),
      [{ scope: "motion_plus" }],
      "the trial is stored",
    );
    const fresh = await call(user.accessToken);
    assertEquals(await fresh.json(), member, "from the stored row");
    assertEquals(guard.calls.get(PLAY), 3, "a complete row is not asked again");
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    globalThis.fetch = base;
    await deleteTestUser(env, user);
  }
});
