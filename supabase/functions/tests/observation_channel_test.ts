// O2-097: the crash report from the request to the recipient, with sample data
// only. The production handler runs in-process; the database is a fake that
// keeps what it is given, and the recipient is a real HTTP server on this
// machine, so the bytes that would leave are the bytes that are looked at.
// Every other host throws.
//
// The sample person below is made up. Each of their details is put into the
// places a phone or a careless client could put it, and none may come out.
import fields from "../_shared/motion_observation_fields.v1.json" with {
  type: "json",
};
import {
  observationResponse,
  PERMISSION,
} from "../_shared/motion_observation.ts";
import {
  deliver,
  parseRecipient,
  type Recipient,
} from "../_shared/motion_observation_recipient.ts";
import { assertEquals, loadHandler } from "./local/support.ts";

type Json = Record<string, unknown>;

const DATABASE = "http://127.0.0.1:55321";
const MODE = "MOTION_OBSERVE_MODE";
const DSN = "MOTION_OBSERVE_RECIPIENT_DSN";
Deno.env.set("SUPABASE_URL", DATABASE);
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture");

const PERSON = {
  name: "Anna Example",
  mail: "anna@example.invalid",
  phone: "5550001234",
  address: "203.0.113.7",
  account: "a1b2c3d4-e5f6-4a7b-8c9d-e0f1a2b3c4d5",
  device: "Annas-iPhone",
  folder: "/Users/anna",
  session: "fixture-session",
};
const MARKER = "ab".repeat(16);

const SAMPLE = {
  deviceToken: MARKER,
  appId: "ostinato",
  appVersion: "2.0.0+13",
  platform: "ios",
  kind: "crash",
  permission: PERMISSION.crash,
  errorClass: "StateError",
  frames: [
    {
      file: "package:ostinato/app/tuner/tuner_controller.dart",
      line: 88,
      fn: "TunerController.start.<anonymous closure>",
    },
    { file: "dart:async/zone.dart", line: 1, fn: "_rootRun" },
    {
      file: `file://${PERSON.folder}/ostinato/lib/main.dart`,
      line: 2,
      fn: PERSON.name,
    },
    { file: "package:ostinato/main.dart", line: 40, fn: "main" },
  ],
};

// --------------------------------------------------- database and recipient
let stored: Json[] = [];
let databaseAnswer: () => Response = () => Response.json("ok");
let logs: string[] = [];
let received: { path: string; headers: Headers; body: string }[] = [];
let recipientAnswer: () => Response | Promise<Response> = () =>
  Response.json({});

const server = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen: () => {} },
  async (request) => {
    received.push({
      path: new URL(request.url).pathname,
      headers: request.headers,
      body: await request.text(),
    });
    return await recipientAnswer();
  },
);
const RECIPIENT = `127.0.0.1:${server.addr.port}`;
const TEST_DSN = `http://fixturekey@${RECIPIENT}/7`;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.host === RECIPIENT) return await realFetch(input, init);
  if (
    url.origin === DATABASE &&
    url.pathname === "/rest/v1/rpc/motion_observation_record"
  ) {
    stored.push(await request.json());
    return databaseAnswer();
  }
  throw new Error(`blocked outbound host ${url.host}`);
}) as typeof fetch;
const LOGGERS = ["debug", "error", "info", "log", "warn"] as const;
const realConsole = { ...console };

const handler = await loadHandler(() => import("../motion-observe/index.ts"));

async function run(
  settings: { mode?: string; dsn?: string },
  test: () => Promise<void>,
) {
  stored = [];
  received = [];
  logs = [];
  databaseAnswer = () => Response.json("ok");
  recipientAnswer = () => Response.json({ id: "x" });
  Deno.env.delete(MODE);
  Deno.env.delete(DSN);
  if (settings.mode !== undefined) Deno.env.set(MODE, settings.mode);
  if (settings.dsn !== undefined) Deno.env.set(DSN, settings.dsn);
  for (const name of LOGGERS) {
    console[name] = (...parts: unknown[]) => void logs.push(parts.join(" "));
  }
  try {
    await test();
  } finally {
    for (const name of LOGGERS) console[name] = realConsole[name];
  }
}

/** A request with everything a phone and a network put around the body. */
async function send(body: unknown): Promise<{ status: number; text: string }> {
  const response = await handler(
    new Request("http://127.0.0.1/motion-observe", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${PERSON.session}`,
        Cookie: `account=${PERSON.account}`,
        "User-Agent": `Ostinato (${PERSON.device})`,
        "X-Forwarded-For": PERSON.address,
        "CF-Connecting-IP": PERSON.address,
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, text: await response.text() };
}

// -------------------------------------------------------- looking at a record
/** Every value of a record with its path; list positions become []. */
function leaves(value: unknown, path = ""): [string, string][] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => leaves(item, `${path}[]`));
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, item]) =>
      leaves(item, path === "" ? key : `${path}.${key}`)
    );
  }
  return [[path, String(value)]];
}

const PERSONAL: [string, RegExp][] = [
  ["mail address", /@[A-Za-z0-9-]+\.[A-Za-z]/],
  ["internet address", /\b\d{1,3}(\.\d{1,3}){3}\b/],
  ["long internet address", /\b([0-9a-f]{1,4}:){4,}/i],
  ["account or device id", /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i],
  ["token", /(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{16,}/],
  ["phone number", /[0-9]{6,}/],
  ["home folder", /\/(Users|home|data|var)\//],
];

/** What is personal in one text; empty when nothing is. */
function personalIn(text: string): string[] {
  const lower = text.toLowerCase();
  return [
    ...PERSONAL.filter(([, form]) => form.test(text)).map(([name]) => name),
    ...Object.entries(PERSON).filter(([, value]) =>
      lower.includes(value.toLowerCase())
    ).map(([name]) => `sample person: ${name}`),
    ...(lower.includes("anna") ? ["sample person: first name"] : []),
    ...(lower.includes(MARKER) ? ["install marker"] : []),
  ];
}

function assertNothingPersonal(record: unknown, label: string) {
  for (const [path, text] of leaves(record)) {
    assertEquals(personalIn(text), [], `${label}: ${path}`);
  }
}

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

function reported(): { header: Json; item: Json; event: Json } {
  assertEquals(received.length, 1, "exactly one report arrived");
  const lines = received[0].body.split("\n");
  assertEquals(lines.length, 4, "header, item header, payload, end of line");
  assertEquals(lines[3], "", "nothing behind the payload");
  const [header, item, event] = lines.slice(0, 3).map((line) =>
    JSON.parse(line) as Json
  );
  assertEquals(
    item.length,
    new TextEncoder().encode(lines[2]).byteLength,
    "length of the payload",
  );
  return { header, item, event };
}

// --------------------------------------------------------------------- tests
Deno.test("the check for personal data finds each kind it is there for", () => {
  for (
    const text of [
      ...Object.values(PERSON),
      MARKER,
      "2001:db8:0:0:0:0:0:1",
      "a1".repeat(8),
    ]
  ) {
    assertEquals(personalIn(text).length > 0, true, `not found: ${text}`);
  }
});

Deno.test("switched off by default: no write, no report, the body is not read", async () => {
  for (const mode of [undefined, "", "on", "true"]) {
    await run({ mode, dsn: TEST_DSN }, async () => {
      const answer = await send(SAMPLE);
      assertEquals(answer.status, 503, `mode ${mode}`);
      assertEquals(
        answer.text,
        await observationResponse("off", new Date()).text(),
        "the answer says off",
      );
      const unread = new Request("http://127.0.0.1/motion-observe", {
        method: "POST",
        body: JSON.stringify(SAMPLE),
      });
      await (await handler(unread)).body?.cancel();
      assertEquals(unread.bodyUsed, false, "body");
      assertEquals([stored.length, received.length], [0, 0], "nothing kept");
    });
  }
});

Deno.test("mode crash takes crash reports and refuses counters; mode all takes both", async () => {
  const { errorClass: _, frames: __, ...common } = SAMPLE;
  const counter = {
    ...common,
    kind: "counter",
    permission: PERMISSION.counter,
    counterName: "restore",
  };
  await run({ mode: "crash" }, async () => {
    assertEquals((await send(counter)).status, 503, "counter");
    assertEquals(stored.length, 0, "counter not written");
    assertEquals((await send(SAMPLE)).status, 204, "crash");
  });
  await run({ mode: "all", dsn: TEST_DSN }, async () => {
    assertEquals((await send(counter)).status, 204, "counter");
    assertEquals(stored.length, 1, "counter written");
    assertEquals(received.length, 0, "a counter never goes to the recipient");
  });
});

Deno.test("without a recipient a report is stored and sent nowhere", async () => {
  await run({ mode: "crash" }, async () => {
    assertEquals((await send(SAMPLE)).status, 204, "accepted");
    assertEquals(stored.length, 1, "stored");
    assertEquals(stored[0].p_crash_limit, 1000, "own table only");
    assertEquals(received.length, 0, "nobody else gets it");
  });
});

Deno.test("sample record: 0 personal data in the row, the report and the log", async () => {
  await run({ mode: "crash", dsn: TEST_DSN }, async () => {
    const answer = await send(SAMPLE);
    assertEquals([answer.status, answer.text], [204, ""], "nothing echoed");

    // The row. The marker goes to the database call to be counted; that it is
    // not kept is shown on the real database (observation_local_test.ts).
    assertEquals(stored.length, 1, "one row");
    const { p_device_token, p_day: _, ...row } = stored[0];
    assertEquals(p_device_token, MARKER, "marker only for the ceiling");
    assertEquals(row, {
      p_device_limit: 50,
      p_global_limit: 20000,
      p_crash_limit: 150,
      p_app_version: "2.0.0+13",
      p_platform: "ios",
      p_kind: "crash",
      p_counter_name: null,
      p_error_class: "StateError",
      p_frames: [SAMPLE.frames[0], SAMPLE.frames[3]],
    }, "exactly the closed fields, foreign frames dropped");
    assertNothingPersonal(row, "row");

    // The report, as bytes on the wire.
    const { header, item, event } = reported();
    assertEquals(received[0].path, "/api/7/envelope/", "address");
    assertEquals(Object.keys(header), ["event_id"], "envelope header");
    assertEquals(sorted(Object.keys(item)), ["length", "type"], "item header");
    const { event_id, timestamp, ...rest } = event;
    assertEquals(/^[0-9a-f]{32}$/.test(String(event_id)), true, "event id");
    assertEquals(header.event_id, event_id, "same id");
    assertEquals(String(event_id) === MARKER, false, "not the marker");
    assertEquals(
      /^\d{4}-\d\d-\d\dT\d\d:00:00\.000Z$/.test(String(timestamp)),
      true,
      "time only to the hour",
    );
    assertNothingPersonal(rest, "report");
    assertEquals(
      (rest.exception as { values: Json[] }).values,
      [{
        type: "StateError",
        stacktrace: {
          frames: [SAMPLE.frames[3], SAMPLE.frames[0]].map((frame) => ({
            filename: frame.file,
            function: frame.fn,
            lineno: frame.line,
            in_app: true,
          })),
        },
      }],
      "oldest call first",
    );
    for (const [name, value] of received[0].headers) {
      if (name === "host") assertEquals(value, RECIPIENT, "its own address");
      else assertEquals(personalIn(value), [], `request header ${name}`);
      assertEquals(
        [
          "accept",
          "accept-encoding",
          "accept-language",
          "content-length",
          "content-type",
          "host",
          "user-agent",
          "x-sentry-auth",
        ].includes(name),
        true,
        `no other header: ${name}`,
      );
    }
    assertEquals(logs, [], "nothing logged");
  });
});

Deno.test("two reports of one start cannot be tied together at the recipient", async () => {
  await run({ mode: "crash", dsn: TEST_DSN }, async () => {
    await send(SAMPLE);
    await send(SAMPLE);
    const [first, second] = received.map((report) =>
      JSON.parse(report.body.split("\n")[2]) as Json
    );
    assertEquals(first.event_id === second.event_id, false, "new id each time");
    for (const event of [first, second]) {
      delete event.event_id;
      delete event.timestamp; // the hour, checked above
    }
    assertEquals(first, second, "nothing else differs");
  });
});

Deno.test("personal data put into any field is refused: no row, no report, no log", async () => {
  const frame = (over: Json) => ({
    ...SAMPLE,
    frames: [{ ...SAMPLE.frames[0], ...over }],
  });
  const attempts: [string, unknown][] = [
    ["a field for the account", { ...SAMPLE, userId: PERSON.account }],
    ["an error message", { ...SAMPLE, message: `Hello ${PERSON.name}` }],
    ["a user object", { ...SAMPLE, user: { email: PERSON.mail } }],
    ["mail as error class", { ...SAMPLE, errorClass: PERSON.mail }],
    ["phone as error class", { ...SAMPLE, errorClass: `E${PERSON.phone}` }],
    ["account as error class", { ...SAMPLE, errorClass: PERSON.account }],
    ["device as version", { ...SAMPLE, appVersion: `2.0.0+${PERSON.device}` }],
    ["name as version", { ...SAMPLE, appVersion: "2.0.0-anna" }],
    ["device as platform", { ...SAMPLE, platform: PERSON.device }],
    ["name as function", frame({ fn: PERSON.name })],
    ["phone as function", frame({ fn: PERSON.phone })],
    ["mail as function", frame({ fn: PERSON.mail })],
    [
      "account as file",
      frame({ file: `package:ostinato/${PERSON.account}.dart` }),
    ],
    // The same details in the shape a name may have.
    ...[
      PERSON.address,
      "1.1.1.1",
      "555.000.1234",
      "555_000_1234",
      PERSON.account.replaceAll("-", "."),
      PERSON.account.replaceAll("-", "_"),
      PERSON.account.replaceAll("-", ""),
    ].flatMap((text): [string, unknown][] => [
      [`${text} as version`, { ...SAMPLE, appVersion: text }],
      [`${text} as error class`, { ...SAMPLE, errorClass: text }],
      [`${text} as function`, frame({ fn: `user.${text}` })],
      [
        `${text} as file`,
        frame({
          file: `package:ostinato/${text.replaceAll(".", "-")}.dart`,
        }),
      ],
    ]).filter(([label]) => label !== "1.1.1.1 as file"), // no dots in a file
    ["phone as line", frame({ line: 5550001 })],
    ["text in a frame", frame({ note: PERSON.name })],
    ["no permission", { ...SAMPLE, permission: undefined }],
    ["permission of a minor", { ...SAMPLE, permission: "teen_crash_v1" }],
  ];
  for (const [label, body] of attempts) {
    await run({ mode: "crash", dsn: TEST_DSN }, async () => {
      const answer = await send(body);
      assertEquals(answer.status, 400, label);
      assertEquals(personalIn(answer.text), [], `${label}: answer`);
      assertEquals(
        [stored.length, received.length, logs.length],
        [0, 0, 0],
        `${label}: nothing kept, sent or logged`,
      );
    });
  }
});

Deno.test("the published field list is what the code takes and sends", async () => {
  assertEquals(
    { crash: fields.permission.crash, counter: fields.permission.counter },
    { ...PERMISSION },
    "permission",
  );
  assertEquals(
    [fields.switch.name, fields.recipient.secretName],
    [MODE, DSN],
    "names",
  );
  assertEquals(
    sorted(Object.keys(SAMPLE)),
    sorted([...fields.received.common, ...fields.received.crash]),
    "received",
  );
  assertEquals(
    sorted(Object.keys(SAMPLE.frames[0])),
    fields.received.frame,
    "received frame",
  );
  // Exactly the listed fields are taken: with all of them yes, without one no.
  const counter = {
    deviceToken: MARKER,
    appId: "ostinato",
    appVersion: "2.0.0",
    platform: "ios",
    kind: "counter",
    permission: PERMISSION.counter,
    counterName: "restore",
  };
  assertEquals(
    sorted(Object.keys(counter)),
    sorted([...fields.received.common, ...fields.received.counter]),
    "received counter",
  );
  for (const whole of [SAMPLE, counter]) {
    await run({ mode: "all" }, async () => {
      assertEquals((await send(whole)).status, 204, `${whole.kind}: all`);
      for (const name of Object.keys(whole)) {
        const answer = await send({ ...whole, [name]: undefined });
        assertEquals(answer.status, 400, `${whole.kind}: without ${name}`);
      }
    });
  }
  // The table and its 30 days are held by supabase/tests/motion_observations.sql
  // (CI, real database); a change there or here has to be made in both.
  assertEquals(fields.stored.columns, [
    "app_id",
    "app_version",
    "counter_name",
    "error_class",
    "frames",
    "id",
    "kind",
    "platform",
    "received_at",
  ], "columns");
  assertEquals(
    [fields.retention.storedDays, fields.retention.recipientDaysAtMost],
    [30, 30],
    "days",
  );
  await run({ mode: "crash", dsn: TEST_DSN }, async () => {
    await send(SAMPLE);
    assertEquals(
      sorted(leaves(reported().event).map(([path]) => path)),
      sorted(fields.recipient.fields),
      "sent to the recipient",
    );
  });
});

Deno.test("a report without own frames is still a valid report", async () => {
  await run({ mode: "crash", dsn: TEST_DSN }, async () => {
    await send({ ...SAMPLE, frames: [] });
    assertEquals(
      (reported().event.exception as { values: Json[] }).values,
      [{ type: "StateError" }],
      "no empty frame list",
    );
  });
});

Deno.test("nothing is passed on that was not stored", async () => {
  for (
    const [answer, status, log] of [
      [() => Response.json("limit"), 429, []],
      [() => Response.json("other"), 503, []],
      [
        () =>
          Response.json({
            code: "23514",
            message: `row of ${PERSON.name}`,
            details: MARKER,
          }, { status: 400 }),
        503,
        [JSON.stringify({ event: "motion_observation_failed", code: "23514" })],
      ],
    ] as const
  ) {
    await run({ mode: "crash", dsn: TEST_DSN }, async () => {
      databaseAnswer = answer;
      assertEquals((await send(SAMPLE)).status, status, "answer");
      assertEquals(received.length, 0, "no report");
      assertEquals(logs, log, "the log has the code only");
    });
  }
});

Deno.test("a recipient that refuses or redirects costs only the copy, once, without its address in the log", async () => {
  for (
    const [answer, code] of [
      [() => new Response("no", { status: 429 }), "429"],
      [() => new Response(null, { status: 500 }), "500"],
      [
        // Back to the test recipient: a followed redirect would arrive there.
        () => Response.redirect(`http://${RECIPIENT}/elsewhere`, 307),
        "network",
      ],
    ] as const
  ) {
    await run({ mode: "crash", dsn: TEST_DSN }, async () => {
      recipientAnswer = answer;
      assertEquals((await send(SAMPLE)).status, 204, "the row is kept");
      assertEquals([stored.length, received.length], [1, 1], "no repeat");
      assertEquals(logs, [
        JSON.stringify({ event: "motion_observation_delivery_failed", code }),
      ], "one line, no address, no data");
    });
  }
});

Deno.test("a recipient that does not answer is given up", async () => {
  await run({}, async () => {
    let release = () => {};
    const wait = new Promise<void>((resolve) => release = resolve);
    recipientAnswer = async () => {
      await wait;
      return Response.json({});
    };
    const failure = await deliver(
      parseRecipient(TEST_DSN) as Recipient,
      {
        kind: "crash",
        appVersion: "2.0.0",
        platform: "ios",
        errorClass: "StateError",
        frames: [],
      },
      new Date(),
      50,
    );
    release();
    assertEquals(failure, "network", "given up");
  });
});

Deno.test("a recipient address that is not exactly right closes the channel", async () => {
  assertEquals(parseRecipient(undefined), null, "unset");
  assertEquals(parseRecipient(" "), null, "empty");
  assertEquals(
    parseRecipient("https://abc123@o1.ingest.example.invalid/42"),
    {
      url: "https://o1.ingest.example.invalid/api/42/envelope/",
      publicKey: "abc123",
    },
    "hosted form",
  );
  assertEquals(
    parseRecipient("https://abc123@errors.example.invalid/own/42"),
    {
      url: "https://errors.example.invalid/own/api/42/envelope/",
      publicKey: "abc123",
    },
    "form with a path",
  );
  for (
    const wrong of [
      "not an address",
      "http://abc123@errors.example.invalid/42",
      "https://errors.example.invalid/42",
      "https://abc123:second@errors.example.invalid/42",
      "https://abc123@errors.example.invalid/",
      "https://abc123@errors.example.invalid/project",
      "https://abc123@errors.example.invalid/42?x=1",
      "https://abc123@errors.example.invalid/42#x",
    ]
  ) {
    assertEquals(parseRecipient(wrong), "invalid", wrong);
    await run({ mode: "crash", dsn: wrong }, async () => {
      assertEquals((await send(SAMPLE)).status, 503, wrong);
      assertEquals([stored.length, received.length], [0, 0], "nothing kept");
      assertEquals(logs, [
        JSON.stringify({ event: "motion_observation_recipient_invalid" }),
      ], "the log says why, without the address");
    });
  }
});

Deno.test("close the test recipient", async () => {
  globalThis.fetch = realFetch;
  await server.shutdown();
});
