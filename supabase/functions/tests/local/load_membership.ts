// OST-054 / OST-083 local load scenario (NOT a test; the runner does not glob
// it).
// Run it against the disposable local stack only:
//   deno run --allow-env --allow-net=127.0.0.1 \
//     supabase/functions/tests/local/load_membership.ts <label>
// The label (e.g. "before" / "after") names the table row. 50 users each send
// 3 x the per-user limit of check-membership calls, a few in flight at a time
// per user; every user has one stored Google row (verified two hours ago, so
// the first call must ask the store) and the stubbed, counted store answers a
// genuine active subscription for that row. OST-054 showed what the limit
// saves; OST-083 adds the server TTL: inside 60 s of a successful lookup the
// stored row answers and the store is not asked. Run it against the tree
// BEFORE the change and AFTER it with the same label scheme. The figures are
// LOCAL measurements of one single-worker gateway: they are not a capacity
// number. Keys and tokens are never printed.
import {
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

const USERS = 50;
const LIMIT = 90; // the per-user limit of check-membership (10 min)
const CALLS_PER_USER = 3 * LIMIT;
const IN_FLIGHT_PER_USER = 4;
const label = Deno.args[0] ?? "run";

const env = localEnv();
useHandlerEnv(env);
Deno.env.set(
  "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
  await fixtureGoogleServiceAccount(),
);
const guard = installFetchGuard();
// A real token answer carries expires_in; the store answers a genuine active
// subscription for the user whose purchase token it is asked about.
guard.stub(
  "oauth2.googleapis.com",
  () => Response.json({ access_token: "fixture-access", expires_in: 3599 }),
);
const markerByToken = new Map<string, string>();
guard.stub("androidpublisher.googleapis.com", (url) => {
  const token = decodeURIComponent(url.pathname.split("/").pop() ?? "");
  const marker = markerByToken.get(token);
  if (!marker) return new Response(null, { status: 404 });
  return Response.json({
    subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
    externalAccountIdentifiers: { obfuscatedExternalAccountId: marker },
    lineItems: [{
      productId: "jablab_individual",
      expiryTime: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      offerDetails: { basePlanId: "monthly" },
    }],
  });
});
const handler = await loadHandler(
  () => import("../../motion-check-membership/index.ts"),
);

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

const users: TestUser[] = [];
try {
  for (let i = 0; i < USERS; i++) {
    const user = await createTestUser(env);
    users.push(user);
    const purchaseToken = `load-token-${crypto.randomUUID()}`;
    markerByToken.set(purchaseToken, await sha256Hex(user.id.toLowerCase()));
    await rest(env, "POST", "motion_entitlements", {
      user_id: user.id,
      app_id: "jablab",
      store: "google",
      product_id: "jablab_individual",
      original_transaction_id: purchaseToken,
      state: "active",
      expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      // Two hours old: beyond the server TTL, so the first call asks the store.
      verified_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
    });
  }
  guard.calls.clear();
  const statuses = new Map<number, number>();
  const latencies: number[] = [];
  const started = performance.now();

  async function userLoad(user: TestUser) {
    let next = 0;
    const worker = async () => {
      while (next < CALLS_PER_USER) {
        next++;
        const t0 = performance.now();
        let status = 0;
        try {
          const response = await handler(
            new Request("http://127.0.0.1/motion-check-membership", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${user.accessToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ appId: "jablab" }),
            }),
          );
          status = response.status;
          await response.body?.cancel();
        } catch {
          status = -1; // the handler threw: counted, never hidden
        }
        latencies.push(performance.now() - t0);
        statuses.set(status, (statuses.get(status) ?? 0) + 1);
      }
    };
    await Promise.all(Array.from({ length: IN_FLIGHT_PER_USER }, worker));
  }

  await Promise.all(users.map(userLoad));
  const wall = (performance.now() - started) / 1000;
  latencies.sort((a, b) => a - b);
  const total = USERS * CALLS_PER_USER;
  const other = [...statuses.entries()]
    .filter(([status]) => status !== 200 && status !== 429 && status !== 503)
    .map(([status, n]) => `${status}:${n}`)
    .join(" ") || "-";
  console.log(
    "| run | users | calls/user | calls | 200 | 429 | 503 | other | store lookups | OAuth requests | p50 ms | p95 ms | wall s |",
  );
  console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  console.log(
    `| ${label} | ${USERS} | ${CALLS_PER_USER} | ${total} | ${
      statuses.get(200) ?? 0
    } | ${statuses.get(429) ?? 0} | ${statuses.get(503) ?? 0} | ${other} | ${
      guard.calls.get("androidpublisher.googleapis.com") ?? 0
    } | ${guard.calls.get("oauth2.googleapis.com") ?? 0} | ${
      percentile(latencies, 0.5).toFixed(0)
    } | ${percentile(latencies, 0.95).toFixed(0)} | ${wall.toFixed(1)} |`,
  );
  if (guard.blocked.length > 0) {
    console.log(`BLOCKED outbound hosts: ${guard.blocked.join(",")}`);
  }
} finally {
  for (const user of users) await deleteTestUser(env, user);
}
