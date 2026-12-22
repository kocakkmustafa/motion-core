// Notes for the health alarm (O2-099): "this part failed in these ten
// minutes", and nothing else. They lie in the day counters of the observation
// channel (motion_observation_counters, O2-097), so there is no second channel
// and no new table: one row per source and ten minutes, however many requests
// failed in them. No account, device, address or request value is in a note.
//
// Off unless MOTION_HEALTH_ALARM_MODE is exactly "on".

export type HealthSource = "limiter" | "auth" | "observe" | "recipient";

export const BUCKET_MS = 600_000;
export const HEALTH_CALL_TIMEOUT_MS = 5000;
const COUNTERS = "motion_observation_counters";

export function healthAlarmOn(): boolean {
  return Deno.env.get("MOTION_HEALTH_ALARM_MODE") === "on";
}

export const bucketOf = (now: Date) => Math.floor(now.getTime() / BUCKET_MS);
export const dayOf = (now: Date) => now.toISOString().slice(0, 10);

/** One call to the database as the server role. Throws on any failure. */
export async function healthRest<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  prefer = "return=representation",
): Promise<T> {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const response = await fetch(
    `${Deno.env.get("SUPABASE_URL")}/rest/v1/${path}`,
    {
      method,
      signal: AbortSignal.timeout(HEALTH_CALL_TIMEOUT_MS),
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Prefer: prefer,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
  const text = await response.text();
  if (!response.ok) throw new Error(`rest ${response.status}`);
  return (text === "" ? null : JSON.parse(text)) as T;
}

/** Writes counter rows; a row that is already there stays as it is. */
export function addCounterRows(
  rows: { counter_key: string; day: string; count: number }[],
): Promise<unknown> {
  return healthRest(
    "POST",
    `${COUNTERS}?on_conflict=counter_key,day`,
    rows,
    "resolution=ignore-duplicates,return=minimal",
  );
}

// The last ten minutes noted by this instance: a flood of failing requests
// costs one write, not one per request.
const noted = new Map<HealthSource, number>();

/**
 * Notes a failure in the background. The request that failed does not wait for
 * it and is not changed by it; a note that cannot be written is given up.
 */
export function noteHealth(
  source: HealthSource,
  now = new Date(),
): Promise<void> {
  const bucket = bucketOf(now);
  if (!healthAlarmOn() || noted.get(source) === bucket) {
    return Promise.resolve();
  }
  noted.set(source, bucket);
  const written = addCounterRows([{
    counter_key: `n:${source}:${bucket}`,
    day: dayOf(now),
    count: bucket,
  }]).then(() => {}, () => {
    noted.delete(source);
  });
  // Keeps the instance alive until the note is written (Supabase Edge).
  (globalThis as {
    EdgeRuntime?: { waitUntil(work: Promise<unknown>): void };
  }).EdgeRuntime?.waitUntil(written);
  return written;
}
