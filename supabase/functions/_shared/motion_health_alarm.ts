// The health and quota alarm (O2-099; the counter it grew from is OST-201).
//
// One check looks at a closed list of conditions and compares it with what was
// already told. Only a CHANGE makes a mail: a condition that begins, or one
// that ends. A condition that goes on makes no second mail, however many
// requests fail and however often the check runs. Once a day a mail says that
// the alarm is alive, so that its silence can be noticed.
//
// Told means: the mail server accepted the mail. A mail that was not accepted
// changes nothing here, so the next check tells it again.
//
// The state is a few rows in the counters of the observation channel
// (motion_observation_counters), all on one far day that the clean-up of old
// days never reaches. `count` holds a time in minutes:
//   h:run          the last check (also the lock between two checks)
//   h:sign         the last sign of life that was accepted
//   h:gap          the last check before a long silence, until it is told
//   h:open:<id>    a condition that was told and still goes on
import {
  addCounterRows,
  bucketOf,
  dayOf,
  HEALTH_CALL_TIMEOUT_MS,
  healthRest,
  type HealthSource,
  noteHealth,
} from "./motion_health_note.ts";
import {
  CRASH_GLOBAL_LIMIT_PER_DAY,
  GLOBAL_LIMIT_PER_DAY,
  observationMode,
} from "./motion_observation.ts";
import {
  parseRecipient,
  RECIPIENT_CRASH_LIMIT_PER_DAY,
} from "./motion_observation_recipient.ts";

const STATE_DAY = "9999-12-31";
const COUNTERS = "motion_observation_counters";
const MINUTE = 60_000;

/** The pause before a failed question is asked once more (tests shorten it). */
export const retry = { pauseMs: 1000 };
/** Two checks closer together than this are one: the second does nothing. */
export const MIN_INTERVAL_MINUTES = 5;
/** The check runs every 30 minutes; a longer pause than this is told. */
export const SILENCE_MINUTES = 180;
/** The daily sign of life goes out from this UTC hour on (08:00 in Turkey). */
export const SIGN_HOUR_UTC = 5;
/** A quota raises the alarm while there is still something left of it. */
export const QUOTA_PERCENT = 80;
/** MAX_GLOBAL_REQUESTS_PER_DAY of motion-parental-consent (a test compares). */
export const CONSENT_MAIL_LIMIT_PER_DAY = 300;

type QuotaId = "quota_crash" | "quota_usage" | "quota_consent_mail";
export type ConditionId = HealthSource | QuotaId;

// How many ten-minute spans with a failure begin an event, and how long the
// look back is. One failed span alone is no alarm (it is counted in the daily
// mail); once an event is open, one span keeps it open, so a part that fails
// now and then is one event. Crash reports are rare: they get a whole day.
const SPANS: Record<HealthSource, { begin: number; back: number }> = {
  limiter: { begin: 2, back: 6 },
  auth: { begin: 2, back: 6 },
  observe: { begin: 2, back: 144 },
  recipient: { begin: 2, back: 144 },
};
const SOURCES = Object.keys(SPANS) as HealthSource[];

export const TEXTS: Record<ConditionId, { title: string; text: string }> = {
  limiter: {
    title: "Hız sınırı çalışmıyor",
    text:
      "İstek sayacı yanıt vermiyor ya da yazamıyor. Uygulamalar çalışmayı sürdürür, ama aşırı isteği durduran fren şu an yok.",
  },
  auth: {
    title: "Giriş hizmeti yanıt vermiyor",
    text: "İnsanlar şu an giriş yapamıyor ya da hesap açamıyor olabilir.",
  },
  observe: {
    title: "Çökme ve kullanım kayıtları yazılamıyor",
    text: "Bu sürede gelen kayıtlar kayboluyor. Uygulamalar etkilenmez.",
  },
  recipient: {
    title: "Çökme raporları hata hizmetine ulaşmıyor",
    text:
      "Hizmet raporu almıyor ya da girilen adres yanlış. Adres yanlışsa raporlar saklanmıyor; değilse kendi tablomuzda duruyor.",
  },
  quota_crash: {
    title: "Günlük çökme raporu hakkı dolmak üzere",
    text: "Hak dolunca yeni çökme raporları ertesi güne kadar alınmaz.",
  },
  quota_usage: {
    title: "Günlük kullanım sayacı hakkı dolmak üzere",
    text: "Hak dolunca yeni sayımlar ertesi güne kadar alınmaz.",
  },
  quota_consent_mail: {
    title: "Günlük veli onayı e-postası hakkı dolmak üzere",
    text: "Hak dolunca velilere ertesi güne kadar onay e-postası gitmez.",
  },
};
const CONDITIONS = Object.keys(TEXTS) as ConditionId[];

export interface Quota {
  id: QuotaId;
  used: number;
  limit: number;
}

export interface Reading {
  /** Parts that failed in this very check. */
  failing: ReadonlySet<HealthSource>;
  /** The ten-minute spans with a noted failure, newest first. */
  spans: ReadonlyMap<HealthSource, number[]>;
  quotas: readonly Quota[];
  bucket: number;
}

/** Which conditions hold now. `open` are those already told. */
export function conditionsOf(
  reading: Reading,
  open: ReadonlySet<string>,
): ConditionId[] {
  const holds = SOURCES.filter((source) => {
    if (reading.failing.has(source)) return true;
    const { begin, back } = SPANS[source];
    const recent = (reading.spans.get(source) ?? [])
      .filter((span) => span > reading.bucket - back).length;
    return recent >= (open.has(source) ? 1 : begin);
  });
  return [
    ...holds,
    ...reading.quotas
      .filter(({ used, limit }) => used * 100 >= limit * QUOTA_PERCENT)
      .map(({ id }) => id),
  ];
}

export interface News {
  begun: ConditionId[];
  ended: ConditionId[];
  /** Conditions told before that still hold. */
  going: ConditionId[];
  /** Minutes since the epoch of the last check before a long silence. */
  silentSince: number | null;
  /** The caller could not get a proper check last time. */
  recovered: boolean;
  /** This mail is (also) the daily sign of life. */
  sign: boolean;
}

export interface Mail {
  subject: string;
  text: string;
}

const clock = (at: number | Date) =>
  new Intl.DateTimeFormat("tr-TR", {
    timeZone: "Europe/Istanbul",
    dateStyle: "short",
    timeStyle: "short",
  }).format(at);

/** The mail in plain Turkish, or null when there is nothing to tell. */
export function mailOf(
  news: News,
  reading: Pick<Reading, "spans" | "quotas" | "bucket">,
  now: Date,
): Mail | null {
  const { begun, ended, going, silentSince, recovered, sign } = news;
  const restarted = silentSince !== null || recovered;
  if (!begun.length && !ended.length && !restarted && !sign) return null;
  const more = (n: number) => n > 1 ? ` (ve ${n - 1} tane daha)` : "";
  const subject = begun.length
    ? `Uyarı: ${TEXTS[begun[0]].title}${more(begun.length)}`
    : restarted
    ? "Sağlık alarmı yeniden çalışıyor"
    : ended.length
    ? `Düzeldi: ${TEXTS[ended[0]].title}${more(ended.length)}`
    : going.length
    ? `Sağlık alarmı çalışıyor (süren uyarı: ${going.length})`
    : "Sağlık alarmı çalışıyor";
  const quotaOf = (id: ConditionId) => {
    const quota = reading.quotas.find((q) => q.id === id);
    return quota ? ` Bugün: ${quota.used} / ${quota.limit}.` : "";
  };
  const parts: string[] = [];
  for (const id of begun) {
    parts.push(`UYARI: ${TEXTS[id].title}\n${TEXTS[id].text}${quotaOf(id)}`);
  }
  for (const id of ended) parts.push(`DÜZELDİ: ${TEXTS[id].title}`);
  if (silentSince !== null) {
    parts.push(
      `ALARM SUSMUŞTU: ${
        clock(silentSince * MINUTE)
      } ile şimdi arasında denetim yapılmadı. O sürede olan bir sorun bildirilmemiş olabilir.`,
    );
  } else if (recovered) {
    parts.push("Önceki denetim yapılamamıştı. Şimdi yeniden yapılıyor.");
  }
  if (going.length) {
    parts.push(
      ["Süren uyarılar:", ...going.map((id) => `- ${TEXTS[id].title}`)]
        .join("\n"),
    );
  }
  if (sign) {
    const lines = SOURCES.map((source) => {
      const count = (reading.spans.get(source) ?? [])
        .filter((span) => span > reading.bucket - 144).length;
      return count ? `- ${TEXTS[source].title}: ${count} aralık` : "";
    }).filter(Boolean);
    parts.push(
      [
        "Alarm çalışıyor. Bu e-posta günde bir kez gelir; bir gün gelmezse alarm susmuş demektir.",
        "Son 24 saatteki aksamalar (on dakikalık aralık sayısı):",
        ...(lines.length ? lines : ["- yok"]),
      ].join("\n"),
    );
  }
  if (begun.length || restarted) {
    parts.push("Ne yapmalı: Bu e-postayı bir çalışma oturumuna ilet.");
  }
  parts.push(`Denetim zamanı: ${clock(now)} (Türkiye saati)`);
  return { subject, text: parts.join("\n\n") + "\n" };
}

/** Told when the state cannot be read or written: nothing else is known. */
export function storeDownMail(now: Date): Mail {
  return {
    subject: "Uyarı: Veritabanı yanıt vermiyor",
    text:
      `UYARI: Veritabanı yanıt vermiyor ya da yazmıyor\nGiriş, üyelik ve satın alma denetimi şu an çalışmıyor olabilir. Düzelene kadar yeni bir uyarı gelmez.\n\nNe yapmalı: Bu e-postayı bir çalışma oturumuna ilet.\n\nDenetim zamanı: ${
        clock(now)
      } (Türkiye saati)\n`,
  };
}

// ------------------------------------------------------------------ reading

/** Runs a probe, and once more after a second when it fails. */
async function works(probe: () => Promise<boolean>): Promise<boolean> {
  for (let attempt = 0;; attempt++) {
    if (await probe().catch(() => false)) return true;
    if (attempt === 1) return false;
    await new Promise((resolve) => setTimeout(resolve, retry.pauseMs));
  }
}

const serviceHeaders = () => {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
};

/**
 * Asks the limiter for a call of an account that does not exist. A working
 * limiter tries to write and is refused by the foreign key (23503): the whole
 * way to the table is proven and no row is left.
 */
async function limiterWorks(): Promise<boolean> {
  const response = await fetch(
    `${Deno.env.get("SUPABASE_URL")}/rest/v1/rpc/motion_edge_rate_slot`,
    {
      method: "POST",
      signal: AbortSignal.timeout(HEALTH_CALL_TIMEOUT_MS),
      headers: serviceHeaders(),
      body: JSON.stringify({
        p_user_id: "00000000-0000-0000-0000-000000000000",
        p_endpoint: "health-alarm",
        p_limit: 1,
        p_window_seconds: 60,
      }),
    },
  );
  const answer = await response.json();
  return answer?.code === "23503";
}

async function authWorks(): Promise<boolean> {
  const response = await fetch(
    `${Deno.env.get("SUPABASE_URL")}/auth/v1/health`,
    {
      signal: AbortSignal.timeout(HEALTH_CALL_TIMEOUT_MS),
      headers: serviceHeaders(),
    },
  );
  await response.body?.cancel();
  return response.ok;
}

type Row = { counter_key: string; count: number };

async function read(now: Date): Promise<Reading> {
  const today = dayOf(now);
  const yesterday = dayOf(new Date(now.getTime() - 86_400_000));
  const bucket = bucketOf(now);
  const crashRecipient = parseRecipient(
    Deno.env.get("MOTION_OBSERVE_RECIPIENT_DSN"),
  );
  const [limiter, auth, notes, used, mails] = await Promise.all([
    works(limiterWorks),
    works(authWorks),
    twice(() =>
      healthRest<Row[]>(
        "GET",
        `${COUNTERS}?select=counter_key,count&counter_key=like.n:*` +
          `&day=in.(${yesterday},${today})&count=gt.${bucket - 144}` +
          `&order=count.desc`,
      )
    ),
    twice(() =>
      healthRest<Row[]>(
        "GET",
        `${COUNTERS}?select=counter_key,count&day=eq.${today}` +
          `&counter_key=in.("g:all","g:crash")`,
      )
    ),
    twice(() =>
      healthRest<Row[]>(
        "GET",
        `motion_consent_mail_counters?select=counter_key,count` +
          `&day=eq.${today}&counter_key=eq.g:${today}`,
      )
    ),
  ]);
  const failing = new Set<HealthSource>();
  if (!limiter) failing.add("limiter");
  if (!auth) failing.add("auth");
  if (
    crashRecipient === "invalid" &&
    observationMode(Deno.env.get("MOTION_OBSERVE_MODE")) !== "off"
  ) failing.add("recipient");
  // A failed probe is noted like a failed request, so a part that comes and
  // goes stays one event until it was quiet for a while.
  await Promise.all([...failing].map((source) => noteHealth(source, now)));
  const spans = new Map<HealthSource, number[]>();
  for (const source of SOURCES) {
    const found = new Set(
      notes.filter((row) => row.counter_key.startsWith(`n:${source}:`))
        .map((row) => row.count),
    );
    if (failing.has(source)) found.add(bucket);
    spans.set(source, [...found]);
  }
  const count = (rows: Row[], key: string) =>
    rows.find((row) => row.counter_key === key)?.count ?? 0;
  return {
    failing,
    spans,
    bucket,
    quotas: [
      {
        id: "quota_crash",
        used: count(used, "g:crash"),
        limit: crashRecipient !== null && crashRecipient !== "invalid"
          ? RECIPIENT_CRASH_LIMIT_PER_DAY
          : CRASH_GLOBAL_LIMIT_PER_DAY,
      },
      {
        id: "quota_usage",
        used: count(used, "g:all"),
        limit: GLOBAL_LIMIT_PER_DAY,
      },
      {
        id: "quota_consent_mail",
        used: count(mails, `g:${today}`),
        limit: CONSENT_MAIL_LIMIT_PER_DAY,
      },
    ],
  };
}

// -------------------------------------------------------------------- state

const stateRow = (key: string, count: number) => ({
  counter_key: key,
  day: STATE_DAY,
  count,
});

/** Runs a call that may safely run twice, and once more when it fails. */
async function twice<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, retry.pauseMs));
    return await work();
  }
}

async function readState(): Promise<Map<string, number>> {
  const rows = await twice(() =>
    healthRest<Row[]>(
      "GET",
      `${COUNTERS}?select=counter_key,count&day=eq.${STATE_DAY}`,
    )
  );
  return new Map(rows.map((row) => [row.counter_key, row.count]));
}

/** Takes the turn. False when another check took it since `previous`. */
async function takeTurn(
  previous: number | undefined,
  minute: number,
): Promise<boolean> {
  const taken = previous === undefined
    ? await healthRest<Row[]>(
      "POST",
      `${COUNTERS}?on_conflict=counter_key,day`,
      [stateRow("h:run", minute)],
      "resolution=ignore-duplicates,return=representation",
    )
    : await healthRest<Row[]>(
      "PATCH",
      `${COUNTERS}?counter_key=eq.h:run&day=eq.${STATE_DAY}&count=eq.${previous}`,
      { count: minute },
    );
  return taken.length === 1;
}

function dropState(keys: string[]): Promise<unknown> {
  return healthRest(
    "DELETE",
    `${COUNTERS}?day=eq.${STATE_DAY}&counter_key=in.(${
      keys.map((key) => `"${key}"`).join(",")
    })`,
    undefined,
    "return=minimal",
  );
}

/** The last moment at or before `now` at which a sign of life falls due. */
function signDue(now: Date): number {
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    SIGN_HOUR_UTC,
  );
  return Math.floor(
    (today <= now.getTime() ? today : today - 86_400_000) / MINUTE,
  );
}

// -------------------------------------------------------------------- check

export type Previous = "ok" | "failed" | "store_down";

export type CheckResult =
  | { result: "ok"; mail: "none" | "sent" }
  | { result: "too_soon"; mail: "none" }
  /** The database cannot keep the state; `known`: the caller told us so. */
  | { result: "store_down"; mail: "sent" | "known" }
  /** The recipient could not be reached; the next check tells it again. */
  | { result: "mail_failed" }
  /** Told, but not written down: the next check may tell it twice. */
  | { result: "state_not_saved" };

/**
 * One check. `send` answers true only when the mail server accepted the mail.
 * `previous`: how the last call ended for the caller. "store_down": this
 * recipient was already mailed that the database is down, so it is not told
 * again. "failed": no proper check for another reason; hides nothing.
 */
export async function check(
  now: Date,
  previous: Previous,
  send: (mail: Mail) => Promise<boolean>,
): Promise<CheckResult> {
  const minute = Math.floor(now.getTime() / MINUTE);
  let state: Map<string, number>;
  let reading: Reading;
  let silentSince: number | null;
  try {
    state = await readState();
    const last = state.get("h:run");
    if (
      last !== undefined && minute >= last &&
      minute - last < MIN_INTERVAL_MINUTES
    ) return { result: "too_soon", mail: "none" };
    silentSince = state.get("h:gap") ?? null;
    if (
      silentSince === null && last !== undefined &&
      minute - last > SILENCE_MINUTES
    ) {
      // Written before the turn is taken, so it is not lost with a lost mail.
      await twice(() => addCounterRows([stateRow("h:gap", last)]));
      silentSince = last;
    }
    let taken: boolean;
    try {
      taken = await takeTurn(last, minute);
    } catch {
      // The answer may be lost and the write done: look before trying again.
      taken = (await readState()).get("h:run") === minute ||
        await takeTurn(last, minute);
    }
    if (!taken) {
      return { result: "too_soon", mail: "none" };
    }
    reading = await read(now);
  } catch {
    if (previous === "store_down") {
      return { result: "store_down", mail: "known" };
    }
    return await send(storeDownMail(now))
      ? { result: "store_down", mail: "sent" }
      : { result: "mail_failed" };
  }

  const open = new Set(
    CONDITIONS.filter((id) => state.has(`h:open:${id}`)),
  );
  const holds = conditionsOf(reading, open);
  // A quota that was told stays told until its UTC day is over, also when a
  // returned slot takes the number below the mark again.
  for (const { id } of reading.quotas) {
    const opened = state.get(`h:open:${id}`);
    if (
      opened !== undefined && !holds.includes(id) &&
      dayOf(new Date(opened * MINUTE)) === dayOf(now)
    ) holds.push(id);
  }
  const news: News = {
    begun: holds.filter((id) => !open.has(id)),
    ended: [...open].filter((id) => !holds.includes(id)),
    going: holds.filter((id) => open.has(id)),
    silentSince,
    recovered: previous !== "ok",
    sign: (state.get("h:sign") ?? 0) < signDue(now),
  };
  const mail = mailOf(news, reading, now);
  if (mail === null) return { result: "ok", mail: "none" };
  if (!await send(mail)) return { result: "mail_failed" };

  try {
    const told = news.begun.map((id) => stateRow(`h:open:${id}`, minute));
    if (told.length) await addCounterRows(told);
    const over = news.ended.map((id) => `h:open:${id}`);
    if (silentSince !== null) over.push("h:gap");
    if (over.length) await dropState(over);
    if (news.sign) {
      await healthRest(
        "POST",
        `${COUNTERS}?on_conflict=counter_key,day`,
        [stateRow("h:sign", minute)],
        "resolution=merge-duplicates,return=minimal",
      );
      // The channel's own clean-up may not be running: old notes go here.
      await healthRest(
        "DELETE",
        `${COUNTERS}?counter_key=like.n:*&day=lt.${
          dayOf(new Date(now.getTime() - 86_400_000))
        }`,
        undefined,
        "return=minimal",
      );
    }
  } catch {
    return { result: "state_not_saved" };
  }
  return { result: "ok", mail: "sent" };
}
