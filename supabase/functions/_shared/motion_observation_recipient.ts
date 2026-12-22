// The recipient of crash reports (O2-097): one free, limited error service
// that speaks the Sentry envelope protocol. Nothing here names a service: the
// address is one secret (MOTION_OBSERVE_RECIPIENT_DSN) that the founder enters.
// Without it a report stays in our own table and leaves nothing behind it.
//
// What is sent is built from the fields of the stored row and nothing else:
// no install marker, no address, no user, no request header. The complete list
// is in motion_observation_fields.v1.json, and a test holds this file to it.
import type { Observation } from "./motion_observation.ts";

export type CrashObservation = Extract<Observation, { kind: "crash" }>;

export interface Recipient {
  url: string;
  publicKey: string;
}

export const RECIPIENT_TIMEOUT_MS = 3000;
// Reports accepted per UTC day while a recipient is set. The free plan this
// was measured against takes 5,000 a month; 31 days x 150 = 4,650.
export const RECIPIENT_CRASH_LIMIT_PER_DAY = 150;

const CLIENT = "motion-observe/1";
const LOOPBACK = new Set(["127.0.0.1", "localhost"]);

/**
 * Reads `https://<public key>@<host>[/<path>]/<project number>`.
 * Unset is null (no recipient). Anything else that is not exactly that form is
 * "invalid": the caller closes the channel instead of guessing. Plain http is
 * accepted only for a test recipient on this machine.
 */
export function parseRecipient(
  dsn: string | undefined,
): Recipient | null | "invalid" {
  if (dsn === undefined || dsn.trim() === "") return null;
  let url: URL;
  try {
    url = new URL(dsn.trim());
  } catch {
    return "invalid";
  }
  const secure = url.protocol === "https:" ||
    (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  const path = /^((?:\/[A-Za-z0-9_-]+)*)\/([0-9]{1,20})$/.exec(url.pathname);
  if (
    !secure || !path || !/^[A-Za-z0-9]{1,64}$/.test(url.username) ||
    url.password !== "" || url.search !== "" || url.hash !== ""
  ) return "invalid";
  return {
    url: `${url.origin}${path[1]}/api/${path[2]}/envelope/`,
    publicKey: url.username,
  };
}

/** A random id the protocol asks for. It is new per report and stored nowhere. */
function newEventId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

/** The time of the row: rounded down to the hour, like `received_at`. */
function hourOf(now: Date): string {
  return new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000)
    .toISOString();
}

export function recipientEvent(
  crash: CrashObservation,
  now: Date,
  eventId = newEventId(),
) {
  return {
    event_id: eventId,
    timestamp: hourOf(now),
    platform: "other",
    level: "error",
    environment: "production",
    release: `ostinato@${crash.appVersion}`,
    tags: { platform: crash.platform },
    exception: {
      values: [{
        type: crash.errorClass,
        // The protocol wants the oldest call first; a Dart trace starts with
        // the newest. It also refuses an empty frame list.
        ...(crash.frames.length === 0 ? {} : {
          stacktrace: {
            frames: crash.frames.toReversed().map((frame) => ({
              filename: frame.file,
              function: frame.fn,
              lineno: frame.line,
              in_app: true,
            })),
          },
        }),
      }],
    },
  };
}

export function recipientEnvelope(
  event: ReturnType<typeof recipientEvent>,
): string {
  const payload = JSON.stringify(event);
  const length = new TextEncoder().encode(payload).byteLength;
  return [
    JSON.stringify({ event_id: event.event_id }),
    JSON.stringify({ type: "event", length }),
    payload,
  ].join("\n") + "\n";
}

/**
 * Sends one report once. Never throws and never repeats: the row is already
 * stored, so a failure costs only the copy. Answers null when it arrived, or a
 * short reason for the log (a status or "network"; never the address).
 */
export async function deliver(
  recipient: Recipient,
  crash: CrashObservation,
  now: Date,
  timeoutMs = RECIPIENT_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const response = await fetch(recipient.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "Content-Type": "application/x-sentry-envelope",
        "User-Agent": CLIENT,
        "X-Sentry-Auth":
          `Sentry sentry_version=7, sentry_client=${CLIENT}, sentry_key=${recipient.publicKey}`,
      },
      body: recipientEnvelope(recipientEvent(crash, now)),
    });
    await response.body?.cancel();
    return response.status === 200 ? null : String(response.status);
  } catch {
    return "network";
  }
}
