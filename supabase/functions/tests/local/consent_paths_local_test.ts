// O2-041 against the REAL local stack (support.ts: loopback only, fetch guard,
// loopback fake SMTP; no mail leaves the machine). The account path (13+
// `request`) and the device path (`request_device`) are proven separately:
//   * parallel requests send exactly one mail (account path: see
//     consent_request_race_local_test.ts; device path: here);
//   * every daily ceiling holds under parallel requests;
//   * a link that cannot be used (unknown, expired, used, replaced) gives one
//     neutral answer and changes no row; parallel decisions: one takes effect.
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
import { parentDigest } from "../../_shared/motion_parent_address.ts";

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

type Row = Record<string, unknown>;

const GLOBAL_CAP = 300;
const ADDRESS = "203.0.113.90"; // documentation range (RFC 5737)
const COUNTERS = "motion_consent_mail_counters";
const ACCOUNTS = "motion_parental_consents";
const DEVICES = "motion_device_consents";

const utcDay = () => new Date().toISOString().slice(0, 10);
const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();
const newParent = () =>
  `parent-${crypto.randomUUID().slice(0, 8)}@example.invalid`;
const newDevice = () => crypto.randomUUID() + crypto.randomUUID();

async function sha256(value: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newTeen(): Promise<TestUser> {
  const year = new Date().getUTCFullYear() - 14;
  return createTestUser(env, {
    age: { birthYearMonth: `${year}-01`, country: "DE" },
  });
}

function post(
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return handler(
    new Request("http://127.0.0.1/motion-parental-consent", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

function requestAccount(
  teen: TestUser,
  headers: Record<string, string> = {},
  parentEmail = newParent(),
): Promise<Response> {
  return post(
    { action: "request", parentEmail, locale: "en" },
    { Authorization: `Bearer ${teen.accessToken}`, ...headers },
  );
}

function requestDevice(
  deviceToken: string,
  parentEmail = newParent(),
  headers: Record<string, string> = {},
): Promise<Response> {
  return post(
    { action: "request_device", deviceToken, parentEmail, locale: "en" },
    headers,
  );
}

async function get(path: string): Promise<Row[]> {
  return await rest(env, "GET", path) as Row[];
}

async function count(key: string): Promise<number> {
  const rows = await get(
    `${COUNTERS}?counter_key=eq.${key}&day=eq.${utcDay()}&select=count`,
  );
  return Number(rows[0]?.count ?? 0);
}

const globalKey = () => `g:${utcDay()}`;

/** Every counter and every device row goes: the stack is disposable. */
async function clean(teens: TestUser[] = []): Promise<void> {
  smtp.options = {};
  Deno.env.delete("MOTION_CONSENT_ADDRESS_CAP");
  Deno.env.delete("MOTION_CONSENT_DIGEST_KEY");
  Deno.env.delete("MOTION_CONSENT_DIGEST_KEY_PREVIOUS");
  Deno.env.delete("MOTION_CONSENT_REFUSAL");
  await rest(env, "DELETE", `${COUNTERS}?counter_key=neq.none`);
  await rest(env, "DELETE", `${DEVICES}?device_token_digest=neq.none`);
  for (const teen of teens) await deleteTestUser(env, teen);
}

/** A clean start where today's counter of `key` already holds `value`. */
async function startAt(key: string, value: number): Promise<void> {
  await clean();
  await rest(env, "POST", COUNTERS, {
    counter_key: key,
    day: utcDay(),
    count: value,
  });
}

/** Sorted "status error" of parallel answers, e.g. "200", "429 daily_limit". */
async function answers(calls: Promise<Response>[]): Promise<string[]> {
  const seen = (await Promise.all(calls)).map(async (response) => {
    const body = await response.json() as { error?: string };
    return `${response.status}${body.error ? ` ${body.error}` : ""}`;
  });
  return (await Promise.all(seen)).sort();
}

const expected = (ok: number, refused: number, error: string) => [
  ...Array(ok).fill("200"),
  ...Array(refused).fill(`429 ${error}`),
];

function lastLink(): string {
  return /#token=([A-Za-z0-9_-]+)/.exec(smtp.mails.at(-1)!.text)![1];
}

/** One delivered request; returns the link of its mail. */
async function linkOf(call: Promise<Response>): Promise<string> {
  assertEquals(await answers([call]), ["200"], "a delivered request");
  return lastLink();
}

// ------------------------------------------------------------- account path

Deno.test("account path: the global ceiling holds under parallel requests", async () => {
  const teens = await Promise.all(Array.from({ length: 10 }, newTeen));
  try {
    await startAt(globalKey(), GLOBAL_CAP - 3);
    smtp.options = { delayMs: 200 };
    const before = smtp.mails.length;
    const seen = await answers(teens.map((teen) => requestAccount(teen)));
    assertEquals(seen, expected(3, 7, "daily_limit"), "answers");
    assertEquals(smtp.mails.length - before, 3, "mails");
    assertEquals(await count(globalKey()), GLOBAL_CAP, "global counter");
    const ids = teens.map((teen) => teen.id).join(",");
    const rows = await get(`${ACCOUNTS}?user_id=in.(${ids})&select=status`);
    assertEquals(rows.length, 3, "a refused request leaves no row");
  } finally {
    await clean(teens);
  }
});

Deno.test("account path: the address ceiling holds under parallel requests", async () => {
  const teens = await Promise.all(Array.from({ length: 10 }, newTeen));
  try {
    await clean();
    Deno.env.set("MOTION_CONSENT_ADDRESS_CAP", "4");
    smtp.options = { delayMs: 200 };
    const before = smtp.mails.length;
    const seen = await answers(
      teens.map((teen) =>
        requestAccount(teen, { "cf-connecting-ip": ADDRESS })
      ),
    );
    assertEquals(seen, expected(4, 6, "daily_limit"), "answers");
    assertEquals(smtp.mails.length - before, 4, "mails");
    assertEquals(await count(globalKey()), 4, "refused slots went back");
  } finally {
    await clean(teens);
  }
});

Deno.test("account path: five mails a day for one account, also under parallel requests", async () => {
  const teen = await newTeen();
  try {
    await clean();
    const before = smtp.mails.length;
    for (let mail = 1; mail <= 5; mail++) {
      const seen = await answers(
        Array.from({ length: 6 }, () => requestAccount(teen)),
      );
      assertEquals(seen, expected(1, 5, "too_soon"), `round ${mail}`);
      await rest(env, "PATCH", `${ACCOUNTS}?user_id=eq.${teen.id}`, {
        requested_at: ago(11),
      });
    }
    const seen = await answers(
      Array.from({ length: 6 }, () => requestAccount(teen)),
    );
    assertEquals(seen, expected(0, 6, "daily_limit"), "sixth round");
    assertEquals(smtp.mails.length - before, 5, "mails");
    assertEquals(await count(globalKey()), 5, "global counter");
  } finally {
    await clean([teen]);
  }
});

Deno.test("account path: five mails a day for one parent address, also under parallel requests and with devices", async () => {
  const teens = await Promise.all(Array.from({ length: 9 }, newTeen));
  try {
    await clean();
    const parent = newParent();
    const key = `p:${await parentDigest(env.serviceKey, parent)}`;
    const before = smtp.mails.length;
    await linkOf(requestDevice(newDevice(), parent));
    await linkOf(requestDevice(newDevice(), parent));
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString()
      .slice(0, 10);
    for (const family of ["p", "i", "g"]) {
      await rest(env, "POST", COUNTERS, {
        counter_key: `${family}:old`,
        day: old,
        count: 1,
      });
    }
    smtp.options = { delayMs: 200 };
    const spellings = [parent, parent.toUpperCase(), ` ${parent} `];
    const seen = await answers(
      teens.map((teen, n) => requestAccount(teen, {}, spellings[n % 3])),
    );
    assertEquals(seen, expected(3, 6, "daily_limit"), "answers");
    assertEquals(smtp.mails.length - before, 5, "mails");
    assertEquals(await count(key), 5, "parent counter");
    assertEquals(await count(globalKey()), 5, "refused slots went back");
    const ids = teens.map((teen) => teen.id).join(",");
    const rows = await get(`${ACCOUNTS}?user_id=in.(${ids})&select=status`);
    assertEquals(rows.length, 3, "a refused request leaves no row");
    const left = await get(
      `${COUNTERS}?day=eq.${old}&select=counter_key&order=counter_key`,
    );
    assertEquals(left.map((r) => r.counter_key), ["g:old"], "old days");
    await decide(lastLink(), "approve");
    assertEquals(await count(key), 0, "an approval removes the counter");
  } finally {
    await clean(teens);
  }
});

// -------------------------------------------------------------- device path

for (const n of [5, 20]) {
  Deno.test(`device path: ${n} parallel requests of one device send one mail`, async () => {
    const device = newDevice();
    const parent = newParent();
    try {
      await clean();
      smtp.options = { delayMs: 300 };
      const before = smtp.mails.length;
      const seen = await answers(
        Array.from({ length: n }, () => requestDevice(device, parent)),
      );
      assertEquals(seen, expected(1, n - 1, "too_soon"), "answers");
      assertEquals(smtp.mails.length - before, 1, "mails");
      const digest = await sha256(device);
      const rows = await get(`${DEVICES}?device_token_digest=eq.${digest}`);
      assertEquals(rows.length, 1, "rows");
      assertEquals(rows[0].status, "pending", "status");
      const parentKey = `p:${await parentDigest(env.serviceKey, parent)}`;
      for (const key of [globalKey(), `d:${digest}`, parentKey]) {
        assertEquals(await count(key), 1, `counter ${key.slice(0, 2)}`);
      }
    } finally {
      await clean();
    }
  });
}

Deno.test("device path: the global ceiling holds under parallel requests", async () => {
  try {
    await startAt(globalKey(), GLOBAL_CAP - 3);
    smtp.options = { delayMs: 200 };
    const before = smtp.mails.length;
    const seen = await answers(
      Array.from({ length: 12 }, () => requestDevice(newDevice())),
    );
    assertEquals(seen, expected(3, 9, "daily_limit"), "answers");
    assertEquals(smtp.mails.length - before, 3, "mails");
    assertEquals(await count(globalKey()), GLOBAL_CAP, "global counter");
    assertEquals((await get(DEVICES)).length, 3, "refused claims rolled back");
  } finally {
    await clean();
  }
});

Deno.test("device path: the address ceiling holds under parallel requests", async () => {
  const from = { "cf-connecting-ip": ADDRESS };
  try {
    await clean();
    Deno.env.set("MOTION_CONSENT_ADDRESS_CAP", "4");
    smtp.options = { delayMs: 200 };
    const before = smtp.mails.length;
    const seen = await answers(
      Array.from(
        { length: 12 },
        () => requestDevice(newDevice(), newParent(), from),
      ),
    );
    assertEquals(seen, expected(4, 8, "daily_limit"), "answers");
    assertEquals(smtp.mails.length - before, 4, "mails");
    assertEquals(await count(globalKey()), 4, "global counter");
  } finally {
    await clean();
  }
});

Deno.test("device path: five mails a day for one parent address", async () => {
  try {
    await clean();
    const before = smtp.mails.length;
    const parent = newParent();
    const spellings = [parent, parent.toUpperCase(), ` ${parent} `];
    const seen = await answers(
      Array.from(
        { length: 12 },
        (_, n) => requestDevice(newDevice(), spellings[n % 3]),
      ),
    );
    assertEquals(seen, expected(5, 7, "daily_limit"), "answers");
    assertEquals(smtp.mails.length - before, 5, "mails");
    const digest = await parentDigest(env.serviceKey, parent);
    assertEquals(await count(`p:${digest}`), 5, "counter");
  } finally {
    await clean();
  }
});

Deno.test("device path: five mails a day for one device, whatever the parent address", async () => {
  const device = newDevice();
  const digest = await sha256(device);
  try {
    await startAt(`d:${digest}`, 4);
    const before = smtp.mails.length;
    const last = await answers(
      Array.from({ length: 6 }, () => requestDevice(device)),
    );
    assertEquals(last, expected(1, 5, "too_soon"), "the fifth mail");
    await rest(env, "PATCH", `${DEVICES}?device_token_digest=eq.${digest}`, {
      requested_at: ago(11),
    });
    const over = await answers(
      Array.from({ length: 6 }, () => requestDevice(device)),
    );
    assertEquals(over, expected(0, 6, "daily_limit"), "the sixth mail");
    assertEquals(smtp.mails.length - before, 1, "mails");
    assertEquals(await count(`d:${digest}`), 5, "counter");
  } finally {
    await clean();
  }
});

Deno.test("both paths together: one shared global ceiling under parallel requests", async () => {
  const teens = await Promise.all(Array.from({ length: 6 }, newTeen));
  try {
    await startAt(globalKey(), GLOBAL_CAP - 4);
    smtp.options = { delayMs: 200 };
    const before = smtp.mails.length;
    const seen = await answers([
      ...teens.map((teen) => requestAccount(teen)),
      ...teens.map(() => requestDevice(newDevice())),
    ]);
    assertEquals(seen, expected(4, 8, "daily_limit"), "answers");
    assertEquals(smtp.mails.length - before, 4, "mails");
    assertEquals(await count(globalKey()), GLOBAL_CAP, "global counter");
  } finally {
    await clean(teens);
  }
});

// -------------------------------------------------------------------- links

/** view, approve and deny: one answer, and no row or mail changes. */
async function expectDead(label: string, token: string): Promise<void> {
  const world = async () =>
    JSON.stringify([
      await get(`${ACCOUNTS}?select=*&order=user_id`),
      await get(`${DEVICES}?select=*&order=device_token_digest`),
      await get("motion_consent_decisions?select=*&order=id"),
      await get(`${COUNTERS}?select=*&order=counter_key`),
      smtp.mails.length,
    ]);
  const before = await world();
  for (
    const body of [
      { action: "view", token },
      { action: "decide", token, decision: "approve" },
      { action: "decide", token, decision: "deny" },
    ]
  ) {
    const response = await post(body);
    assertEquals(
      [response.status, await response.text()],
      [410, '{"status":"expired"}'],
      `${label}: ${body.action} ${body.decision ?? ""}`,
    );
  }
  assertEquals(await world(), before, `${label}: nothing changed`);
}

async function decide(token: string, decision: string): Promise<void> {
  const response = await post({ action: "decide", token, decision });
  assertEquals(response.status, 200, decision);
  await response.body?.cancel();
}

async function userExists(teen: TestUser): Promise<boolean> {
  const response = await fetch(`${env.apiUrl}/auth/v1/admin/users/${teen.id}`, {
    headers: {
      apikey: env.serviceKey,
      Authorization: `Bearer ${env.serviceKey}`,
    },
  });
  await response.body?.cancel();
  return response.status === 200;
}

Deno.test("account path: an unknown, expired, replaced or used link is dead and changes nothing", async () => {
  const [teen, other] = [await newTeen(), await newTeen()];
  const row = `${ACCOUNTS}?user_id=eq.${teen.id}`;
  try {
    await clean();
    const first = await linkOf(requestAccount(teen));
    await expectDead("unknown", "x".repeat(43));
    const [{ expires_at }] = await get(row);
    await rest(env, "PATCH", row, { expires_at: ago(1) });
    await expectDead("expired", first);
    await rest(env, "PATCH", row, { expires_at, requested_at: ago(11) });
    const second = await linkOf(requestAccount(teen));
    await expectDead("replaced", first);
    await decide(second, "approve");
    await expectDead("approved", second);
    assertEquals(await userExists(teen), true, "the account is kept");

    const denied = await linkOf(requestAccount(other));
    await decide(denied, "deny");
    assertEquals(await userExists(other), false, "the account is gone");
    await expectDead("denied", denied);
  } finally {
    await clean([teen, other]);
  }
});

Deno.test("device path: an unknown, expired, replaced or used link is dead and changes nothing", async () => {
  const device = newDevice();
  const row = `${DEVICES}?device_token_digest=eq.${await sha256(device)}`;
  try {
    await clean();
    const first = await linkOf(requestDevice(device));
    await expectDead("unknown", "x".repeat(43));
    const [{ expires_at }] = await get(row);
    await rest(env, "PATCH", row, { expires_at: ago(1) });
    await expectDead("expired", first);
    await rest(env, "PATCH", row, { expires_at, requested_at: ago(11) });
    const second = await linkOf(requestDevice(device));
    await expectDead("replaced", first);
    await decide(second, "approve");
    await expectDead("approved", second);

    const denied = await linkOf(requestDevice(newDevice()));
    await decide(denied, "deny");
    await expectDead("denied", denied);
  } finally {
    await clean();
  }
});

Deno.test("account path: a denial cut off before the delete takes no new request and is finished by the same link", async () => {
  const teen = await newTeen();
  const row = `${ACCOUNTS}?user_id=eq.${teen.id}`;
  try {
    await clean();
    const token = await linkOf(requestAccount(teen));
    await rest(env, "PATCH", row, { status: "denied", decided_at: ago(0) });
    const request = await requestAccount(teen);
    assertEquals(
      [request.status, (await request.json()).error],
      [429, "too_soon"],
      "no new request during a denial",
    );
    const approve = await post({
      action: "decide",
      token,
      decision: "approve",
    });
    assertEquals(approve.status, 410, "no approval after a denial");
    await approve.body?.cancel();
    assertEquals(await userExists(teen), true, "not deleted yet");
    const view = await post({ action: "view", token });
    assertEquals(view.status, 200, "the parent can come back to it");
    await view.body?.cancel();
    // Twice at once: whatever Auth tells the slower one, the denial is done.
    const both = await Promise.all(
      [1, 2].map(() => post({ action: "decide", token, decision: "deny" })),
    );
    await Promise.all(both.map((r) => r.body?.cancel()));
    assertEquals(both.some((r) => r.status === 200), true, "finished");
    assertEquals(await userExists(teen), false, "the account is gone");
    await expectDead("finished", token);
  } finally {
    await clean([teen]);
  }
});

// O2-056, decision 18: MOTION_CONSENT_REFUSAL=keep, from the mail to the
// open session. Everything above runs with the switch off.
Deno.test("O2-056: a kept refusal and a withdrawal restrict the open session at once and delete nothing", async () => {
  const teens = [await newTeen(), await newTeen()];
  const rights = (teen: TestUser) =>
    get(`motion_entitlements?user_id=eq.${teen.id}&order=app_id`);
  try {
    await clean();
    Deno.env.set("MOTION_CONSENT_REFUSAL", "keep");
    for (const [n, teen] of teens.entries()) {
      const row = `${ACCOUNTS}?user_id=eq.${teen.id}`;
      await rest(
        env,
        "POST",
        "motion_entitlements",
        ["ostinato", "lissom"].map((app_id) => ({
          user_id: teen.id,
          app_id,
          store: "apple",
          product_id: "p",
          original_transaction_id: `${teen.id}-${app_id}`,
          state: "active",
          expires_at: new Date(Date.now() + 1e9).toISOString(),
          verified_at: ago(1),
        })),
      );
      const paid = await rights(teen);
      const token = await linkOf(requestAccount(teen));
      assertEquals(
        smtp.mails.at(-1)!.text.includes("this does not delete the account"),
        true,
        "the mail says what a refusal does",
      );
      if (n === 0) {
        await decide(token, "deny");
        await expectDead("a kept refusal", token);
      } else {
        await decide(token, "approve");
        const back = await post({ action: "withdraw", token });
        assertEquals(back.status, 200, "withdrawn");
        await back.body?.cancel();
      }
      const [stored] = await get(row);
      assertEquals(
        [stored.status, stored.token_digest, stored.parent_email_digest],
        [n === 0 ? "denied" : "withdrawn", null, null],
        "the row",
      );
      // The session the teen already had: the next write is refused.
      const write = await fetch(`${env.apiUrl}/rest/v1/motion_profiles`, {
        method: "POST",
        headers: {
          apikey: env.anonKey,
          Authorization: `Bearer ${teen.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ user_id: teen.id, display_name: "Teen" }),
      });
      await write.body?.cancel();
      assertEquals(write.status, 403, "restricted at once");
      const again = await requestAccount(teen);
      assertEquals(
        [again.status, (await again.json()).error],
        [409, "already_decided"],
        "final",
      );
      assertEquals(await userExists(teen), true, "the account stays");
      assertEquals(await rights(teen), paid, "the rights of both apps stay");
    }
  } finally {
    await clean(teens);
  }
});

Deno.test("O2-056: a kept refusal and a new request at the same moment: the refusal is never lost", async () => {
  await clean();
  for (let round = 0; round < 8; round++) {
    const teen = await newTeen();
    const row = `${ACCOUNTS}?user_id=eq.${teen.id}`;
    try {
      Deno.env.set("MOTION_CONSENT_REFUSAL", "keep");
      const token = await linkOf(requestAccount(teen));
      await rest(env, "PATCH", row, { requested_at: ago(11) });
      const calls = [
        () => post({ action: "decide", token, decision: "deny" }),
        () => requestAccount(teen),
      ];
      const order = round % 2 === 0 ? [0, 1] : [1, 0];
      const both = await Promise.all(order.map((n) => calls[n]()));
      await Promise.all(both.map((r) => r.body?.cancel()));
      const deny = both[order.indexOf(0)].status;
      const request = both[order.indexOf(1)].status;
      const [stored] = await get(row);
      // Either the refusal took the link, or the new mail had replaced it
      // first and the parent was told that the link is dead.
      assertEquals(
        [deny, request, stored.status],
        deny === 200 ? [200, 409, "denied"] : [410, 200, "pending"],
        `round ${round}`,
      );
      assertEquals(await userExists(teen), true, `round ${round}: kept`);
    } finally {
      await clean([teen]);
    }
  }
});

Deno.test("O2-056: the device reads a kept refusal as often as it asks", async () => {
  const device = newDevice();
  try {
    await clean();
    Deno.env.set("MOTION_CONSENT_REFUSAL", "keep");
    await decide(await linkOf(requestDevice(device)), "deny");
    for (let n = 0; n < 2; n++) {
      const read = await post({ action: "status", deviceToken: device });
      assertEquals((await read.json()).status, "denied", `read ${n}`);
    }
  } finally {
    await clean();
  }
});

Deno.test("account path: approve and deny at the same moment, exactly one takes effect", async () => {
  await clean();
  for (let round = 0; round < 8; round++) {
    const teen = await newTeen();
    try {
      const token = await linkOf(requestAccount(teen));
      const order = round % 2 === 0 ? ["approve", "deny"] : ["deny", "approve"];
      const responses = await Promise.all(
        [...order, ...order].map((decision) =>
          post({ action: "decide", token, decision })
        ),
      );
      const bodies = await Promise.all(responses.map((r) => r.json()));
      const effective = bodies.filter((_, n) => responses[n].status === 200)
        .map((b) => b.status);
      const won = effective[0];
      // Never both decisions. An approval is one; a second denial that overlaps
      // the account delete gets what Auth tells it (denied, dead link or 503).
      assertEquals(new Set(effective).size, 1, `round ${round}: one outcome`);
      if (won === "approved") {
        assertEquals(
          responses.map((r) => r.status).sort(),
          [200, 410, 410, 410],
          `round ${round}`,
        );
      }
      const rows = await get(`${ACCOUNTS}?user_id=eq.${teen.id}&select=status`);
      assertEquals(
        [won, await userExists(teen), rows[0]?.status ?? null],
        won === "approved"
          ? ["approved", true, "approved"]
          : ["denied", false, null],
        `round ${round}: the answer is what happened`,
      );
    } finally {
      await clean([teen]);
    }
  }
});

// ------------------------------------------- the pending address (O2-042)

const CONSENT_TABLES = [
  ACCOUNTS,
  DEVICES,
  COUNTERS,
  "motion_consent_decisions",
  "motion_age_declarations",
];

/** How many rows of the consent tables carry any of these texts. */
async function traces(needles: string[]): Promise<number> {
  let found = 0;
  for (const table of CONSENT_TABLES) {
    for (const row of await get(`${table}?select=*`)) {
      const text = JSON.stringify(row).toLowerCase();
      if (needles.some((n) => text.includes(n))) found++;
    }
  }
  return found;
}

for (const path of ["account", "device"]) {
  Deno.test(`${path} path: a key change breaks no sent link, and an approval leaves nothing of the address`, async () => {
    await clean();
    const teen = await newTeen();
    const parent = newParent();
    const [first, second] = [newDevice(), newDevice()];
    try {
      Deno.env.set("MOTION_CONSENT_DIGEST_KEY", first);
      const device = newDevice();
      const token = await linkOf(
        path === "account"
          ? requestAccount(teen, {}, parent)
          : requestDevice(device, parent),
      );
      const digests = [
        await parentDigest(first, parent),
        await parentDigest(second, parent),
        await parentDigest(env.serviceKey, parent),
      ];
      const needles = [parent, await sha256(parent), ...digests];
      assertEquals(
        await traces([digests[0]]),
        2,
        "pending: the keyed digest is there, in the row and its counter",
      );
      assertEquals(await traces(needles.slice(0, 2)), 0, "never unkeyed");

      Deno.env.set("MOTION_CONSENT_DIGEST_KEY", second);
      Deno.env.set("MOTION_CONSENT_DIGEST_KEY_PREVIOUS", first);
      const view = await post({ action: "view", token });
      assertEquals(
        [view.status, (await view.json()).status],
        [200, "pending"],
        "the old link opens",
      );
      const decide = { action: "decide", token, decision: "approve" };
      assertEquals(await answers([post(decide)]), ["200"], "approved");
      assertEquals(await traces(needles), 0, "approved: 0 leftovers");
      const withdraw = await post({ action: "withdraw", token });
      assertEquals(withdraw.status, 200, "withdrawn with the same link");
      assertEquals(await traces(needles), 0, "withdrawn: 0 leftovers");
    } finally {
      await clean([teen]);
    }
  });
}

Deno.test("device path: the previous key's mails still count, also under parallel requests, and nothing stays under it", async () => {
  await clean();
  const parent = newParent();
  const [first, second] = [newDevice(), newDevice()];
  try {
    Deno.env.set("MOTION_CONSENT_DIGEST_KEY", first);
    const device = newDevice();
    const link = await linkOf(requestDevice(device, parent));
    await linkOf(requestDevice(newDevice(), parent));
    Deno.env.set("MOTION_CONSENT_DIGEST_KEY", second);
    Deno.env.set("MOTION_CONSENT_DIGEST_KEY_PREVIOUS", first);
    const seen = await answers(
      Array.from({ length: 8 }, () => requestDevice(newDevice(), parent)),
    );
    assertEquals(seen, expected(3, 5, "daily_limit"), "five in all");
    const old = `p:${await parentDigest(first, parent)}`;
    const now = `p:${await parentDigest(second, parent)}`;
    assertEquals([await count(old), await count(now)], [0, 5], "one counter");

    // The first link of the previous key: its approval finds the moved counter.
    const approve = { action: "decide", token: link, decision: "approve" };
    assertEquals(await answers([post(approve)]), ["200"], "approved");
    assertEquals([await count(old), await count(now)], [0, 0], "0 leftovers");

    // The table refuses a rename onto a counter that exists: the request goes
    // on under the current key.
    await clean();
    for (const [key, value] of [[old, 1], [now, 4]]) {
      await rest(env, "POST", COUNTERS, {
        counter_key: key,
        day: utcDay(),
        count: value,
      });
    }
    Deno.env.set("MOTION_CONSENT_DIGEST_KEY", second);
    Deno.env.set("MOTION_CONSENT_DIGEST_KEY_PREVIOUS", first);
    assertEquals(
      [
        ...await answers([requestDevice(newDevice(), parent)]),
        ...await answers([requestDevice(newDevice(), parent)]),
      ],
      ["200", "429 daily_limit"],
      "both keys counted",
    );
  } finally {
    await clean();
  }
});

Deno.test("consent paths: no unexpected outbound host", () => {
  assertEquals(guard.blocked, [], "blocked hosts");
});

// Closing the listener cancels its pending accept(), which Deno's sanitizers
// would report as a leak of the very server this test shuts down on purpose.
Deno.test({
  name: "consent paths: fake SMTP closed",
  fn: () => smtp.close(),
  sanitizeOps: false,
  sanitizeResources: false,
});
