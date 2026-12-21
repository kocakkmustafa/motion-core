// OST-155 (server half): motion-check-membership answers 503 server_unavailable
// when its own Auth lookup did not answer or answered 5xx / 429, and keeps 401
// unauthorized for a real refusal. The handler runs in-process against a fetch
// fixture; nothing leaves the machine.
import { loadHandler } from "./local/support.ts";

const USER = "00000000-0000-4000-8000-0000000000a1";

type AuthAnswer = () => Response;
let authAnswer: AuthAnswer = () => new Response(null, { status: 500 });
let authCalls = 0;
let laterCalls = 0;

Deno.env.set("SUPABASE_URL", "http://127.0.0.1:54321");
Deno.env.set("SUPABASE_ANON_KEY", "fixture-public");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-server");

globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const request = input instanceof Request ? input : null;
  const url = new URL(String(request ? request.url : input));
  void init;
  if (url.pathname === "/auth/v1/user") {
    authCalls++;
    return Promise.resolve().then(authAnswer);
  }
  laterCalls++;
  // Everything after authentication fails, so "passed authentication" shows as
  // membership_unavailable, never as an auth answer.
  return Promise.resolve(
    Response.json({ message: "fixture" }, { status: 500 }),
  );
}) as typeof fetch;

const handler = await loadHandler(
  () => import("../motion-check-membership/index.ts"),
);

async function call(): Promise<{ status: number; error: unknown }> {
  const response = await handler(
    new Request("http://127.0.0.1/motion-check-membership", {
      method: "POST",
      headers: { Authorization: "Bearer token" },
      body: JSON.stringify({ appId: "jablab" }),
    }),
  );
  const body = await response.json();
  return { status: response.status, error: body.error };
}

function expectAnswer(
  actual: { status: number; error: unknown },
  status: number,
  error: string,
  label: string,
) {
  if (actual.status !== status || actual.error !== error) {
    throw new Error(
      `${label}: expected ${status} ${error}, got ${actual.status} ${actual.error}`,
    );
  }
}

Deno.test("OST-155: Auth unreachable answers 503 server_unavailable", async () => {
  authAnswer = () => {
    throw new TypeError("fetch failed");
  };
  expectAnswer(await call(), 503, "server_unavailable", "unreachable");
});

Deno.test("OST-155: Auth 500, 503 and 429 answer 503 server_unavailable", async () => {
  for (const status of [500, 502, 503, 429]) {
    authAnswer = () => Response.json({ message: "x" }, { status });
    expectAnswer(await call(), 503, "server_unavailable", `auth ${status}`);
  }
});

Deno.test("OST-155: a lookup that throws answers 503 server_unavailable", async () => {
  // A success answer with a null body makes the library throw instead of
  // returning an error, which is the handler's own catch branch.
  authAnswer = () => Response.json(null);
  expectAnswer(await call(), 503, "server_unavailable", "null body");
});

Deno.test("OST-155: a gateway 408 or 413 from Auth answers 503, not 401", async () => {
  for (const status of [408, 413, 431]) {
    authAnswer = () => Response.json({ message: "x" }, { status });
    expectAnswer(await call(), 503, "server_unavailable", `auth ${status}`);
  }
});

Deno.test("OST-155: a success answer without a user id answers 503 and reads nothing", async () => {
  const before = laterCalls;
  for (const body of [{}, [], { user: null }]) {
    authAnswer = () => Response.json(body);
    expectAnswer(
      await call(),
      503,
      "server_unavailable",
      `body ${JSON.stringify(body)}`,
    );
  }
  if (laterCalls !== before) {
    throw new Error("the function went past auth without a user");
  }
});

Deno.test("OST-155: Auth 400, 401 and 403 stay 401 unauthorized", async () => {
  for (const status of [400, 401, 403]) {
    authAnswer = () => Response.json({ message: "bad jwt" }, { status });
    expectAnswer(await call(), 401, "unauthorized", `auth ${status}`);
  }
});

Deno.test("OST-155: a known user passes authentication and is not refused by the auth step", async () => {
  authAnswer = () =>
    Response.json({
      id: USER,
      aud: "authenticated",
      email: "a@example.invalid",
      created_at: "2026-10-21T00:00:00Z",
      app_metadata: {},
      user_metadata: {},
    });
  const before = laterCalls;
  const answer = await call();
  if (laterCalls === before) {
    throw new Error("the function never went past auth");
  }
  if (
    answer.error === "unauthorized" || answer.error === "server_unavailable"
  ) {
    throw new Error(`auth step answered for a valid user: ${answer.error}`);
  }
  if (authCalls === 0) throw new Error("auth fixture was not used");
});
