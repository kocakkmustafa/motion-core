import { classifyAuthLookup } from "./motion_auth_lookup.ts";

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

Deno.test("no error and no user is a refusal; a user without error passes", () => {
  same(classifyAuthLookup(null, null), "unauthorized", "null user");
  same(
    classifyAuthLookup(undefined, undefined),
    "unauthorized",
    "undefined user",
  );
  same(classifyAuthLookup(user, null), "ok", "user");
});
