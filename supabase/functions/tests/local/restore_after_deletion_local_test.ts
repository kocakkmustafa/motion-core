// OST-056 (H-2) against the real local stack: an Ostinato subscription bought
// by an account that has since been deleted is restored on a new account; one
// subscription belongs to one account; the frozen four apps and Motion+ keep
// the old answer. The store is a counted stub (installFetchGuard).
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
const verify = await loadHandler(
  () => import("../../motion-verify-purchase/index.ts"),
);
const membership = await loadHandler(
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

function stubPlay(marker: string, productId: string) {
  guard.stub(PLAY, () =>
    Response.json({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      externalAccountIdentifiers: { obfuscatedExternalAccountId: marker },
      lineItems: [{
        productId,
        expiryTime: new Date(Date.now() + 7 * DAY).toISOString(),
        offerDetails: { basePlanId: "monthly" },
      }],
    }));
}

function callVerify(
  user: TestUser,
  appId: string,
  productId: string,
  token: string,
): Promise<Response> {
  return verify(
    new Request("http://127.0.0.1/motion-verify-purchase", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        store: "google",
        originatingAppId: appId,
        productId,
        verificationData: token,
      }),
    }),
  );
}

function callMembership(user: TestUser, appId: string): Promise<Response> {
  return membership(
    new Request("http://127.0.0.1/motion-check-membership", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ appId }),
    }),
  );
}

async function rowsOf(token: string) {
  return await rest(
    env,
    "GET",
    `motion_entitlements?original_transaction_id=eq.${token}&select=user_id,app_id,state`,
  ) as { user_id: string; app_id: string; state: string }[];
}

async function forgetReceipt(marker: string) {
  await rest(
    env,
    "DELETE",
    `motion_deleted_account_receipts?user_id_digest=eq.${marker}`,
  );
}

/** An account that bought, then was deleted: only its marker and receipt remain. */
async function deletedOwner(): Promise<string> {
  const old = await createTestUser(env);
  const marker = await sha256Hex(old.id.toLowerCase());
  await deleteTestUser(env, old);
  return marker;
}

Deno.test("OST-056 local: a new account restores an Ostinato subscription of a deleted account", async () => {
  const marker = await deletedOwner();
  const user = await createTestUser(env);
  const token = `restore-${crypto.randomUUID()}`;
  stubPlay(marker, "ostinato_individual");
  try {
    const response = await callVerify(
      user,
      "ostinato",
      "ostinato_individual",
      token,
    );
    assertEquals(response.status, 200, "restored");
    const body = await response.json();
    assertEquals(body.userId, user.id, "on the new account");
    assertEquals(body.appId, "ostinato", "Ostinato scope");
    const rows = await rowsOf(token);
    assertEquals(rows.length, 1, "one row");
    assertEquals(rows[0].user_id, user.id, "owned by the new account");
    // The next membership refresh keeps it (the receipt still confirms).
    await rest(
      env,
      "PATCH",
      `motion_entitlements?original_transaction_id=eq.${token}`,
      {
        verified_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
      },
    );
    const check = await callMembership(user, "ostinato");
    assertEquals(check.status, 200, "membership answers");
    assertEquals((await check.json()).active, true, "still active");
    assertEquals((await rowsOf(token))[0].state, "active", "not revoked");
  } finally {
    await deleteTestUser(env, user);
    await forgetReceipt(marker);
  }
});

Deno.test("OST-056 local: one subscription, one account (second new account gets 409)", async () => {
  const marker = await deletedOwner();
  const a = await createTestUser(env);
  const b = await createTestUser(env);
  const token = `restore-one-${crypto.randomUUID()}`;
  stubPlay(marker, "ostinato_individual");
  try {
    assertEquals(
      (await callVerify(a, "ostinato", "ostinato_individual", token)).status,
      200,
      "A restores",
    );
    const second = await callVerify(
      b,
      "ostinato",
      "ostinato_individual",
      token,
    );
    assertEquals(second.status, 409, "B: bound to another account");
    assertEquals(
      (await second.json()).error,
      "purchase_account_conflict",
      "code",
    );
    assertEquals((await rowsOf(token))[0].user_id, a.id, "still A's");
  } finally {
    await deleteTestUser(env, a);
    await deleteTestUser(env, b);
    await forgetReceipt(marker);
  }
});

Deno.test("OST-056 local: a subscription of a LIVE account is not handed over (409)", async () => {
  const owner = await createTestUser(env);
  const other = await createTestUser(env);
  const token = `restore-live-${crypto.randomUUID()}`;
  const marker = await sha256Hex(owner.id.toLowerCase());
  stubPlay(marker, "ostinato_individual");
  try {
    assertEquals(
      (await callVerify(owner, "ostinato", "ostinato_individual", token))
        .status,
      200,
      "the owner verifies normally",
    );
    const response = await callVerify(
      other,
      "ostinato",
      "ostinato_individual",
      token,
    );
    assertEquals(response.status, 409, "bound to another account");
    assertEquals((await rowsOf(token))[0].user_id, owner.id, "unchanged");
  } finally {
    await deleteTestUser(env, owner);
    await deleteTestUser(env, other);
  }
});

Deno.test("OST-056 local: A and B restoring at the same moment - exactly one wins", async () => {
  const marker = await deletedOwner();
  const a = await createTestUser(env);
  const b = await createTestUser(env);
  const token = `restore-race-${crypto.randomUUID()}`;
  stubPlay(marker, "ostinato_individual");
  try {
    const [ra, rb] = await Promise.all([
      callVerify(a, "ostinato", "ostinato_individual", token),
      callVerify(b, "ostinato", "ostinato_individual", token),
    ]);
    const statuses = [ra.status, rb.status].sort();
    assertEquals(
      statuses,
      [200, 409],
      "one 200, one 409 (never two 200, never a 503)",
    );
    const rows = await rowsOf(token);
    assertEquals(rows.length, 1, "one row for the transaction");
  } finally {
    await deleteTestUser(env, a);
    await deleteTestUser(env, b);
    await forgetReceipt(marker);
  }
});

Deno.test("OST-056 local: a purchase whose account has no receipt is not restored (403, as today)", async () => {
  const user = await createTestUser(env);
  const token = `restore-none-${crypto.randomUUID()}`;
  stubPlay("f".repeat(64), "ostinato_individual");
  try {
    const response = await callVerify(
      user,
      "ostinato",
      "ostinato_individual",
      token,
    );
    assertEquals(response.status, 403, "purchase_not_verified");
    assertEquals((await rowsOf(token)).length, 0, "nothing written");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("OST-056 local: the frozen four apps and Motion+ keep the old answer (403)", async () => {
  const marker = await deletedOwner();
  const user = await createTestUser(env);
  try {
    for (
      const [app, product] of [
        ["gravita", "gravita_individual"],
        ["choreia", "choreia_individual"],
        ["jablab", "jablab_individual"],
        ["lissom", "lissom_individual"],
        ["ostinato", "ostinato_motion_plus"],
      ] as const
    ) {
      const token = `restore-frozen-${app}-${crypto.randomUUID()}`;
      stubPlay(marker, product);
      const response = await callVerify(user, app, product, token);
      assertEquals(response.status, 403, `${product}: unchanged 403`);
      assertEquals(
        (await rowsOf(token)).length,
        0,
        `${product}: nothing written`,
      );
    }
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    await deleteTestUser(env, user);
    await forgetReceipt(marker);
  }
});
