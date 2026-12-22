// OST-133 against the real local stack: the observation endpoint and its
// ceilings. The endpoint is called in-process (no bearer token, like the
// app); rows are read with the service role. No store is contacted.
//   * a counter / a crash event is stored with only the closed fields; the
//     install marker is stored nowhere;
//   * frames outside the application are dropped;
//   * off-schema and oversized bodies are refused and write nothing;
//   * the per-device ceiling (50 a day) answers 429 with Retry-After;
//   * the global ceiling holds under parallel callers (exactly the ceiling
//     gets in, the refused write nothing and are not counted);
//   * the 30-day purge removes only rows strictly older than 30 days;
//   * O2-097: the kept row has exactly the published columns, holds nothing of
//     the sample person around it, and a test recipient gets one report.
import fields from "../../_shared/motion_observation_fields.v1.json" with {
  type: "json",
};
import {
  assertEquals,
  installFetchGuard,
  loadHandler,
  localEnv,
  rest,
  useHandlerEnv,
} from "./support.ts";

const env = localEnv();
useHandlerEnv(env);
Deno.env.set("MOTION_OBSERVE_MODE", "all");
const guard = installFetchGuard();
const handler = await loadHandler(
  () => import("../../motion-observe/index.ts"),
);

const MAX_DEVICE = 50;

function token(): string {
  return Array.from(
    crypto.getRandomValues(new Uint8Array(16)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

function counterBody(deviceToken: string, version: string, extra = {}) {
  return {
    deviceToken,
    appId: "ostinato",
    appVersion: version,
    platform: "ios",
    kind: "counter",
    permission: "adult_usage_v1",
    counterName: "first_lesson_done",
    ...extra,
  };
}

function post(body: unknown, method = "POST"): Promise<Response> {
  return handler(
    new Request("http://127.0.0.1/motion-observe", {
      method,
      headers: { "Content-Type": "application/json" },
      body: method === "POST"
        ? (typeof body === "string" ? body : JSON.stringify(body))
        : undefined,
    }),
  );
}

type Row = Record<string, unknown>;

async function rowsOf(version: string): Promise<Row[]> {
  return await rest(
    env,
    "GET",
    `motion_observations?app_version=eq.${version}&select=*`,
  ) as Row[];
}

async function wipe(version?: string): Promise<void> {
  await rest(
    env,
    "DELETE",
    version
      ? `motion_observations?app_version=eq.${version}`
      : "motion_observations?id=gte.0",
  );
  await rest(env, "DELETE", "motion_observation_counters?day=gte.2000-01-01");
}

Deno.test("a counter and a crash are stored with the closed fields only; the marker is stored nowhere", async () => {
  await wipe();
  const device = token();
  try {
    const counter = await post(counterBody(device, "9.1.0"));
    assertEquals(counter.status, 204, "counter accepted");
    assertEquals(await counter.text(), "", "no body is echoed");

    const crash = await post({
      deviceToken: device,
      appId: "ostinato",
      appVersion: "9.1.1",
      platform: "android",
      kind: "crash",
      permission: "adult_crash_v1",
      errorClass: "StateError",
      frames: [
        { file: "dart:async/zone.dart", line: 1, fn: "_rootRun" },
        { file: "package:flutter/src/a.dart", line: 2, fn: "x" },
        {
          file: "package:ostinato/audio/pitch.dart",
          line: 120,
          fn: "Pitch.run",
        },
      ],
    });
    assertEquals(crash.status, 204, "crash accepted");

    const [c] = await rowsOf("9.1.0");
    assertEquals(c.kind, "counter", "counter kind");
    assertEquals(c.counter_name, "first_lesson_done", "counter name");
    assertEquals(c.error_class, null, "no class on a counter");
    assertEquals(c.frames, null, "no frames on a counter");
    const [k] = await rowsOf("9.1.1");
    assertEquals(k.error_class, "StateError", "class");
    // jsonb does not keep key order: compare field by field, not as text.
    assertEquals(
      (k.frames as { file: string; line: number; fn: string }[]).map((f) => ({
        file: f.file,
        line: f.line,
        fn: f.fn,
      })),
      [{
        file: "package:ostinato/audio/pitch.dart",
        line: 120,
        fn: "Pitch.run",
      }],
      "only the application's own frame is stored",
    );
    assertEquals(
      Object.keys(c).sort(),
      [
        "app_id",
        "app_version",
        "counter_name",
        "error_class",
        "frames",
        "id",
        "kind",
        "platform",
        "received_at",
      ],
      "the row has no account, device or address column",
    );

    const everything = JSON.stringify([
      await rest(env, "GET", "motion_observations?select=*"),
      await rest(env, "GET", "motion_observation_counters?select=*"),
    ]);
    assertEquals(
      everything.includes(device),
      false,
      "the install marker is stored nowhere",
    );
    assertEquals(guard.blocked.length, 0, "no outbound call");
  } finally {
    await wipe();
  }
});

Deno.test("off-schema, oversized and wrong-method requests are refused and write nothing", async () => {
  await wipe();
  const device = token();
  try {
    const refused: [string, unknown, number][] = [
      [
        "free-text key",
        counterBody(device, "9.2.0", { message: "typed by a user" }),
        400,
      ],
      [
        "unknown counter",
        counterBody(device, "9.2.0", { counterName: "lesson_started" }),
        400,
      ],
      ["other app", counterBody(device, "9.2.0", { appId: "gravita" }), 400],
      ["bad marker", counterBody("not-a-marker", "9.2.0"), 400],
      ["not json", "this is not json", 400],
      [
        "free text in a crash class",
        {
          ...counterBody(device, "9.2.0"),
          kind: "crash",
          permission: "adult_crash_v1",
          counterName: undefined,
          errorClass: "Bad thing happened",
          frames: [],
        },
        400,
      ],
      [
        "oversized body",
        JSON.stringify(counterBody(device, "9.2.0", { pad: "x".repeat(9000) })),
        413,
      ],
    ];
    for (const [label, body, status] of refused) {
      const response = await post(body);
      assertEquals(response.status, status, label);
      await response.body?.cancel();
    }
    const wrongMethod = await post(null, "GET");
    assertEquals(wrongMethod.status, 405, "GET");
    await wrongMethod.body?.cancel();
    assertEquals(
      (await rest(env, "GET", "motion_observations?select=id") as Row[]).length,
      0,
      "nothing was written",
    );
  } finally {
    await wipe();
  }
});

Deno.test("the per-device ceiling answers 429 with Retry-After and writes nothing more", async () => {
  await wipe();
  const device = token();
  const other = token();
  try {
    for (let i = 0; i < MAX_DEVICE; i++) {
      const response = await post(counterBody(device, "9.3.0"));
      assertEquals(response.status, 204, `event ${i + 1} is let in`);
    }
    const refused = await post(counterBody(device, "9.3.0"));
    assertEquals(refused.status, 429, "the 51st event of the device");
    const wait = Number(refused.headers.get("Retry-After"));
    assertEquals(
      Number.isInteger(wait) && wait >= 1 && wait <= 86400,
      true,
      "Retry-After",
    );
    assertEquals((await refused.json()).error, "rate_limited", "error code");
    assertEquals(
      (await rowsOf("9.3.0")).length,
      MAX_DEVICE,
      "no row past the ceiling",
    );

    const another = await post(counterBody(other, "9.3.1"));
    assertEquals(another.status, 204, "another device is not affected");
  } finally {
    await wipe();
  }
});

Deno.test("the global ceiling holds under parallel callers (exactly the ceiling gets in)", async () => {
  await wipe();
  const today = new Date().toISOString().slice(0, 10);
  const version = "9.4.0";
  try {
    const answers = await Promise.all(
      Array.from(
        { length: 60 },
        () =>
          rest(env, "POST", "rpc/motion_observation_record", {
            p_device_token: token(),
            p_day: today,
            p_device_limit: 100,
            p_global_limit: 10,
            p_crash_limit: 10,
            p_app_version: version,
            p_platform: "ios",
            p_kind: "counter",
            p_counter_name: "restore",
            p_error_class: null,
            p_frames: null,
          }) as Promise<string>,
      ),
    );
    assertEquals(
      answers.filter((a) => a === "ok").length,
      10,
      "exactly 10 get in",
    );
    assertEquals(
      answers.filter((a) => a === "limit").length,
      50,
      "50 are refused",
    );
    assertEquals(
      (await rowsOf(version)).length,
      10,
      "only the granted rows exist",
    );
    const counters = await rest(
      env,
      "GET",
      "motion_observation_counters?counter_key=eq.g:all&select=count",
    ) as { count: number }[];
    assertEquals(
      counters[0].count,
      10,
      "the global counter equals the granted ten",
    );
    const devices = await rest(
      env,
      "GET",
      "motion_observation_counters?counter_key=like.d:*&select=counter_key",
    ) as unknown[];
    assertEquals(devices.length, 10, "refused calls left no device counter");
  } finally {
    await wipe();
  }
});

Deno.test("the crash ceiling holds under parallel callers and is separate from the counter ceiling", async () => {
  await wipe();
  const today = new Date().toISOString().slice(0, 10);
  const version = "9.4.5";
  const call = (kind: "crash" | "counter") =>
    rest(env, "POST", "rpc/motion_observation_record", {
      p_device_token: token(),
      p_day: today,
      p_device_limit: 100,
      p_global_limit: 10,
      p_crash_limit: 4,
      p_app_version: version,
      p_platform: "ios",
      p_kind: kind,
      p_counter_name: kind === "counter" ? "restore" : null,
      p_error_class: kind === "crash" ? "StateError" : null,
      p_frames: kind === "crash" ? [] : null,
    }) as Promise<string>;
  try {
    const crashes = await Promise.all(
      Array.from({ length: 30 }, () => call("crash")),
    );
    assertEquals(
      crashes.filter((a) => a === "ok").length,
      4,
      "exactly 4 crashes get in",
    );
    // The crash ceiling is full; counters are not affected by it.
    const counters = await Promise.all(
      Array.from({ length: 12 }, () => call("counter")),
    );
    assertEquals(
      counters.filter((a) => a === "ok").length,
      10,
      "counters have their own ceiling (10)",
    );
    assertEquals(
      (await rowsOf(version)).length,
      14,
      "4 crash rows + 10 counter rows",
    );
  } finally {
    await wipe();
  }
});

Deno.test("the purge removes only observations strictly older than 30 days", async () => {
  await wipe();
  const version = "9.5.0";
  const day = 24 * 3600 * 1000;
  const aged = (ms: number) => ({
    received_at: new Date(Date.now() - ms).toISOString(),
    app_id: "ostinato",
    app_version: version,
    platform: "ios",
    kind: "counter",
    counter_name: "restore",
  });
  try {
    await rest(env, "POST", "motion_observations", [
      aged(29 * day),
      aged(30 * day + 60_000), // a minute past 30 days: goes
      aged(45 * day),
    ]);
    const removed = await rest(
      env,
      "POST",
      "rpc/motion_purge_old_observations",
      {},
    );
    assertEquals(Number(removed) >= 2, true, "the two old rows are removed");
    const left = await rowsOf(version);
    assertEquals(left.length, 1, "the 29-day-old row stays");
  } finally {
    await wipe();
  }
});

Deno.test("sample report: the kept row and the test recipient hold nothing of the sender", async () => {
  await wipe();
  const device = token();
  const host = "recipient.example.invalid";
  const person = [
    "Anna",
    "anna@example.invalid",
    "203.0.113.7",
    "Annas-iPhone",
  ];
  const sent: string[] = [];
  guard.stub(host, (url, init) => {
    sent.push(
      `${url.href} ${
        JSON.stringify([...new Headers(init?.headers)])
      } ${init?.body}`,
    );
    return Response.json({ id: "x" });
  });
  Deno.env.set("MOTION_OBSERVE_RECIPIENT_DSN", `https://fixturekey@${host}/7`);
  try {
    const response = await handler(
      new Request("http://127.0.0.1/motion-observe", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `mail=${person[1]}`,
          "User-Agent": person[3],
          "X-Forwarded-For": person[2],
        },
        body: JSON.stringify({
          deviceToken: device,
          appId: "ostinato",
          appVersion: "9.6.0",
          platform: "ios",
          kind: "crash",
          permission: fields.permission.crash,
          errorClass: "StateError",
          frames: [
            { file: "file:///Users/Anna/main.dart", line: 1, fn: person[0] },
            { file: "package:ostinato/main.dart", line: 40, fn: "main" },
          ],
        }),
      }),
    );
    assertEquals(response.status, 204, "accepted");
    const [row] = await rowsOf("9.6.0");
    assertEquals(
      Object.keys(row).sort(),
      fields.stored.columns,
      "the published columns",
    );
    assertEquals(sent.length, 1, "one report to the test recipient");
    const kept = JSON.stringify([
      await rest(env, "GET", "motion_observations?select=*"),
      await rest(env, "GET", "motion_observation_counters?select=*"),
      sent,
    ]).toLowerCase();
    for (const value of [...person, device, "/users/"]) {
      assertEquals(kept.includes(value.toLowerCase()), false, value);
    }
  } finally {
    Deno.env.delete("MOTION_OBSERVE_RECIPIENT_DSN");
    await wipe();
  }
});
