// OST-054 local load scenario (NOT a test; the runner does not glob it).
// Run it against the disposable local stack only:
//   deno run --allow-env --allow-net=127.0.0.1 \
//     supabase/functions/tests/local/load_membership.ts <label>
// The label (e.g. "before" / "after") names the table row. 50 users each send
// 3 x the per-user limit of check-membership calls, a few in flight at a time
// per user; every user has one stored Google row so a let-through call asks
// the (stubbed, counted) store. The figures are LOCAL measurements of one
// single-worker gateway: they show what the limit saves, they are not a
// capacity number. Keys and tokens are never printed.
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
// A real token answer carries expires_in; the store lookup answers 503.
guard.stub(
  "oauth2.googleapis.com",
  () => Response.json({ access_token: "fixture-access", expires_in: 3599 }),
);
guard.stub(
  "androidpublisher.googleapis.com",
  () => Response.json({ error: "fixture_unavailable" }, { status: 503 }),
);
const handler = await loadHandler(
  () => import("../../motion-check-membership/index.ts"),
);

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

const users: TestUser[] = [];
try {
  for (let i = 0; i < USERS; i++) {
    const user = await createTestUser(env);
    users.push(user);
    await rest(env, "POST", "motion_entitlements", {
      user_id: user.id,
      app_id: "jablab",
      store: "google",
      product_id: "jablab_individual",
      original_transaction_id: `load-token-${crypto.randomUUID()}`,
      state: "active",
      expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      verified_at: new Date().toISOString(),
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
    "| run | users | calls/user | calls | 200 | 429 | 503 (store stub) | other | store lookups | OAuth requests | p50 ms | p95 ms | wall s |",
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
