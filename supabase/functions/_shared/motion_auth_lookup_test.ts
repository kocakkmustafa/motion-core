import { authLookupStatus, classifyAuthLookup } from "./motion_auth_lookup.ts";

const user = { id: "11111111-1111-1111-1111-111111111111" };

function same(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${expected}, got ${actual}`);
  }
}

Deno.test("a retryable fetch error (Auth unreachable) is unavailable", () => {
  same(
    classifyAuthLookup(null, { name: "AuthRetryableFetchError", status: 0 }),
    "unavailable",
    "status 0",
  );
  same(
    classifyAuthLookup(null, { name: "AuthRetryableFetchError", status: 400 }),
    "unavailable",
    "retryable name wins over a 4xx status",
  );
});

Deno.test("status 500, 503, 429 and a missing status are unavailable", () => {
  for (
    const status of [500, 502, 503, 504, 429, 0, undefined, null, NaN, 200]
  ) {
    same(
      classifyAuthLookup(null, { name: "AuthApiError", status }),
      "unavailable",
      `status ${status}`,
    );
  }
  same(
    classifyAuthLookup(null, { name: "AuthUnknownError" }),
    "unavailable",
    "no status",
  );
});

Deno.test("a thrown or odd error value is unavailable", () => {
  same(
    classifyAuthLookup(null, new TypeError("fetch failed")),
    "unavailable",
    "TypeError",
  );
  same(classifyAuthLookup(null, "boom"), "unavailable", "string");
});

Deno.test("status 400, 401, 403 and 404 are a real refusal", () => {
  for (const status of [400, 401, 403, 404, 422]) {
    same(
      classifyAuthLookup(null, { name: "AuthApiError", status }),
      "unauthorized",
      `status ${status}`,
    );
  }
});

Deno.test("a 4xx that Auth does not use to refuse a token is unavailable", () => {
  for (const status of [402, 405, 408, 409, 413, 425, 431, 499, 302, 399]) {
    same(
      classifyAuthLookup(null, { name: "AuthApiError", status }),
      "unavailable",
      `status ${status}`,
    );
  }
});

Deno.test("a success answer that is not a user is unavailable, never ok", () => {
  for (const odd of [{}, [], { id: 7 }, { id: "" }, { user: null }, "x", 1]) {
    same(
      classifyAuthLookup(odd, null),
      "unavailable",
      `user ${JSON.stringify(odd)}`,
    );
  }
});

Deno.test("the log status is a whole number or null, nothing else", () => {
  same(authLookupStatus({ status: 503, message: "secret" }), 503, "503");
  same(authLookupStatus({ status: 0 }), 0, "0");
  same(authLookupStatus({ status: "503" }), null, "text status");
  same(authLookupStatus({ status: NaN }), null, "NaN");
  same(authLookupStatus({}), null, "no status");
  same(authLookupStatus(null), null, "null");
  same(authLookupStatus("boom"), null, "string");
});

Deno.test("no error and no user is a refusal; a user without error passes", () => {
  same(classifyAuthLookup(null, null), "unauthorized", "null user");
  same(
    classifyAuthLookup(undefined, undefined),
    "unauthorized",
    "undefined user",
  );
  same(classifyAuthLookup(user, null), "ok", "user");
});
