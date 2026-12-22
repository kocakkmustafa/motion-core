// OST-133: server side of the observation channel. The validator is the first
// gate (the database CHECKs are the second): a closed vocabulary, no free
// text, only the application's own stack frames, a small body. Pure functions,
// so this file runs in CI without a database.
import {
  COUNTER_NAMES,
  CRASH_GLOBAL_LIMIT_PER_DAY,
  DEVICE_LIMIT_PER_DAY,
  GLOBAL_LIMIT_PER_DAY,
  MAX_BODY_BYTES,
  MAX_FRAMES,
  observationMode,
  observationResponse,
  parseObservation,
  readBoundedBody,
  retryAfterSeconds,
} from "./motion_observation.ts";

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${label}`);
}

function assertEquals(actual: unknown, expected: unknown, label: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`);
}

const TOKEN = "0123456789abcdef0123456789abcdef";

function counter(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    deviceToken: TOKEN,
    appId: "ostinato",
    appVersion: "2.0.0",
    platform: "ios",
    kind: "counter",
    permission: "adult_usage_v1",
    counterName: "first_lesson_done",
    ...overrides,
  });
}

function crash(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    deviceToken: TOKEN,
    appId: "ostinato",
    appVersion: "2.0.0+14",
    platform: "android",
    kind: "crash",
    permission: "adult_crash_v1",
    errorClass: "StateError",
    frames: [
      { file: "package:ostinato/audio/pitch.dart", line: 120, fn: "Pitch.run" },
    ],
    ...overrides,
  });
}

function rejected(raw: string, label: string, status = 400) {
  const result = parseObservation(raw);
  assert(!result.ok, `${label}: must be rejected`);
  assertEquals(result.status, status, `${label}: status`);
}

Deno.test("limits are the approved estimates", () => {
  assertEquals(DEVICE_LIMIT_PER_DAY, 50, "device limit per UTC day");
  assertEquals(GLOBAL_LIMIT_PER_DAY, 20000, "global counter limit per UTC day");
  assertEquals(
    CRASH_GLOBAL_LIMIT_PER_DAY,
    1000,
    "global CRASH limit per UTC day (separate from the counters)",
  );
  assertEquals(MAX_BODY_BYTES, 8192, "body limit");
  assertEquals(MAX_FRAMES, 20, "frame limit");
  assertEquals(
    [...COUNTER_NAMES],
    ["first_lesson_done", "day7_return", "subscription_started", "restore"],
    "the four counters of the ticket",
  );
});

Deno.test("a counter event is accepted and carries only the closed fields", () => {
  const result = parseObservation(counter());
  assert(result.ok, "valid counter");
  assertEquals(result.deviceToken, TOKEN, "device token");
  assertEquals(result.observation, {
    kind: "counter",
    appVersion: "2.0.0",
    platform: "ios",
    counterName: "first_lesson_done",
  }, "observation");
});

Deno.test("each of the four counter names is accepted, others are not", () => {
  for (const name of COUNTER_NAMES) {
    assert(parseObservation(counter({ counterName: name })).ok, name);
  }
  rejected(counter({ counterName: "lesson_started" }), "unknown counter");
  rejected(counter({ counterName: "First_lesson_done" }), "case matters");
  rejected(counter({ counterName: "restore " }), "trailing space");
});

Deno.test("a crash event keeps the class and the application's own frames", () => {
  const result = parseObservation(crash());
  assert(result.ok, "valid crash");
  assertEquals(result.observation, {
    kind: "crash",
    appVersion: "2.0.0+14",
    platform: "android",
    errorClass: "StateError",
    frames: [
      { file: "package:ostinato/audio/pitch.dart", line: 120, fn: "Pitch.run" },
    ],
  }, "observation");
});

Deno.test("frames outside the application are dropped, never stored", () => {
  const result = parseObservation(crash({
    frames: [
      { file: "dart:async/zone.dart", line: 1, fn: "_rootRun" },
      { file: "package:flutter/src/widgets/framework.dart", line: 9, fn: "x" },
      { file: "package:ostinato/ui/home.dart", line: 7, fn: "Home.build" },
      { file: "package:ostinato_other/x.dart", line: 3, fn: "y" },
      { file: "file:///Users/someone/app/lib/main.dart", line: 4, fn: "z" },
    ],
  }));
  assert(result.ok, "mixed frames");
  assertEquals(
    (result.observation as { frames: unknown }).frames,
    [{ file: "package:ostinato/ui/home.dart", line: 7, fn: "Home.build" }],
    "only the application frame is kept",
  );
});

Deno.test("an all-foreign trace is a crash with no frames", () => {
  const result = parseObservation(crash({
    frames: [{ file: "dart:core/x.dart", line: 1, fn: "a" }],
  }));
  assert(result.ok, "foreign only");
  assertEquals(
    (result.observation as { frames: unknown }).frames,
    [],
    "no frames",
  );
});

Deno.test("more than MAX_FRAMES application frames are cut to the first ones", () => {
  const many = Array.from({ length: 30 }, (_, i) => ({
    file: "package:ostinato/a.dart",
    line: i + 1,
    fn: "f",
  }));
  const result = parseObservation(crash({ frames: many }));
  assert(result.ok, "30 frames");
  const frames = (result.observation as { frames: { line: number }[] }).frames;
  assertEquals(frames.length, MAX_FRAMES, "cut to the limit");
  assertEquals(frames[0].line, 1, "the top of the trace stays");
});

Deno.test("an application frame must be exactly {file, line, fn} and well formed", () => {
  const frame = (over: Record<string, unknown>) =>
    crash({
      frames: [{
        file: "package:ostinato/a.dart",
        line: 1,
        fn: "f",
        ...over,
      }],
    });
  rejected(frame({ extra: "x" }), "extra key in a frame");
  rejected(frame({ line: -1 }), "negative line");
  rejected(frame({ line: 1.5 }), "fractional line");
  rejected(frame({ line: "12" }), "line as text");
  rejected(frame({ line: 10000000 }), "line too large");
  rejected(frame({ fn: "a b; drop table" }), "fn with free text characters");
  rejected(frame({ fn: "x".repeat(81) }), "fn too long");
  rejected(frame({ fn: "" }), "empty fn");
  rejected(frame({ file: "package:ostinato/../secret.dart" }), "path climbing");
  rejected(frame({ file: "package:ostinato/a.txt" }), "not a dart file");
  rejected(
    frame({ file: "package:ostinato/" + "a".repeat(120) + ".dart" }),
    "file too long",
  );
  rejected(crash({ frames: "none" }), "frames not a list");
  rejected(crash({ frames: [null] }), "a frame that is not an object");
  rejected(crash({ frames: [{ line: 1, fn: "f" }] }), "frame without file");
});

Deno.test("the closed vocabulary: ids, version, platform, class", () => {
  rejected(counter({ appId: "gravita" }), "another app");
  rejected(counter({ appId: "Ostinato" }), "app id case");
  rejected(counter({ appVersion: "2" }), "version without a dot");
  rejected(counter({ appVersion: "2.0.0 beta" }), "version with a space");
  rejected(
    counter({ appVersion: "2.0.0+" + "1".repeat(20) }),
    "version too long",
  );
  rejected(counter({ platform: "web" }), "unknown platform");
  rejected(crash({ errorClass: "Bad thing happened" }), "class with spaces");
  rejected(crash({ errorClass: "a/b" }), "class with a slash");
  rejected(crash({ errorClass: "E".repeat(81) }), "class too long");
  rejected(crash({ errorClass: "" }), "empty class");
});

Deno.test("a report without the matching permission is refused", () => {
  for (
    const [name, build] of [["counter", counter], ["crash", crash]] as const
  ) {
    const none = JSON.parse(build());
    delete none.permission;
    rejected(JSON.stringify(none), `${name}: no permission`);
    for (const value of ["", "teen_crash_v1", "ADULT_CRASH_V1", true, null]) {
      rejected(build({ permission: value }), `${name}: ${value}`);
    }
  }
  rejected(crash({ permission: "adult_usage_v1" }), "a yes to counters only");
  rejected(counter({ permission: "adult_crash_v1" }), "a yes to crashes only");
});

Deno.test("names that carry an id, a phone number or words are refused", () => {
  const frame = (over: Record<string, unknown>) =>
    crash({
      frames: [{ file: "package:ostinato/a.dart", line: 1, fn: "f", ...over }],
    });
  const run = "a1".repeat(8);
  rejected(counter({ appVersion: "2.0.0-anna" }), "a word behind the version");
  rejected(counter({ appVersion: "2.0.0+anna" }), "a word as build number");
  rejected(crash({ errorClass: "E5550001234" }), "phone number in the class");
  rejected(crash({ errorClass: run }), "token in the class");
  rejected(frame({ fn: "user.5550001234" }), "phone number in a function");
  rejected(frame({ fn: run }), "token in a function");
  rejected(frame({ fn: "Anna Example" }), "words in a function");
  rejected(frame({ fn: "new Anna Example" }), "words behind new");
  rejected(frame({ file: `package:ostinato/${run}.dart` }), "token in a file");
  for (
    const fn of [
      "new Pitch",
      "new Pitch.fromHz",
      "_StageState._start.<anonymous closure>",
      "main.<anonymous closure>.<anonymous closure>",
      "Mp3Reader.read",
    ]
  ) assert(parseObservation(frame({ fn })).ok, `real Dart name: ${fn}`);
});

Deno.test("the channel is off unless the switch says exactly crash or all", () => {
  for (const value of [undefined, "", "on", "true", "ALL", "crash ", "read"]) {
    assertEquals(observationMode(value), "off", `mode ${value}`);
  }
  assertEquals(observationMode("crash"), "crash", "crash");
  assertEquals(observationMode("all"), "all", "all");
});

Deno.test("no free text: unknown keys and mixed kinds are refused", () => {
  rejected(counter({ message: "the user typed this" }), "free text key");
  rejected(crash({ message: "boom" }), "crash message");
  rejected(crash({ userId: "abc" }), "an account id");
  rejected(counter({ errorClass: "StateError" }), "counter with a class");
  rejected(counter({ frames: [] }), "counter with frames");
  rejected(crash({ counterName: "restore" }), "crash with a counter name");
  rejected(JSON.stringify({ ...JSON.parse(crash()), kind: "note" }), "kind");
  const noClass = JSON.parse(crash());
  delete noClass.errorClass;
  rejected(JSON.stringify(noClass), "crash without a class");
  const noFrames = JSON.parse(crash());
  delete noFrames.frames;
  rejected(JSON.stringify(noFrames), "crash without frames");
  const noName = JSON.parse(counter());
  delete noName.counterName;
  rejected(JSON.stringify(noName), "counter without a name");
});

Deno.test("the device token is a random 128-bit marker (32 lower-case hex)", () => {
  rejected(counter({ deviceToken: TOKEN.toUpperCase() }), "upper case");
  rejected(counter({ deviceToken: TOKEN.slice(1) }), "too short");
  rejected(counter({ deviceToken: TOKEN + "0" }), "too long");
  rejected(counter({ deviceToken: "zz" + TOKEN.slice(2) }), "not hex");
  const none = JSON.parse(counter());
  delete none.deviceToken;
  rejected(JSON.stringify(none), "no token");
});

Deno.test("garbage bodies are refused", () => {
  rejected("", "empty");
  rejected("not json", "not json");
  rejected("[]", "an array");
  rejected("null", "null");
  rejected('"text"', "a string");
  rejected("{}", "empty object");
});

Deno.test("the body is bounded before parsing (Content-Length and stream)", async () => {
  const small = await readBoundedBody(
    new Request("http://x/", { method: "POST", body: counter() }),
  );
  assertEquals(small, counter(), "a small body is read whole");

  const declared = new Request("http://x/", {
    method: "POST",
    headers: { "Content-Length": String(MAX_BODY_BYTES + 1) },
    body: "x",
  });
  assertEquals(await readBoundedBody(declared), "too_large", "declared size");

  const streamed = new Request("http://x/", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        const chunk = new Uint8Array(1024).fill(97);
        for (let i = 0; i < 10; i++) controller.enqueue(chunk);
        controller.close();
      },
    }),
    // deno-lint-ignore no-explicit-any
    duplex: "half" as any,
  } as RequestInit);
  assertEquals(await readBoundedBody(streamed), "too_large", "streamed size");

  const exact = "a".repeat(MAX_BODY_BYTES);
  assertEquals(
    await readBoundedBody(
      new Request("http://x/", { method: "POST", body: exact }),
    ),
    exact,
    "exactly the limit is allowed",
  );
});

Deno.test("a body stream that fails midway is 'unreadable', never an uncaught throw", async () => {
  const broken = new Request("http://x/", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
        controller.error(new Error("connection dropped"));
      },
    }),
    // deno-lint-ignore no-explicit-any
    duplex: "half" as any,
  } as RequestInit);
  assertEquals(await readBoundedBody(broken), "unreadable", "dropped stream");
  assertEquals(
    observationResponse("unreadable", new Date()).status,
    400,
    "an unreadable body is a 400",
  );
});

Deno.test("an oversized body maps to 413 before any parsing", () => {
  assertEquals(observationResponse("too_large", new Date()).status, 413, "413");
});

Deno.test("responses: 204 on success, 429 + Retry-After at the cap, 503 fail-closed", async () => {
  const now = new Date("2026-12-03T23:59:30.000Z");
  const ok = observationResponse("ok", now);
  assertEquals(ok.status, 204, "ok");
  assertEquals(await ok.text(), "", "no body is echoed");

  const limit = observationResponse("limit", now);
  assertEquals(limit.status, 429, "limit");
  assertEquals(
    limit.headers.get("Retry-After"),
    "30",
    "seconds to the next UTC day",
  );
  assertEquals((await limit.json()).error, "rate_limited", "error code");

  const failed = observationResponse("unavailable", now);
  assertEquals(
    failed.status,
    503,
    "limiter or database failure is fail-closed",
  );
  assertEquals((await failed.json()).error, "observation_unavailable", "code");
});

Deno.test("Retry-After is a whole number of seconds, at least one, to the UTC midnight", () => {
  assertEquals(
    retryAfterSeconds(new Date("2026-12-03T00:00:00.000Z")),
    86400,
    "start of day",
  );
  assertEquals(
    retryAfterSeconds(new Date("2026-12-03T23:59:59.500Z")),
    1,
    "last half second",
  );
  assertEquals(
    retryAfterSeconds(new Date("2026-12-03T12:00:00.000Z")),
    43200,
    "noon",
  );
});
