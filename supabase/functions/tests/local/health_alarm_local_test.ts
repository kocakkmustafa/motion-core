// O2-099 against the real local stack: every database call of the health alarm
// on the real tables and rights, with a made-up recipient on a mail server of
// this test. The limiter and Auth probes ask the real services.
//   * a healthy stack is quiet, and the limiter probe leaves no row;
//   * notes of failed requests and a nearly full quota make one mail;
//   * checks at the same time take one turn;
//   * no client role can read or write the state;
//   * the clean-up of old days leaves the state alone;
//   * without a database the recipient is still told.
import { check, type Mail, TEXTS } from "../../_shared/motion_health_alarm.ts";
import {
  bucketOf,
  dayOf,
  noteHealth,
} from "../../_shared/motion_health_note.ts";
import {
  assertEquals,
  FakeSmtp,
  installFetchGuard,
  loadHandler,
  localEnv,
  rest,
  useHandlerEnv,
} from "./support.ts";

const env = localEnv();
useHandlerEnv(env);
Deno.env.set("MOTION_HEALTH_ALARM_MODE", "on");
installFetchGuard();
const handler = await loadHandler(
  () => import("../../motion-health-alarm/index.ts"),
);

const COUNTERS = "motion_observation_counters";
type Row = { counter_key: string; day: string; count: number };
const rows = () =>
  rest(env, "GET", `${COUNTERS}?select=*&order=counter_key`) as Promise<Row[]>;
const wipe = () => rest(env, "DELETE", `${COUNTERS}?day=gte.2000-01-01`);
const mails: Mail[] = [];
const send = (mail: Mail) => {
  mails.push(mail);
  return Promise.resolve(true);
};
const add = (counter_key: string, count: number, day = dayOf(new Date())) =>
  rest(env, "POST", COUNTERS, { counter_key, day, count });

Deno.test("health alarm: quiet when healthy, one mail when requests failed and a quota runs out", async () => {
  await wipe();
  mails.length = 0;
  try {
    // Noon UTC of today: what follows never depends on the hour of the run.
    const now = new Date(`${dayOf(new Date())}T12:00:00Z`);
    assertEquals(await check(now, "ok", send), {
      result: "ok",
      mail: "sent",
    }, "first check");
    assertEquals(mails[0].subject, "Sağlık alarmı çalışıyor", "all healthy");
    assertEquals(
      (await rows()).map((row) => row.counter_key),
      ["h:run", "h:sign"],
      "state only: both probes answered",
    );
    assertEquals(
      await rest(
        env,
        "GET",
        "motion_edge_rate_limits?endpoint=eq.health-alarm",
      ),
      [],
      "the limiter probe leaves no row",
    );

    // Two spans of ten minutes with failed requests, and 80 percent.
    await noteHealth("limiter", new Date(now.getTime() - 600_000));
    await noteHealth("limiter", now);
    await noteHealth("limiter", now);
    await add("g:all", 16_000, dayOf(now));
    const later = [6, 6, 6].map((minutes) =>
      new Date(now.getTime() + minutes * 60_000)
    );
    const results = await Promise.all(
      later.map((at) => check(at, "ok", send)),
    );
    assertEquals(
      results.map((r) => r.result).toSorted(),
      ["ok", "too_soon", "too_soon"],
      "one turn",
    );
    assertEquals(mails.length, 2, "one mail");
    assertEquals(
      mails[1].subject,
      `Uyarı: ${TEXTS.limiter.title} (ve 1 tane daha)`,
      "subject",
    );
    const open = (await rows()).map((row) => row.counter_key)
      .filter((key) => key.startsWith("h:open:"));
    assertEquals(
      open,
      ["h:open:limiter", "h:open:quota_usage"],
      "told is kept",
    );

    // The clean-up of old days (O2-097) takes old notes, not the state.
    await add("n:auth:1", 1, "2026-01-01");
    await rest(env, "POST", "rpc/motion_purge_old_observations", {});
    const left = (await rows()).map((row) => row.counter_key);
    assertEquals(left.includes("n:auth:1"), false, "old note gone");
    for (const key of ["h:run", "h:sign", ...open]) {
      assertEquals(left.includes(key), true, `${key} stays`);
    }

    const stillOpen = async () =>
      (await rows()).map((row) => row.counter_key)
        .filter((key) => key.startsWith("h:open:"));

    // Two hours later the limiter is over. The quota stays told until its UTC
    // day ends, although its counter is gone.
    const end = new Date(now.getTime() + 120 * 60_000);
    await rest(env, "DELETE", `${COUNTERS}?counter_key=eq.g:all`);
    assertEquals((await check(end, "ok", send)).result, "ok", "over");
    assertEquals(mails[2].text.includes("DÜZELDİ"), true, "told");
    assertEquals(
      await stillOpen(),
      ["h:open:quota_usage"],
      "the quota stays told on the same UTC day",
    );

    // The next UTC day: the quota is over too.
    const nextDay = new Date(now.getTime() + 24 * 60 * 60_000);
    assertEquals((await check(nextDay, "ok", send)).result, "ok", "next day");
    assertEquals(mails.length, 4, "one mail for each end");
    assertEquals(mails[3].text.includes("DÜZELDİ"), true, "quota end told");
    assertEquals(await stillOpen(), [], "closed");
  } finally {
    await wipe();
  }
});

Deno.test("health alarm: no client role reaches the state", async () => {
  await wipe();
  try {
    await add("h:open:limiter", bucketOf(new Date()), "9999-12-31");
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(
        `${env.apiUrl}/rest/v1/${COUNTERS}?day=eq.9999-12-31`,
        { method, headers: { apikey: env.anonKey } },
      );
      await response.body?.cancel();
      assertEquals([401, 403].includes(response.status), true, method);
    }
    assertEquals((await rows()).length, 1, "still there");
  } finally {
    await wipe();
  }
});

Deno.test("health alarm: the handler mails the test recipient, also without a database", async () => {
  await wipe();
  const smtp = new FakeSmtp();
  const key = "a".repeat(32);
  const settings = {
    MOTION_HEALTH_ALARM_KEY: key,
    MOTION_HEALTH_ALARM_TO: "alarm-recipient@example.invalid",
    MOTION_SMTP_HOST: "127.0.0.1",
    MOTION_SMTP_PORT: String(smtp.port),
    MOTION_SMTP_TLS: "none",
    MOTION_SMTP_USER: "fixture",
    MOTION_SMTP_PASSWORD: "fixture",
    MOTION_MAIL_FROM: "Yula Lab <sender@example.invalid>",
  };
  const call = async () => {
    const response = await handler(
      new Request("http://127.0.0.1/motion-health-alarm", {
        method: "POST",
        headers: { "x-health-alarm-key": key },
        body: JSON.stringify({ previous: "ok" }),
      }),
    );
    return [response.status, await response.json()];
  };
  try {
    for (const [name, value] of Object.entries(settings)) {
      Deno.env.set(name, value);
    }
    assertEquals(await call(), [200, { result: "ok", mail: "sent" }], "up");
    Deno.env.set("SUPABASE_URL", "http://127.0.0.1:1");
    assertEquals(await call(), [200, {
      result: "store_down",
      mail: "sent",
    }], "down");
    assertEquals(smtp.mails.map((mail) => [mail.to, mail.subject]), [
      ["<alarm-recipient@example.invalid>", "Sağlık alarmı çalışıyor"],
      [
        "<alarm-recipient@example.invalid>",
        "Uyarı: Veritabanı yanıt vermiyor",
      ],
    ], "two mails");
  } finally {
    useHandlerEnv(env);
    for (const name of Object.keys(settings)) Deno.env.delete(name);
    await smtp.close();
    await wipe();
  }
});
