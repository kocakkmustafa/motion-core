// Exercise the production handler with a fixture transport; no remote accounts.
const alice = "00000000-0000-4000-8000-000000000001";
const bob = "00000000-0000-4000-8000-000000000002";
let handler: (request: Request) => Promise<Response>;
let deleted: string[] = [];
let denyAuth = false;
let failDelete = false;
// O2-053: Auth's own refusal (status and error code), and tokens of other
// accounts. Every other token still belongs to alice.
let authRefusal: { status: number; code: string } | null = null;
const tokenOwners: Record<string, string> = { "Bearer bob-token": bob };
let lookups = 0;
const originalServe = Deno.serve;
const originalFetch = globalThis.fetch;
Deno.env.set("SUPABASE_URL", "http://127.0.0.1:54321");
Deno.env.set("SUPABASE_ANON_KEY", "fixture-public");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-server");
Deno.serve = ((callback: unknown) => {
  handler = callback as typeof handler;
  return {} as Deno.HttpServer;
}) as typeof Deno.serve;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith("/auth/v1/user")) {
    lookups++;
    if (authRefusal) {
      return Promise.resolve(
        Response.json(
          { code: authRefusal.code, message: "fixture refusal" },
          {
            status: authRefusal.status,
            headers: { "x-supabase-api-version": "2024-01-01" },
          },
        ),
      );
    }
    const sent = new Headers(init?.headers).get("Authorization") ?? "";
    return Promise.resolve(
      Response.json(
        denyAuth ? { message: "invalid token" } : {
          id: tokenOwners[sent] ?? alice,
          aud: "authenticated",
          created_at: "2026-10-02T00:00:00Z",
          app_metadata: {},
          user_metadata: {},
        },
        { status: denyAuth ? 401 : 200 },
      ),
    );
  }
  const target = [alice, bob].find((id) =>
    url.endsWith("/auth/v1/admin/users/" + id)
  );
  if (target && init?.method === "DELETE") {
    deleted.push(target);
    return Promise.resolve(
      Response.json(
        failDelete ? { message: "fixture failure" } : { id: target },
        { status: failDelete ? 500 : 200 },
      ),
    );
  }
  throw new Error("Unexpected fixture request: " + url);
}) as typeof fetch;
await import("../motion-delete-account/index.ts");
Deno.serve = originalServe;
function assert(value: boolean, message: string) {
  if (!value) throw new Error(message);
}
async function call(
  body: unknown,
  options: { method?: string; authorization?: string } = {},
) {
  const method = options.method ?? "POST";
  return handler(
    new Request("http://127.0.0.1/delete", {
      method,
      headers: {
        "Authorization": options.authorization ?? "Bearer fixture-token",
        "Content-Type": "application/json",
      },
      body: method === "POST" ? JSON.stringify(body) : undefined,
    }),
  );
}
for (
  const [name, body, expected, count] of [
    [
      "UUID owned positive",
      { confirmation: "DELETE", expectedUserId: alice },
      200,
      1,
    ],
    [
      "mismatched UUID never deletes",
      { confirmation: "DELETE", expectedUserId: bob },
      409,
      0,
    ],
    ["legacy token authority compatible", { confirmation: "DELETE" }, 200, 1],
    ["missing confirmation never deletes", { expectedUserId: alice }, 400, 0],
    ["null body never deletes", null, 400, 0],
  ] as const
) {
  Deno.test(name, async () => {
    deleted = [];
    denyAuth = false;
    failDelete = false;
    const r = await call(body);
    const data = await r.json();
    assert(r.status === expected, "status");
    assert(deleted.length === count, "delete count");
    if (expected === 200) {
      assert(data.deleted === true && data.userId === alice, "strict receipt");
    }
  });
}
Deno.test("no bearer never deletes", async () => {
  deleted = [];
  const r = await call({ confirmation: "DELETE" }, { authorization: "bad" });
  assert(r.status === 401, "status");
  assert(deleted.length === 0, "delete count");
});
Deno.test("invalid token never deletes", async () => {
  deleted = [];
  denyAuth = true;
  const r = await call({ confirmation: "DELETE" });
  assert(r.status === 401, "status");
  assert(deleted.length === 0, "delete count");
  denyAuth = false;
});
Deno.test("admin failure never supplies deletion receipt", async () => {
  deleted = [];
  failDelete = true;
  const r = await call({ confirmation: "DELETE" });
  const data = await r.json();
  assert(r.status === 500 && data.deleted === undefined, "receipt");
  failDelete = false;
});
Deno.test("GET never deletes", async () => {
  deleted = [];
  const r = await call(null, { method: "GET" });
  assert(r.status === 405 && deleted.length === 0, "method guard");
});
// OST-044 characterization: the endpoint deletes exactly the caller named by
// the verified token, only after the literal confirmation, and says nothing
// else on any refusal.
function reset() {
  deleted = [];
  denyAuth = false;
  failDelete = false;
  authRefusal = null;
  lookups = 0;
}
for (
  const confirmation of [
    "delete",
    "DELETE ",
    " DELETE",
    "yes",
    "",
    true,
    1,
    ["DELETE"],
    null,
  ]
) {
  Deno.test(
    "confirmation " + JSON.stringify(confirmation) + " never deletes",
    async () => {
      reset();
      const r = await call({ confirmation, expectedUserId: alice });
      const data = await r.json();
      assert(r.status === 400, "status");
      assert(data.error === "confirmation_required", "error code");
      assert(deleted.length === 0, "delete count");
    },
  );
}
Deno.test("non-JSON body never deletes", async () => {
  reset();
  const r = await handler(
    new Request("http://127.0.0.1/delete", {
      method: "POST",
      headers: { "Authorization": "Bearer fixture-token" },
      body: "{ not json",
    }),
  );
  const data = await r.json();
  assert(r.status === 400 && data.error === "invalid_request", "status");
  assert(deleted.length === 0, "delete count");
});
Deno.test("a user or app id in the body never redirects the deletion", async () => {
  reset();
  const r = await call({
    confirmation: "DELETE",
    userId: bob,
    user_id: bob,
    appId: "someapp",
    id: bob,
  });
  const data = await r.json();
  assert(r.status === 200 && data.userId === alice, "token is the authority");
  assert(
    deleted.length === 1 && deleted[0] === alice,
    "only the token's user is deleted",
  );
});
for (const expectedUserId of [null, 0, "", false, [alice], { id: alice }]) {
  Deno.test(
    "unusable expectedUserId " + JSON.stringify(expectedUserId) +
      " is a refusal, not a pass",
    async () => {
      reset();
      const r = await call({ confirmation: "DELETE", expectedUserId });
      const data = await r.json();
      assert(r.status === 409 && data.error === "account_changed", "status");
      assert(deleted.length === 0, "delete count");
    },
  );
}
for (const method of ["PUT", "DELETE", "PATCH", "OPTIONS"]) {
  Deno.test(method + " never deletes", async () => {
    reset();
    const r = await call(null, { method });
    const data = await r.json();
    assert(r.status === 405 && data.error === "method_not_allowed", "guard");
    assert(deleted.length === 0, "delete count");
  });
}
for (const authorization of ["Basic fixture", "bearer fixture-token", ""]) {
  Deno.test(
    "authorization " + JSON.stringify(authorization) + " never deletes",
    async () => {
      reset();
      const r = await call({ confirmation: "DELETE" }, { authorization });
      assert(r.status === 401, "status");
      assert(deleted.length === 0, "delete count");
    },
  );
}
for (
  const name of [
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
  ]
) {
  Deno.test(
    "missing " + name + " is unavailable and never deletes",
    async () => {
      reset();
      const saved = Deno.env.get(name)!;
      Deno.env.delete(name);
      try {
        const r = await call({ confirmation: "DELETE" });
        const data = await r.json();
        assert(r.status === 503 && data.error === "server_unavailable", "503");
        assert(deleted.length === 0, "delete count");
      } finally {
        Deno.env.set(name, saved);
      }
    },
  );
}
Deno.test("a refusal and a failure leak no user id", async () => {
  reset();
  failDelete = true;
  const failure = await call({ confirmation: "DELETE", expectedUserId: alice });
  assert(!JSON.stringify(await failure.json()).includes(alice), "failure body");
  reset();
  const mismatch = await call({ confirmation: "DELETE", expectedUserId: bob });
  assert(!JSON.stringify(await mismatch.json()).includes(alice), "409 body");
});
// O2-053: every path without a live session of the account itself is refused,
// and the released clients keep the answers they get today.
for (
  const [name, status, code] of [
    ["an expired token", 403, "bad_jwt"],
    ["a signed-out session", 403, "session_not_found"],
    ["the token of an account that is already gone", 403, "user_not_found"],
    ["a project key or other token without a user", 401, "no_authorization"],
  ] as const
) {
  Deno.test(
    "O2-053: " + name + " is refused and never deletes",
    async () => {
      reset();
      authRefusal = { status, code };
      try {
        const r = await call({ confirmation: "DELETE", expectedUserId: alice });
        assert(r.status === 401, "status");
        assert(
          await r.text() === '{"error":"unauthorized"}',
          "the refusal says nothing else",
        );
        assert(lookups === 1, "Auth was asked once");
        assert(deleted.length === 0, "delete count");
      } finally {
        reset();
      }
    },
  );
}
Deno.test("O2-053: a request without a session never reaches Auth", async () => {
  reset();
  const r = await handler(
    new Request("http://127.0.0.1/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json", "apikey": "fixture" },
      body: JSON.stringify({ confirmation: "DELETE", expectedUserId: alice }),
    }),
  );
  assert(r.status === 401, "status");
  assert(await r.text() === '{"error":"unauthorized"}', "body");
  assert(lookups === 0 && deleted.length === 0, "nothing was asked");
});
Deno.test("O2-053: another account's session never deletes the named account", async () => {
  reset();
  const other = { authorization: "Bearer bob-token" };
  const refused = await call(
    { confirmation: "DELETE", expectedUserId: alice },
    other,
  );
  assert(refused.status === 409, "status");
  assert(await refused.text() === '{"error":"account_changed"}', "body");
  assert(deleted.length === 0, "delete count");
  // Names other than expectedUserId are ignored: the session's own account goes.
  const own = await call(
    { confirmation: "DELETE", userId: alice, appId: "someapp" },
    other,
  );
  assert(own.status === 200, "own deletion");
  assert(deleted.length === 1 && deleted[0] === bob, "only bob is deleted");
});
// The released clients (Ostinato 1.0.2 and 1.0.3 and the four frozen apps) send
// exactly this body with the access token they hold, and read `deleted` and
// `userId` from the answer. A new condition on that request would refuse them:
// that is a founder's decision, not a side effect of another change.
Deno.test("O2-053: the released clients' deletion request keeps its exact answer", async () => {
  reset();
  const r = await call({ confirmation: "DELETE", expectedUserId: alice });
  assert(r.status === 200, "status");
  assert(
    r.headers.get("content-type") === "application/json",
    "content type",
  );
  assert(
    await r.text() === '{"deleted":true,"userId":"' + alice + '"}',
    "exact body",
  );
  assert(deleted.length === 1 && deleted[0] === alice, "delete count");
});
Deno.test("fixture transport closed", () => {
  globalThis.fetch = originalFetch;
});
