// O2-052 (OST-056 / OST-189) against the real local stack: the parts of the
// "whose right is it" journeys that rest on the database itself (cascade of a
// deletion, the deletion receipt, the user reference, a session that ends with
// its account). Deletions go through the production deletion handler and store
// events through the production push handler. The store is a counted stub. The
// same journeys without a database: ../entitlement_owner_contract_test.ts.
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

const AUDIENCE = "https://push.example.invalid";
const PUSH_ACCOUNT = "push@fixture.iam.gserviceaccount.com";
const PLAY = "androidpublisher.googleapis.com";
const DAY = 24 * 3600 * 1000;

const env = localEnv();
useHandlerEnv(env);
Deno.env.set("MOTION_RTDN_AUDIENCE", AUDIENCE);
Deno.env.set("MOTION_RTDN_PUSH_SERVICE_ACCOUNT", PUSH_ACCOUNT);
Deno.env.set(
  "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
  await fixtureGoogleServiceAccount(),
);
const guard = installFetchGuard();
const verifyHandler = await loadHandler(
  () => import("../../motion-verify-purchase/index.ts"),
);
const membershipHandler = await loadHandler(
  () => import("../../motion-check-membership/index.ts"),
);
const deleteHandler = await loadHandler(
  () => import("../../motion-delete-account/index.ts"),
);
const pushHandler = await loadHandler(
  () => import("../../motion-store-notifications/index.ts"),
);

function b64url(value: string | Uint8Array): string {
  const bytes = typeof value === "string"
    ? new TextEncoder().encode(value)
    : value;
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-")
    .replaceAll("/", "_").replaceAll("=", "");
}

async function markerOf(user: TestUser): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(user.id.toLowerCase()),
    ),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

const pushKey = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);
const pushJwk = {
  ...(await crypto.subtle.exportKey("jwk", pushKey.publicKey)),
  kid: "push-kid",
};
guard.stub(
  "www.googleapis.com",
  () => Response.json({ keys: [pushJwk] }),
);

/** Play confirms every token for this buyer; `meanwhile` runs in one lookup. */
function storeSells(buyerMarker: string, meanwhile?: () => Promise<void>) {
  let event = meanwhile;
  guard.stub(PLAY, async () => {
    const now = event;
    event = undefined;
    if (now) await now();
    return Response.json({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      externalAccountIdentifiers: { obfuscatedExternalAccountId: buyerMarker },
      lineItems: [{
        productId: "ostinato_individual",
        expiryTime: new Date(Date.now() + 7 * DAY).toISOString(),
        offerDetails: { basePlanId: "monthly" },
      }],
    });
  });
}

async function call(
  handler: (request: Request) => Response | Promise<Response>,
  path: string,
  token: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await handler(
    new Request(`http://127.0.0.1/${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() };
}

const sendsPurchase = (user: TestUser, purchaseToken: string) =>
  call(verifyHandler, "motion-verify-purchase", user.accessToken, {
    originatingAppId: "ostinato",
    store: "google",
    productId: "ostinato_individual",
    verificationData: purchaseToken,
  });

const checksMembership = (user: TestUser) =>
  call(membershipHandler, "motion-check-membership", user.accessToken, {
    appId: "ostinato",
  });

async function deletesAccount(user: TestUser) {
  const seen = await call(
    deleteHandler,
    "motion-delete-account",
    user.accessToken,
    { confirmation: "DELETE", expectedUserId: user.id },
  );
  assertEquals(seen.status, 200, "the account is deleted");
}

async function storePush(purchaseToken: string) {
  const seconds = Math.floor(Date.now() / 1000);
  const signed = b64url(
    JSON.stringify({ alg: "RS256", kid: "push-kid", typ: "JWT" }),
  ) + "." + b64url(JSON.stringify({
    iss: "https://accounts.google.com",
    aud: AUDIENCE,
    email: PUSH_ACCOUNT,
    email_verified: true,
    iat: seconds - 10,
    exp: seconds + 3600,
  }));
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pushKey.privateKey,
      new TextEncoder().encode(signed),
    ),
  );
  return await call(
    pushHandler,
    "motion-store-notifications/google",
    `${signed}.${b64url(signature)}`,
    {
      message: {
        data: b64url(JSON.stringify({
          version: "1.0",
          packageName: "com.yulalab.ostinato",
          subscriptionNotification: { purchaseToken },
        })),
      },
    },
  );
}

/** Who holds the right for this purchase: [[owner, state], ...]. */
async function holders(purchaseToken: string): Promise<string[][]> {
  const rows = await rest(
    env,
    "GET",
    `motion_entitlements?original_transaction_id=eq.${purchaseToken}&select=user_id,state`,
  ) as { user_id: string; state: string }[];
  return rows.map((row) => [row.user_id, row.state]);
}

/** Runs with fresh accounts; removes them and their receipts afterwards. */
async function withUsers(
  count: number,
  work: (users: TestUser[], purchaseToken: string) => Promise<void>,
) {
  const users: TestUser[] = [];
  try {
    for (let i = 0; i < count; i++) users.push(await createTestUser(env));
    await work(users, `owner-${crypto.randomUUID()}`);
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    for (const user of users) {
      await deleteTestUser(env, user);
      await rest(
        env,
        "DELETE",
        `motion_deleted_account_receipts?user_id_digest=eq.${await markerOf(
          user,
        )}`,
      );
    }
  }
}

Deno.test("O2-052 local: deletion ends the right and the session; a push gives it to nobody; a restore gives it to one account", async () => {
  await withUsers(3, async ([old, fresh, third], token) => {
    storeSells(await markerOf(old));
    assertEquals((await sendsPurchase(old, token)).status, 200, "bought");
    assertEquals(await holders(token), [[old.id, "active"]], "the buyer's");
    await deletesAccount(old);
    assertEquals(await holders(token), [], "gone with the account");

    guard.calls.clear();
    assertEquals((await sendsPurchase(old, token)).status, 401, "old session");
    assertEquals((await checksMembership(old)).status, 401, "old session");
    assertEquals(
      await storePush(token),
      { status: 200, body: { ok: true, refreshed: 0 } },
      "a push after the deletion",
    );
    const check = await checksMembership(fresh);
    assertEquals(
      [check.status, check.body.active],
      [200, false],
      "the new account has no right by itself",
    );
    assertEquals(guard.calls.get(PLAY) ?? 0, 0, "the store was not asked");
    assertEquals(await holders(token), [], "nothing was written");

    assertEquals((await sendsPurchase(fresh, token)).status, 200, "restored");
    for (const round of [1, 2]) {
      assertEquals(
        (await storePush(token)).body.refreshed,
        1,
        `push ${round} after the restore`,
      );
      assertEquals(
        await sendsPurchase(third, token),
        { status: 409, body: { error: "purchase_account_conflict" } },
        `another account ${round}`,
      );
      assertEquals(
        await holders(token),
        [[fresh.id, "active"]],
        `one owner ${round}`,
      );
    }
  });
});

Deno.test("O2-052 local: an account deleted while its purchase is checked leaves no right behind", async () => {
  await withUsers(2, async ([old, fresh], token) => {
    storeSells(await markerOf(old), () => deletesAccount(old));
    assertEquals(
      await sendsPurchase(old, token),
      { status: 503, body: { error: "verification_write_failed" } },
      "no success for an account that is gone",
    );
    assertEquals(await holders(token), [], "no right without an account");
    assertEquals((await sendsPurchase(fresh, token)).status, 200, "restorable");
    assertEquals(await holders(token), [[fresh.id, "active"]], "one owner");
  });
});

Deno.test("O2-052 local: a living owner whose purchase was never recorded gets it later, nobody else does", async () => {
  await withUsers(2, async ([owner, other], token) => {
    storeSells(await markerOf(owner));
    assertEquals(
      await sendsPurchase(other, token),
      { status: 403, body: { error: "purchase_not_verified" } },
      "another account first",
    );
    assertEquals(await holders(token), [], "nothing was written");
    assertEquals((await sendsPurchase(owner, token)).status, 200, "the owner");
    assertEquals((await sendsPurchase(other, token)).status, 409, "bound now");
    assertEquals(await holders(token), [[owner.id, "active"]], "the owner's");
  });
});

Deno.test("O2-052 local: a push that started before the deletion leaves the new owner's right alone", async () => {
  await withUsers(2, async ([old, fresh], token) => {
    const marker = await markerOf(old);
    storeSells(marker);
    assertEquals((await sendsPurchase(old, token)).status, 200, "bought");
    let restored = 0;
    storeSells(marker, async () => {
      await deletesAccount(old);
      restored = (await sendsPurchase(fresh, token)).status;
    });
    assertEquals((await storePush(token)).status, 200, "the push ends well");
    assertEquals(restored, 200, "restored in between");
    assertEquals(await holders(token), [[fresh.id, "active"]], "one owner");
  });
});

Deno.test("O2-052 local: when the restoring account is deleted too, the next one can restore, nothing passes by itself", async () => {
  await withUsers(3, async ([first, second, third], token) => {
    storeSells(await markerOf(first));
    assertEquals((await sendsPurchase(first, token)).status, 200, "bought");
    await deletesAccount(first);
    assertEquals((await sendsPurchase(second, token)).status, 200, "second");
    await deletesAccount(second);
    assertEquals((await storePush(token)).body.refreshed, 0, "no owner");
    assertEquals(
      (await checksMembership(third)).body.active,
      false,
      "nothing passes by itself",
    );
    assertEquals(await holders(token), [], "nothing was written");
    assertEquals((await sendsPurchase(third, token)).status, 200, "third");
    assertEquals(await holders(token), [[third.id, "active"]], "one owner");
  });
});
