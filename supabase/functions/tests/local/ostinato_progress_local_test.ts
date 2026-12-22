// O2-083 on the real local stack: motion-ostinato-progress against real Auth,
// PostgREST and Postgres. The numbers are those of
// docs/sync/O2-082-D-progress-table-and-service.md, section 6; the contract
// without a database is in ../ostinato_progress_test.ts. A race or a deletion
// "during" a request is made by holding the function's own database call (its
// fetch) at that point; the function itself has no test switch.
// Test people are synthetic; everything runs on the disposable local stack.
import {
  assertEquals,
  createTestUser,
  deleteTestUser,
  installFetchGuard,
  loadHandler,
  localEnv,
  rest,
  type TestUser,
  useHandlerEnv,
} from "./support.ts";
import {
  barrier,
  type Json,
  LESSON,
  lessonNumber,
  operation,
  payload,
  type Person,
  person,
  PHONE,
  send,
  TABLE,
  TABLET,
} from "../ostinato_progress_support.ts";

const env = localEnv();
useHandlerEnv(env);
Deno.env.set("MOTION_OSTINATO_PROGRESS_MODE", "on");
const guard = installFetchGuard();

type Step = (kind: string) => Promise<void> | void;
let before: Step = () => {};
let after: Step = () => {};
const direct = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const kind = url.endsWith("/auth/v1/user")
    ? "auth"
    : url.includes(`/rest/v1/${TABLE}`)
    ? init?.method ?? "GET"
    : "";
  if (kind) await before(kind);
  const response = await direct(input, init);
  if (kind) await after(kind);
  return response;
}) as typeof fetch;

const handler = await loadHandler(
  () => import("../../motion-ostinato-progress/index.ts"),
);

const ADULT = { age: { birthYearMonth: "1990-01", country: "TR" } };

/** Two adults; both accounts and all hooks are gone afterwards. */
async function withTwo(
  run: (anna: Person, ben: Person, users: TestUser[]) => Promise<void>,
) {
  const users = [
    await createTestUser(env, ADULT),
    await createTestUser(env, ADULT),
  ];
  try {
    const [anna, ben] = users.map((user) =>
      person(handler, user.accessToken, user.id)
    );
    await run(anna, ben, users);
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    before = after = () => {};
    for (const user of users) await deleteTestUser(env, user);
  }
}

/** The stored rows, read past the function. */
async function stored(id: string): Promise<Json[]> {
  const held = [before, after];
  before = after = () => {};
  const rows = await rest(
    env,
    "GET",
    `${TABLE}?user_id=eq.${id}&select=*&order=lesson_id`,
  );
  [before, after] = held;
  return rows as Json[];
}

async function results(pending: ReturnType<Person["push"]>): Promise<Json[]> {
  const { status, body } = await pending;
  assertEquals([status, body.error], [200, undefined], "the request");
  return body.results;
}

async function store(who: Person, change: Json = {}) {
  const [one] = await results(who.push(operation(change)));
  assertEquals([one.outcome, one.reason], ["applied", undefined], "stored");
  return one as { versionTag: string; seq: number };
}

Deno.test("O2-083 local 1: sessions", async () => {
  await withTwo(async (anna, _, users) => {
    const body = { action: "pull", expectedUserId: anna.id };
    const token = anna.token;
    const at = token.lastIndexOf(".") + 5;
    const altered = token.slice(0, at) + (token[at] === "A" ? "B" : "A") +
      token.slice(at + 1);
    for (const bad of [null, env.anonKey, env.serviceKey, altered]) {
      assertEquals((await send(handler, bad, body)).status, 401, "refused");
    }
    before = (kind) => {
      if (kind === "auth") throw new TypeError("no connection");
    };
    assertEquals((await anna.pull()).status, 503, "Auth unreachable");
    before = () => {};
    assertEquals((await anna.pull()).status, 200, "a live session");
    await store(anna);
    await deleteTestUser(env, users[0]);
    assertEquals((await anna.pull()).status, 401, "after the deletion");
    assertEquals((await anna.push(operation())).status, 401, "and a write");
    assertEquals(await stored(anna.id), [], "the rows went with the account");
  });
});

Deno.test("O2-083 local 2, 3, 4: two accounts never mix", async () => {
  await withTwo(async (anna, ben) => {
    const theirs = await store(ben, { payload: payload(8) });
    const kept = await stored(ben.id);
    await store(anna, { payload: payload(3) });
    const mine = await stored(anna.id);

    // Ben's id: as the expected user, in the envelope and in an operation.
    const sent = { action: "push", operations: [operation()] };
    const swapped = await send(handler, anna.token, {
      ...sent,
      expectedUserId: ben.id,
    });
    assertEquals(swapped.body, { error: "account_changed" }, "409");
    const extra = await send(handler, anna.token, {
      ...sent,
      expectedUserId: anna.id,
      userId: ben.id,
    });
    assertEquals(extra.status, 400, "the envelope");
    const [inside] = await results(anna.push(operation({ user_id: ben.id })));
    assertEquals(inside.reason, "invalid", "an operation");

    // Ben's version tag.
    const [tagged] = await results(
      anna.push(operation({ baseTag: theirs.versionTag })),
    );
    assertEquals(
      (tagged.record as Json).versionTag,
      mine[0].version_tag,
      "Anna's own record",
    );
    const [none] = await results(anna.push(
      operation({ lessonId: "ear-s1-m01-01", baseTag: theirs.versionTag }),
    ));
    assertEquals([none.outcome, none.record], ["conflict", null], "no record");

    assertEquals(await stored(ben.id), kept, "Ben's row, every column");
    assertEquals(await stored(anna.id), mine, "Anna's row");
    assertEquals(
      (await anna.all()).map((one) => (one.payload as Json).runsByDevice),
      [{ [PHONE]: 3 }],
      "Anna's pull",
    );
    assertEquals(
      (await ben.all()).map((one) => (one.payload as Json).runsByDevice),
      [{ [PHONE]: 8 }],
      "Ben's pull",
    );
  });
});

Deno.test("O2-083 local 2b: one operation sent by two accounts", async () => {
  await withTwo(async (anna, ben) => {
    // The same bytes have the same version tag: only the owner differs.
    const one = operation();
    const [mine] = await results(anna.push(one));
    const [theirs] = await results(ben.push(one));
    assertEquals(mine.versionTag, theirs.versionTag, "the same tag");
    const kept = await stored(ben.id);
    await store(anna, { baseTag: mine.versionTag, payload: payload(5) });
    assertEquals(await stored(ben.id), kept, "Ben's row, every column");
  });
});

Deno.test("O2-083 local 6, 7: old versions and repeats", async () => {
  await withTwo(async (anna) => {
    const one = operation();
    const first = await results(anna.push(one));
    const [row] = await stored(anna.id);
    for (let n = 0; n < 2; n++) {
      assertEquals(await results(anna.push(one)), first, "the same answer");
    }
    assertEquals(await stored(anna.id), [row], "one write");

    const next = operation({
      baseTag: first[0].versionTag,
      deviceId: TABLET,
      payload: payload(2),
    });
    after = (kind) => {
      if (kind === "PATCH") throw new TypeError("cut");
    };
    assertEquals((await anna.push(next)).status, 503, "the answer is lost");
    after = () => {};
    const kept = await stored(anna.id);
    const [again] = await results(anna.push(next));
    assertEquals(
      [again.outcome, again.versionTag, again.seq],
      ["applied", kept[0].version_tag, 2],
      "recognised",
    );
    const [old] = await results(anna.push(
      operation({ baseTag: first[0].versionTag, payload: payload(99) }),
    ));
    assertEquals(old.outcome, "conflict", "an old tag");
    assertEquals((old.record as Json).payload, payload(2), "current record");
    assertEquals(await stored(anna.id), kept, "unchanged");
  });
});

Deno.test("O2-083 local 10: two writes at once, one winner", async () => {
  await withTwo(async (anna) => {
    for (let round = 0; round < 10; round++) {
      const lessonId = lessonNumber(round);
      let baseTag: string | null = null;
      for (const kind of ["POST", "PATCH"]) {
        // Both have read before either writes.
        const wait = barrier(2);
        before = (at) => at === kind ? wait() : undefined;
        const two = [PHONE, TABLET].map((deviceId) =>
          operation({ lessonId, baseTag, deviceId })
        );
        const got = (await Promise.all(
          two.map((one) => results(anna.push(one))),
        )).flat();
        before = () => {};
        const outcomes = got.map((one) => one.outcome).sort();
        assertEquals(outcomes, ["applied", "conflict"], `${kind} ${round}`);
        const winner = got.find((one) => one.outcome === "applied")!;
        const loser = got.find((one) => one.outcome === "conflict")!;
        assertEquals(
          (loser.record as Json).versionTag,
          winner.versionTag,
          "the loser sees the winner",
        );
        baseTag = winner.versionTag as string;
      }
    }
    assertEquals((await stored(anna.id)).length, 10, "one row each");
  });
});

Deno.test("O2-083 local 11: the account is deleted during the request", async () => {
  for (
    const [at, exists] of [
      ["GET", false],
      ["GET", true],
      ["POST", false],
      ["PATCH", true],
      ["pull", true],
    ]
  ) {
    await withTwo(async (anna, ben, users) => {
      const baseTag = exists ? (await store(anna)).versionTag : null;
      await store(ben);
      const kept = await stored(ben.id);
      let gone = false;
      before = async (kind) => {
        if (kind !== (at === "pull" ? "GET" : at) || gone) return;
        gone = true;
        await deleteTestUser(env, users[0]);
      };
      const got = at === "pull"
        ? await anna.pull()
        : await anna.push(operation({ baseTag }));
      assertEquals(gone, true, "the deletion happened in between");
      assertEquals(
        [got.status, got.body.error],
        [401, "unauthorized"],
        `${at}`,
      );
      assertEquals(await stored(anna.id), [], "nothing came back");
      assertEquals(await stored(ben.id), kept, "Ben's row");
    });
  }
});

Deno.test("O2-083 local 12: deletion and restart", async () => {
  await withTwo(async (anna) => {
    const live = await store(anna);
    const gone = operation({
      generation: 1,
      deleted: true,
      baseTag: live.versionTag,
    });
    const [mark] = await results(anna.push(gone));
    const kept = await stored(anna.id);
    const [late, twice] = [
      await results(anna.push(operation({ baseTag: live.versionTag }))),
      await results(anna.push(
        operation({ generation: 1, deleted: true, baseTag: mark.versionTag }),
      )),
    ];
    assertEquals((late[0].record as Json).deleted, true, "late progress");
    assertEquals(twice[0].versionTag, mark.versionTag, "a second deletion");
    assertEquals(await stored(anna.id), kept, "nothing written");
    await store(anna, { generation: 2, baseTag: mark.versionTag });
    const [repeat] = await results(anna.push(gone));
    assertEquals((repeat.record as Json).generation, 2, "the restart stays");
  });
});

Deno.test("O2-083 local 15, 21: 1,001 rows", async () => {
  await withTwo(async (anna, ben) => {
    const text = JSON.stringify(payload());
    const row = (user_id: string, n: number) => ({
      user_id,
      course_id: "gtr",
      lesson_id: lessonNumber(n),
      generation: 0,
      deleted: n % 7 === 0,
      version_tag: "a".repeat(64),
      seq: n + 1,
      device_id: PHONE,
      written_at: new Date().toISOString(),
      format: 2,
      payload_chars: n % 7 === 0 ? 0 : text.length,
      payload: n % 7 === 0 ? null : text,
    });
    const all = Array.from({ length: 1001 }, (_, n) => row(anna.id, n));
    await rest(env, "POST", TABLE, all.slice(0, 500));
    await rest(env, "POST", TABLE, all.slice(500));
    await rest(env, "POST", TABLE, [row(ben.id, 1)]);
    assertEquals(
      (await anna.all()).map((one) => one.lessonId),
      all.map((one) => one.lesson_id),
      "none missing, none twice",
    );
    const change = { lessonId: lessonNumber(1), baseTag: "a".repeat(64) };
    assertEquals((await store(anna, change)).seq, 1002, "still writable");
    const [full] = await results(anna.push(operation({ lessonId: LESSON })));
    assertEquals(full.reason, "account_full", "no new row");
    assertEquals((await stored(ben.id)).length, 1, "Ben's row");
  });
});

Deno.test("O2-083 local 22: who may sync", async () => {
  await withTwo(async (anna) =>
    assertEquals((await anna.pull()).status, 200, "adult")
  );
  const consent = (user_id: string, status: string) => ({
    user_id,
    status,
    parent_email_digest: "f".repeat(64),
    expires_at: new Date(Date.now() + 1e8).toISOString(),
  });
  const year = new Date().getUTCFullYear();
  const cases: [string, number | null, string | null, string][] = [
    ["no age", null, null, "age_required"],
    ["under 13", year - 10, null, "sync_closed"],
    ["under 13, approved", year - 10, "approved", "sync_closed"],
    ["adult now, approved once", year - 30, "approved", "sync_closed"],
    ["approval withdrawn", year - 30, "denied", "sync_closed"],
  ];
  for (const [label, born, status, error] of cases) {
    const user = await createTestUser(env);
    try {
      const who = person(handler, user.accessToken, user.id);
      const state = (birth: number) =>
        rest(env, "POST", "motion_age_declarations", {
          user_id: user.id,
          birth_year_month: `${birth}-01`,
          country: "US",
          policy_version: "test",
        });
      if (born) await state(born);
      if (status) {
        await rest(
          env,
          "POST",
          "motion_parental_consents",
          consent(user.id, status),
        );
      }
      const one = operation();
      for (const got of [await who.pull(), await who.push(one)]) {
        assertEquals([got.status, got.body], [403, { error }], label);
      }
      assertEquals(await stored(user.id), [], `${label}: nothing stored`);
      if (!born) {
        await state(year - 30);
        const [passed] = await results(who.push(one));
        assertEquals(passed.outcome, "applied", "once the age is stated");
      }
    } finally {
      await deleteTestUser(env, user);
    }
  }
});

Deno.test("O2-083 local 24: the rate limit is per account", async () => {
  await withTwo(async (anna, ben) => {
    for (let n = 0; n < 60; n++) {
      assertEquals((await anna.pull()).status, 200, `call ${n + 1}`);
    }
    const over = await anna.pull();
    assertEquals([over.status, over.body.error], [429, "rate_limited"], "61st");
    assertEquals((await ben.pull()).status, 200, "Ben");
  });
});

Deno.test("O2-083 local: deployed without its setting the function is closed", async () => {
  await withTwo(async (anna) => {
    const call = (token: string | null) =>
      fetch(`${env.apiUrl}/functions/v1/motion-ostinato-progress`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ action: "pull", expectedUserId: anna.id }),
      });
    const none = await call(null);
    await none.body?.cancel();
    assertEquals(none.status, 401, "the gateway asks for a session");
    const closed = await call(anna.token);
    assertEquals(
      [closed.status, await closed.json()],
      [503, { error: "sync_off" }],
      "it runs in the edge runtime and answers closed",
    );
  });
});
