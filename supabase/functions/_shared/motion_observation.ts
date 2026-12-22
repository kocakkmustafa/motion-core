// Server side of the observation channel (OST-133; client half: OST-007).
//
// What this channel may carry, and nothing else: a closed set of fields.
//   counter  one of four product counters (no per-person data);
//   crash    an error CLASS name and the application's own stack frames.
// No free text, no message, no account id, no address. The first gate is this
// validator; the database CHECK constraints (migration
// 20261204100000_motion_observations.sql) are the second, so a bug here cannot
// widen what is stored. Since O2-097 this file is the stricter of the two:
// only a build number behind the version, only the spaces a Dart function name
// has, nothing that looks like an id or a phone number. The complete field
// list is motion_observation_fields.v1.json.
//
// The device token is a random 128-bit marker the app makes once at install
// (32 lower-case hex). It is used only to count events per device per UTC day
// (digested with the day's salt inside the database) and is never stored in
// the observation row.

export const MAX_BODY_BYTES = 8192;
export const MAX_FRAMES = 20;
// Ceilings per UTC day (ESTIMATES, not measured in production: a legitimate
// device sends a handful of events a day). Tighten or loosen from the 429
// rate in production.
export const DEVICE_LIMIT_PER_DAY = 50;
export const GLOBAL_LIMIT_PER_DAY = 20000;
// Crash events have their OWN, lower global ceiling (a crash row is ~4.7 KB,
// a counter row is tiny): worst case 1,000 x 4.7 KB x 30 days ~ 141 MB. It is
// exhausted independently of the counters. Also an ESTIMATE, not measured.
export const CRASH_GLOBAL_LIMIT_PER_DAY = 1000;

export const COUNTER_NAMES = [
  "first_lesson_done",
  "day7_return",
  "subscription_started",
  "restore",
] as const;
export type CounterName = typeof COUNTER_NAMES[number];

export interface Frame {
  file: string;
  line: number;
  fn: string;
}

export type Observation =
  | {
    kind: "counter";
    appVersion: string;
    platform: Platform;
    counterName: CounterName;
  }
  | {
    kind: "crash";
    appVersion: string;
    platform: Platform;
    errorClass: string;
    frames: Frame[];
  };

type Platform = "ios" | "android";

// What the sender must state (O2-097): an adult who switched this on. A yes to
// crash reports is not a yes to counters. The server cannot check it; without
// it nothing is taken. It is not stored.
export const PERMISSION = {
  crash: "adult_crash_v1",
  counter: "adult_usage_v1",
} as const;

export type ObservationMode = "off" | "crash" | "all";

/** Unknown values close the channel: a deploy alone never opens it. */
export function observationMode(value: string | undefined): ObservationMode {
  return value === "crash" || value === "all" ? value : "off";
}

export type ParseResult =
  | { ok: true; deviceToken: string; observation: Observation }
  | { ok: false; status: 400; error: "invalid_request" };

// The migration's CHECK constraints hold the same or a wider form.
const DEVICE_TOKEN = /^[0-9a-f]{32}$/;
const APP_VERSION = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(\+[0-9]{1,5})?$/;
const ERROR_CLASS = /^[A-Za-z0-9_.]{1,80}$/;
const FRAME_FILE =
  /^package:ostinato\/[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*\.dart$/;
const FRAME_FILE_MAX = 120;
const FRAME_FN = /^[A-Za-z0-9_.<>$ ]{1,80}$/;
const FRAME_LINE_MAX = 99_999;
// A frame is the application's own when its file is under this package.
const APP_PACKAGE_PREFIX = "package:ostinato/";
// The only spaces a Dart function name has in a trace.
const DART_FN_SPACES = /^new |<anonymous closure>/g;

/**
 * An id, a token, a phone number or an internet address written into a name,
 * also with dots, dashes or underscores between its parts. The app must drop
 * such a name before it sends (O2-098): here it costs the whole report.
 */
function identityLike(text: string): boolean {
  return /[0-9](?:[._-]?[0-9]){5,}/.test(text) ||
    /[0-9]{1,3}(?:\.[0-9]{1,3}){3}/.test(text) ||
    /[0-9a-f]{8}[._-]?[0-9a-f]{4}[._-]?[0-9a-f]{4}/i.test(text) ||
    (text.match(/[A-Za-z0-9]{16,}/g) ?? []).some((run) => /[0-9]/.test(run));
}

const REFUSED: ParseResult = {
  ok: false,
  status: 400,
  error: "invalid_request",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...keys].sort();
  return actual.length === wanted.length &&
    actual.every((key, i) => key === wanted[i]);
}

/**
 * Validates one stack frame list. Frames outside the application are checked
 * only for shape and then DROPPED (they are never stored); the application's
 * own frames must be fully well formed. Returns null for a malformed list.
 */
function ownFrames(value: unknown): Frame[] | null {
  if (!Array.isArray(value)) return null;
  const kept: Frame[] = [];
  for (const raw of value) {
    if (!isPlainObject(raw) || !hasExactKeys(raw, ["file", "line", "fn"])) {
      return null;
    }
    const { file, line, fn } = raw;
    if (typeof file !== "string" || typeof fn !== "string") return null;
    if (typeof line !== "number") return null;
    if (!file.startsWith(APP_PACKAGE_PREFIX)) continue; // dropped, not stored
    if (
      file.length > FRAME_FILE_MAX || !FRAME_FILE.test(file) ||
      !FRAME_FN.test(fn) || fn.replaceAll(DART_FN_SPACES, "").includes(" ") ||
      identityLike(file) || identityLike(fn) ||
      !Number.isInteger(line) || line < 0 || line > FRAME_LINE_MAX
    ) return null;
    kept.push({ file, line, fn });
  }
  return kept.slice(0, MAX_FRAMES);
}

/** Parses and validates a request body; everything unknown is refused. */
export function parseObservation(raw: string): ParseResult {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return REFUSED;
  }
  if (!isPlainObject(body)) return REFUSED;
  const common = [
    "deviceToken",
    "appId",
    "appVersion",
    "platform",
    "kind",
    "permission",
  ];
  const { deviceToken, appId, appVersion, platform, kind, permission } = body;
  if (
    typeof deviceToken !== "string" || !DEVICE_TOKEN.test(deviceToken) ||
    appId !== "ostinato" ||
    typeof appVersion !== "string" || !APP_VERSION.test(appVersion) ||
    (platform !== "ios" && platform !== "android")
  ) return REFUSED;

  if (kind === "counter") {
    if (
      !hasExactKeys(body, [...common, "counterName"]) ||
      permission !== PERMISSION.counter
    ) return REFUSED;
    const { counterName } = body;
    if (
      typeof counterName !== "string" ||
      !(COUNTER_NAMES as readonly string[]).includes(counterName)
    ) return REFUSED;
    return {
      ok: true,
      deviceToken,
      observation: {
        kind: "counter",
        appVersion,
        platform,
        counterName: counterName as CounterName,
      },
    };
  }
  if (kind === "crash") {
    if (
      !hasExactKeys(body, [...common, "errorClass", "frames"]) ||
      permission !== PERMISSION.crash
    ) return REFUSED;
    const { errorClass } = body;
    if (
      typeof errorClass !== "string" || !ERROR_CLASS.test(errorClass) ||
      identityLike(errorClass)
    ) return REFUSED;
    const frames = ownFrames(body.frames);
    if (frames === null) return REFUSED;
    return {
      ok: true,
      deviceToken,
      observation: { kind: "crash", appVersion, platform, errorClass, frames },
    };
  }
  return REFUSED;
}

/**
 * Reads the body but never more than MAX_BODY_BYTES: a declared size over the
 * limit is refused before reading, and a stream that grows past it is cut.
 */
export async function readBoundedBody(
  request: Request,
): Promise<string | "too_large" | "unreadable"> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null) {
    const size = Number(declared);
    if (!Number.isFinite(size) || size > MAX_BODY_BYTES) return "too_large";
  }
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        return "too_large";
      }
      chunks.push(value);
    }
  } catch {
    // The client dropped the connection midway: not an uncaught error.
    return "unreadable";
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Whole seconds (at least one) to the next UTC midnight: when the day's counters start over. */
export function retryAfterSeconds(now: Date): number {
  const next = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  );
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

export type Outcome =
  | "ok"
  | "off"
  | "limit"
  | "unavailable"
  | "too_large"
  | "unreadable";

/** The finished response. Nothing of the request is ever echoed back. */
export function observationResponse(outcome: Outcome, now: Date): Response {
  switch (outcome) {
    case "ok":
      return new Response(null, { status: 204 });
    case "off":
      return Response.json({ error: "observation_off" }, { status: 503 });
    case "limit":
      return Response.json({ error: "rate_limited" }, {
        status: 429,
        headers: { "Retry-After": String(retryAfterSeconds(now)) },
      });
    case "too_large":
      return Response.json({ error: "payload_too_large" }, { status: 413 });
    case "unreadable":
      return Response.json({ error: "invalid_request" }, { status: 400 });
    case "unavailable":
      return Response.json({ error: "observation_unavailable" }, {
        status: 503,
      });
  }
}
