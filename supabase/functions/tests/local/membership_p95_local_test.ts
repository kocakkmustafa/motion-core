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
// Outliers: 3 users x 20 calls = 60 samples per row count, and the p95 is the
// 58th of 60 sorted samples (index floor(0.95 * 60) = 57). So the 2 slowest
// samples are ignored and the 3rd slowest is the figure: at most 2 outliers per
// row count are tolerated, a third one fails the run. The 500 ms limit is NOT
// loosened for noise; a noisy machine shows up in the "slowest" and load lines
// printed below and is re-run, not excused.
//
// Known limit: the Google OAuth token exchange is a counted stub that answers
// at once, so a cold token round trip to the real service is NOT modelled; only
// the 100 ms purchase-lookup round trip is. Real-store latency is unproven here.
//
// Local numbers of one machine, not a capacity figure. The store is a counted
// stub (installFetchGuard); no real store is contacted.
import { AsyncLocalStorage } from "node:async_hooks";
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

// Diagnostics only (OST-217): time every outbound request, tagged with the
// timed call (or stale-making step, or probe) it belongs to. The log is only
// printed; no assertion, limit, tolerance or sample count reads it. The time
// is until the response HEADERS arrive (the body read is not included).
const callTag = new AsyncLocalStorage<string>();
type RequestRecord = {
  tag: string;
  kind: string;
  start: number;
  ms: number;
};
const requestLog: RequestRecord[] = [];

function requestKind(url: URL, method: string): string {
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
    const path = url.pathname;
    if (path.startsWith("/auth/v1/")) return `auth ${method} ${path.slice(9)}`;
    if (path.startsWith("/rest/v1/rpc/")) {
      return `rpc ${path.slice("/rest/v1/rpc/".length)}`;
    }
    if (path.startsWith("/rest/v1/")) {
      return `rest ${method} ${path.slice("/rest/v1/".length)}`;
    }
    return `local ${method} ${path}`;
  }
  return `store ${url.hostname}`;
}

const guardedFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const start = performance.now();
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = (init?.method ??
    (input instanceof Request ? input.method : "GET")).toUpperCase();
  try {
    return await guardedFetch(input, init);
  } finally {
    requestLog.push({
      tag: callTag.getStore() ?? "untagged",
      kind: requestKind(url, method),
      start,
      ms: performance.now() - start,
    });
  }
}) as typeof fetch;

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

/**
 * Machine load average (1 / 5 / 15 min), read at the start and the end of the
 * run. Needs --allow-sys=loadavg; without the permission it says "n/a" (a
 * diagnostic, not a gate), any other error is rethrown.
 */
function loadAverage(): string {
  try {
    return Deno.loadavg().map((v) => v.toFixed(2)).join(" / ");
  } catch (error) {
    if (
      error instanceof Deno.errors.NotCapable ||
      error instanceof Deno.errors.PermissionDenied
    ) {
      return "n/a (run with --allow-sys=loadavg to record it)";
    }
    throw error;
  }
}

/**
 * Diagnostics only (OST-217): they print where a stall sits, they never feed
 * an assertion, a threshold, a tolerance or the sample count. While the timed
 * calls run, (1) a 10 ms timer measures how late the test process's event loop
 * fires, and (2) a light local REST read (one row, every 200 ms) measures the
 * local stack on its own. A stall that shows in both is the machine or the VM;
 * one that shows only in the timed calls is in the membership read; one that
 * shows only in the lag is the test process. The probes add one single-row
 * read per 200 ms to the stack, small next to the timed calls.
 */
function startProbes(origin: number) {
  const events: string[] = [];
  const LAG_MS = 100;
  const PING_MS = 150;
  let lagMax = 0;
  let lagOver = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = now - last - 10;
    last = now;
    if (lag > lagMax) lagMax = lag;
    if (lag > LAG_MS) {
      lagOver++;
      events.push(`${(now - origin).toFixed(0)}ms lag ${lag.toFixed(0)}ms`);
    }
  }, 10);
  const pings: number[] = [];
  let running = true;
  const pingLoop = (async () => {
    while (running) {
      const t0 = performance.now();
      try {
        await callTag.run(
          "ping",
          () => rest(env, "GET", "motion_entitlements?select=user_id&limit=1"),
        );
        const ms = performance.now() - t0;
        pings.push(ms);
        if (ms > PING_MS) {
          events.push(
            `${(t0 - origin).toFixed(0)}ms ping ${ms.toFixed(0)}ms`,
          );
        }
      } catch (error) {
        events.push(`${(t0 - origin).toFixed(0)}ms ping error ${error}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  })();
  return async () => {
    running = false;
    clearInterval(timer);
    await pingLoop;
    const sorted = [...pings].sort((a, b) => a - b);
    return `probes: event-loop lag max ${
      lagMax.toFixed(0)
    } ms, ${lagOver} over ${LAG_MS} ms; local REST ping ${pings.length} reads, p50 ${
      percentile(sorted, 0.5).toFixed(0)
    } ms, p95 ${percentile(sorted, 0.95).toFixed(0)} ms, max ${
      (sorted[sorted.length - 1] ?? 0).toFixed(0)
    } ms${events.length > 0 ? `\n  events: ${events.join(" | ")}` : ""}`;
  };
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

/**
 * Creates a user and seeds its rows. The user is pushed to `created` right
 * after it exists, so a failure while seeding still leaves it in the caller's
 * cleanup list (no leaked test user).
 */
async function seedUser(
  rowCount: number,
  created: TestUser[],
): Promise<TestUser> {
  const user = await createTestUser(env);
  created.push(user);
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

/**
 * Diagnostics only: per request kind (timed calls only) count / p50 / p95 / max;
 * every request over 100 ms (store stub over 200 ms, it takes 100 ms by
 * design); and the request breakdown of the 6 slowest calls, so each stall is
 * attributed to a step. Printed, never asserted.
 */
function requestReport(
  roundStart: number,
  samples: { ms: number; user: number; call: number; at: number }[],
): string {
  const lines: string[] = [];
  const timed = requestLog.filter((r) =>
    r.start >= roundStart && /^u\d+#\d+$/.test(r.tag)
  );
  const kinds = [...new Set(timed.map((r) => r.kind))].sort();
  for (const kind of kinds) {
    const sorted = timed.filter((r) => r.kind === kind).map((r) => r.ms)
      .sort((a, b) => a - b);
    lines.push(
      `  ${kind}: n ${sorted.length}, p50 ${
        percentile(sorted, 0.5).toFixed(0)
      }, p95 ${percentile(sorted, 0.95).toFixed(0)}, max ${
        sorted[sorted.length - 1].toFixed(0)
      } ms`,
    );
  }
  const slow = requestLog.filter((r) =>
    r.start >= roundStart &&
    r.ms > (r.kind.startsWith("store ") ? 200 : 100) && r.tag !== "ping"
  );
  lines.push(`  requests over 100 ms (store over 200 ms): ${slow.length}`);
  for (const r of slow.slice(0, 40)) {
    lines.push(
      `    @${(r.start - roundStart).toFixed(0)}ms ${r.tag} ${r.kind} ${
        r.ms.toFixed(0)
      } ms`,
    );
  }
  for (const s of samples.slice(0, 6)) {
    const tag = `u${s.user}#${s.call}`;
    const steps = requestLog.filter((r) =>
      r.tag === tag && r.start >= roundStart
    ).sort((a, b) => a.start - b.start).map((r) =>
      `${r.kind} +${(r.start - roundStart - s.at).toFixed(0)}/${
        r.ms.toFixed(0)
      }`
    );
    lines.push(
      `  slow call ${tag} ${s.ms.toFixed(0)} ms: ${steps.join(" ; ")}`,
    );
  }
  const untagged =
    requestLog.filter((r) => r.start >= roundStart && r.tag === "untagged")
      .length;
  if (untagged > 0) lines.push(`  untagged requests: ${untagged}`);
  return lines.join("\n");
}

Deno.test(`membership p95 <= ${P95_LIMIT_MS} ms and independent of the row count (store ${STORE_LATENCY_MS} ms)`, async () => {
  const table: string[] = [
    "| rows/user | calls | store lookups/call | p50 ms | p95 ms | max ms |",
    "|---|---|---|---|---|---|",
  ];
  const p95ByRows = new Map<number, number>();
  const loadStart = loadAverage();
  for (const rowCount of ROW_COUNTS) {
    const users: TestUser[] = [];
    let bodyDone = false;
    try {
      for (let i = 0; i < USERS; i++) await seedUser(rowCount, users);
      guard.calls.clear();
      const latencies: number[] = [];
      const samples: { ms: number; user: number; call: number; at: number }[] =
        [];
      requestLog.length = 0;
      const roundStart = performance.now();
      const wallStart = new Date().toISOString().slice(11, 23); // UTC, for the database sampler
      const stopProbes = startProbes(roundStart);
      // allSettled, not all: every worker finishes before the users are deleted
      // (no call against a deleted user), and the first real error is rethrown.
      const outcomes = await Promise.allSettled(users.map(async (user, u) => {
        for (let n = 0; n < CALLS_PER_USER; n++) {
          // outside the timing
          await callTag.run(`stale u${u}#${n}`, () => makeStale(user));
          const at = performance.now() - roundStart;
          const ms = await callTag.run(`u${u}#${n}`, () => timedCall(user));
          latencies.push(ms);
          samples.push({ ms, user: u, call: n, at });
        }
      }));
      console.log(
        `rows ${rowCount} window ${wallStart}Z - ${
          new Date().toISOString().slice(11, 23)
        }Z (UTC); ${await stopProbes()}`,
      );
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") throw outcome.reason;
      }
      latencies.sort((a, b) => a - b);
      // Diagnostics: which calls are the slow ones (cold first calls would show
      // as call 0 of each user; a noisy machine as scattered calls).
      samples.sort((a, b) => b.ms - a.ms);
      console.log(
        `rows ${rowCount} slowest: ${
          samples.slice(0, 6).map((s) =>
            `${s.ms.toFixed(0)}ms(u${s.user}#${s.call}@${s.at.toFixed(0)})`
          ).join(" ")
        }`,
      );
      console.log(
        `rows ${rowCount} requests (headers time):\n${
          requestReport(roundStart, samples)
        }`,
      );
      const calls = USERS * CALLS_PER_USER;
      const totalLookups = guard.calls.get(PLAY) ?? 0;
      const lookups = totalLookups / calls;
      const p95 = percentile(latencies, 0.95);
      p95ByRows.set(rowCount, p95);
      table.push(
        `| ${rowCount} | ${calls} | ${lookups.toFixed(1)} | ${
          percentile(latencies, 0.5).toFixed(0)
        } | ${p95.toFixed(0)} | ${
          latencies[latencies.length - 1].toFixed(0)
        } |`,
      );
      // Every row is stale before every call, so each call asks the store once
      // per stored row: the total is EXACTLY rows x calls. An approximate
      // check would let a few skipped refreshes through (one row: 29 of 60
      // calls), and "at least one" would pass with most rows never seeded.
      if (totalLookups !== rowCount * calls) {
        throw new Error(
          `${rowCount} rows: expected ${
            rowCount * calls
          } store lookups (${rowCount} per call x ${calls} calls), got ${totalLookups} (seeding or the refresh path is broken)`,
        );
      }
      bodyDone = true;
    } finally {
      // Cleanup must not mask the error of the test body: settle every delete.
      // A failed delete leaves a user and rows behind, so when the body itself
      // passed it fails the test (support.ts deleteTestUser throws for that
      // reason); when the body already failed, it is only logged.
      const deletions = await Promise.allSettled(
        users.map((user) => deleteTestUser(env, user)),
      );
      const failed = deletions.filter((d) => d.status === "rejected")
        .map((d) => (d as PromiseRejectedResult).reason);
      for (const reason of failed) {
        console.error(`cleanup: test user not deleted: ${reason}`);
      }
      if (bodyDone && failed.length > 0) {
        throw new AggregateError(failed, "cleanup: test user(s) not deleted");
      }
    }
  }
  console.log(`load average, start: ${loadStart}`);
  console.log(`load average, end:   ${loadAverage()}`);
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
