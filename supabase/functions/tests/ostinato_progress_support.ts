// Request builders for the Ostinato progress tests (O2-083), used by the
// contract tests and by the tests on the local stack. All values are made up.
import type { Handler } from "./local/support.ts";

export const TABLE = "motion_ostinato_progress";
export const PHONE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const TABLET = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const LESSON = "gtr-s1-m02-02";

export type Json = Record<string, unknown>;

export function payload(runs = 1, change: Json = {}): Json {
  return {
    updatedAt: 1_798_000_000_000,
    runsBase: 0,
    runsByDevice: { [PHONE]: runs },
    bests: [],
    parts: [],
    ...change,
  };
}

/** A made-up device id; different for every number. */
export const deviceNumber = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A payload of exactly `chars` (500 or more) characters as stored. */
export function payloadOf(chars: number): Json {
  const parts: Json[] = [];
  const out = payload(1, { parts });
  const size = () => JSON.stringify(out).length;
  while (size() + 60 < chars) {
    parts.push({ index: parts.length, passed: true, at: 0 });
  }
  // Longer numbers take up the rest, one character for each digit.
  for (const part of parts) {
    part.at = Number("1".repeat(Math.min(15, 1 + chars - size())));
  }
  if (size() !== chars) throw new Error(`payloadOf(${chars}) gave ${size()}`);
  return out;
}

export function operation(change: Json = {}): Json {
  const lessonId = String(change.lessonId ?? LESSON);
  return {
    operationId: crypto.randomUUID(),
    courseId: lessonId.slice(0, 3),
    lessonId,
    generation: 0,
    deleted: false,
    format: 2,
    deviceId: PHONE,
    baseTag: null,
    payload: change.deleted === true ? null : payload(),
    ...change,
  };
}

/** Lesson ids in key order: 0 to 9999. */
export const lessonNumber = (n: number) =>
  `gtr-s1-m${String(n).padStart(4, "0")}`;

export type Answer = {
  status: number;
  // deno-lint-ignore no-explicit-any
  body: any;
  headers: Headers;
  text: string;
};

export async function send(
  handler: Handler,
  token: string | null,
  body: unknown,
): Promise<Answer> {
  const response = await handler(
    new Request("http://127.0.0.1/motion-ostinato-progress", {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
  const text = await response.text();
  if (response.headers.get("Cache-Control") !== "no-store") {
    throw new Error("an answer may be cached");
  }
  return {
    status: response.status,
    body: JSON.parse(text),
    headers: response.headers,
    text,
  };
}

/** One signed-in person: every request carries their own id. */
export function person(handler: Handler, token: string, id: string) {
  const pull = (after?: { courseId: string; lessonId: string } | null) =>
    send(handler, token, {
      action: "pull",
      expectedUserId: id,
      ...(after === undefined ? {} : { after }),
    });
  return {
    id,
    token,
    push: (...operations: Json[]) =>
      send(handler, token, { action: "push", expectedUserId: id, operations }),
    pull,
    /** Every record, page by page. */
    async all(): Promise<Json[]> {
      const records: Json[] = [];
      let after = null;
      do {
        const answer: Answer = await pull(after);
        if (answer.status !== 200) throw new Error(`pull: ${answer.status}`);
        records.push(...answer.body.records);
        after = answer.body.next;
      } while (after);
      return records;
    },
  };
}

export type Person = ReturnType<typeof person>;

/** Holds callers until `parties` of them have arrived. */
export function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  const gate = Promise.withResolvers<void>();
  return () => {
    if (++arrived >= parties) gate.resolve();
    return gate.promise;
  };
}
