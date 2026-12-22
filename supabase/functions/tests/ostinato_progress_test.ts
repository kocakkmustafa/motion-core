// O2-083: contract of motion-ostinato-progress. The production handler runs
// in-process against a fake Auth and a fake PostgREST that enforces the
// table's own rules (key, account link, sizes, checks, max_rows) and refuses
// any query it does not know. The numbers in the test names are those of
// docs/sync/O2-082-D-progress-table-and-service.md, section 6. What a fake
// cannot prove runs on a real stack in local/ostinato_progress_local_test.ts.
import example from "./fixtures/ostinato_progress_format2.v1.json" with {
  type: "json",
};
import { assertEquals, loadHandler } from "./local/support.ts";
import {
  barrier,
  deviceNumber,
  type Json,
  LESSON,
  lessonNumber,
  operation,
  payload,
  payloadOf,
  person,
  PHONE,
  send,
  TABLE,
  TABLET,
} from "./ostinato_progress_support.ts";

const ANNA = "00000000-0000-4000-8000-0000000000a1";
const BEN = "00000000-0000-4000-8000-0000000000b2";
const MODE = "MOTION_OSTINATO_PROGRESS_MODE";

// ------------------------------------------------------------ fake database
type Row = Json & {
  user_id: string;
  course_id: string;
  lesson_id: string;
  version_tag: string;
  seq: number;
};
type Call = { name: string; url: URL; body: Json | undefined };

let accounts: Map<string, string>; // token -> user id
let rows: Row[];
let ages: Set<string>;
let consents: Set<string>;
let restricted: Set<string>;
let calls: Call[];
let logs: string[];
let slots: Map<string, number>;
/** Runs before a call is answered; may wait, or answer in its place. */
let before: (call: Call) => Promise<Response | void> | Response | void;
/** Runs after a call took effect; may replace its answer. */
let after: (call: Call, response: Response) => Response;

function reset() {
  accounts = new Map([["tok-a", ANNA], ["tok-b", BEN]]);
  rows = [];
  ages = new Set([ANNA, BEN]);
  consents = new Set();
  restricted = new Set();
  calls = [];
  logs = [];
  slots = new Map();
  before = () => {};
  after = (_, response) => response;
  Deno.env.set(MODE, "on");
}

const alive = (id: unknown) => [...accounts.values()].includes(String(id));

function removeAccount(id: string) {
  for (const [token, owner] of accounts) {
    if (owner === id) accounts.delete(token);
  }
  rows = rows.filter((row) => row.user_id !== id);
  for (const set of [ages, consents, restricted]) set.delete(id);
}

const databaseError = (status: number, code: string) =>
  Response.json({ code, message: "fixture", details: null, hint: null }, {
    status,
  });

/** The column checks of the migration. */
function broken(row: Json): string | null {
  const long = (key: string, max: number) =>
    String(row[key] ?? "").length > max;
  if (
    long("course_id", 8) || long("lesson_id", 40) || long("version_tag", 64) ||
    long("payload", 16384)
  ) return "22001";
  const between = (key: string, min: number, max: number) =>
    Number(row[key]) >= min && Number(row[key]) <= max;
  const mark = row.deleted === true && row.payload === null &&
    row.payload_chars === 0;
  const live = row.deleted === false && typeof row.payload === "string" &&
    Number(row.payload_chars) > 0;
  return between("generation", 0, 1_000_000) && between("format", 2, 1000) &&
      between("payload_chars", 0, 16384) && Number(row.seq) >= 1 &&
      (mark || live)
    ? null
    : "23514";
}

const keyOf = (row: Row) => `${row.course_id}|${row.lesson_id}`;

function matching(url: URL, known: string[]): Row[] {
  let found = [...rows];
  for (const [name, value] of url.searchParams) {
    if (known.includes(name)) continue;
    if (name === "or") {
      const parts =
        /^\(course_id\.gt\.([a-z]+),and\(course_id\.eq\.([a-z]+),lesson_id\.gt\.([a-z0-9-]+)\)\)$/
          .exec(value);
      if (!parts || parts[1] !== parts[2]) throw new Error(`or=${value}`);
      found = found.filter((row) =>
        row.course_id > parts[1] ||
        (row.course_id === parts[1] && row.lesson_id > parts[3])
      );
    } else if (value.startsWith("eq.")) {
      found = found.filter((row) => String(row[name]) === value.slice(3));
    } else {
      throw new Error(`unknown filter ${name}=${value}`);
    }
  }
  return found;
}

const picked = (row: Row, url: URL) =>
  Object.fromEntries(
    url.searchParams.get("select")!.split(",").map((name) => {
      if (!(name in row)) throw new Error(`unknown column ${name}`);
      return [name, row[name]];
    }),
  );

function table(method: string, url: URL, body: Json | undefined): Response {
  if (method === "GET") {
    const found = matching(url, ["select", "order", "limit"]);
    const order = url.searchParams.get("order");
    if (order === "course_id.asc,lesson_id.asc") {
      found.sort((a, b) => keyOf(a) < keyOf(b) ? -1 : 1);
    } else if (order !== null) throw new Error(`order ${order}`);
    const limit = Number(url.searchParams.get("limit") ?? 1000);
    const page = found.slice(0, Math.min(limit, 1000));
    return Response.json(page.map((row) => picked(row, url)), {
      headers: { "Content-Range": `0-${page.length - 1}/${found.length}` },
    });
  }
  if (method === "POST") {
    const row = { ...body } as Row;
    if (Object.keys(row).length !== 12) throw new Error("a column is missing");
    const code = broken(row);
    if (code) return databaseError(400, code);
    if (
      rows.some((o) => o.user_id === row.user_id && keyOf(o) === keyOf(row))
    ) {
      return databaseError(409, "23505");
    }
    if (!alive(row.user_id)) return databaseError(409, "23503");
    rows.push(row);
    return new Response(null, { status: 201 });
  }
  if (method === "PATCH") {
    const found = matching(url, ["select"]);
    const code = found.map((row) => broken({ ...row, ...body })).find(Boolean);
    if (code) return databaseError(400, code);
    for (const row of found) Object.assign(row, body);
    return Response.json(found.map((row) => picked(row, url)));
  }
  throw new Error(`${method} on the table`);
}

function answer(call: Call, token: string): Response {
  const { name, url, body } = call;
  if (name === "auth") {
    const id = accounts.get(token);
    return id
      ? Response.json({ id, aud: "authenticated", app_metadata: {} })
      : Response.json({ message: "invalid" }, { status: 403 });
  }
  if (token !== "fixture-server") throw new Error("not the server's key");
  if (name === "slot") {
    const key = `${body!.p_user_id}|${body!.p_endpoint}`;
    const count = (slots.get(key) ?? 0) + 1;
    slots.set(key, count);
    return Response.json(count > Number(body!.p_limit) ? 300 : 0);
  }
  if (name === "restricted") {
    return Response.json(restricted.has(String(body!.p_user_id)));
  }
  if (name === "age" || name === "consent") {
    const id = url.searchParams.get("user_id")!.replace(/^eq\./, "");
    const set = name === "age" ? ages : consents;
    return Response.json(set.has(id) ? [{ user_id: id }] : []);
  }
  return table(name, url, body);
}

const ENDPOINTS: Record<string, string> = {
  "/auth/v1/user": "auth",
  "/rest/v1/rpc/motion_edge_rate_slot": "slot",
  "/rest/v1/rpc/motion_account_restricted": "restricted",
  "/rest/v1/motion_age_declarations": "age",
  "/rest/v1/motion_parental_consents": "consent",
};

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? "GET";
  const name = ENDPOINTS[url.pathname] ??
    (url.pathname === `/rest/v1/${TABLE}` ? method : null);
  if (!name) throw new Error(`unexpected ${method} ${url.pathname}`);
  const headers = new Headers(init?.headers);
  if (headers.get("prefer")?.includes("resolution=")) {
    throw new Error("an insert must never overwrite");
  }
  const token = headers.get("authorization")!.slice(7);
  const call = {
    name,
    url,
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
  };
  calls.push(call);
  const instead = await before(call);
  return instead ?? after(call, answer(call, token));
}) as typeof fetch;

Deno.env.set("SUPABASE_URL", "http://127.0.0.1:54321");
Deno.env.set("SUPABASE_ANON_KEY", "fixture-public");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-server");
const handler = await loadHandler(
  () => import("../motion-ostinato-progress/index.ts"),
);
const anna = person(handler, "tok-a", ANNA);
const ben = person(handler, "tok-b", BEN);

function check(name: string, run: () => Promise<void>) {
  Deno.test(`O2-083 ${name}`, async () => {
    reset();
    const kinds = ["log", "info", "warn", "error", "debug"] as const;
    const original = kinds.map((kind) => console[kind]);
    for (const kind of kinds) {
      console[kind] = (...line: unknown[]) =>
        logs.push(
          line.map((one) => typeof one === "string" ? one : Deno.inspect(one))
            .join(" "),
        );
    }
    try {
      await run();
    } finally {
      kinds.forEach((kind, n) => console[kind] = original[n]);
    }
  });
}

/** The outcomes of a push that was answered at all. */
async function outcomes(
  pending: ReturnType<typeof anna.push>,
): Promise<string[]> {
  const { status, body } = await pending;
  assertEquals(status, 200, "the request");
  return body.results.map((one: Json) => one.reason ?? one.outcome);
}

/** Stores one operation and returns its result. */
async function store(who: typeof anna, change: Json = {}) {
  const { body } = await who.push(operation(change));
  assertEquals(body.results?.[0]?.outcome, "applied", "stored");
  return body.results[0] as { versionTag: string; seq: number };
}

/** A row put in by hand, as the service would have written it. */
function seed(change: Json = {}): Row {
  const text = JSON.stringify(payload());
  const row = {
    user_id: ANNA,
    course_id: "gtr",
    lesson_id: LESSON,
    generation: 0,
    deleted: false,
    version_tag: "a".repeat(64),
    seq: 1,
    device_id: PHONE,
    written_at: "2026-12-22T00:00:00Z",
    format: 2,
    payload_chars: text.length,
    payload: text,
    ...change,
  } as Row;
  rows.push(row);
  return row;
}

const copy = () => JSON.stringify(rows);
const writes = () => calls.filter((c) => /POST|PATCH|DELETE/.test(c.name));
const unavailable = () => databaseError(500, "XX000");

// -------------------------------------------------------------- the session

check("1: no or a bad session is 401, a silent Auth is 503", async () => {
  const body = { action: "pull", expectedUserId: ANNA };
  for (const token of [null, "tok-unknown", "fixture-public"]) {
    const got = await send(handler, token, body);
    assertEquals([got.status, got.body.error], [401, "unauthorized"], "401");
  }
  for (
    const broken of [
      () => Response.json({ message: "down" }, { status: 500 }),
      () => {
        throw new TypeError("no connection");
      },
    ]
  ) {
    before = (call) => call.name === "auth" ? broken() : undefined;
    const got = await anna.pull();
    assertEquals(
      [got.status, got.body.error],
      [503, "server_unavailable"],
      "503",
    );
  }
  assertEquals(calls.every((call) => call.name === "auth"), true, "no read");
});

check("1b: only POST", async () => {
  const got = await handler(
    new Request("http://127.0.0.1/", { method: "GET" }),
  );
  assertEquals([got.status, got.headers.get("Allow")], [405, "POST"], "GET");
  await got.body?.cancel();
});

check(
  "2: two people with the same lesson reach only their own row",
  async () => {
    await store(anna, { payload: payload(3) });
    const first = await store(ben, { payload: payload(8) });
    await store(ben, { baseTag: first.versionTag, payload: payload(9) });
    const runs = async (who: typeof anna) =>
      (await who.all()).map((one) => (one.payload as Json).runsByDevice);
    assertEquals(await runs(anna), [{ [PHONE]: 3 }], "Anna");
    assertEquals(await runs(ben), [{ [PHONE]: 9 }], "Ben");
  },
);

check(
  "2b: one operation sent by two accounts makes two separate rows",
  async () => {
    // The same bytes have the same version tag, so only the owner tells them apart.
    const one = operation();
    const [mine] = (await anna.push(one)).body.results;
    const [theirs] = (await ben.push(one)).body.results;
    assertEquals(mine.versionTag, theirs.versionTag, "the same tag");
    const kept = JSON.stringify(rows[1]);
    await store(anna, { baseTag: mine.versionTag, payload: payload(5) });
    assertEquals(JSON.stringify(rows[1]), kept, "Ben's row");
  },
);

check("2c: two people at the same time stay apart", async () => {
  // One person's request is held at each kind of call while the other's runs.
  const steps = ["auth", "slot", "age", "restricted", "consent", "GET"];
  const cases = [
    ...[...steps, "POST", "PATCH"].map((name) => ["push", name]),
    ...steps.map((name) => ["pull", name]),
  ];
  for (const [action, name] of cases) {
    for (const [first, second] of [[anna, ben], [ben, anna]]) {
      reset();
      const label = `${action} held at ${name}`;
      const runs = (who: typeof anna) => ({ [PHONE]: who === anna ? 3 : 8 });
      const act = new Map<typeof anna, () => ReturnType<typeof anna.push>>();
      for (const who of [first, second]) {
        const mine = { payload: payload(who === anna ? 3 : 8) };
        const { versionTag } = await store(who, mine);
        const change = operation({ ...mine, baseTag: versionTag });
        const added = operation({ ...mine, lessonId: "ear-s1-m01-01" });
        act.set(
          who,
          () => action === "pull" ? who.pull() : who.push(change, added),
        );
      }
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let waiting = true;
      before = (call) => {
        if (call.name !== name || !waiting) return;
        waiting = false;
        held.resolve();
        return release.promise;
      };
      const slow = act.get(first)!();
      await held.promise;
      const quick = await act.get(second)!();
      release.resolve();
      const answers = new Map([[first, await slow], [second, quick]]);
      for (const [who, { status, body }] of answers) {
        assertEquals(status, 200, label);
        if (action === "pull") {
          assertEquals(
            body.records.map((one: Json) => (one.payload as Json).runsByDevice),
            [runs(who)],
            label,
          );
          continue;
        }
        assertEquals(
          body.results.map((one: Json) => one.outcome),
          ["applied", "applied"],
          label,
        );
        assertEquals(
          rows.filter((row) => row.user_id === who.id)
            .map((row) => JSON.parse(String(row.payload)).runsByDevice),
          [runs(who), runs(who)],
          label,
        );
      }
    }
  }
});

check("3: the body never chooses the owner", async () => {
  await store(ben);
  const kept = copy();
  const body = {
    action: "push",
    expectedUserId: BEN,
    operations: [operation()],
  };
  const swapped = await send(handler, "tok-a", body);
  assertEquals(
    [swapped.status, swapped.body.error],
    [409, "account_changed"],
    "409",
  );
  for (const key of ["userId", "user_id", "owner", "__proto__"]) {
    const extra = JSON.stringify({ ...body, expectedUserId: ANNA })
      .replace("{", `{"${key}":"${BEN}",`);
    assertEquals((await send(handler, "tok-a", extra)).status, 400, key);
    const inside = JSON.stringify(operation()).replace(
      "{",
      `{"${key}":"${BEN}",`,
    );
    const got = await send(
      handler,
      "tok-a",
      `{"action":"push","expectedUserId":"${ANNA}","operations":[${inside}]}`,
    );
    assertEquals(got.body.results[0].reason, "invalid", `${key} inside`);
  }
  for (const expectedUserId of [undefined, null, 1, {}]) {
    const got = await send(handler, "tok-a", { ...body, expectedUserId });
    assertEquals(got.status, 400, "missing or not text");
  }
  assertEquals(copy(), kept, "nothing changed");
});

check("4: another person's version tag opens nothing", async () => {
  const whole = operation({ payload: payload(77) });
  const theirs = (await ben.push(whole)).body.results[0];
  const kept = JSON.stringify(rows[0]);
  const change = { baseTag: theirs.versionTag };
  const none = await anna.push(operation(change));
  assertEquals(none.body.results[0].outcome, "conflict", "no own row");
  assertEquals(none.body.results[0].record, null, "nothing to show");
  const mine = await store(anna);
  const got = await anna.push(operation(change));
  assertEquals(got.body.results[0].record.versionTag, mine.versionTag, "own");
  // Ben's whole operation, sent under Anna's session.
  const same = await anna.push(whole);
  assertEquals(same.body.results[0].record.versionTag, mine.versionTag, "own");
  assertEquals(JSON.stringify(rows[0]), kept, "Ben's row");
});

check(
  "5: every statement on the table carries the session's user",
  async () => {
    const one = await store(anna);
    await store(anna, { baseTag: one.versionTag });
    await store(anna, { lessonId: "gtr-s1-m02-03" });
    await anna.push(operation({ baseTag: "b".repeat(64) }));
    for (let n = 0; n < 501; n++) seed({ lesson_id: lessonNumber(n) });
    await anna.push(operation({ lessonId: "ear-s1-m01-01" }));
    await anna.all();
    const statements = calls.filter((c) =>
      /GET|POST|PATCH|DELETE/.test(c.name)
    );
    assertEquals(
      new Set(statements.map((c) => c.name)).size,
      3,
      "all three kinds",
    );
    assertEquals(
      statements.some((c) => c.url.searchParams.has("or")),
      true,
      "pages",
    );
    for (const { name, url, body } of statements) {
      if (name === "POST") {
        assertEquals(body!.user_id, ANNA, "insert");
        continue;
      }
      assertEquals(url.searchParams.getAll("user_id"), [`eq.${ANNA}`], name);
      assertEquals(
        body !== undefined && "user_id" in body,
        false,
        "owner kept",
      );
      if (name === "PATCH") {
        assertEquals(
          url.searchParams.has("version_tag"),
          true,
          "version check",
        );
      }
    }
  },
);

check("5b: a foreign row in a database answer is never passed on", async () => {
  after = (call, response) =>
    call.name === "GET"
      ? Response.json([{ ...seed({ user_id: BEN }), user_id: BEN }], {
        headers: { "Content-Range": "0-0/1" },
      })
      : response;
  for (const got of [await anna.pull(), await anna.push(operation())]) {
    assertEquals(
      [got.status, got.text.includes("payload")],
      [503, false],
      "503",
    );
  }
});

// ------------------------------------------------------ versions and repeats

check(
  "6: an old base tag changes nothing and gets the current record",
  async () => {
    const first = await store(anna, { payload: payload(1) });
    const second = await store(anna, {
      baseTag: first.versionTag,
      payload: payload(2),
    });
    const kept = copy();
    for (const baseTag of [first.versionTag, null]) {
      const { body } = await anna.push(
        operation({ baseTag, payload: payload(9) }),
      );
      assertEquals(body.results[0].record, {
        courseId: "gtr",
        lessonId: LESSON,
        generation: 0,
        deleted: false,
        versionTag: second.versionTag,
        seq: 2,
        deviceId: PHONE,
        format: 2,
        payload: payload(2),
      }, "the current record");
    }
    assertEquals(copy(), kept, "unchanged");
  },
);

check("7: the same request again is one write with one answer", async () => {
  const one = operation();
  const first = await anna.push(one);
  for (let n = 0; n < 2; n++) {
    assertEquals((await anna.push(one)).text, first.text, "same answer");
  }
  assertEquals(writes().length, 1, "one write");

  // The write is stored, its answer is lost on the way.
  const next = operation({ baseTag: first.body.results[0].versionTag });
  after = (call, response) => {
    if (call.name === "PATCH") throw new TypeError("cut");
    return response;
  };
  assertEquals((await anna.push(next)).status, 503, "unknown");
  const stored = { ...rows[0] };
  after = (_, response) => response;
  const { body } = await anna.push(next);
  assertEquals(body.results[0].versionTag, stored.version_tag, "same tag");
  assertEquals(body.results[0].seq, 2, "same seq");
  assertEquals(rows[0], stored, "no second write");
});

check("8: the same operation id with other content is a conflict", async () => {
  const one = operation();
  await anna.push(one);
  const changes: Json[] = [
    { payload: payload(2) },
    { deviceId: TABLET },
    { generation: 1 },
    { deleted: true, payload: null },
  ];
  for (const change of changes) {
    assertEquals(
      await outcomes(anna.push({ ...one, ...change })),
      ["conflict"],
      JSON.stringify(Object.keys(change)),
    );
  }
});

check("9: a repeat after another device wrote does not undo it", async () => {
  const one = operation();
  const base = (await anna.push(one)).body.results[0].versionTag;
  const other = await store(anna, {
    baseTag: base,
    deviceId: TABLET,
    payload: payload(5),
  });
  const { body } = await anna.push(one);
  assertEquals(body.results[0].record.versionTag, other.versionTag, "newer");
  assertEquals(rows[0].version_tag, other.versionTag, "kept");
});

check(
  "10: of two writes held after the read exactly one is applied",
  async () => {
    for (const name of ["POST", "PATCH"]) {
      reset();
      const baseTag = name === "PATCH" ? (await store(anna)).versionTag : null;
      const wait = barrier(2);
      before = (call) => call.name === name ? wait() : undefined;
      const got = await Promise.all(
        [PHONE, TABLET].map((deviceId) =>
          outcomes(anna.push(operation({ baseTag, deviceId })))
        ),
      );
      assertEquals(got.flat().sort(), ["applied", "conflict"], name);
      assertEquals(rows.length, 1, "one row");
    }
  },
);

check("10b: three lost races are 503, never a guess", async () => {
  seed({ version_tag: "c".repeat(64) });
  after = (call, response) =>
    call.name === "PATCH" ? Response.json([]) : response;
  before = (call) => {
    if (call.name === "PATCH") return Response.json([]);
  };
  const got = await anna.push(operation({ baseTag: "c".repeat(64) }));
  assertEquals(
    [got.status, got.body.error],
    [503, "server_unavailable"],
    "503",
  );
  assertEquals(writes().length, 3, "three tries");
});

check("11: a deletion during the request leaves nothing behind", async () => {
  const cases: [string, boolean][] = [
    ["GET", false], // before the first read
    ["GET", true],
    ["POST", false], // between read and write
    ["PATCH", true],
    ["age", true], // before the age is read
  ];
  for (const [at, stored] of cases) {
    reset();
    const baseTag = stored ? (await store(anna)).versionTag : null;
    await store(ben);
    before = (call) => {
      if (call.name === at) removeAccount(ANNA);
    };
    const got = await anna.push(operation({ baseTag }));
    assertEquals([got.status, got.body.error], [401, "unauthorized"], at);
    assertEquals(rows.map((row) => row.user_id), [BEN], "only Ben's row");
  }
});

check(
  "11b: a missing row with a silent Auth is 503, not a conflict",
  async () => {
    let asked = 0;
    before = (call) => {
      if (call.name === "auth" && ++asked > 1) return unavailable();
    };
    const got = await anna.push(operation({ baseTag: "d".repeat(64) }));
    assertEquals(got.status, 503, "unknown is not 'none'");
  },
);

check(
  "11c: a pull never says 'nothing stored' for a deleted account",
  async () => {
    assertEquals(
      (await anna.pull()).body,
      { records: [], next: null },
      "empty",
    );
    await store(anna);
    before = (call) => {
      if (call.name === "GET") removeAccount(ANNA);
    };
    const got = await anna.pull();
    assertEquals([got.status, got.body.error], [401, "unauthorized"], "gone");

    // The same on a later page; and a silent Auth is "unknown", not "none".
    const next = { courseId: "gtr", lessonId: LESSON };
    reset();
    before = (call) => {
      if (call.name === "GET") removeAccount(ANNA);
    };
    assertEquals((await anna.pull(next)).status, 401, "a later page");
    reset();
    let asked = 0;
    before = (call) =>
      call.name === "auth" && ++asked > 1 ? unavailable() : undefined;
    assertEquals((await anna.pull()).status, 503, "Auth is silent");
  },
);

check("11d: the second Auth answer must name the same person", async () => {
  let asked = 0;
  before = (call) => {
    if (call.name === "auth" && ++asked > 1) accounts.set("tok-a", BEN);
  };
  const got = await anna.push(operation({ baseTag: "d".repeat(64) }));
  assertEquals([got.status, got.body.error], [401, "unauthorized"], "401");
});

check(
  "11e: the order number never goes back beside another device's write",
  async () => {
    // Another device writes in between; the order of the writes stays right.
    const first = await store(anna);
    before = (call) => {
      if (call.name !== "PATCH") return;
      before = () => {};
      seed({ lesson_id: lessonNumber(1), seq: 50 });
      return Response.json([]);
    };
    const next = await store(anna, { baseTag: first.versionTag });
    assertEquals(next.seq, 51, "after a lost race");
    // The total was read before the other device's write.
    before = (call) => {
      if (call.name === "POST") rows[1].seq = 90;
    };
    const { body } = await anna.push(
      operation({ lessonId: "ear-s1-m01-01" }),
      operation({ lessonId: lessonNumber(1), baseTag: "a".repeat(64) }),
    );
    assertEquals(
      body.results.map((one: Json) => one.seq),
      [52, 91],
      "never back",
    );
  },
);

// ----------------------------------------------------------- deletion period

check("12: deletion, late progress and restart", async () => {
  const live = await store(anna, { generation: 2 });
  const mark = await store(anna, {
    generation: 3,
    deleted: true,
    baseTag: live.versionTag,
  });
  const kept = copy();
  // A late write of the old period, and progress on the mark itself.
  for (
    const [generation, baseTag] of [[2, live.versionTag], [3, mark.versionTag]]
  ) {
    const { body } = await anna.push(operation({ generation, baseTag }));
    assertEquals(body.results[0].record.deleted, true, "the mark comes back");
    assertEquals(body.results[0].record.payload, null, "without progress");
  }
  const again = await store(anna, {
    generation: 3,
    deleted: true,
    baseTag: mark.versionTag,
  });
  assertEquals(
    [again.versionTag, again.seq],
    [mark.versionTag, mark.seq],
    "same",
  );
  const lower = await outcomes(
    anna.push(
      operation({ generation: 2, deleted: true, baseTag: mark.versionTag }),
    ),
  );
  assertEquals(lower, ["conflict"], "an older deletion");
  assertEquals(copy(), kept, "nothing was written");
  const next = await store(anna, { generation: 4, baseTag: mark.versionTag });
  assertEquals([rows[0].generation, rows[0].deleted], [4, false], "restarted");
  // A lower period with the current tag: nothing goes back.
  for (const deleted of [false, true]) {
    const older = operation({
      generation: 3,
      deleted,
      baseTag: next.versionTag,
    });
    assertEquals(await outcomes(anna.push(older)), ["conflict"], "older");
  }
  assertEquals(rows[0].version_tag, next.versionTag, "kept");
});

check(
  "12b: a live record may be deleted in its own period; an unknown lesson too",
  async () => {
    const live = await store(anna, { generation: 1 });
    await store(anna, {
      generation: 1,
      deleted: true,
      baseTag: live.versionTag,
    });
    await store(anna, {
      lessonId: "ear-s1-m01-01",
      generation: 7,
      deleted: true,
    });
    assertEquals(rows.map((row) => row.deleted), [true, true], "two marks");
  },
);

check("13: a late repeat of a deletion does not undo the restart", async () => {
  const live = await store(anna);
  const gone = operation({
    generation: 1,
    deleted: true,
    baseTag: live.versionTag,
  });
  const mark = (await anna.push(gone)).body.results[0];
  const again = await store(anna, { generation: 2, baseTag: mark.versionTag });
  const { body } = await anna.push(gone);
  assertEquals(
    body.results[0].record.versionTag,
    again.versionTag,
    "restarted",
  );
});

// -------------------------------------------------------------------- limits

check("14: a full account can still write, delete and repeat", async () => {
  for (let n = 0; n < 999; n++) seed({ lesson_id: lessonNumber(n) });
  const last = operation({ lessonId: "ear-s1-m01-01" });
  assertEquals(await outcomes(anna.push(last)), ["applied"], "row 1,000");
  assertEquals(await outcomes(anna.push(last)), ["applied"], "its repeat");
  assertEquals(
    await outcomes(anna.push(
      operation({ lessonId: "ear-s1-m01-02" }),
      operation({ lessonId: "ear-s1-m01-03", deleted: true }),
      operation({
        lessonId: lessonNumber(1),
        baseTag: "a".repeat(64),
        payload: payload(1_000_000),
      }),
      operation({
        lessonId: lessonNumber(2),
        baseTag: "a".repeat(64),
        generation: 1,
        deleted: true,
      }),
    )),
    ["account_full", "account_full", "applied", "applied"],
    "row 1,001",
  );
  assertEquals(rows.length, 1000, "rows");
  rows.pop();
  assertEquals(
    await outcomes(anna.push(
      operation({ lessonId: "ear-s1-m01-04" }),
      operation({ lessonId: "ear-s1-m01-05" }),
    )),
    ["applied", "account_full"],
    "two new rows, room for one",
  );
});

check("14b: the total limit stops growth only", async () => {
  // 2,000,000 characters in all, 1,000 of them in the lesson that is written.
  for (let n = 0; n < 199; n++) {
    seed({ lesson_id: lessonNumber(n), payload_chars: 10_000 });
  }
  const text = JSON.stringify(payloadOf(1000));
  seed({ payload_chars: 1000, payload: text });
  const filler = seed({ lesson_id: "gtr-s1-m9999", payload_chars: 9000 });
  const change = (chars: number) =>
    operation({ baseTag: "a".repeat(64), payload: payloadOf(chars) });
  const target = rows.find((row) => row.lesson_id === LESSON)!;
  const before = { ...target };
  assertEquals(
    await outcomes(anna.push(change(1001))),
    ["account_full"],
    "grows",
  );
  assertEquals(target, before, "unchanged");
  assertEquals(
    await outcomes(anna.push(operation({ lessonId: "ear-s1-m01-01" }))),
    ["account_full"],
    "a new record",
  );
  for (const over of [0, 5000]) {
    filler.payload_chars = 9000 + over;
    for (const chars of [1000, 999]) {
      Object.assign(target, before);
      assertEquals(
        await outcomes(anna.push(change(chars))),
        ["applied"],
        "fits",
      );
    }
    Object.assign(target, before);
  }
  // Room for exactly one more character.
  filler.payload_chars = 8999;
  assertEquals(
    await outcomes(anna.push(change(1001))),
    ["applied"],
    "the last one",
  );
  assertEquals(
    await outcomes(anna.push(operation({
      baseTag: target.version_tag,
      generation: 1,
      deleted: true,
    }))),
    ["applied"],
    "a deletion",
  );
});

check(
  "14c: the total counts what this request has already stored",
  async () => {
    for (let n = 0; n < 198; n++) {
      seed({ lesson_id: lessonNumber(n), payload_chars: 10_000 });
    }
    const full = (n: number) =>
      operation({ lessonId: `ear-s1-m${n}`, payload: payloadOf(8000) });
    assertEquals(
      await outcomes(anna.push(full(1), full(2), full(3))),
      ["applied", "applied", "account_full"],
      "2 of 3 fit",
    );
  },
);

check("15, 21: more than 1,000 rows are read page by page", async () => {
  for (const total of [101, 1001]) {
    reset();
    for (let n = total - 1; n >= 0; n--) {
      seed({
        lesson_id: lessonNumber(n),
        seq: n + 1,
        ...(n % 7 ? {} : { deleted: true, payload: null, payload_chars: 0 }),
      });
    }
    seed({ user_id: BEN });
    const got = await anna.all();
    assertEquals(
      got.map((one) => one.lessonId),
      Array.from({ length: total }, (_, n) => lessonNumber(n)),
      "none missing, none twice, in order",
    );
    const { seq } = await store(anna, {
      lessonId: lessonNumber(1),
      baseTag: "a".repeat(64),
    });
    assertEquals(seq, total + 1, "the highest seq over all pages");
  }
});

check("21b: a shortened answer is 503, never the end", async () => {
  for (let n = 0; n < 30; n++) seed({ lesson_id: lessonNumber(n) });
  const kept = copy();
  const shortened: ((response: Json[]) => Response)[] = [
    (all) =>
      // rows cut, count right
      Response.json(all.slice(1), { headers: { "Content-Range": "0-28/30" } }),
    (all) =>
      // no count
      Response.json(all, { headers: { "Content-Range": "0-29/*" } }),
  ];
  for (const cut of shortened) {
    before = (call) =>
      call.name === "GET" && call.url.searchParams.has("limit")
        ? cut(rows.map((row) => picked(row, call.url)) as Json[])
        : undefined;
    assertEquals((await anna.pull()).status, 503, "pull");
    const got = await anna.push(operation({ lessonId: "ear-s1-m01-01" }));
    assertEquals(got.status, 503, "push");
  }
  assertEquals(copy(), kept, "nothing written on a guess");
});

check("21c: where a pull continues", async () => {
  for (let n = 0; n < 100; n++) seed({ lesson_id: lessonNumber(n) });
  assertEquals((await anna.pull()).body.next, null, "exactly one page");
  seed({ course_id: "pno", lesson_id: "pno-s1-m01" });
  const { next } = (await anna.pull(null)).body;
  assertEquals(next, { courseId: "gtr", lessonId: lessonNumber(99) }, "key");
  assertEquals((await anna.pull(next)).body.records.length, 1, "next course");
  for (
    const after of [
      { courseId: "gtr" },
      { courseId: "ear", lessonId: lessonNumber(1) },
      { courseId: "gtr", lessonId: "gtr-s1-m1),or(user_id.neq.x" },
      { ...next, userId: BEN },
      "gtr",
    ]
  ) {
    const body = { action: "pull", expectedUserId: ANNA, after };
    assertEquals((await send(handler, "tok-a", body)).status, 400, "a bad key");
  }
});

check("16: formats", async () => {
  const unknown = { baseTag: "a".repeat(64), format: 3, payload: { new: 1.5 } };
  seed({ format: 3, payload: '{"new":1}', payload_chars: 9 });
  const kept = copy();
  assertEquals(
    await outcomes(anna.push(operation(unknown))),
    ["format_unsupported"],
    "before the payload is looked at",
  );
  assertEquals(
    await outcomes(anna.push(operation({ baseTag: "a".repeat(64) }))),
    ["newer_record"],
    "an old app over newer fields",
  );
  assertEquals(copy(), kept, "unchanged");
  assertEquals(
    (await anna.pull()).body.records[0].payload,
    { new: 1 },
    "as is",
  );
  // A deletion works in every format, a restart is a new record.
  const mark = await store(anna, {
    baseTag: "a".repeat(64),
    generation: 1,
    deleted: true,
  });
  await store(anna, { baseTag: mark.versionTag, generation: 2 });
  await store(anna, { lessonId: "ear-s1-m01-01", format: 3, deleted: true });
  rows = [];
  seed({ format: 3, payload: '{"new":1}', payload_chars: 9 });
  await store(anna, { baseTag: "a".repeat(64), generation: 1 });
});

check("17: nothing outside the closed shape is stored", async () => {
  const best = {
    criteria: 1,
    passed: true,
    bpm: 90,
    correct: 1,
    different: 0,
    unheard: 0,
    at: 0,
  };
  const part = { index: 0, passed: true, at: 0 };
  const inPayload: Json[] = [
    { note: "free text" },
    { runsBase: 1.5 },
    { runsBase: -1 },
    { runsBase: 2 ** 32 },
    { runsBase: "1" },
    { runsBase: null },
    { runsBase: undefined },
    { updatedAt: 8.65e15 },
    { runsByDevice: { phone: 1 } },
    { runsByDevice: { [PHONE.toUpperCase()]: 1 } },
    { runsByDevice: { [PHONE]: 1.5 } },
    { runsByDevice: [] },
    { bestAccuracyMillionths: 0.5 },
    { bestAccuracyMillionths: 1_000_001 },
    { bestHeardMillionths: -1 },
    { bestBpm: 65_536 },
    { lastRunAt: "2026-12-22T00:00:00Z" },
    { bests: null },
    { bests: [{ ...best, note: 1 }] },
    { bests: [{ ...best, criteria: 0 }] },
    { bests: [{ ...best, correct: 0 }] },
    { bests: [{ ...best, passed: 1 }] },
    { bests: [best, best] },
    { parts: [part, part] },
    { parts: [{ ...part, index: -1 }] },
    { parts: [[]] },
    { passed: { bpm: 1 } },
    { passed: { at: 0, note: 1 } },
    { completed: { at: 0, criteria: 0 } },
    { check: { evidence: "camera_pass", at: 0 } },
    { check: { evidence: "toString", at: 0 } },
  ];
  const cases: Json[] = [
    ...inPayload.map((change) => ({ payload: payload(1, change) })),
    { payload: null },
    { payload: [] },
    { payload: "text" },
    { deleted: true, payload: payload() },
    { deleted: true, payload: {} },
    { deleted: "false" },
    { courseId: "ear" },
    { courseId: "GTR" },
    { lessonId: "gtr" },
    { lessonId: "gtr-s1" },
    { lessonId: "gtr-s1-m01\n" },
    { lessonId: "gtr-s1-m01-02-03-04" },
    { lessonId: "gtr-s1-toolongpart" },
    { lessonId: 7, courseId: "gtr" },
    { generation: -1 },
    { generation: 1_000_001 },
    { generation: 0.5 },
    { format: 1 },
    { format: 2.5 },
    { format: 1001 },
    { deviceId: "phone" },
    { baseTag: "A".repeat(64) },
    { baseTag: undefined },
    { operationId: undefined },
    { operationId: "1" },
    { note: 1 },
  ];
  for (const change of cases) {
    slots.clear();
    assertEquals(
      await outcomes(anna.push(operation(change))),
      ["invalid"],
      JSON.stringify(change).slice(0, 120),
    );
  }
  slots.clear();
  for (const one of [null, 1, "x", []]) {
    const got = await anna.push(one as unknown as Json);
    assertEquals(got.body.results, [{
      operationId: null,
      outcome: "refused",
      reason: "invalid",
    }], "not an object");
  }
  const devices = (count: number) =>
    payload(1, {
      runsByDevice: Object.fromEntries(
        Array.from({ length: count }, (_, n) => [deviceNumber(n), 1]),
      ),
    });
  assertEquals(
    await outcomes(anna.push(operation({ payload: devices(257) }))),
    ["too_large"],
    "257 devices",
  );
  assertEquals(rows, [], "nothing was stored");
  await store(anna, { payload: devices(256) });

  // A doubled key: the text that is stored has each key once.
  const doubled = JSON.stringify(operation({ lessonId: "ear-s1-m01-01" }))
    .replace('"runsBase":0', '"runsBase":"hidden","runsBase":0');
  await send(
    handler,
    "tok-a",
    `{"action":"push","expectedUserId":"${ANNA}","operations":[${doubled}]}`,
  );
  assertEquals(rows[1].payload, JSON.stringify(payload()), "clean text");
});

check("18: limits of one request", async () => {
  const at = (n: number, chars: number) =>
    operation({ lessonId: lessonNumber(n), payload: payloadOf(chars) });
  const full = Array.from({ length: 25 }, (_, n) => at(n, 16_384));
  assertEquals(
    await outcomes(anna.push(...full)),
    Array(25).fill("applied"),
    "25 full records fit",
  );
  assertEquals(rows[0].payload_chars, 16_384, "the length is right");
  assertEquals(await outcomes(anna.push(at(30, 16_385))), ["too_large"], "+1");
  const small = Array.from(
    { length: 26 },
    (_, n) => operation({ lessonId: lessonNumber(100 + n) }),
  );
  assertEquals((await anna.push(...small)).status, 400, "26 operations");
  assertEquals((await anna.push()).status, 400, "none");
  const twice = await anna.push(operation(), operation({ generation: 1 }));
  assertEquals(
    [twice.status, twice.body.error],
    [400, "invalid_request"],
    "twice",
  );

  const body = JSON.stringify({ action: "pull", expectedUserId: ANNA });
  const limit = 512 * 1024;
  assertEquals(
    (await send(handler, "tok-a", body.padEnd(limit))).status,
    200,
    "limit",
  );
  const over = await send(handler, "tok-a", body.padEnd(limit + 1));
  assertEquals(
    [over.status, over.body.error],
    [413, "payload_too_large"],
    "+1",
  );
  for (
    const bad of ["", "{", "[]", "null", '{"action":"drop"}', "[".repeat(9e4)]
  ) {
    assertEquals((await send(handler, "tok-a", bad)).status, 400, "unreadable");
  }
  // A connection that breaks says nothing about the request: 503, send again.
  const cut = await handler(
    new Request("http://127.0.0.1/", {
      method: "POST",
      headers: { Authorization: "Bearer tok-a" },
      body: new ReadableStream({
        start: (stream) => stream.error(new Error("cut")),
      }),
    }),
  );
  assertEquals(cut.status, 503, "a broken stream");
  assertEquals(logs.at(-1)!.includes('"step":"body"'), true, "leaves a line");
  await cut.body?.cancel();
});

check(
  "18b: a size or range refusal by the database concerns one operation",
  async () => {
    for (const code of ["22001", "23514"]) {
      for (const name of ["POST", "PATCH"]) {
        reset();
        const lessons = [0, 1, 2].map(lessonNumber);
        if (name === "PATCH") {
          for (const lesson_id of lessons) seed({ lesson_id });
        }
        before = (call) => {
          const lesson = call.body?.lesson_id ??
            call.url.searchParams.get("lesson_id")?.slice(3);
          return call.name === name && lesson === lessons[1]
            ? databaseError(400, code)
            : undefined;
        };
        const baseTag = name === "PATCH" ? "a".repeat(64) : null;
        const three = lessons.map((lessonId) =>
          operation({ lessonId, baseTag })
        );
        assertEquals(
          await outcomes(anna.push(...three)),
          ["applied", "invalid", "applied"],
          `${name} ${code}`,
        );
      }
    }
  },
);

check("19: one good, one old and one invalid operation", async () => {
  await store(anna);
  const three = [
    operation({ lessonId: "ear-s1-m01-01" }),
    operation({ baseTag: "e".repeat(64) }),
    operation({ lessonId: "ear-s1-m01-02", format: 1 }),
  ];
  const { body } = await anna.push(...three);
  assertEquals(
    body.results.map((one: Json) => [one.operationId, one.outcome]),
    three.map((one, n) => [
      one.operationId,
      ["applied", "conflict", "refused"][n],
    ]),
    "answers in order",
  );
  assertEquals(rows.length, 2, "only the good one was added");
});

check("20: 503 in the middle, then the same request", async () => {
  const batch = [0, 1, 2, 3].map((n) =>
    operation({ lessonId: lessonNumber(n) })
  );
  before = (call) =>
    call.body?.lesson_id === lessonNumber(2) ? unavailable() : undefined;
  assertEquals((await anna.push(...batch)).status, 503, "unknown");
  assertEquals(rows.length, 2, "two were stored");
  before = () => {};
  const kept = copy();
  assertEquals(
    await outcomes(anna.push(...batch)),
    Array(4).fill("applied"),
    "all",
  );
  assertEquals(JSON.stringify(rows.slice(0, 2)), kept, "no second write");
  assertEquals(rows.map((row) => row.seq), [1, 2, 3, 4], "order kept");
});

// --------------------------------------------------------- who may sync, when

check("22: age and approval close pull and push", async () => {
  seed();
  const cases: [string, () => void, string | null][] = [
    ["an adult", () => {}, null],
    ["approval needed", () => restricted.add(ANNA), "sync_closed"],
    ["approved", () => consents.add(ANNA), "sync_closed"],
    ["no age", () => ages.delete(ANNA), "age_required"],
    ["no age, but a consent row", () => {
      ages.delete(ANNA);
      consents.add(ANNA);
    }, "sync_closed"],
  ];
  for (const [label, change, error] of cases) {
    ages = new Set([ANNA, BEN]);
    consents = new Set();
    restricted = new Set();
    change();
    const push = operation({ lessonId: "ear-s1-m01-01" });
    for (const got of [await anna.pull(), await anna.push(push)]) {
      assertEquals(
        [got.status, got.body.error],
        error ? [403, error] : [200, undefined],
        label,
      );
    }
    rows = rows.filter((row) => row.lesson_id === LESSON);
    assertEquals(calls.some((c) => c.name === "GET"), !error, `${label}: read`);
    calls = [];
  }
  // The same request passes once the age is stated.
  ages.delete(ANNA);
  const one = operation({ lessonId: "ear-s1-m01-01" });
  consents = new Set();
  assertEquals(
    (await anna.push(one)).body,
    { error: "age_required" },
    "before",
  );
  ages.add(ANNA);
  assertEquals(await outcomes(anna.push(one)), ["applied"], "after");
});

check("22b: a failed lookup is 503, never 'allowed'", async () => {
  const wrong: Record<string, (() => Response)[]> = {
    age: [unavailable, () => Response.json(null)],
    restricted: [
      unavailable,
      () => Response.json(null),
      () => Response.json("false"),
    ],
    consent: [unavailable, () => Response.json(null)],
  };
  for (const [name, answers] of Object.entries(wrong)) {
    for (const wrongAnswer of answers) {
      before = (call) => call.name === name ? wrongAnswer() : undefined;
      for (const got of [await anna.pull(), await anna.push(operation())]) {
        assertEquals(got.status, 503, name);
      }
    }
  }
  assertEquals(calls.some((c) => c.name === "GET"), false, "no table read");
});

check(
  "22c: an age or approval that arrives meanwhile does not open the way",
  async () => {
    // A child states the age between two reads.
    ages.delete(ANNA);
    before = (call) => {
      if (call.name === "consent") {
        ages.add(ANNA);
        restricted.add(ANNA);
      }
    };
    assertEquals((await anna.pull()).status, 403, "the age");
    // A parent approves between two reads.
    reset();
    restricted.add(ANNA);
    before = (call) => {
      if (call.name === "restricted") {
        restricted.delete(ANNA);
        consents.add(ANNA);
      }
    };
    assertEquals((await anna.pull()).body.error, "sync_closed", "the approval");
  },
);

check("23: the switch", async () => {
  const expected: [string | null, number, number][] = [
    [null, 503, 503],
    ["", 503, 503],
    ["ON", 503, 503],
    ["true", 503, 503],
    ["off", 503, 503],
    ["read", 200, 503],
    ["on", 200, 200],
  ];
  for (const [value, pull, push] of expected) {
    reset();
    if (value === null) Deno.env.delete(MODE);
    else Deno.env.set(MODE, value);
    const got = [await anna.pull(), await anna.push(operation())];
    assertEquals(got.map((one) => one.status), [pull, push], String(value));
    for (const one of got) {
      if (one.status === 503) assertEquals(one.body.error, "sync_off", "code");
    }
    assertEquals(rows.length, push === 200 ? 1 : 0, "stored");
  }
  // On `read` another person's session is still told first.
  Deno.env.set(MODE, "read");
  const body = {
    action: "push",
    expectedUserId: BEN,
    operations: [operation()],
  };
  assertEquals((await send(handler, "tok-a", body)).status, 409, "the account");
});

check("24: the rate limit is per account", async () => {
  for (let n = 0; n < 60; n++) {
    assertEquals((await anna.pull()).status, 200, "within the limit");
  }
  const over = await anna.pull();
  assertEquals([over.status, over.body.error], [429, "rate_limited"], "61st");
  assertEquals(over.headers.get("Retry-After"), "300", "when");
  assertEquals((await ben.pull()).status, 200, "Ben");
  // A broken counter lets the request through (docs/92).
  before = (call) => call.name === "slot" ? unavailable() : undefined;
  assertEquals((await anna.pull()).status, 200, "no counter");
});

check("25: no id and no payload in logs and errors", async () => {
  const one = operation({ payload: payload(424_242) });
  const seen: string[] = [];
  for (
    const name of [
      "auth",
      "slot",
      "age",
      "restricted",
      "consent",
      "GET",
      "POST",
    ]
  ) {
    before = (call) =>
      call.name === name
        ? Response.json({
          code: "XX000",
          message: `${ANNA} ${LESSON} 424242`,
          details: `${PHONE}`,
        }, { status: 500 })
        : undefined;
    rows = [];
    const got = await anna.push(one);
    if (got.status !== 200) seen.push(got.text);
  }
  assertEquals(logs.length >= 7, true, "every fault leaves a line");

  // The other ways to fail: a change, a pull, lost races, an unreadable row.
  const leak = () =>
    Response.json({ code: "XX000", message: `${ANNA} ${LESSON} 424242` }, {
      status: 500,
    });
  const change = operation({
    baseTag: "a".repeat(64),
    payload: payload(424_242),
  });
  const faults: [string, string, () => Response | void, typeof anna.pull][] = [
    ["update", "PATCH", leak, () => anna.push(change)],
    ["page", "GET", leak, () => anna.pull()],
    ["write_race", "PATCH", () => Response.json([]), () => anna.push(change)],
    ["unexpected", "none", () => {}, () => anna.pull()],
  ];
  for (const [step, name, fault, act] of faults) {
    rows = [];
    seed(step === "unexpected" ? { payload: "x 424242" } : {});
    before = (call) => call.name === name ? fault() : undefined;
    const got = await act();
    assertEquals(got.status, 503, step);
    assertEquals(logs.at(-1)!.includes(`"step":"${step}"`), true, step);
    seen.push(got.text);
  }
  before = () => {};
  rows = [];
  assertEquals(await outcomes(anna.push(one)), ["applied"], "without a fault");
  const said = [...logs, ...seen].join("\n");
  for (
    const secret of [
      ANNA,
      PHONE,
      LESSON,
      "424242",
      "tok-a",
      String(one.operationId),
    ]
  ) assertEquals(said.includes(secret), false, secret);
});

check(
  "26: the shared example is accepted and comes back equal in value",
  async () => {
    const sent = example.operations as Json[];
    assertEquals(
      await outcomes(anna.push(...sent)),
      sent.map(() => "applied"),
      "accepted",
    );
    const got = new Map((await anna.all()).map((one) => [one.lessonId, one]));
    const sorted = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(sorted)
        : typeof value === "object" && value !== null
        ? Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)
          .map(([key, inner]) => [key, sorted(inner)])
        : value;
    for (const one of sent) {
      const back = got.get(one.lessonId)!;
      for (
        const key of [
          "courseId",
          "generation",
          "deleted",
          "format",
          "deviceId",
          "payload",
        ]
      ) {
        assertEquals(
          sorted(back[key]),
          sorted(one[key]),
          `${one.lessonId} ${key}`,
        );
      }
    }
  },
);
