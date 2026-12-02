// Baseline of motion-check-membership TODAY, against the real local stack
// (OST-CORE-001). OST-054 (per-user limit) and OST-083 (server TTL cache) are
// built on top of these facts and must keep the unchanged ones green:
//   * unauthenticated / invalid token -> 401, wrong method -> 405;
//   * an account without store rows -> {active:false, anyActive:false,
//     motionPlusTrialAvailable:true} and ZERO store lookups;
//   * an account with one stored row asks the store EVERY call (no cache yet:
//     two calls = two lookups), which is exactly what OST-083 will change.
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

function call(
  token: string | null,
  body: unknown = { appId: "jablab" },
  method = "POST",
): Promise<Response> {
  return handler(
    new Request("http://127.0.0.1/motion-check-membership", {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      body: method === "POST" ? JSON.stringify(body) : undefined,
    }),
  );
}

Deno.test("membership: unauthenticated, invalid token and wrong method", async () => {
  const none = await call(null);
  assertEquals(none.status, 401, "no Authorization header");
  assertEquals(await none.json(), { error: "unauthorized" }, "401 body");
  const forged = await call("not-a-real-token");
  assertEquals(forged.status, 401, "invalid token");
  await forged.body?.cancel();
  const get = await call(null, undefined, "GET");
  assertEquals(get.status, 405, "GET");
  await get.body?.cancel();
  assertEquals([...guard.calls.entries()], [], "no store lookup for rejects");
});

Deno.test("membership: account without store rows asks no store", async () => {
  const user = await createTestUser(env);
  try {
    const response = await call(user.accessToken);
    assertEquals(response.status, 200, "status");
    assertEquals(await response.json(), {
      active: false,
      anyActive: false,
      motionPlusTrialAvailable: true,
    }, "body");
    assertEquals([...guard.calls.entries()], [], "store lookups");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("membership: one stored row asks the store on every call (no cache)", async () => {
  const user = await createTestUser(env);
  guard.calls.clear();
  guard.stub(
    "androidpublisher.googleapis.com",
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
      verified_at: new Date().toISOString(),
    });
    for (const round of [1, 2]) {
      const response = await call(user.accessToken);
      assertEquals(response.status, 503, `round ${round} status`);
      assertEquals(
        await response.json(),
        { error: "store_unavailable" },
        `round ${round} body`,
      );
      assertEquals(
        guard.calls.get("androidpublisher.googleapis.com"),
        round,
        `round ${round}: one Play lookup per call, accumulating (no cache)`,
      );
    }
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    await deleteTestUser(env, user);
  }
});
