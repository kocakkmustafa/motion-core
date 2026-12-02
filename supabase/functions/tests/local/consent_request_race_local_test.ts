// OST-053 against the REAL local stack: the 13+ `request` claims the account
// row before the mail, so parallel requests for one teen send ONE mail, and a
// global and a per-address day cap guard the mail. Nothing here can reach a
// remote project (support.ts: loopback only, fetch guard).
//   * N = 5 and N = 20 parallel requests -> 1 mail, 1 pending row, counter 1;
//   * the global day key at cap-1 -> one more mail, then 429 daily_limit;
//   * one address at its cap -> 429 daily_limit, another address is free;
//   * a mail that cannot be sent leaves the row as it was before the request.
// The tests clean up the counter rows they touch (a live stack can be reused).
import {
  assertEquals,
  createTestUser,
  deleteTestUser,
  FakeSmtp,
  installFetchGuard,
  loadHandler,
  localEnv,
  rest,
  type TestUser,
  useHandlerEnv,
} from "./support.ts";

const env = localEnv();
useHandlerEnv(env);
const smtp = new FakeSmtp();
Deno.env.set("MOTION_SMTP_HOST", "127.0.0.1");
Deno.env.set("MOTION_SMTP_PORT", String(smtp.port));
Deno.env.set("MOTION_SMTP_TLS", "none");
Deno.env.set("MOTION_SMTP_USER", "consent@example.invalid");
Deno.env.set("MOTION_SMTP_PASSWORD", "fixture-app-password");
Deno.env.set("MOTION_MAIL_FROM", "Motion <no-reply@example.invalid>");
Deno.env.set("MOTION_CONSENT_PAGE_URL", "https://example.invalid/consent");
const guard = installFetchGuard();
const handler = await loadHandler(
  () => import("../../motion-parental-consent/index.ts"),
);

const ADDRESS = "203.0.113.77"; // documentation range (RFC 5737)
const OTHER_ADDRESS = "203.0.113.78";
const GLOBAL_CAP = 300;
const ADDRESS_CAP = 20;

function utcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

function yearMonth(yearsAgo: number, extraMonths = 0): string {
  const now = new Date();
  const total = now.getUTCFullYear() * 12 + now.getUTCMonth() -
    (yearsAgo * 12 + extraMonths);
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  return `${year}-${String(month).padStart(2, "0")}`;
}

function newTeen(): Promise<TestUser> {
  return createTestUser(env, {
    age: { birthYearMonth: yearMonth(14, 2), country: "DE" },
  });
}

function requestConsent(
  teen: TestUser,
  headers: Record<string, string> = {},
): Promise<Response> {
  return handler(
    new Request("http://127.0.0.1/motion-parental-consent", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${teen.accessToken}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify({
        action: "request",
        parentEmail: `parent-${
          crypto.randomUUID().slice(0, 8)
        }@example.invalid`,
        locale: "en",
      }),
    }),
  );
}

type ConsentRow = {
  status: string;
  token_digest: string | null;
  requested_at: string;
  requests_today: number;
};

/** Every column of the account row (support.ts `rest`, select=*). */
async function wholeRow(teen: TestUser): Promise<Record<string, unknown>> {
  const rows = await rest(
    env,
    "GET",
    `motion_parental_consents?user_id=eq.${teen.id}&select=*`,
  ) as Record<string, unknown>[];
  assertEquals(rows.length, 1, "one account row");
  return rows[0];
}

async function consentRows(teen: TestUser): Promise<ConsentRow[]> {
  return await rest(
    env,
    "GET",
    `motion_parental_consents?user_id=eq.${teen.id}` +
      `&select=status,token_digest,requested_at,requests_today`,
  ) as ConsentRow[];
}

async function counter(key: string): Promise<number> {
  const rows = await rest(
    env,
    "GET",
    `motion_consent_mail_counters?counter_key=eq.${key}&day=eq.${utcDay()}` +
      `&select=count`,
  ) as { count: number }[];
  return rows[0]?.count ?? 0;
}

async function clearCounter(filter: string): Promise<void> {
  await rest(env, "DELETE", `motion_consent_mail_counters?${filter}`);
}

async function setGlobalCounter(count: number): Promise<void> {
  await clearCounter(`counter_key=eq.g:${utcDay()}`);
  if (count > 0) {
    await rest(env, "POST", "motion_consent_mail_counters", {
      counter_key: `g:${utcDay()}`,
      day: utcDay(),
      count,
    });
  }
}

/** PATCH as service_role (support.ts `rest` has no PATCH). */
async function patchConsent(
  teen: TestUser,
  values: Record<string, unknown>,
): Promise<void> {
  const response = await fetch(
    `${env.apiUrl}/rest/v1/motion_parental_consents?user_id=eq.${teen.id}`,
    {
      method: "PATCH",
      headers: {
        apikey: env.serviceKey,
        Authorization: `Bearer ${env.serviceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(values),
    },
  );
  await response.body?.cancel();
  if (response.status >= 300) {
    throw new Error(`consent PATCH failed: HTTP ${response.status}`);
  }
}

async function parallelRequests(n: number) {
  smtp.options = { delayMs: 300 }; // keep every send in flight together
  const teen = await newTeen();
  try {
    const globalBefore = await counter(`g:${utcDay()}`);
    const mailsBefore = smtp.mails.length;
    const responses = await Promise.all(
      Array.from({ length: n }, () => requestConsent(teen)),
    );
    const statuses = responses.map((r) => r.status).sort();
    assertEquals(
      statuses,
      [200, ...Array(n - 1).fill(429)],
      `statuses for ${n} parallel requests`,
    );
    for (const r of responses.filter((x) => x.status === 429)) {
      assertEquals(await r.json(), { error: "too_soon" }, "loser body");
    }
    assertEquals(smtp.mails.length - mailsBefore, 1, `mails for N=${n}`);
    const rows = await consentRows(teen);
    assertEquals(rows.length, 1, "consent rows");
    assertEquals(rows[0].status, "pending", "row status");
    assertEquals(rows[0].requests_today, 1, "requests_today");
    assertEquals(
      (await counter(`g:${utcDay()}`)) - globalBefore,
      1,
      "the losers returned their global slot",
    );
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    smtp.options = {};
    await deleteTestUser(env, teen);
  }
}

Deno.test("consent request race: 5 parallel requests -> 1 mail, 1 pending row, counter 1", () =>
  parallelRequests(5));

Deno.test("consent request race: 20 parallel requests -> 1 mail, 1 pending row, counter 1", () =>
  parallelRequests(20));

Deno.test("consent request caps: global key at cap-1 -> one more mail, then 429 daily_limit", async () => {
  const first = await newTeen();
  const second = await newTeen();
  try {
    await setGlobalCounter(GLOBAL_CAP - 1);
    const before = smtp.mails.length;
    const ok = await requestConsent(first);
    assertEquals(ok.status, 200, "the last slot of the day");
    await ok.body?.cancel();
    const refused = await requestConsent(second);
    assertEquals(refused.status, 429, "the 301st mail of the day");
    assertEquals(await refused.json(), { error: "daily_limit" }, "body");
    assertEquals(smtp.mails.length - before, 1, "only one mail went out");
    assertEquals((await consentRows(second)).length, 0, "no claim was made");
    assertEquals(await counter(`g:${utcDay()}`), GLOBAL_CAP, "cap not passed");
  } finally {
    await setGlobalCounter(0);
    await deleteTestUser(env, first);
    await deleteTestUser(env, second);
  }
});

Deno.test("consent request caps: one address is capped at 20 a day, another address is free", async () => {
  const teens: TestUser[] = [];
  try {
    await setGlobalCounter(0);
    await clearCounter("counter_key=like.i:*");
    const before = smtp.mails.length;
    for (let i = 0; i < ADDRESS_CAP; i++) {
      const teen = await newTeen();
      teens.push(teen);
      const r = await requestConsent(teen, { "cf-connecting-ip": ADDRESS });
      assertEquals(r.status, 200, `request ${i + 1} from the address`);
      await r.body?.cancel();
    }
    const over = await newTeen();
    teens.push(over);
    const refused = await requestConsent(over, {
      "cf-connecting-ip": ADDRESS,
    });
    assertEquals(refused.status, 429, "21st request from one address");
    assertEquals(await refused.json(), { error: "daily_limit" }, "body");
    assertEquals(smtp.mails.length - before, ADDRESS_CAP, "mails");
    assertEquals((await consentRows(over)).length, 0, "no claim was made");
    assertEquals(
      await counter(`g:${utcDay()}`),
      ADDRESS_CAP,
      "the refused request returned its global slot",
    );
    const free = await requestConsent(over, {
      "cf-connecting-ip": OTHER_ADDRESS,
    });
    assertEquals(free.status, 200, "another address is not affected");
    await free.body?.cancel();
  } finally {
    await clearCounter("counter_key=like.i:*");
    await setGlobalCounter(0);
    for (const teen of teens) await deleteTestUser(env, teen);
  }
});

Deno.test("consent request rollback: a mail that cannot be sent restores the row and the slots", async () => {
  const teen = await newTeen();
  try {
    await setGlobalCounter(0);
    // 1) No row before: the failed mail leaves no row at all (as if the
    //    request never happened) and no count.
    smtp.options = { authReply: "535 5.7.8 bad credentials" };
    const failed = await requestConsent(teen);
    assertEquals(failed.status, 503, "mail unavailable");
    assertEquals(await failed.json(), { error: "mail_unavailable" }, "body");
    let rows = await consentRows(teen);
    assertEquals(rows.length, 0, "no row is left");
    assertEquals(await counter(`g:${utcDay()}`), 0, "global slot back");

    // 2) A delivered mail, then an old pending link, then a failed resend.
    smtp.options = {};
    const ok = await requestConsent(teen);
    assertEquals(ok.status, 200, "mail works again, at once");
    await ok.body?.cancel();
    const sent = (await consentRows(teen))[0];
    await patchConsent(teen, {
      requested_at: new Date(Date.now() - 20 * 60_000).toISOString(),
    });
    const aged = await wholeRow(teen);
    smtp.options = { authReply: "535 5.7.8 bad credentials" };
    const resend = await requestConsent(teen);
    assertEquals(resend.status, 503, "failed resend");
    await resend.body?.cancel();
    const back = await wholeRow(teen);
    assertEquals(back.token_digest, sent.token_digest, "old link is valid");
    assertEquals(back, aged, "every column is back to its value before");
    assertEquals(await counter(`g:${utcDay()}`), 1, "only the delivered mail");
    rows = await consentRows(teen);
    assertEquals(rows.length, 1, "still one row");
  } finally {
    smtp.options = {};
    await setGlobalCounter(0);
    await deleteTestUser(env, teen);
  }
});

// Closing the listener cancels its pending accept(), which Deno's resource and
// op sanitizers would report as a leak of the very server this test shuts
// down on purpose; every other test above keeps both sanitizers on.
Deno.test({
  name: "consent request race: fake SMTP closed",
  fn: () => smtp.close(),
  sanitizeOps: false,
  sanitizeResources: false,
});
