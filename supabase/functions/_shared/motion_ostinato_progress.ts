// Ostinato progress service (O2-083): what a request may contain and what one
// operation leads to. No table name, no session and no network here.
// Design: docs/sync/O2-082-D-progress-table-and-service.md, sections 3.2-3.8.
import type { RateLimit } from "./motion_edge_rate_limit.ts";
import type {
  LessonKey,
  ProgressTable,
  RowValues,
  StoredRow,
  Usage,
} from "./motion_ostinato_progress_table.ts";

/** ESTIMATE, not measured: a first sync of 744 lessons is about 40 calls. */
export const OSTINATO_PROGRESS_RATE: RateLimit = {
  endpoint: "ostinato-progress",
  limit: 60,
  windowSeconds: 600,
};
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_OPERATIONS = 25;
export const PULL_PAGE = 100;
export const MAX_ROWS = 1000;
export const MAX_ACCOUNT_CHARS = 2_000_000;
export const MAX_PAYLOAD_CHARS = 16_384;
export const MAX_DEVICES = 256;
const MAX_TRIES = 3;
/** The highest record format this server knows; it must learn one first. */
export const NEWEST_FORMAT = 2;

const U16 = 65_535;
const U32 = 4_294_967_295;
/** The farthest instant a Dart `DateTime` holds, in milliseconds. */
const MAX_TIME = 8_640_000_000_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COURSE = /^[a-z]{3}$/;
const LESSON = /^[a-z]{3}-s\d(-[a-z0-9]{1,8}){1,3}$/;
const TAG = /^[0-9a-f]{64}$/;
const EVIDENCE = ["self_report", "tuner_check", "drill_pass", "test_pass"];

export type Refusal =
  | "format_unsupported"
  | "newer_record"
  | "invalid"
  | "too_large"
  | "account_full";

class Refused extends Error {
  constructor(readonly reason: Refusal) {
    super(reason);
  }
}

// ------------------------------------------------------------ closed shapes

/** Returns the checked value or throws. Nothing is cut, guessed or dropped. */
type Checked<T = unknown> = (value: unknown) => T;

function invalid(): never {
  throw new Refused("invalid");
}

const text = (pattern: RegExp): Checked<string> => (value) =>
  typeof value === "string" && pattern.test(value) ? value : invalid();

const whole = (min: number, max: number): Checked<number> => (value) =>
  typeof value === "number" && Number.isInteger(value) && value >= min &&
    value <= max
    ? value
    : invalid();

const flag: Checked<boolean> = (value) =>
  typeof value === "boolean" ? value : invalid();

const orNull = <T>(check: Checked<T>): Checked<T | null> => (value) =>
  value === null ? null : check(value);

const time = whole(-MAX_TIME, MAX_TIME);
const criteria = whole(1, U32);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * An object with exactly these fields, written in this order. A field in
 * `optional` may be missing or null, and stays what it was.
 */
function shape(
  required: Record<string, Checked>,
  optional: Record<string, Checked> = {},
): Checked<Record<string, unknown>> {
  return (value) => {
    if (!isObject(value)) invalid();
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key)) {
        invalid();
      }
    }
    const out: Record<string, unknown> = {};
    for (const [key, check] of Object.entries(required)) {
      out[key] = Object.hasOwn(value, key) ? check(value[key]) : invalid();
    }
    for (const [key, check] of Object.entries(optional)) {
      if (Object.hasOwn(value, key)) out[key] = orNull(check)(value[key]);
    }
    return out;
  };
}

/** A list whose entries differ in `key`: two for one key have no right one. */
const listBy =
  (key: string, entry: Checked<Record<string, unknown>>): Checked =>
  (
    value,
  ) => {
    if (!Array.isArray(value)) invalid();
    const entries = value.map(entry);
    return new Set(entries.map((one) => one[key])).size === entries.length
      ? entries
      : invalid();
  };

const deviceRuns: Checked = (value) => {
  if (!isObject(value)) invalid();
  const ids = Object.keys(value);
  if (ids.length > MAX_DEVICES) throw new Refused("too_large");
  return Object.fromEntries(
    ids.sort().map((id) => [text(UUID)(id), whole(0, U32)(value[id])]),
  );
};

const attempt: Checked<Record<string, unknown>> = (value) => {
  const one = shape({
    criteria,
    passed: flag,
    bpm: whole(0, U16),
    correct: whole(0, U32),
    different: whole(0, U32),
    unheard: whole(0, U32),
    at: time,
  })(value);
  // An attempt without a single note is not one.
  return one.correct === 0 && one.different === 0 && one.unheard === 0
    ? invalid()
    : one;
};

const pass = shape({ at: time }, { bpm: whole(0, U16), criteria });

/**
 * Format 2. Names and ranges are those of the app's `ProgressRecord`; shares
 * are whole millionths and instants whole UTC milliseconds.
 */
const FORMAT_2 = shape({
  updatedAt: time,
  runsBase: whole(0, U32),
  runsByDevice: deviceRuns,
  bests: listBy("criteria", attempt),
  parts: listBy(
    "index",
    shape({ index: whole(0, U32), passed: flag, at: time }, { criteria }),
  ),
}, {
  bestAccuracyMillionths: whole(0, 1_000_000),
  bestHeardMillionths: whole(0, 1_000_000),
  bestBpm: whole(0, U16),
  lastRunAt: time,
  passed: pass,
  completed: pass,
  check: shape({
    evidence: (value) =>
      typeof value === "string" && EVIDENCE.includes(value) ? value : invalid(),
    at: time,
  }, { criteria }),
});

const PAYLOADS: Record<number, Checked> = { 2: FORMAT_2 };

// ---------------------------------------------------------------- operations

export interface Operation extends LessonKey {
  readonly generation: number;
  readonly deleted: boolean;
  readonly format: number;
  readonly deviceId: string;
  readonly baseTag: string | null;
  /** Written by the server from the checked fields; null for a deletion. */
  readonly payload: string | null;
  /** The version this operation stores, and what recognises its repeat. */
  readonly tag: string;
}

function lessonKey(value: Record<string, unknown>): LessonKey {
  const courseId = text(COURSE)(value.courseId);
  const lessonId = text(LESSON)(value.lessonId);
  if (lessonId.length > 40 || !lessonId.startsWith(`${courseId}-`)) invalid();
  return { courseId, lessonId };
}

const present: Checked = (value) => value;
const operationFields = shape({
  operationId: text(UUID),
  courseId: present,
  lessonId: present,
  generation: whole(0, 1_000_000),
  deleted: flag,
  format: whole(2, 1000),
  deviceId: text(UUID),
  baseTag: orNull(text(TAG)),
  payload: present,
});

function payloadText(
  fields: { deleted: boolean; format: number; payload: unknown },
): string | null {
  if (fields.deleted) return fields.payload === null ? null : invalid();
  if (fields.format > NEWEST_FORMAT) throw new Refused("format_unsupported");
  const written = JSON.stringify(PAYLOADS[fields.format](fields.payload));
  if (written.length > MAX_PAYLOAD_CHARS) throw new Refused("too_large");
  return written;
}

/** Throws `Refused`; the order of the checks is part of the contract (3.3). */
async function parseOperation(value: unknown): Promise<Operation> {
  const fields = operationFields(value) as {
    operationId: string;
    generation: number;
    deleted: boolean;
    format: number;
    deviceId: string;
    baseTag: string | null;
    payload: unknown;
  };
  const key = lessonKey(fields as unknown as Record<string, unknown>);
  const payload = payloadText(fields);
  const { operationId, generation, deleted, format, deviceId, baseTag } =
    fields;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([
      operationId,
      key.courseId,
      key.lessonId,
      generation,
      deleted,
      format,
      deviceId,
      baseTag,
      payload,
    ])),
  );
  const tag = Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  return {
    ...key,
    generation,
    deleted,
    format,
    deviceId,
    baseTag,
    payload,
    tag,
  };
}

// ------------------------------------------------------------------ envelope

export type Envelope =
  & { readonly expectedUserId: string }
  & (
    | { readonly action: "pull"; readonly after: LessonKey | null }
    | { readonly action: "push"; readonly operations: readonly unknown[] }
  );

/** The checked request, or null (400). Operations are looked at later. */
export function parseEnvelope(raw: string): Envelope | null {
  try {
    const body: unknown = JSON.parse(raw);
    if (!isObject(body)) return null;
    const expectedUserId: Checked = (value) =>
      typeof value === "string" ? value : invalid();
    if (body.action === "pull") {
      const checked = shape({ action: present, expectedUserId }, {
        after: (value) =>
          lessonKey(shape({ courseId: present, lessonId: present })(value)),
      })(body);
      return { after: null, ...checked } as Envelope;
    }
    if (body.action !== "push") return null;
    const checked = shape({
      action: present,
      expectedUserId,
      operations: (value) =>
        Array.isArray(value) && value.length >= 1 &&
          value.length <= MAX_OPERATIONS
          ? value
          : invalid(),
    })(body) as Extract<Envelope, { action: "push" }>;
    const lessons = checked.operations
      .map((one) => isObject(one) ? one.lessonId : undefined)
      .filter((lesson) => typeof lesson === "string");
    return new Set(lessons).size === lessons.length ? checked : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------- answers

export function recordOf(row: StoredRow) {
  return {
    courseId: row.course_id,
    lessonId: row.lesson_id,
    generation: row.generation,
    deleted: row.deleted,
    versionTag: row.version_tag,
    seq: row.seq,
    deviceId: row.device_id,
    format: row.format,
    payload: row.payload === null ? null : JSON.parse(row.payload),
  };
}

export type Result =
  & { readonly operationId: string | null }
  & (
    | {
      readonly outcome: "applied";
      readonly versionTag: string;
      readonly seq: number;
    }
    | {
      readonly outcome: "conflict";
      readonly record: ReturnType<typeof recordOf> | null;
    }
    | { readonly outcome: "refused"; readonly reason: Refusal }
  );
type Outcome = Result extends infer R
  ? R extends unknown ? Omit<R, "operationId"> : never
  : never;

export async function pull(
  table: ProgressTable,
  after: LessonKey | null,
  confirmAccount: () => Promise<void>,
) {
  const { rows, more } = await table.page(after, PULL_PAGE);
  // "Nothing stored" must not be said about a deleted account.
  if (!rows.length) await confirmAccount();
  const last = rows.at(-1);
  return {
    records: rows.map(recordOf),
    next: more && last
      ? { courseId: last.course_id, lessonId: last.lesson_id }
      : null,
  };
}

/** The account was deleted while the request was running. */
export class AccountGone extends Error {}

/** Three times another write came first: the caller answers 503. */
export class TooBusy extends Error {}

/**
 * Applies the operations one after the other; answers in their order.
 * `confirmAccount` asks Auth again and throws when the session is refused.
 */
export async function push(
  table: ProgressTable,
  operations: readonly unknown[],
  confirmAccount: () => Promise<void>,
): Promise<{ results: Result[] }> {
  // Read once per request and carried along: approximate by design (3.8).
  const account: { usage: Usage | null } = { usage: null };
  const results: Result[] = [];
  for (const one of operations) {
    const sent = isObject(one) ? one.operationId : null;
    const operationId = typeof sent === "string" && UUID.test(sent)
      ? sent
      : null;
    let outcome: Outcome;
    try {
      outcome = await apply(
        table,
        await parseOperation(one),
        account,
        confirmAccount,
      );
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      outcome = { outcome: "refused", reason: error.reason };
    }
    results.push({ operationId, ...outcome } as Result);
  }
  return { results };
}

/** Section 3.3, steps 2 to 9. The order is part of the contract. */
async function apply(
  table: ProgressTable,
  op: Operation,
  account: { usage: Usage | null },
  confirmAccount: () => Promise<void>,
): Promise<Outcome> {
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const row = await table.read(op);
    if (row?.version_tag === op.tag) return applied(row.version_tag, row.seq);
    if ((row?.version_tag ?? null) !== op.baseTag) {
      // "There is none" must not make a phone insert for a deleted account.
      if (!row) await confirmAccount();
      return conflict(row);
    }
    if (row) {
      const order = op.generation - row.generation ||
        Number(op.deleted) - Number(row.deleted);
      if (order === 0 && op.deleted) return applied(row.version_tag, row.seq);
      if (order < 0) return conflict(row);
      if (
        !op.deleted && !row.deleted && op.generation === row.generation &&
        op.format < row.format
      ) throw new Refused("newer_record");
    }
    const usage = account.usage ??= await table.usage();
    const chars = op.payload?.length ?? 0;
    const growth = chars - (row?.payload_chars ?? 0);
    if (
      (!row && usage.rows >= MAX_ROWS) ||
      (growth > 0 && usage.chars + growth > MAX_ACCOUNT_CHARS)
    ) throw new Refused("account_full");

    const seq = Math.max(usage.seq, row?.seq ?? 0) + 1;
    const values: RowValues = {
      generation: op.generation,
      deleted: op.deleted,
      version_tag: op.tag,
      seq,
      device_id: op.deviceId,
      written_at: new Date().toISOString(),
      format: op.format,
      payload_chars: chars,
      payload: op.payload,
    };
    const written = row
      ? await table.update(op, row.version_tag, values)
      : await table.insert(op, values);
    if (written === "refused") throw new Refused("invalid");
    if (written === "gone") throw new AccountGone();
    if (written === "written") {
      usage.seq = seq;
      usage.chars += growth;
      if (!row) usage.rows++;
      return applied(op.tag, seq);
    }
    account.usage = null;
  }
  throw new TooBusy();
}

const applied = (versionTag: string, seq: number): Outcome => ({
  outcome: "applied",
  versionTag,
  seq,
});

const conflict = (row: StoredRow | null): Outcome => ({
  outcome: "conflict",
  record: row && recordOf(row),
});
