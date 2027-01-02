import { secretKey } from "../_shared/motion_api_keys.ts";
import { readBoundedText } from "../_shared/motion_body_limit.ts";
import { check, type Mail } from "../_shared/motion_health_alarm.ts";
import { healthAlarmOn } from "../_shared/motion_health_note.ts";
import {
  readSmtpConfig,
  smtpAddress,
  submitSmtpMail,
} from "../_shared/motion_smtp.ts";

// The health and quota alarm (O2-099). A schedule outside this project calls
// it every 30 minutes (tools/health_alarm/watch.py); one call is one check
// (_shared/motion_health_alarm.ts). Who is told, what raises an alarm and what
// happens when nobody can be told: docs/94-SAGLIK-ALARMI.md.
//
// POST {"previous": "ok" | "failed" | "store_down"} with the header x-health-alarm-key.
// No bearer token (verify_jwt = false): the caller has no account.
//
// Switched off until MOTION_HEALTH_ALARM_MODE is "on". The one recipient is
// MOTION_HEALTH_ALARM_TO; the mail goes out through the same sender as the
// parent mails (_shared/motion_smtp.ts). The answer and the log name a result, never an address,
// a key or a number of the project. A 5xx means "nobody was
// told", except state_not_saved: told, and perhaps told again next time.

const MAX_BODY_BYTES = 256;
const KEY_HEADER = "x-health-alarm-key";

const digest = async (value: string) =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );

/** Compares over digests, so the time says nothing about the key. */
async function sameKey(given: string, wanted: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(given), digest(wanted)]);
  return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0;
}

const answer = (body: Record<string, string>, status: number) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function notReady(issue: string): Response {
  // The name of the setting, never its value.
  console.error(JSON.stringify({ event: "motion_health_alarm_setup", issue }));
  return answer({ error: "not_configured" }, 503);
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") {
    return Response.json({ error: "method_not_allowed" }, {
      status: 405,
      headers: { Allow: "POST" },
    });
  }
  if (!healthAlarmOn()) return answer({ error: "health_alarm_off" }, 503);
  const wanted = Deno.env.get("MOTION_HEALTH_ALARM_KEY") ?? "";
  if (wanted.length < 32) return notReady("MOTION_HEALTH_ALARM_KEY");
  if (!await sameKey(request.headers.get(KEY_HEADER) ?? "", wanted)) {
    return answer({ error: "unauthorized" }, 401);
  }
  const raw = await readBoundedText(request, MAX_BODY_BYTES);
  let previous: unknown;
  try {
    previous = JSON.parse(raw ?? "")?.previous;
  } catch {
    // answered below
  }
  if (
    previous !== "ok" && previous !== "failed" && previous !== "store_down"
  ) {
    return answer({ error: "invalid_request" }, 400);
  }
  if (!Deno.env.get("SUPABASE_URL")) return notReady("SUPABASE_URL");
  if (!secretKey()) return notReady("SUPABASE_SECRET_KEYS");
  const to = Deno.env.get("MOTION_HEALTH_ALARM_TO")?.trim() ?? "";
  if (to === "" || smtpAddress(to) !== to) {
    return notReady("MOTION_HEALTH_ALARM_TO");
  }
  const smtp = readSmtpConfig();
  if (!smtp.config) return notReady(smtp.issue);
  const config = smtp.config;

  const send = async (mail: Mail): Promise<boolean> => {
    const outcome = await submitSmtpMail(config, { to, ...mail });
    if (outcome.ok) return true;
    console.error(JSON.stringify({
      event: "motion_health_alarm_mail_failed",
      failure: outcome.failure,
      stage: outcome.stage,
      ...(outcome.code === undefined ? {} : { code: outcome.code }),
    }));
    return false;
  };
  const done = await check(new Date(), previous, send);
  if (done.result === "mail_failed" || done.result === "state_not_saved") {
    return answer({ error: done.result }, 503);
  }
  return answer(done, 200);
});
