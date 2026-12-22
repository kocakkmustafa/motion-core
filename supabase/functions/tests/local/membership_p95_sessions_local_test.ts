// O2-101 (OST-217) against the real local stack: the p95 of the membership read
// with one session per simulated person, a control in the same run, and the
// limit of a shared account tested on its own.
//
// Differences from membership_p95_local_test.ts (OST-118), same 500 ms limit:
//   * 20 people with an account and a session each, 5 calls per person and row
//     count (100 calls), instead of 3 people with 20 calls each;
//   * a random pause before every call. Three people without a pause fall into
//     step, so one pause of the computer hits three calls at once and three of
//     60 calls already ARE the p95;
//   * every single call must have done the whole work: 200, member, every
//     stored row verified by one answered store lookup. Refused, cached or
//     failed calls void the run;
//   * a control thread says whether the computer was slow at that moment
//     (p95_control.ts, p95_verdict.ts). Only the verdict FAST is green.
//
// Local numbers of one machine with a stubbed 100 ms store: not a capacity
// figure and not a statement about the live project.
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
import { sharedNow, startControl } from "./p95_control.ts";
import {
  type CallSample,
  describe,
  judge,
  type Rules,
  type Verdict,
} from "./p95_verdict.ts";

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
const ACCOUNT_LIMIT = 90; // check-membership calls per account in 10 minutes
const IN_FLIGHT = 3;
const MAX_PAUSE_MS = 150;
const PEOPLE = 20;
const CALLS_PER_PERSON = 5; // per row count: 15 in all, far below the limit
const ROW_COUNTS = [1, 5, 10];
const RULES: Rules = {
  limitMs: 500,
  storeMs: STORE_LATENCY_MS,
  controlCalmMs: 150,
  minCalls: 100,
  minPeople: 20,
  minControls: 20,
};
// The bad examples are short; their verdict must not come from being short.
const EXAMPLE_PEOPLE = 3;
const EXAMPLE_RULES: Rules = {
  ...RULES,
  minCalls: 30,
  minPeople: EXAMPLE_PEOPLE,
  minControls: 1,
};

const APPS = ["jablab", "lissom", "gravita", "choreia", "ostinato"];
// The asked app's row first: a prefix of N rows is always a valid set.
const ROW_SPECS = [
  ...APPS.map((app) => ({ app_id: app, product_id: `${app}_individual` })),
  ...APPS.map((app) => ({
    app_id: "motion_plus",
    product_id: `${app}_motion_plus`,
  })),
];

type Person = {
  user: TestUser;
  account: string;
  session: string;
  marker: string;
  rows: number;
  lookups: number;
  busy: boolean;
};

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const purchases = new Map<string, { person: Person; productId: string }>();
let storeDown = false;
guard.stub(PLAY, async (url) => {
  const token = decodeURIComponent(url.pathname.split("/").pop() ?? "");
  const purchase = purchases.get(token);
  if (!purchase) return new Response(null, { status: 404 });
  if (storeDown) return new Response(null, { status: 503 });
  await wait(STORE_LATENCY_MS);
  purchase.person.lookups++; // counted when answered, not when asked
  return Response.json({
    subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
    externalAccountIdentifiers: {
      obfuscatedExternalAccountId: purchase.person.marker,
    },
    lineItems: [{
      productId: purchase.productId,
      expiryTime: new Date(Date.now() + 7 * DAY).toISOString(),
      offerDetails: { basePlanId: "monthly" },
    }],
  });
});

/** Account and session id as Auth wrote them into the access token. */
function identity(accessToken: string): { account: string; session: string } {
  const part = accessToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  const claims = JSON.parse(atob(part)) as {
    sub?: string;
    session_id?: string;
  };
  return { account: claims.sub ?? "", session: claims.session_id ?? "" };
}

const staleTime = () => new Date(Date.now() - 2 * 3600 * 1000).toISOString();

/** Adds rows until the person has `count` of them. */
async function growRows(person: Person, count: number): Promise<void> {
  for (const spec of ROW_SPECS.slice(person.rows, count)) {
    const token = `p95-token-${crypto.randomUUID()}`;
    purchases.set(token, { person, productId: spec.product_id });
    await rest(env, "POST", "motion_entitlements", {
      user_id: person.user.id,
      app_id: spec.app_id,
      store: "google",
      product_id: spec.product_id,
      original_transaction_id: token,
      state: "active",
      expires_at: new Date(Date.now() + 7 * DAY).toISOString(),
      verified_at: staleTime(),
    });
    person.rows++;
  }
}

async function stampRows(person: Person, verifiedAt: string): Promise<void> {
  await rest(env, "PATCH", `motion_entitlements?user_id=eq.${person.user.id}`, {
    verified_at: verifiedAt,
  });
}

/** Makes the stored rows too old to answer: the next call asks the store. */
const makeStale = (person: Person) => stampRows(person, staleTime());
/** Verified this moment: the stored rows answer, the store is not asked. */
const makeFresh = (person: Person) =>
  stampRows(person, new Date().toISOString());

function ask(accessToken: string): Promise<Response> {
  return handler(
    new Request("http://127.0.0.1/motion-check-membership", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ appId: "jablab" }),
    }),
  );
}

/** Creates the people, runs the work, deletes every one of them again. */
async function withPeople(
  count: number,
  work: (people: Person[]) => Promise<void>,
): Promise<void> {
  const users: TestUser[] = [];
  let failed = true;
  try {
    const people: Person[] = [];
    for (let i = 0; i < count; i++) {
      const user = await createTestUser(env);
      users.push(user);
      people.push({
        user,
        ...identity(user.accessToken),
        marker: await sha256Hex(user.id.toLowerCase()),
        rows: 0,
        lookups: 0,
        busy: false,
      });
    }
    await work(people);
    failed = false;
  } finally {
    const deleted = await Promise.allSettled(
      users.map((user) => deleteTestUser(env, user)),
    );
    const left = deleted.filter((d) => d.status === "rejected").length;
    if (left > 0) {
      console.error(`cleanup: ${left} test users not deleted`);
      // Never hides the error of the work itself.
      if (!failed) throw new Error(`${left} test users not deleted`);
    }
  }
}

type Measure = {
  label: string;
  people: Person[];
  /** Signs in for the control only; makes no membership call. */
  controlPerson: Person;
  callsPerPerson: number;
  rules: Rules;
  /** Before each call, outside the timing; the default makes the rows stale. */
  prepare?: (person: Person) => Promise<void>;
  /** Stands in for slower code; inside the timing. */
  extraWork?: () => Promise<void>;
};

async function measure(options: Measure): Promise<Verdict> {
  const { people, prepare = makeStale } = options;
  const calls: CallSample[] = [];
  const total = people.length * options.callsPerPerson;
  let next = 0;
  const stopControl = startControl(
    env,
    options.controlPerson.user,
    STORE_LATENCY_MS,
  );
  const worker = async () => {
    while (next < total) {
      const index = next++ % people.length;
      const person = people[index];
      // Lookups are counted per person, so a person makes one call at a time.
      while (person.busy) await wait(5);
      person.busy = true;
      try {
        await wait(Math.random() * MAX_PAUSE_MS);
        await prepare(person);
        const before = person.lookups;
        const start = sharedNow();
        await options.extraWork?.();
        const response = await ask(person.user.accessToken);
        const body = await response.json() as {
          active?: boolean;
          motionPlusTrialAvailable?: boolean;
        };
        calls.push({
          person: index,
          account: person.account,
          session: person.session,
          start,
          ms: sharedNow() - start,
          status: response.status,
          active: body.active === true,
          // Nobody here had a trial, so the function withholds it only when
          // some row could not be verified.
          allVerified: body.motionPlusTrialAvailable === true,
          lookups: person.lookups - before,
          expectedLookups: person.rows,
        });
      } finally {
        person.busy = false;
      }
    }
  };
  const outcomes = await Promise.allSettled(
    Array.from({ length: IN_FLIGHT }, worker),
  );
  const [control] = await Promise.allSettled([stopControl()]);
  for (const outcome of [...outcomes, control]) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
  const controls = control.status === "fulfilled" ? control.value : [];
  const verdict = judge(calls, controls, options.rules);
  console.log(
    `${new Date().toISOString()} ${describe(options.label, verdict)}`,
  );
  return verdict;
}

Deno.test(`O2-101 membership p95 <= ${RULES.limitMs} ms, one session per person, 1, 5 and 10 rows`, async () => {
  await withPeople(PEOPLE + 1, async ([controlPerson, ...people]) => {
    const verdicts: Verdict[] = [];
    for (const rowCount of ROW_COUNTS) {
      for (const person of people) await growRows(person, rowCount);
      verdicts.push(
        await measure({
          label: `rows ${rowCount}`,
          people,
          controlPerson,
          callsPerPerson: CALLS_PER_PERSON,
          rules: RULES,
        }),
      );
    }
    // All row counts are measured and printed before the first one can fail.
    const red = verdicts.flatMap((v, i) =>
      v.verdict === "FAST" ? [] : [describe(`rows ${ROW_COUNTS[i]}`, v)]
    );
    if (red.length > 0) throw new Error(red.join("\n"));
    // Rows are asked in parallel: one after the other would add about 900 ms
    // for ten rows. The median, because a pause of the computer moves it less;
    // what the control lost between the two blocks is the computer's share.
    const [one, , ten] = verdicts.map((v) => v.p50);
    const load = verdicts[2].controlP50 - verdicts[0].controlP50;
    if (ten > one + 3 * STORE_LATENCY_MS + Math.max(0, load)) {
      throw new Error(
        `the median grows with the rows: ${one.toFixed(0)} ms for 1, ${
          ten.toFixed(0)
        } ms for 10`,
      );
    }
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  });
});

Deno.test("O2-101 false positive: a run of real refusals, cached answers or errors is not a measurement", async () => {
  await withPeople(EXAMPLE_PEOPLE + 1, async ([controlPerson, ...people]) => {
    for (const person of people) await growRows(person, 1);
    const example = (
      label: string,
      change: Pick<Measure, "prepare">,
      expected: "refused" | "cached" | "error",
    ) =>
      measure({
        label: `bad example, ${label}`,
        people,
        controlPerson,
        callsPerPerson: 10,
        rules: EXAMPLE_RULES,
        ...change,
      }).then((verdict) => {
        assertEquals(verdict.verdict, "NOT_A_MEASUREMENT", label);
        assertEquals(verdict.kinds[expected], 30, `${label}: answers`);
        assertEquals(
          verdict.reasons,
          [`30 of 30 calls are "${expected}"`],
          `${label}: the only reason`,
        );
      });

    storeDown = true;
    try {
      await example("the store is down", {}, "error");
    } finally {
      storeDown = false;
    }
    await example("stored rows answer", { prepare: makeFresh }, "cached");
    // Use up the limit of each account through the real quota function.
    for (const person of people) {
      let seconds: unknown = 0;
      for (let i = 0; i <= ACCOUNT_LIMIT && seconds === 0; i++) {
        seconds = await rest(env, "POST", "rpc/motion_edge_rate_slot", {
          p_user_id: person.user.id,
          p_endpoint: "check-membership",
          p_limit: ACCOUNT_LIMIT,
          p_window_seconds: 600,
        });
      }
      assertEquals(Number(seconds) > 0, true, "the limit is used up");
    }
    await example("the account limit is used up", {}, "refused");
  });
});

Deno.test("O2-101 slow code is red: 600 ms of extra work per call", async () => {
  await withPeople(EXAMPLE_PEOPLE + 1, async ([controlPerson, ...people]) => {
    for (const person of people) await growRows(person, 1);
    const waits = () => wait(600);
    // Blocks the whole test process; the control thread must not feel it.
    const computes = () => {
      const end = performance.now() + 600;
      while (performance.now() < end);
      return Promise.resolve();
    };
    let calm = false;
    for (
      const [label, extraWork] of [["waits", waits], [
        "computes",
        computes,
      ]] as const
    ) {
      const verdict = await measure({
        label: `bad example, slow code that ${label}`,
        people,
        controlPerson,
        callsPerPerson: 10,
        rules: EXAMPLE_RULES,
        extraWork,
      });
      assertEquals(verdict.kinds.full, 30, "every call did the whole work");
      // On a very busy computer the name may be BUSY_COMPUTER; never a pass.
      const red = ["SLOW_CODE", "BUSY_COMPUTER"].includes(verdict.verdict);
      assertEquals(red, true, `${label}: red, not ${verdict.verdict}`);
      // The control runs apart: in the test's own thread its rounds would wait
      // for the 600 ms blocks. Only a computer that was calm during "waits",
      // which blocks nothing, can show the difference.
      if (label === "computes" && calm) {
        assertEquals(verdict.controlP50 < 600, true, "the control runs apart");
      }
      calm = verdict.verdict === "SLOW_CODE";
    }
  });
});

/** Another device of the same account: a new session, the same person. */
async function signInAgain(user: TestUser): Promise<string> {
  const response = await fetch(
    `${env.apiUrl}/auth/v1/token?grant_type=password`,
    {
      method: "POST",
      headers: { apikey: env.anonKey, "Content-Type": "application/json" },
      body: JSON.stringify({ email: user.email, password: user.password }),
    },
  );
  assertEquals(response.status, 200, "second sign-in");
  const { access_token } = await response.json() as { access_token: string };
  return access_token;
}

// No time is taken here: this is about who may ask, not how long it takes.
Deno.test(`O2-101 shared account: its sessions share one limit of ${ACCOUNT_LIMIT}, other people keep theirs`, async () => {
  await withPeople(2, async ([shared, other]) => {
    for (const person of [shared, other]) await growRows(person, 1);
    const tokens = [
      shared.user.accessToken,
      await signInAgain(shared.user),
      await signInAgain(shared.user),
    ];
    const ids = tokens.map(identity);
    assertEquals(new Set(ids.map((id) => id.account)).size, 1, "accounts");
    assertEquals(new Set(ids.map((id) => id.session)).size, 3, "sessions");

    // Rows verified this moment: whether the store is asked plays no part.
    await makeFresh(shared);
    for (let i = 0; i < ACCOUNT_LIMIT; i++) {
      const response = await ask(tokens[i % tokens.length]);
      const body = await response.json() as { active?: boolean };
      assertEquals(
        [response.status, body.active],
        [200, true],
        `call ${i + 1} of the account`,
      );
    }
    for (const token of tokens) {
      const response = await ask(token);
      assertEquals(
        [response.status, await response.json()],
        [429, { error: "rate_limited" }],
        "every session after the limit",
      );
      const seconds = Number(response.headers.get("Retry-After"));
      assertEquals(seconds >= 1 && seconds <= 600, true, "Retry-After");
    }
    assertEquals(
      await rest(
        env,
        "GET",
        `motion_edge_rate_limits?user_id=eq.${shared.user.id}&select=endpoint,count`,
      ),
      [{ endpoint: "check-membership", count: ACCOUNT_LIMIT }],
      "one counter for the account, not one per session",
    );
    const response = await ask(other.user.accessToken);
    await response.body?.cancel();
    assertEquals(response.status, 200, "another person at the same time");
  });
});
