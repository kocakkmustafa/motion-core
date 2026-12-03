// OST-118 acceptance, local scenario: the membership read's p95 latency does
// not depend on how many entitlement rows a user has.
//
// Why a separate scenario: load_membership.ts saturates a single-worker local
// gateway (about 200 calls in flight) and measures queueing, not the read. Here
// the load is LOW (3 users, one call at a time each) and the store is a stub
// that answers after 100 ms, like a real store round trip. Before every timed
// call the user's rows are made stale again (outside the timing), so every
// call takes the refresh path: one store lookup per stored row. Rows are asked
// in parallel, so N rows cost about one store round trip, not N.
//
// Row counts: 1, 5 and 10. The entitlement primary key (user, app, store,
// product) and the product catalogue allow ten distinct Google rows (five apps
// x individual / Motion Plus); Apple rows would need a signed-answer stub and
// are not modelled. The 20-row parallel case is proven by the CI unit test
// (motion_membership_rows_test.ts: 20 rows x 100 ms ~ 113 ms, sequential 2 s).
//
// Local numbers of one machine, not a capacity figure. The store is a counted
// stub (installFetchGuard); no real store is contacted.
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
const handler = await loadHandler(
  () => import("../../motion-check-membership/index.ts"),
);

const PLAY = "androidpublisher.googleapis.com";
const DAY = 24 * 3600 * 1000;
const STORE_LATENCY_MS = 100;
const P95_LIMIT_MS = 500;
const USERS = 3;
const CALLS_PER_USER = 20; // well under the 90-per-10-minutes limit
const ROW_COUNTS = [1, 5, 10];
const APPS = ["jablab", "lissom", "gravita", "choreia", "ostinato"];

type RowSpec = { app_id: string; product_id: string };

// The relevant row first (jablab individual), then the other individual rows,
// then the Motion Plus rows: a prefix of N rows is always a valid set.
const ROW_SPECS: RowSpec[] = [
  ...APPS.map((app) => ({ app_id: app, product_id: `${app}_individual` })),
  ...APPS.map((app) => ({
    app_id: "motion_plus",
    product_id: `${app}_motion_plus`,
  })),
];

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

type StoredToken = { productId: string; marker: string };
const byToken = new Map<string, StoredToken>();
guard.stub(PLAY, (url) => {
  const token = decodeURIComponent(url.pathname.split("/").pop() ?? "");
  const stored = byToken.get(token);
  const answer = stored
    ? Response.json({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      externalAccountIdentifiers: {
        obfuscatedExternalAccountId: stored.marker,
      },
      lineItems: [{
        productId: stored.productId,
        expiryTime: new Date(Date.now() + 7 * DAY).toISOString(),
        offerDetails: { basePlanId: "monthly" },
      }],
    })
    : new Response(null, { status: 404 });
  return new Promise<Response>((resolve) =>
    setTimeout(() => resolve(answer), STORE_LATENCY_MS)
  );
});

async function seedUser(rowCount: number): Promise<TestUser> {
  const user = await createTestUser(env);
  const marker = await sha256Hex(user.id.toLowerCase());
  for (const spec of ROW_SPECS.slice(0, rowCount)) {
    const token = `p95-token-${crypto.randomUUID()}`;
    byToken.set(token, { productId: spec.product_id, marker });
    await rest(env, "POST", "motion_entitlements", {
      user_id: user.id,
      app_id: spec.app_id,
      store: "google",
      product_id: spec.product_id,
      original_transaction_id: token,
      state: "active",
      expires_at: new Date(Date.now() + 7 * DAY).toISOString(),
      verified_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
    });
  }
  return user;
}

/** Makes every row of the user stale again: the next call asks the store. */
async function makeStale(user: TestUser): Promise<void> {
  await rest(env, "PATCH", `motion_entitlements?user_id=eq.${user.id}`, {
    verified_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
  });
}

async function timedCall(user: TestUser): Promise<number> {
  const t0 = performance.now();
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
  const body = await response.json() as { active?: boolean };
  const elapsed = performance.now() - t0;
  assertEquals(response.status, 200, "check-membership status");
  assertEquals(body.active, true, "the jablab subscriber is a member");
  return elapsed;
}

Deno.test(`membership p95 <= ${P95_LIMIT_MS} ms and independent of the row count (store ${STORE_LATENCY_MS} ms)`, async () => {
  const table: string[] = [
    "| rows/user | calls | store lookups/call | p50 ms | p95 ms | max ms |",
    "|---|---|---|---|---|---|",
  ];
  const p95ByRows = new Map<number, number>();
  for (const rowCount of ROW_COUNTS) {
    const users: TestUser[] = [];
    try {
      for (let i = 0; i < USERS; i++) users.push(await seedUser(rowCount));
      guard.calls.clear();
      const latencies: number[] = [];
      const samples: { ms: number; user: number; call: number }[] = [];
      await Promise.all(users.map(async (user, u) => {
        for (let n = 0; n < CALLS_PER_USER; n++) {
          await makeStale(user); // outside the timing
          const ms = await timedCall(user);
          latencies.push(ms);
          samples.push({ ms, user: u, call: n });
        }
      }));
      latencies.sort((a, b) => a - b);
      // Diagnostics: which calls are the slow ones (cold first calls would show
      // as call 0 of each user; a noisy machine as scattered calls).
      samples.sort((a, b) => b.ms - a.ms);
      console.log(
        `rows ${rowCount} slowest: ${
          samples.slice(0, 6).map((s) =>
            `${s.ms.toFixed(0)}ms(u${s.user}#${s.call})`
          ).join(" ")
        }`,
      );
      const calls = USERS * CALLS_PER_USER;
      const lookups = (guard.calls.get(PLAY) ?? 0) / calls;
      const p95 = percentile(latencies, 0.95);
      p95ByRows.set(rowCount, p95);
      table.push(
        `| ${rowCount} | ${calls} | ${lookups.toFixed(1)} | ${
          percentile(latencies, 0.5).toFixed(0)
        } | ${p95.toFixed(0)} | ${
          latencies[latencies.length - 1].toFixed(0)
        } |`,
      );
      if (lookups < 1) {
        throw new Error(
          `${rowCount} rows: the refresh path was not taken (${lookups} store lookups per call)`,
        );
      }
    } finally {
      for (const user of users) await deleteTestUser(env, user);
    }
  }
  console.log(table.join("\n"));
  for (const [rowCount, p95] of p95ByRows) {
    if (p95 > P95_LIMIT_MS) {
      throw new Error(
        `p95 with ${rowCount} rows is ${
          p95.toFixed(0)
        } ms, limit ${P95_LIMIT_MS} ms`,
      );
    }
  }
  // Independence: rows are asked in parallel, so many rows must not cost many
  // store round trips (sequential would add about 100 ms per extra row).
  const one = p95ByRows.get(1) ?? 0;
  const many = p95ByRows.get(10) ?? 0;
  if (many > one + 3 * STORE_LATENCY_MS) {
    throw new Error(
      `p95 grows with the row count: 1 row ${one.toFixed(0)} ms, 10 rows ${
        many.toFixed(0)
      } ms (more than 3 store round trips apart)`,
    );
  }
  if (guard.blocked.length > 0) {
    throw new Error(`blocked outbound hosts: ${guard.blocked.join(",")}`);
  }
});
