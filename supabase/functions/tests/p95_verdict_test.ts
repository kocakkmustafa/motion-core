// O2-101 (OST-217): the verdict on constructed runs. No stack needed:
//   deno test supabase/functions/tests/p95_verdict_test.ts
// Every "false positive" below has times that a bare "p95 <= 500 ms" would
// accept; the good example is green.
import {
  type CallSample,
  type ControlSample,
  countMoments,
  judge,
  percentile,
  type Rules,
  type Verdict,
} from "./local/p95_verdict.ts";
import { assertEquals } from "./local/support.ts";

const RULES: Rules = {
  limitMs: 500,
  storeMs: 100,
  controlCalmMs: 150,
  minCalls: 100,
  minPeople: 20,
  minControls: 20,
};

/** 100 calls of 20 people, one every 200 ms, 180 ms each, one lookup each. */
function goodCalls(change: (i: number) => Partial<CallSample> = () => ({})) {
  return Array.from({ length: 100 }, (_, i): CallSample => ({
    person: i % 20,
    account: `account-${i % 20}`,
    session: `session-${i % 20}`,
    start: i * 200,
    ms: 180,
    status: 200,
    active: true,
    allVerified: true,
    lookups: 1,
    expectedLookups: 1,
    ...change(i),
  }));
}

/** Control rounds over the same 20 seconds, one every 160 ms, 150 ms each. */
function goodControls(
  change: (i: number) => Partial<ControlSample> = () => ({}),
) {
  return Array.from({ length: 130 }, (_, i): ControlSample => ({
    start: i * 160,
    ms: 150,
    ok: true,
    ...change(i),
  }));
}

function expectVerdict(
  actual: Verdict,
  verdict: Verdict["verdict"],
  reason = "",
) {
  assertEquals(actual.verdict, verdict, "verdict");
  if (!actual.reasons.join("; ").includes(reason)) {
    throw new Error(`reason "${reason}" not in: ${actual.reasons.join("; ")}`);
  }
}

/** Not a measurement, although the bare number looks fast. */
function expectRejected(actual: Verdict, reason: string) {
  expectVerdict(actual, "NOT_A_MEASUREMENT", reason);
  assertEquals(actual.p95 <= RULES.limitMs, true, "the bare p95 looks fast");
}

Deno.test("O2-101 good example: own sessions, full answers, within the limit", () => {
  const verdict = judge(goodCalls(), goodControls(), RULES);
  expectVerdict(verdict, "FAST");
  assertEquals(verdict.reasons, [], "reasons");
});

Deno.test("O2-101 false positive: only refusals, cached answers or errors", () => {
  const rejected: [string, Partial<CallSample>][] = [
    ["refused", { ms: 20, status: 429, active: false, lookups: 0 }],
    ["cached", { ms: 40, lookups: 0 }],
    ["error", { ms: 15, status: 401, active: false, lookups: 0 }],
    ["error", { ms: 30, status: 503, active: false }],
    ["error", { ms: 30, active: false }],
    ["partial", { ms: 140, expectedLookups: 10 }],
    ["partial", { ms: 140, allVerified: false }],
    // Asked the store, but answered without waiting for it.
    ["early", { ms: 60 }],
  ];
  for (const [kind, change] of rejected) {
    expectRejected(
      judge(goodCalls(() => change), goodControls(), RULES),
      `100 of 100 calls are "${kind}"`,
    );
  }
});

Deno.test("O2-101 false positive: a single refusal among 99 full answers", () => {
  const refusal = { ms: 20, status: 429, active: false, lookups: 0 };
  expectRejected(
    judge(goodCalls((i) => i === 50 ? refusal : {}), goodControls(), RULES),
    '1 of 100 calls are "refused"',
  );
});

Deno.test("O2-101 false positive: nothing to ask the store", () => {
  expectRejected(
    judge(
      goodCalls(() => ({ lookups: 0, expectedLookups: 0 })),
      goodControls(),
      RULES,
    ),
    "no store lookup to make",
  );
});

Deno.test("O2-101 sessions: a shared account or session is not a measurement", () => {
  const shared: Partial<CallSample>[] = [
    { account: "shared", session: "shared" },
    { account: "shared" }, // one account, a session each
    { session: "shared" },
    { session: "" },
  ];
  for (const change of shared) {
    expectRejected(
      judge(goodCalls(() => change), goodControls(), RULES),
      "each needs one of their own",
    );
  }
  // Right totals, wrong pairs: two people swap accounts after 60 calls.
  const swapped = goodCalls((i) =>
    i >= 60 && i % 20 < 2 ? { account: `account-${1 - i % 20}` } : {}
  );
  expectRejected(
    judge(swapped, goodControls(), RULES),
    "each needs one of their own",
  );
});

Deno.test("O2-101 too little: calls, people, control", () => {
  expectRejected(judge([], goodControls(), RULES), "0 calls");
  expectRejected(
    judge(goodCalls().slice(0, 99), goodControls(), RULES),
    "99 calls",
  );
  const threePeople = goodCalls((i) => ({
    person: i % 3,
    account: `account-${i % 3}`,
    session: `session-${i % 3}`,
  }));
  expectRejected(judge(threePeople, goodControls(), RULES), "3 people");
  expectRejected(judge(goodCalls(), [], RULES), "0 control rounds");
  expectRejected(
    judge(goodCalls(), goodControls((i) => ({ ok: i !== 7 })), RULES),
    "1 control rounds failed",
  );
});

Deno.test("O2-101 slow code: over the limit while the control stays calm", () => {
  expectVerdict(
    judge(goodCalls(() => ({ ms: 700 })), goodControls(), RULES),
    "SLOW_CODE",
    "100 of 100 slow calls",
  );
});

Deno.test("O2-101 the edge of the p95: 4 slow calls of 100 pass, 5 do not", () => {
  const slow = (n: number) =>
    judge(
      goodCalls((i) => i % 10 === 0 && i / 10 < n ? { ms: 501 } : {}),
      goodControls(),
      RULES,
    );
  expectVerdict(slow(4), "FAST");
  expectVerdict(slow(5), "SLOW_CODE", "5 of 5 slow calls (5 moments)");
});

// Ten calls in flight during one pause of about 600 ms at 8.0 s.
const pausedCalls = goodCalls((i) =>
  i >= 40 && i < 50 ? { start: 8000 + i, ms: 750 } : {}
);

Deno.test("O2-101 busy computer: a pause that hits calls and control alike", () => {
  expectVerdict(
    judge(
      pausedCalls,
      goodControls((i) => i === 50 ? { ms: 700 } : {}),
      RULES,
    ),
    "BUSY_COMPUTER",
    "0 of 10 slow calls (1 moments)",
  );
});

Deno.test("O2-101 a pause elsewhere, or one too short, does not excuse the code", () => {
  // Round 5 runs at 0.8 s; round 50 at 8.0 s lost 249 ms, 250 are needed.
  for (const [round, ms] of [[5, 700], [50, 399]]) {
    expectVerdict(
      judge(
        pausedCalls,
        goodControls((i) => i === round ? { ms } : {}),
        RULES,
      ),
      "SLOW_CODE",
      "10 of 10 slow calls",
    );
  }
});

Deno.test("O2-101 busy computer: the control alone breaks the limit", () => {
  expectVerdict(
    judge(
      goodCalls(() => ({ ms: 900 })),
      goodControls(() => ({ ms: 650 })),
      RULES,
    ),
    "BUSY_COMPUTER",
    "the control alone has a p95 of 650 ms",
  );
});

Deno.test("O2-101 busy computer: steady load from the first call to the last", () => {
  const steady = (callMs: number) =>
    judge(
      goodCalls(() => ({ ms: callMs })),
      goodControls(() => ({ ms: 400 })),
      RULES,
    );
  // Every round lost 250 ms: that explains 600 ms, but not 800.
  expectVerdict(steady(600), "BUSY_COMPUTER", "0 of 100 slow calls");
  expectVerdict(steady(800), "SLOW_CODE", "100 of 100 slow calls");
});

Deno.test("O2-101 ordinary jitter of the control does not excuse a small miss", () => {
  expectVerdict(
    judge(
      goodCalls(() => ({ ms: 510 })),
      goodControls((i) => i % 3 === 0 ? { ms: 162 } : {}),
      RULES,
    ),
    "SLOW_CODE",
    "100 of 100 slow calls",
  );
});

Deno.test("O2-101 a fast run stays fast on a busy computer", () => {
  expectVerdict(
    judge(
      goodCalls(() => ({ ms: 480 })),
      goodControls(() => ({ ms: 650 })),
      RULES,
    ),
    "FAST",
  );
});

Deno.test("O2-101 helpers: percentile and moments", () => {
  const hundred = Array.from({ length: 100 }, (_, i) => 100 - i);
  assertEquals(percentile(hundred, 0.95), 96, "the 96th of 100");
  assertEquals(percentile([], 0.95), 0, "empty");
  const spans = [[0, 100], [50, 10], [90, 50], [140, 10]]
    .map(([start, ms]) => ({ start, ms }));
  assertEquals(countMoments(spans), 2, "three overlapping, one later");
});
