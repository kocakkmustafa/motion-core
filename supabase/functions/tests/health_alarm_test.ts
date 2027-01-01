// O2-099: the health and quota alarm, with a made-up recipient and sample data.
// The production handler and the production check run in-process. The database
// is a small in-memory stand-in for the calls the alarm makes (the same calls
// run on a real database in local/health_alarm_local_test.ts); the mail server
// is a real SMTP conversation on this machine. Every other host throws.
import {
  check,
  type CheckResult,
  conditionsOf,
  type Mail,
  type Previous,
  retry,
  TEXTS,
} from "../_shared/motion_health_alarm.ts";
import { bucketOf, noteHealth } from "../_shared/motion_health_note.ts";
import {
  CHECK_MEMBERSHIP_RATE,
  rateLimitRefusal,
} from "../_shared/motion_edge_rate_limit.ts";
import { assertEquals, FakeSmtp, loadHandler } from "./local/support.ts";

const RECIPIENT = "alarm-recipient@example.invalid";
const KEY = "a".repeat(32);
const STATE_DAY = "9999-12-31";
const START = Date.parse("2027-03-10T09:00:00Z");
const MINUTE = 60_000;

retry.pauseMs = 0;
const handler = await loadHandler(
  () => import("../motion-health-alarm/index.ts"),
);

// ---------------------------------------------------------------- stand-in

type Row = { counter_key: string; day: string; count: number };
const db = {
  counters: [] as Row[],
  consentMails: [] as Row[],
  down: false,
  limiterDown: false,
  authDown: false,
  /** Answers this many calls with an error, then works again. */
  failNext: 0,
  /** Fails only the call with this number, counted down. */
  failAt: 0,
  /** Fails the calls whose method is in this set. */
  failMethods: new Set<string>(),
  calls: 0,
};

function matches(row: Row, params: URLSearchParams): boolean {
  for (const [name, filter] of params) {
    if (["select", "order", "on_conflict"].includes(name)) continue;
    const value = String(row[name as keyof Row]);
    const [, op, arg] = /^(\w+)\.(.*)$/.exec(filter)!;
    const listed = arg.slice(1, -1).split(",").map((v) =>
      v.replaceAll('"', "")
    );
    const holds = op === "eq"
      ? value === arg
      : op === "lt"
      ? value < arg
      : op === "gt"
      ? Number(value) > Number(arg)
      : op === "in"
      ? listed.includes(value)
      : op === "like"
      ? value.startsWith(arg.slice(0, -1))
      : undefined;
    if (holds === undefined) throw new Error(`filter not modelled: ${filter}`);
    if (!holds) return false;
  }
  return true;
}

globalThis.fetch = (async (input: string | URL | Request, init = {}) => {
  const url = new URL(String(input));
  if (url.origin !== "http://127.0.0.1:55321") {
    throw new Error(`blocked host ${url.host}`);
  }
  await Promise.resolve();
  db.calls++;
  const method = init.method ?? "GET";
  if (db.down) return new Response("", { status: 503 });
  if (url.pathname === "/auth/v1/health") {
    return new Response("{}", { status: db.authDown ? 503 : 200 });
  }
  if (url.pathname.endsWith("/rpc/motion_edge_rate_slot")) {
    return db.limiterDown
      ? Response.json({ code: "57014" }, { status: 500 })
      : Response.json({ code: "23503" }, { status: 409 });
  }
  if (db.failNext > 0) {
    db.failNext--;
    return new Response("", { status: 503 });
  }
  if (--db.failAt === 0) return new Response("", { status: 503 });
  if (db.failMethods.has(method)) return new Response("", { status: 503 });
  const table = url.pathname.endsWith("/motion_consent_mail_counters")
    ? "consentMails"
    : "counters";
  const rows = db[table];
  const hit = (row: Row) => matches(row, url.searchParams);
  if (method === "GET") {
    return Response.json(
      rows.filter(hit).toSorted((a, b) => b.count - a.count).slice(0, 1000),
    );
  }
  if (method === "DELETE") {
    db[table] = rows.filter((row) => !hit(row));
    return new Response(null, { status: 204 });
  }
  const body = JSON.parse(String(init.body));
  if (method === "PATCH") {
    const changed = rows.filter(hit);
    for (const row of changed) Object.assign(row, body);
    return Response.json(changed);
  }
  const merge = new Headers(init.headers).get("Prefer")!
    .includes("merge-duplicates");
  const written: Row[] = [];
  for (const row of body as Row[]) {
    const old = rows.find((r) =>
      r.counter_key === row.counter_key && r.day === row.day
    );
    if (old && !merge) continue;
    if (old) old.count = row.count;
    else rows.push({ ...row });
    written.push(row);
  }
  return Response.json(written, { status: 201 });
}) as typeof fetch;

const mails: Mail[] = [];
let mailWorks = true;
let now = START;

const send = (mail: Mail) => {
  if (mailWorks) mails.push(mail);
  return Promise.resolve(mailWorks);
};

/** One check, `minutes` after the one before. Returns the new mails too. */
async function after(
  minutes: number,
  previous: Previous = "ok",
): Promise<CheckResult & { subjects: string[] }> {
  now += minutes * MINUTE;
  const before = mails.length;
  const done = await check(new Date(now), previous, send);
  return { ...done, subjects: mails.slice(before).map((m) => m.subject) };
}

const NAMES = [
  "MOTION_HEALTH_ALARM_MODE",
  "MOTION_HEALTH_ALARM_KEY",
  "MOTION_HEALTH_ALARM_TO",
  "MOTION_OBSERVE_MODE",
  "MOTION_OBSERVE_RECIPIENT_DSN",
  "MOTION_SMTP_HOST",
  "MOTION_SMTP_PORT",
  "MOTION_SMTP_TLS",
  "MOTION_SMTP_USER",
  "MOTION_SMTP_PASSWORD",
  "MOTION_MAIL_FROM",
  "MOTION_MAIL_SENDER",
  "MOTION_AMAZON_SMTP_HOST",
  "MOTION_AMAZON_SMTP_PORT",
  "MOTION_AMAZON_SMTP_TLS",
  "MOTION_AMAZON_SMTP_USER",
  "MOTION_AMAZON_SMTP_PASSWORD",
];

let epoch = 0;

/**
 * Starts every test on an empty database, a day later than the one before (a
 * running instance remembers which ten minutes it has noted), and with the
 * first mail already out: `first: false` leaves it to the test.
 */
async function fresh(first = true): Promise<void> {
  for (const name of NAMES) Deno.env.delete(name);
  Deno.env.set("SUPABASE_URL", "http://127.0.0.1:55321");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture");
  Deno.env.set("MOTION_HEALTH_ALARM_MODE", "on");
  Object.assign(db, {
    counters: [],
    consentMails: [],
    down: false,
    limiterDown: false,
    authDown: false,
    failNext: 0,
    failAt: 0,
    failMethods: new Set(),
    calls: 0,
  });
  mails.length = 0;
  mailWorks = true;
  now = START + ++epoch * 2 * 86_400_000;
  if (first) {
    assertEquals(await after(0), {
      result: "ok",
      mail: "sent",
      subjects: ["Sağlık alarmı çalışıyor"],
    }, "the first check says that the alarm lives");
    mails.length = 0;
  }
}

const QUIET = { result: "ok", mail: "none", subjects: [] };
const told = (...subjects: string[]) => ({
  result: "ok",
  mail: "sent",
  subjects,
});
const day = () => new Date(now).toISOString().slice(0, 10);
const setCount = (key: string, count: number) => {
  db.counters = db.counters.filter((r) =>
    r.counter_key !== key || r.day !== day()
  );
  db.counters.push({ counter_key: key, day: day(), count });
};

/** Swallows and returns what is written to the error log meanwhile. */
async function logged(run: () => Promise<unknown>): Promise<string[]> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => lines.push(args.join(" "));
  try {
    await run();
  } finally {
    console.error = original;
  }
  return lines;
}

// ------------------------------------------------------- one alarm per event

Deno.test("one alarm per event: a part that stays broken is told once, and once when it works again", async () => {
  await fresh();
  db.limiterDown = true;
  assertEquals(
    await after(30),
    told(`Uyarı: ${TEXTS.limiter.title}`),
    "it begins",
  );
  for (let i = 0; i < 6; i++) {
    assertEquals(await after(30), QUIET, `still broken, check ${i + 2}`);
  }
  db.limiterDown = false;
  assertEquals(await after(30), QUIET, "works, but not yet for an hour");
  assertEquals(
    await after(40),
    told(`Düzeldi: ${TEXTS.limiter.title}`),
    "quiet for an hour: it is over",
  );
  assertEquals(await after(30), QUIET, "nothing more");
});

Deno.test("one alarm per event: a part that comes and goes is one event", async () => {
  await fresh();
  const subjects: string[] = [];
  for (let i = 0; i < 12; i++) {
    db.authDown = i % 2 === 0;
    subjects.push(...(await after(30)).subjects);
  }
  assertEquals(subjects, [`Uyarı: ${TEXTS.auth.title}`], "one mail");
});

Deno.test("one alarm per event: 500 failing requests make two notes and one mail", async () => {
  await fresh();
  const broken = {
    rpc: () => ({
      abortSignal: () => Promise.resolve({ data: null, error: { code: "x" } }),
    }),
  };
  const failing = (at: number) =>
    logged(async () => {
      // The endpoints note with the time of the request.
      const RealDate = Date;
      globalThis.Date = class extends RealDate {
        constructor(value?: number | string) {
          super(value ?? at);
        }
      } as DateConstructor;
      try {
        for (let i = 0; i < 250; i++) {
          assertEquals(
            await rateLimitRefusal(broken, "u", CHECK_MEMBERSHIP_RATE),
            null,
            "the request goes on",
          );
        }
      } finally {
        globalThis.Date = RealDate;
      }
    });
  const lines = await failing(now + 5 * MINUTE);
  assertEquals(lines.length, 250, "the log line per request stays (OST-201)");
  assertEquals(await after(10), QUIET, "one span of ten minutes is no alarm");
  await failing(now + 5 * MINUTE);
  assertEquals(
    db.counters.filter((r) => r.counter_key.startsWith("n:limiter:")).length,
    2,
    "one note per ten minutes",
  );
  assertEquals(await after(10), told(`Uyarı: ${TEXTS.limiter.title}`), "told");
  assertEquals(await after(10), QUIET, "once");
});

Deno.test("two checks at the same time are one: only one mail goes out", async () => {
  await fresh();
  db.limiterDown = true;
  now += 30 * MINUTE;
  const both = await Promise.all(
    [1, 2, 3].map(() => check(new Date(now), "ok", send)),
  );
  assertEquals(both.map((b) => b.result).toSorted(), [
    "ok",
    "too_soon",
    "too_soon",
  ], "one took the turn");
  assertEquals(mails.length, 1, "one mail");
  assertEquals((await after(2)).result, "too_soon", "again two minutes later");
});

Deno.test("several things in one check make one mail", async () => {
  await fresh();
  db.limiterDown = true;
  db.authDown = true;
  setCount("g:all", 16_000);
  const done = await after(30);
  assertEquals(
    done,
    told(`Uyarı: ${TEXTS.limiter.title} (ve 2 tane daha)`),
    "one mail",
  );
  for (const id of ["limiter", "auth", "quota_usage"] as const) {
    assertEquals(mails[0].text.includes(TEXTS[id].title), true, id);
  }
});

// -------------------------------------------------------------------- quota

Deno.test("quota: the alarm comes at 80 percent, once a day, for each of the three", async () => {
  await fresh();
  Deno.env.set("MOTION_OBSERVE_MODE", "crash");
  setCount("g:crash", 799);
  assertEquals(await after(30), QUIET, "79.9 percent of 1000");
  setCount("g:crash", 800);
  assertEquals(await after(30), told(`Uyarı: ${TEXTS.quota_crash.title}`), "");
  assertEquals(mails[0].text.includes("Bugün: 800 / 1000."), true, "figures");
  setCount("g:crash", 799);
  assertEquals(await after(30), QUIET, "a returned slot does not end it");
  setCount("g:crash", 1000);
  assertEquals(await after(30), QUIET, "full: the same event");
  db.consentMails.push({ counter_key: `g:${day()}`, day: day(), count: 240 });
  assertEquals(
    await after(30),
    told(`Uyarı: ${TEXTS.quota_consent_mail.title}`),
    "the parent mails",
  );
  setCount("g:all", 16_000);
  assertEquals(await after(30), told(`Uyarı: ${TEXTS.quota_usage.title}`), "");
  // Counters start again at midnight UTC; half past three in Turkey.
  now = Date.parse(`${day()}T00:30:00Z`) + 86_400_000 - 30 * MINUTE;
  const next = await after(30);
  assertEquals(
    next.subjects,
    ["Sağlık alarmı yeniden çalışıyor"],
    "the pause of this test is told in the same mail",
  );
  assertEquals(mails.at(-1)!.text.split("DÜZELDİ").length - 1, 3, "all over");
});

Deno.test("quota: with an error service the crash ceiling is 150, a wrong address is told", async () => {
  await fresh();
  Deno.env.set("MOTION_OBSERVE_MODE", "crash");
  Deno.env.set(
    "MOTION_OBSERVE_RECIPIENT_DSN",
    "https://fixture@recipient.example.invalid/7",
  );
  setCount("g:crash", 120);
  assertEquals(await after(30), told(`Uyarı: ${TEXTS.quota_crash.title}`), "");
  Deno.env.set("MOTION_OBSERVE_RECIPIENT_DSN", "not an address");
  assertEquals(
    (await after(30)).subjects,
    [`Uyarı: ${TEXTS.recipient.title}`],
    "wrong address",
  );
  await fresh();
  Deno.env.set("MOTION_OBSERVE_RECIPIENT_DSN", "not an address");
  assertEquals(await after(30), QUIET, "channel off: nobody needs it");
});

Deno.test("thresholds: one failed span is no alarm, two are, one keeps it open", () => {
  const at = (spans: number[], open: string[] = []) =>
    conditionsOf({
      failing: new Set(),
      spans: new Map([["limiter", spans]]),
      quotas: [],
      bucket: 1000,
    }, new Set(open));
  assertEquals(at([1000]), [], "one");
  assertEquals(at([1000, 995]), ["limiter"], "two within the hour");
  assertEquals(at([1000, 994]), [], "two, one older than an hour");
  assertEquals(at([995], ["limiter"]), ["limiter"], "stays open");
  assertEquals(at([994], ["limiter"]), [], "an hour of quiet");
});

// ------------------------------------------------------------ sign of life

Deno.test("sign of life: one mail a day, also while an alarm goes on", async () => {
  await fresh();
  // From noon in Turkey to noon two days later, every half hour.
  const subjects: string[] = [];
  for (let i = 0; i < 96; i++) subjects.push(...(await after(30)).subjects);
  assertEquals(subjects, Array(2).fill("Sağlık alarmı çalışıyor"), "two days");
  assertEquals(mails[0].text.includes("- yok"), true, "no trouble");
  db.limiterDown = true;
  await after(30);
  const during: string[] = [];
  for (let i = 0; i < 47; i++) during.push(...(await after(30)).subjects);
  assertEquals(
    during,
    ["Sağlık alarmı çalışıyor (süren uyarı: 1)"],
    "the open alarm is in the daily mail",
  );
});

Deno.test("silence: a long pause between two checks is told by the next one, also after a lost mail", async () => {
  await fresh();
  assertEquals(await after(180), QUIET, "three hours: a late schedule");
  mailWorks = false;
  assertEquals((await after(181)).result, "mail_failed", "nobody was told");
  mailWorks = true;
  const next = await after(30);
  assertEquals(next, told("Sağlık alarmı yeniden çalışıyor"), "told later");
  assertEquals(mails[0].text.includes("ALARM SUSMUŞTU"), true, "says so");
  assertEquals(await after(30), QUIET, "once");
});

Deno.test("silence: a schedule that stops leaves no sign of life, and nothing pretends one", async () => {
  await fresh();
  now += 3 * 86_400_000;
  assertEquals(mails.length, 0, "no check, no mail");
  assertEquals(
    db.counters.find((r) => r.counter_key === "h:run")!.count <
      now / MINUTE - 3 * 1440 + 1,
    true,
    "the last check can be read",
  );
});

// ------------------------------------------- the recipient cannot be reached

Deno.test("recipient not reached: the alarm is told again at every check until it arrives", async () => {
  await fresh();
  db.limiterDown = true;
  mailWorks = false;
  for (let i = 0; i < 3; i++) {
    assertEquals((await after(30)).result, "mail_failed", `try ${i + 1}`);
  }
  assertEquals(
    db.counters.some((r) => r.counter_key.startsWith("h:open:")),
    false,
    "it does not count as told",
  );
  mailWorks = true;
  assertEquals(await after(30), told(`Uyarı: ${TEXTS.limiter.title}`), "then");
  assertEquals(await after(30), QUIET, "once");
});

Deno.test("recipient not reached: a lost sign of life and a lost all-clear come later too", async () => {
  await fresh(false);
  mailWorks = false;
  assertEquals((await after(0)).result, "mail_failed", "first sign lost");
  mailWorks = true;
  assertEquals(await after(30), told("Sağlık alarmı çalışıyor"), "sign");
  db.authDown = true;
  await after(30);
  db.authDown = false;
  mailWorks = false;
  assertEquals((await after(70)).result, "mail_failed", "all-clear lost");
  mailWorks = true;
  assertEquals(await after(30), told(`Düzeldi: ${TEXTS.auth.title}`), "later");
});

// -------------------------------------------------------------- database down

Deno.test("database down: told once, then the caller's word keeps it quiet", async () => {
  await fresh();
  db.down = true;
  assertEquals(await after(30), {
    result: "store_down",
    mail: "sent",
    subjects: ["Uyarı: Veritabanı yanıt vermiyor"],
  }, "first");
  assertEquals(await after(30, "store_down"), {
    result: "store_down",
    mail: "known",
    subjects: [],
  }, "the caller says it was told");
  db.down = false;
  assertEquals(
    await after(30, "store_down"),
    told("Sağlık alarmı yeniden çalışıyor"),
    "it answers again",
  );
  assertEquals(await after(30), QUIET, "once");
});

Deno.test("database down: a mail that does not go out then is an error, a single hiccup is nothing", async () => {
  await fresh();
  db.failNext = 1;
  assertEquals(await after(30), QUIET, "the second try works");
  db.down = true;
  mailWorks = false;
  assertEquals((await after(30)).result, "mail_failed", "nobody told");
  mailWorks = true;
  assertEquals(
    (await after(30, "failed")).subjects,
    ["Uyarı: Veritabanı yanıt vermiyor"],
    "another kind of failure does not hide it: told now",
  );
  // One failed call at any place of a check is no outage.
  for (let place = 1; place <= 6; place++) {
    await fresh();
    now += 200 * MINUTE;
    db.failAt = place;
    assertEquals(
      await after(0),
      told("Sağlık alarmı yeniden çalışıyor"),
      `call ${place}`,
    );
    assertEquals(db.failAt <= 0, true, `call ${place} was made`);
  }
  // Reads work, writes do not: a full or read-only database.
  await fresh();
  db.failMethods.add("PATCH");
  assertEquals((await after(30)).result, "store_down", "read-only");
});

Deno.test("a told alarm that cannot be written down is reported as such", async () => {
  await fresh();
  db.limiterDown = true;
  await noteHealth("limiter", new Date(now + 30 * MINUTE));
  db.failMethods.add("POST");
  assertEquals((await after(30)).result, "state_not_saved", "not saved");
  assertEquals(mails.length, 1, "but told");
});

// ------------------------------------------------------------------- notes

Deno.test("notes: nothing while the alarm is off, one row a source and ten minutes when on", async () => {
  await fresh(false);
  Deno.env.delete("MOTION_HEALTH_ALARM_MODE");
  const at = new Date(now);
  await noteHealth("observe", at);
  for (const value of ["", "off", "ON", "true"]) {
    Deno.env.set("MOTION_HEALTH_ALARM_MODE", value);
    await noteHealth("observe", at);
  }
  assertEquals([db.calls, db.counters.length], [0, 0], "off");
  Deno.env.set("MOTION_HEALTH_ALARM_MODE", "on");
  db.failNext = 1;
  await noteHealth("observe", at);
  assertEquals(db.counters.length, 0, "a lost note throws nothing");
  await Promise.all([1, 2, 3].map(() => noteHealth("observe", at)));
  assertEquals(db.counters, [{
    counter_key: `n:observe:${bucketOf(at)}`,
    day: day(),
    count: bucketOf(at),
  }], "written by the next failure, once");
});

Deno.test("old notes go with the daily mail; the state stays", async () => {
  await fresh();
  db.counters.push(
    { counter_key: "n:observe:1", day: "2027-01-01", count: 1 },
    { counter_key: "d:x", day: "2027-01-01", count: 1 },
  );
  await after(24 * 60);
  assertEquals(
    db.counters.map((r) => r.counter_key).toSorted(),
    ["d:x", "h:run", "h:sign"],
    "only the alarm's own old notes go",
  );
  assertEquals(
    db.counters.filter((r) => r.counter_key.startsWith("h:"))
      .every((r) => r.day === STATE_DAY),
    true,
    "state day",
  );
});

// ------------------------------------------------- the handler and real mail

function call(
  body: unknown = { previous: "ok" },
  key = KEY,
  method = "POST",
): Promise<Response> {
  return handler(
    new Request("http://127.0.0.1/motion-health-alarm", {
      method,
      headers: { "x-health-alarm-key": key },
      body: method === "POST" ? JSON.stringify(body) : undefined,
    }),
  );
}

function setUp(smtp: FakeSmtp): void {
  Deno.env.set("MOTION_HEALTH_ALARM_KEY", KEY);
  Deno.env.set("MOTION_HEALTH_ALARM_TO", RECIPIENT);
  Deno.env.set("MOTION_SMTP_HOST", "127.0.0.1");
  Deno.env.set("MOTION_SMTP_PORT", String(smtp.port));
  Deno.env.set("MOTION_SMTP_TLS", "none");
  Deno.env.set("MOTION_SMTP_USER", "fixture");
  Deno.env.set("MOTION_SMTP_PASSWORD", "fixture");
  Deno.env.set("MOTION_MAIL_FROM", "Yula Lab <sender@example.invalid>");
}

Deno.test("handler: switched to the backup sender, the alarm goes out there only", async () => {
  await fresh(false);
  const usual = new FakeSmtp();
  const backup = new FakeSmtp();
  try {
    setUp(usual);
    Deno.env.set("MOTION_MAIL_SENDER", "amazon");
    const lines = await logged(async () => {
      const unready = await call();
      assertEquals(
        [unready.status, await unready.json()],
        [503, { error: "not_configured" }],
        "without its settings nobody is told, and the watch turns red",
      );
    });
    assertEquals(lines, [
      '{"event":"motion_health_alarm_setup","issue":"missing:MOTION_AMAZON_SMTP_HOST"}',
    ], "names the setting");
    Deno.env.set("MOTION_AMAZON_SMTP_HOST", "127.0.0.1");
    Deno.env.set("MOTION_AMAZON_SMTP_PORT", String(backup.port));
    Deno.env.set("MOTION_AMAZON_SMTP_TLS", "none");
    Deno.env.set("MOTION_AMAZON_SMTP_USER", "backup-user");
    Deno.env.set("MOTION_AMAZON_SMTP_PASSWORD", "backup-fixture");
    db.limiterDown = true;
    const response = await call();
    assertEquals(
      [response.status, await response.json()],
      [200, { result: "ok", mail: "sent" }],
      "answer",
    );
    assertEquals(
      [usual.mails.length, backup.mails.map((m) => m.to)],
      [0, [`<${RECIPIENT}>`]],
      "one mail, at the backup",
    );
  } finally {
    await Promise.all([usual.close(), backup.close()]);
  }
});

Deno.test("handler: the mail reaches the one test recipient, and carries nothing else", async () => {
  await fresh(false);
  const smtp = new FakeSmtp();
  try {
    setUp(smtp);
    db.limiterDown = true;
    const response = await call();
    assertEquals(
      [response.status, await response.json()],
      [200, { result: "ok", mail: "sent" }],
      "answer",
    );
    assertEquals(smtp.mails.length, 1, "one mail");
    const [mail] = smtp.mails;
    assertEquals(mail.to, `<${RECIPIENT}>`, "recipient");
    assertEquals(mail.subject, `Uyarı: ${TEXTS.limiter.title}`, "subject");
    for (const secret of [KEY, "127.0.0.1", "fixture", "http", "@"]) {
      assertEquals(mail.text.includes(secret), false, `no ${secret}`);
    }
    assertEquals((await (await call()).json()).result, "too_soon", "again");
    assertEquals(smtp.mails.length, 1, "still one");
  } finally {
    await smtp.close();
  }
});

Deno.test("handler: a refused, silent or unreachable mail server is a 503 without an address in the log", async () => {
  const smtp = new FakeSmtp({ rcptReply: "550 5.1.1 no such user" });
  const answers: unknown[] = [];
  const lines = await logged(async () => {
    for (const closed of [false, true]) {
      await fresh(false);
      setUp(smtp);
      if (closed) await smtp.close();
      const response = await call();
      answers.push([response.status, await response.json()]);
    }
  });
  assertEquals(
    answers,
    Array(2).fill([503, { error: "mail_failed" }]),
    "nobody told",
  );
  assertEquals(lines.map((line) => JSON.parse(line)), [
    {
      event: "motion_health_alarm_mail_failed",
      failure: "recipient",
      stage: "rcpt",
      code: 550,
    },
    {
      event: "motion_health_alarm_mail_failed",
      failure: "network",
      stage: "connect",
    },
  ], "class only");
});

Deno.test("handler: off by default, key first, every missing setting closes it and is named without its value", async () => {
  await fresh(false);
  const smtp = new FakeSmtp();
  try {
    setUp(smtp);
    const ask = async (...args: Parameters<typeof call>) => {
      const response = await call(...args);
      return [response.status, (await response.json()).error];
    };
    const off = [503, "health_alarm_off"];
    for (const value of ["", "off", "true"]) {
      Deno.env.set("MOTION_HEALTH_ALARM_MODE", value);
      assertEquals(await ask(), off, `mode "${value}"`);
    }
    Deno.env.delete("MOTION_HEALTH_ALARM_MODE");
    assertEquals(await ask(), off, "no mode");
    Deno.env.set("MOTION_HEALTH_ALARM_MODE", "on");
    assertEquals(await ask({}, KEY, "GET"), [405, "method_not_allowed"], "GET");
    for (const key of ["", "b".repeat(32), KEY + "a"]) {
      assertEquals(await ask({}, key), [401, "unauthorized"], "wrong key");
    }
    const bad = [400, "invalid_request"];
    assertEquals(await ask({}), bad, "no word about the last check");
    assertEquals(await ask({ previous: "x".repeat(300) }), bad, "too long");

    const values = ["short", "not an address", `a@b.c, ${RECIPIENT}`];
    const lines = await logged(async () => {
      const closed = [503, "not_configured"];
      Deno.env.set("MOTION_HEALTH_ALARM_KEY", values[0]);
      assertEquals(await ask({ previous: "ok" }, values[0]), closed, "key");
      Deno.env.set("MOTION_HEALTH_ALARM_KEY", KEY);
      for (const to of ["", values[1], values[2]]) {
        Deno.env.set("MOTION_HEALTH_ALARM_TO", to);
        assertEquals(await ask(), closed, `recipient "${to}"`);
      }
      Deno.env.set("MOTION_HEALTH_ALARM_TO", RECIPIENT);
      Deno.env.delete("MOTION_SMTP_PASSWORD");
      assertEquals(await ask(), closed, "mail settings");
    });
    assertEquals(lines.map((line) => JSON.parse(line).issue), [
      "MOTION_HEALTH_ALARM_KEY",
      "MOTION_HEALTH_ALARM_TO",
      "MOTION_HEALTH_ALARM_TO",
      "MOTION_HEALTH_ALARM_TO",
      "missing:MOTION_SMTP_PASSWORD",
    ], "names");
    for (const value of [...values, RECIPIENT]) {
      assertEquals(lines.join().includes(value), false, "no value");
    }
    assertEquals([db.calls, smtp.mails.length], [0, 0], "nothing was asked");
  } finally {
    await smtp.close();
  }
});
