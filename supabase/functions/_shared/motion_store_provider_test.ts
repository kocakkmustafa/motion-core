import {
  APIException,
  AppStoreServerAPIClient,
  Environment,
  SignedDataVerifier,
} from "npm:@apple/app-store-server-library@3.1.0";
import {
  appleClaims,
  appleStatusWithFallback,
  isAppleTransactionNotFound,
  lookupApplePurchase,
  lookupGooglePurchase,
  STORE_REQUEST_TIMEOUT_MS,
  type StoreLookup,
  verifyGooglePurchase,
  withinStoreLimit,
} from "./motion_store_provider.ts";

Deno.test("Apple status lookup uses production when it succeeds", async () => {
  const calls: Environment[] = [];
  const result = await appleStatusWithFallback((environment) => {
    calls.push(environment);
    return Promise.resolve("production-status");
  });
  if (
    result.environment !== Environment.PRODUCTION ||
    result.status !== "production-status" ||
    calls.length !== 1 || calls[0] !== Environment.PRODUCTION
  ) throw Error("production status lookup was not retained");
});

Deno.test("Apple transaction-not-found retries exactly once in sandbox", async () => {
  const calls: Environment[] = [];
  const result = await appleStatusWithFallback((environment) => {
    calls.push(environment);
    if (environment === Environment.PRODUCTION) {
      return Promise.reject(
        new APIException(404, 4040010, "Transaction id not found"),
      );
    }
    return Promise.resolve("sandbox-status");
  });
  if (
    result.environment !== Environment.SANDBOX ||
    result.status !== "sandbox-status" ||
    calls.length !== 2 ||
    calls[0] !== Environment.PRODUCTION ||
    calls[1] !== Environment.SANDBOX
  ) throw Error("sandbox fallback was not used");
});

Deno.test("Apple auth errors never fall back to sandbox", async () => {
  const calls: Environment[] = [];
  let rejected = false;
  try {
    await appleStatusWithFallback((environment) => {
      calls.push(environment);
      return Promise.reject(new APIException(401, 4010000, "Unauthorized"));
    });
  } catch (error) {
    rejected = error instanceof APIException && error.httpStatusCode === 401;
  }
  if (!rejected || calls.length !== 1 || calls[0] !== Environment.PRODUCTION) {
    throw Error("provider auth failure was masked by sandbox fallback");
  }
});

const evidence = {
  originatingAppId: "jablab" as const,
  productId: "jablab_individual",
  verificationData: "mock-play-purchase-token",
};

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

Deno.test("Google verifier signs OAuth assertion and reads only the named package", async () => {
  const key = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const privateKey = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", key.privateKey),
  );
  const pem = `-----BEGIN PRIVATE KEY-----\n${
    toBase64(privateKey)
  }\n-----END PRIVATE KEY-----`;
  const account = JSON.stringify({
    client_email: "motion-test@example.iam.gserviceaccount.com",
    private_key: pem,
  });
  const previousSecret = Deno.env.get("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT");
  const originalFetch = globalThis.fetch;
  Deno.env.set("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT", account);
  let tokenCalls = 0;
  let purchaseCalls = 0;
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        tokenCalls++;
        const body = new URLSearchParams(String(init?.body));
        const assertion = body.get("assertion") ?? "";
        const parts = assertion.split(".");
        if (parts.length !== 3) throw Error("invalid JWT");
        const signature = Uint8Array.from(
          atob(parts[2].replaceAll("-", "+").replaceAll("_", "/")),
          (char) => char.charCodeAt(0),
        );
        const valid = await crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          key.publicKey,
          signature,
          new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
        );
        if (!valid) throw Error("invalid OAuth signature");
        return Response.json({ access_token: "test-oauth-token" });
      }
      purchaseCalls++;
      if (
        !url.includes("/applications/com.yulalab.jablab/") ||
        !url.endsWith("/tokens/mock-play-purchase-token") ||
        new Headers(init?.headers).get("Authorization") !==
          "Bearer test-oauth-token"
      ) throw Error("wrong Play lookup");
      return Response.json({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        externalAccountIdentifiers: {
          obfuscatedExternalAccountId: "a".repeat(64),
        },
        lineItems: [
          {
            productId: "jablab_individual",
            expiryTime: "2026-10-24T16:00:00Z",
            offerDetails: { basePlanId: "monthly" },
          },
          {
            productId: "gravita_individual",
            expiryTime: "2026-10-24T16:00:00Z",
            offerDetails: { basePlanId: "monthly" },
          },
        ],
      });
    };
    const claims = await verifyGooglePurchase(evidence);
    if (
      claims.length !== 1 || claims[0].productId !== "jablab_individual" ||
      claims[0].reference !== evidence.verificationData ||
      tokenCalls !== 1 || purchaseCalls !== 1
    ) throw Error("Google verified claim mismatch");
  } finally {
    globalThis.fetch = originalFetch;
    if (previousSecret === undefined) {
      Deno.env.delete("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT");
    } else {
      Deno.env.set("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT", previousSecret);
    }
  }
});

Deno.test("invalid Play evidence never produces a claim", async () => {
  if (
    (await verifyGooglePurchase({ ...evidence, verificationData: "" }))
      .length !== 0
  ) {
    throw Error("empty token accepted");
  }
  if (
    (await verifyGooglePurchase({
      ...evidence,
      verificationData: "x".repeat(4097),
    })).length !== 0
  ) throw Error("oversized token accepted");
});

// CORE-03: a Play subscription in its free-trial phase is an ordinary active
// subscription bought through a trial offer. The claim keeps the base plan
// scope and the trial's expiry; nothing treats the free phase as unpaid.
Deno.test("a Play free-trial phase verifies as an active base-plan claim", async () => {
  const key = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const privateKey = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", key.privateKey),
  );
  const previousSecret = Deno.env.get("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT");
  const originalFetch = globalThis.fetch;
  Deno.env.set(
    "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
    JSON.stringify({
      client_email: "motion-test@example.iam.gserviceaccount.com",
      private_key: `-----BEGIN PRIVATE KEY-----\n${
        toBase64(privateKey)
      }\n-----END PRIVATE KEY-----`,
    }),
  );
  const trialEnds = "2026-11-08T16:00:00Z";
  try {
    globalThis.fetch = (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Promise.resolve(
          Response.json({ access_token: "test-oauth-token" }),
        );
      }
      return Promise.resolve(Response.json({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        externalAccountIdentifiers: {
          obfuscatedExternalAccountId: "a".repeat(64),
        },
        lineItems: [{
          productId: "jablab_individual",
          expiryTime: trialEnds,
          autoRenewingPlan: { autoRenewEnabled: true },
          offerDetails: {
            basePlanId: "monthly",
            offerId: "free-trial",
            offerTags: [],
          },
        }],
      }));
    };
    const claims = await verifyGooglePurchase(evidence);
    if (
      claims.length !== 1 || claims[0].productId !== "jablab_individual" ||
      claims[0].basePlanId !== "monthly" || claims[0].state !== "active" ||
      claims[0].expiresAt !== trialEnds
    ) throw Error("trial phase claim mismatch");
  } finally {
    globalThis.fetch = originalFetch;
    if (previousSecret === undefined) {
      Deno.env.delete("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT");
    } else {
      Deno.env.set("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT", previousSecret);
    }
  }
});

// ---------------------------------------------------------------- OST-118
// The store lookup tells "the store says it does not exist" (absent) from "the
// answer is not one this server understands" (unknown). Only the first may
// ever revoke a stored row.

async function googleLookupWith(
  answer: () => Response,
): Promise<StoreLookup> {
  const originalFetch = globalThis.fetch;
  const previousSecret = Deno.env.get("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT");
  Deno.env.set(
    "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
    JSON.stringify({
      client_email: "ost118-lookup@fixture.iam.gserviceaccount.com",
      private_key: await cacheTestPem(),
    }),
  );
  try {
    globalThis.fetch = ((input: RequestInfo | URL) =>
      Promise.resolve(
        String(input instanceof Request ? input.url : input) ===
            "https://oauth2.googleapis.com/token"
          ? Response.json({ access_token: "t", expires_in: 3600 })
          : answer(),
      )) as typeof fetch;
    return await lookupGooglePurchase(evidence);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousSecret === undefined) {
      Deno.env.delete("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT");
    } else {
      Deno.env.set("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT", previousSecret);
    }
  }
}

const goodPlayAnswer = () => ({
  subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
  externalAccountIdentifiers: { obfuscatedExternalAccountId: "a".repeat(64) },
  lineItems: [{
    productId: "jablab_individual",
    expiryTime: "2026-12-24T16:00:00Z",
    offerDetails: { basePlanId: "monthly" },
  }],
});

Deno.test("OST-118: a Play 404 is 'absent'; a good answer is 'claims'", async () => {
  const missing = await googleLookupWith(() =>
    new Response(null, { status: 404 })
  );
  if (missing.kind !== "absent") throw Error(`404 → ${missing.kind}`);
  const good = await googleLookupWith(() => Response.json(goodPlayAnswer()));
  if (good.kind !== "claims" || good.claims.length !== 1) {
    throw Error("a valid subscription must stay claims");
  }
});

Deno.test("OST-118: an unrecognised Play answer is 'unknown', never 'absent'", async () => {
  const answers: [string, () => Response][] = [
    ["null body", () => Response.json(null)],
    ["empty object", () => Response.json({})],
    ["array body", () => Response.json([])],
    [
      "unknown state",
      () =>
        Response.json({
          ...goodPlayAnswer(),
          subscriptionState: "SUBSCRIPTION_STATE_UNSPECIFIED",
        }),
    ],
    [
      "no lineItems",
      () => Response.json({ ...goodPlayAnswer(), lineItems: undefined }),
    ],
    [
      "no account identifiers",
      () =>
        Response.json({
          ...goodPlayAnswer(),
          externalAccountIdentifiers: null,
        }),
    ],
    [
      "no obfuscated id",
      () =>
        Response.json({
          ...goodPlayAnswer(),
          externalAccountIdentifiers: {},
        }),
    ],
    [
      "every line item out of scope",
      () =>
        Response.json({
          ...goodPlayAnswer(),
          lineItems: [{
            productId: "someone_else",
            expiryTime: "2026-12-24T16:00:00Z",
            offerDetails: { basePlanId: "monthly" },
          }],
        }),
    ],
    [
      "garbled expiry date",
      () =>
        Response.json({
          ...goodPlayAnswer(),
          lineItems: [{
            productId: "jablab_individual",
            expiryTime: "not-a-date",
            offerDetails: { basePlanId: "monthly" },
          }],
        }),
    ],
    [
      "empty line items",
      () => Response.json({ ...goodPlayAnswer(), lineItems: [] }),
    ],
  ];
  for (const [label, answer] of answers) {
    const outcome = await googleLookupWith(answer);
    if (outcome.kind !== "unknown") throw Error(`${label} → ${outcome.kind}`);
  }
});

Deno.test("OST-118: a Play server error still throws (never 'absent')", async () => {
  let threw = false;
  try {
    await googleLookupWith(() => new Response(null, { status: 503 }));
  } catch {
    threw = true;
  }
  if (!threw) throw Error("a 503 must surface as a failure");
});

Deno.test("OST-118: verifyGooglePurchase keeps its array contract", async () => {
  // The purchase endpoint and the old callers still read claims; every
  // non-claims outcome is the empty array there, as before.
  if (
    (await verifyGooglePurchase({ ...evidence, verificationData: "" })).length
  ) {
    throw Error("empty token");
  }
});

Deno.test("OST-118: only Apple's transaction-not-found is a missing transaction", () => {
  if (!isAppleTransactionNotFound(new APIException(404, 4040010, "nf"))) {
    throw Error("4040010 is 'not found'");
  }
  for (
    const error of [
      new APIException(404, 4040001, "other 404"),
      new APIException(401, 4010000, "auth"),
      new APIException(500, 5000000, "server"),
      new Error("network"),
    ]
  ) {
    if (isAppleTransactionNotFound(error)) throw Error("not a denial");
  }
});

Deno.test("OST-118: an Apple lookup with an impossible transaction id is 'absent' without a store call", async () => {
  const outcome = await lookupApplePurchase({
    originatingAppId: "jablab",
    productId: "jablab_individual",
    verificationData: "",
    transactionId: "not-a-number",
  });
  if (outcome.kind !== "absent") throw Error(`got ${outcome.kind}`);
});

// ---------------------------------------------------------------- OST-054
// Google access token cache: one OAuth request is reused until five minutes
// before the token expires. Every test below uses its OWN service account
// e-mail, so a token cached by one test is never visible to another (the
// cache is keyed by the account).

let cacheTestKey: string | undefined;
async function cacheTestPem(): Promise<string> {
  if (cacheTestKey) return cacheTestKey;
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  cacheTestKey = `-----BEGIN PRIVATE KEY-----\n${
    toBase64(pkcs8)
  }\n-----END PRIVATE KEY-----`;
  return cacheTestKey;
}

type CacheHarness = {
  oauth: number;
  calls(): number;
  lookups: string[];
  useAccount(email: string): Promise<void>;
  setNow(ms: number): void;
};

async function withTokenCacheHarness(
  oauth: (call: number, init?: RequestInit) => Response | Promise<Response>,
  run: (harness: CacheHarness) => Promise<void>,
) {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const previousSecret = Deno.env.get("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT");
  const harness: CacheHarness = {
    oauth: 0,
    calls: () => harness.oauth,
    lookups: [],
    useAccount: async (email) => {
      Deno.env.set(
        "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
        JSON.stringify({
          client_email: email,
          private_key: await cacheTestPem(),
        }),
      );
    },
    setNow: (ms) => {
      Date.now = () => ms;
    },
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://oauth2.googleapis.com/token") {
      harness.oauth++;
      return await oauth(harness.oauth, init);
    }
    harness.lookups.push(new Headers(init?.headers).get("Authorization") ?? "");
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    await run(harness);
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    if (previousSecret === undefined) {
      Deno.env.delete("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT");
    } else {
      Deno.env.set("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT", previousSecret);
    }
  }
}

function tokenAnswer(token: string, expiresIn?: number): Response {
  return Response.json({
    access_token: token,
    ...(expiresIn === undefined ? {} : { expires_in: expiresIn }),
  });
}

function mustFail(work: Promise<unknown>, label: string): Promise<void> {
  return work.then(
    () => {
      throw Error(`${label}: expected a failure`);
    },
    () => undefined,
  );
}

Deno.test("OST-054: the Google access token is reused until five minutes before it expires", async () => {
  await withTokenCacheHarness(
    () => tokenAnswer("cached-token", 3600),
    async (h) => {
      await h.useAccount("cache-reuse@fixture.iam.gserviceaccount.com");
      const start = 1_800_000_000_000;
      h.setNow(start);
      await verifyGooglePurchase(evidence);
      await verifyGooglePurchase(evidence);
      if (h.calls() !== 1) {
        throw Error(`two lookups, one token request: ${h.calls()}`);
      }
      h.setNow(start + 3_299_000);
      await verifyGooglePurchase(evidence);
      if (h.calls() !== 1) {
        throw Error(`still valid at 54 min 59 s: ${h.calls()}`);
      }
      h.setNow(start + 3_301_000);
      await verifyGooglePurchase(evidence);
      if (h.calls() !== 2) {
        throw Error(`a new token after the margin: ${h.calls()}`);
      }
      if (h.lookups.some((l) => l !== "Bearer cached-token")) {
        throw Error("every lookup carries the cached token");
      }
    },
  );
});

Deno.test("OST-054: a token answer without a usable expires_in is never reused", async () => {
  for (const expiresIn of [undefined, 0, 299, -5, Number.NaN]) {
    await withTokenCacheHarness(
      () => tokenAnswer("short-token", expiresIn),
      async (h) => {
        await h.useAccount("cache-noexp@fixture.iam.gserviceaccount.com");
        h.setNow(1_800_000_000_000);
        await verifyGooglePurchase(evidence);
        await verifyGooglePurchase(evidence);
        if (h.calls() !== 2) {
          throw Error(
            `expires_in ${expiresIn}: each lookup asks: ${h.calls()}`,
          );
        }
      },
    );
  }
  await withTokenCacheHarness(
    () => Response.json({ access_token: "text-expiry", expires_in: "3600" }),
    async (h) => {
      await h.useAccount("cache-strexp@fixture.iam.gserviceaccount.com");
      h.setNow(1_800_000_000_000);
      await verifyGooglePurchase(evidence);
      await verifyGooglePurchase(evidence);
      if (h.calls() !== 2) throw Error(`a text expires_in: ${h.calls()}`);
    },
  );
});

Deno.test("OST-054: a failed token request is never cached", async () => {
  const answers: Array<() => Response> = [
    () => new Response("no", { status: 500 }),
    () => new Response("not json", { status: 200 }),
    () => Response.json({ expires_in: 3600 }),
    () => tokenAnswer("good-token", 3600),
  ];
  // Calls past the list get the good token (a cache that reuses nothing asks
  // more often; the count assertions below then name the difference).
  await withTokenCacheHarness(
    (call) => (answers[call - 1] ?? answers[3])(),
    async (h) => {
      await h.useAccount("cache-fail@fixture.iam.gserviceaccount.com");
      h.setNow(1_800_000_000_000);
      await mustFail(verifyGooglePurchase(evidence), "HTTP 500");
      await mustFail(verifyGooglePurchase(evidence), "invalid JSON");
      await mustFail(verifyGooglePurchase(evidence), "no access_token");
      if (h.calls() !== 3) {
        throw Error(`each failure asked again: ${h.calls()}`);
      }
      await verifyGooglePurchase(evidence);
      await verifyGooglePurchase(evidence);
      if (h.calls() !== 4) {
        throw Error(`the good token was cached once: ${h.calls()}`);
      }
    },
  );
});

Deno.test("OST-054: concurrent lookups share one token request", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  await withTokenCacheHarness(async () => {
    await gate;
    return tokenAnswer("shared-token", 3600);
  }, async (h) => {
    await h.useAccount("cache-share@fixture.iam.gserviceaccount.com");
    h.setNow(1_800_000_000_000);
    const all = Promise.all([
      verifyGooglePurchase(evidence),
      verifyGooglePurchase(evidence),
      verifyGooglePurchase(evidence),
    ]);
    // Let every call reach the token step before the answer arrives.
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await all;
    if (h.calls() !== 1) {
      throw Error(`one request for three lookups: ${h.calls()}`);
    }
    if (h.lookups.length !== 3) throw Error("all three lookups ran");
  });
});

Deno.test("OST-054: a failing shared token request fails every waiter and is not kept", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  await withTokenCacheHarness(async (call) => {
    if (call === 1) {
      await gate;
      return new Response("no", { status: 503 });
    }
    return tokenAnswer("recovered-token", 3600);
  }, async (h) => {
    await h.useAccount("cache-sharefail@fixture.iam.gserviceaccount.com");
    h.setNow(1_800_000_000_000);
    const waiting = Promise.allSettled([
      verifyGooglePurchase(evidence),
      verifyGooglePurchase(evidence),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const settled = await waiting;
    if (settled.some((result) => result.status !== "rejected")) {
      throw Error(
        `every waiter fails: ${JSON.stringify(settled.map((r) => r.status))}`,
      );
    }
    if (h.calls() !== 1) throw Error(`the failure was shared: ${h.calls()}`);
    await verifyGooglePurchase(evidence);
    if (h.calls() !== 2) {
      throw Error(`the next lookup asks again: ${h.calls()}`);
    }
    if (h.lookups.at(-1) !== "Bearer recovered-token") {
      throw Error("the new token is used");
    }
  });
});

Deno.test("OST-054: a token is never used for another service account", async () => {
  await withTokenCacheHarness((_call, init) => {
    // The OAuth assertion names the account; answer with a token per account.
    const assertion =
      new URLSearchParams(String(init?.body)).get("assertion") ?? "";
    const payload = JSON.parse(
      atob(assertion.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")),
    ) as { iss: string };
    return tokenAnswer(`token-of-${payload.iss}`, 3600);
  }, async (h) => {
    h.setNow(1_800_000_000_000);
    await h.useAccount("cache-one@fixture.iam.gserviceaccount.com");
    await verifyGooglePurchase(evidence);
    await h.useAccount("cache-two@fixture.iam.gserviceaccount.com");
    await verifyGooglePurchase(evidence);
    if (h.calls() !== 2) {
      throw Error(`the second account asks for its own token: ${h.calls()}`);
    }
    const one = "Bearer token-of-cache-one@fixture.iam.gserviceaccount.com";
    const two = "Bearer token-of-cache-two@fixture.iam.gserviceaccount.com";
    if (h.lookups[0] !== one || h.lookups[1] !== two) {
      throw Error(`a lookup used another account's token: ${h.lookups}`);
    }
  });
});

// OST-119: Play revokes a subscription that is not acknowledged within three
// days, so the server acknowledges a pending purchase after a verified lookup.
// Offline: fetch is faked; no Google network, no real key.
async function withFakePlay(
  playBody: Record<string, unknown>,
  acknowledgeStatus: number,
  run: (calls: { url: string; method: string }[]) => Promise<void>,
): Promise<void> {
  const key = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const privateKey = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", key.privateKey),
  );
  const previousSecret = Deno.env.get("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT");
  const originalFetch = globalThis.fetch;
  Deno.env.set(
    "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
    JSON.stringify({
      // Unique account per run: the OAuth token is cached by account.
      client_email:
        `ack-${crypto.randomUUID()}@example.iam.gserviceaccount.com`,
      private_key: `-----BEGIN PRIVATE KEY-----\n${
        toBase64(privateKey)
      }\n-----END PRIVATE KEY-----`,
    }),
  );
  const calls: { url: string; method: string }[] = [];
  try {
    globalThis.fetch = (input, init) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Promise.resolve(Response.json({ access_token: "t" }));
      }
      calls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith(":acknowledge")) {
        return Promise.resolve(
          new Response("{}", { status: acknowledgeStatus }),
        );
      }
      return Promise.resolve(Response.json(playBody));
    };
    await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousSecret === undefined) {
      Deno.env.delete("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT");
    } else {
      Deno.env.set("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT", previousSecret);
    }
  }
}

function playBody(
  acknowledgementState: string | undefined,
  subscriptionState = "SUBSCRIPTION_STATE_ACTIVE",
): Record<string, unknown> {
  return {
    subscriptionState,
    acknowledgementState,
    externalAccountIdentifiers: {
      obfuscatedExternalAccountId: "a".repeat(64),
    },
    lineItems: [{
      productId: "jablab_individual",
      expiryTime: "2026-10-24T16:00:00Z",
      offerDetails: { basePlanId: "monthly" },
    }],
  };
}

const ACK_URL_TAIL =
  "/purchases/subscriptions/jablab_individual/tokens/mock-play-purchase-token:acknowledge";

Deno.test("a pending Play purchase is acknowledged once, server-side", async () => {
  await withFakePlay(
    playBody("ACKNOWLEDGEMENT_STATE_PENDING"),
    200,
    async (calls) => {
      const claims = await verifyGooglePurchase(evidence);
      const acks = calls.filter((c) => c.url.endsWith(":acknowledge"));
      if (claims.length !== 1) throw Error("claim lost");
      if (
        acks.length !== 1 || acks[0].method !== "POST" ||
        !acks[0].url.includes("/applications/com.yulalab.jablab/") ||
        !acks[0].url.endsWith(ACK_URL_TAIL)
      ) throw Error(`expected one acknowledge call, got ${acks.length}`);
    },
  );
});

Deno.test("an already acknowledged Play purchase makes no acknowledge call", async () => {
  await withFakePlay(
    playBody("ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"),
    200,
    async (calls) => {
      const claims = await verifyGooglePurchase(evidence);
      if (claims.length !== 1) throw Error("claim lost");
      if (calls.some((c) => c.url.endsWith(":acknowledge"))) {
        throw Error("acknowledged purchase was acknowledged again");
      }
    },
  );
});

Deno.test("a missing acknowledgement state makes no acknowledge call", async () => {
  await withFakePlay(playBody(undefined), 200, async (calls) => {
    await verifyGooglePurchase(evidence);
    if (calls.some((c) => c.url.endsWith(":acknowledge"))) {
      throw Error("acknowledged without knowing the state");
    }
  });
});

Deno.test("an expired pending Play purchase is not acknowledged", async () => {
  await withFakePlay(
    playBody("ACKNOWLEDGEMENT_STATE_PENDING", "SUBSCRIPTION_STATE_EXPIRED"),
    200,
    async (calls) => {
      await verifyGooglePurchase(evidence);
      if (calls.some((c) => c.url.endsWith(":acknowledge"))) {
        throw Error("non-entitling purchase was acknowledged");
      }
    },
  );
});

Deno.test("a failed acknowledge never loses the verified claim", async () => {
  await withFakePlay(
    playBody("ACKNOWLEDGEMENT_STATE_PENDING"),
    500,
    async (calls) => {
      const found = await lookupGooglePurchase(evidence);
      if (found.kind !== "claims" || found.claims.length !== 1) {
        throw Error("acknowledge failure changed the lookup result");
      }
      if (calls.filter((c) => c.url.endsWith(":acknowledge")).length !== 1) {
        throw Error("acknowledge was not attempted");
      }
    },
  );
});

Deno.test("a grace-period pending Play purchase is acknowledged", async () => {
  await withFakePlay(
    playBody(
      "ACKNOWLEDGEMENT_STATE_PENDING",
      "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
    ),
    200,
    async (calls) => {
      await verifyGooglePurchase(evidence);
      if (calls.filter((c) => c.url.endsWith(":acknowledge")).length !== 1) {
        throw Error("grace purchase was not acknowledged");
      }
    },
  );
});

Deno.test("a hold or revoked pending Play purchase is not acknowledged", async () => {
  for (
    const st of [
      "SUBSCRIPTION_STATE_ON_HOLD",
      "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED",
    ]
  ) {
    await withFakePlay(
      playBody("ACKNOWLEDGEMENT_STATE_PENDING", st),
      200,
      async (calls) => {
        await verifyGooglePurchase(evidence);
        if (calls.some((c) => c.url.endsWith(":acknowledge"))) {
          throw Error(`acknowledged in ${st}`);
        }
      },
    );
  }
});

Deno.test("O2-048: an App Store purchase carries the environment that confirmed it", async () => {
  // The verifier stands for Apple's signature check, which needs Apple's keys.
  const transaction = {
    originalTransactionId: "2000000000000048",
    productId: "com.yulalab.ostinato.individual.monthly",
    appAccountToken: "11111111-1111-4111-8111-111111111111",
    expiresDate: Date.parse("2027-01-25T12:00:00Z"),
  };
  const verifier = {
    verifyAndDecodeTransaction: () => Promise.resolve(transaction),
    verifyAndDecodeRenewalInfo: () => Promise.reject(Error("not needed")),
  };
  const data = [{
    lastTransactions: [{
      status: 1,
      originalTransactionId: transaction.originalTransactionId,
      signedTransactionInfo: "signed",
    }],
  }];
  for (
    const [environment, test] of [
      [Environment.PRODUCTION, false],
      [Environment.SANDBOX, true],
      [Environment.XCODE, true],
    ] as const
  ) {
    const claims = await appleClaims(data, environment, "ostinato", verifier);
    if (
      claims.length !== 1 || claims[0].testPurchase !== test ||
      claims[0].state !== "active" ||
      claims[0].reference !== transaction.originalTransactionId
    ) throw Error(`${environment}: ${JSON.stringify(claims)}`);
  }
});

// O2-116 (B25): a store that never answers ends as a failed lookup.
async function withShortAbort(run: () => Promise<void>): Promise<number[]> {
  const original = AbortSignal.timeout;
  const asked: number[] = [];
  AbortSignal.timeout = (ms: number) => {
    asked.push(ms);
    const end = new AbortController();
    setTimeout(() => end.abort(new DOMException("late", "TimeoutError")), 10);
    return end.signal;
  };
  try {
    await run();
    // Every short timer has run before the test ends.
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    AbortSignal.timeout = original;
  }
  return asked;
}

function neverAnswers(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener(
      "abort",
      () => reject(init.signal?.reason),
    );
  });
}

for (const silent of ["token", "purchase"] as const) {
  Deno.test(`O2-116: Google never answers the ${silent} request: the lookup fails`, async () => {
    await withTokenCacheHarness(
      (_, init) =>
        silent === "token"
          ? neverAnswers(init)
          : tokenAnswer("limit-token", 3600),
      async (h) => {
        await h.useAccount(`limit-${silent}@fixture.iam.gserviceaccount.com`);
        const answered = globalThis.fetch;
        globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
          silent === "purchase" && !String(input).includes("oauth2")
            ? neverAnswers(init)
            : answered(input, init)) as typeof fetch;
        const asked = await withShortAbort(() =>
          mustFail(lookupGooglePurchase(evidence), silent)
        );
        // The lookup as a whole, and the token request that others may share.
        if (
          asked.length !== 2 ||
          asked.some((ms) =>
            ms !== STORE_REQUEST_TIMEOUT_MS
          )
        ) throw Error(`every request has the limit: ${asked}`);
      },
    );
  });
}

/** Runs with every wait of the store limit cut to 10 ms; answers how many. */
async function withShortStoreLimit(run: () => Promise<void>): Promise<number> {
  const original = globalThis.setTimeout;
  let limits = 0;
  globalThis.setTimeout = ((work: () => void, ms?: number) => {
    if (ms !== STORE_REQUEST_TIMEOUT_MS) return original(work, ms);
    limits++;
    return original(work, 10);
  }) as typeof setTimeout;
  try {
    await run();
  } finally {
    globalThis.setTimeout = original;
  }
  return limits;
}

for (const silent of ["production", "sandbox", "signature"] as const) {
  Deno.test(`O2-116: Apple never answers (${silent}): the lookup fails, one limit for all steps`, async () => {
    const settings = {
      MOTION_APPLE_IAP_PRIVATE_KEY: "a".repeat(8),
      MOTION_APPLE_IAP_KEY_ID: "a".repeat(8),
      MOTION_APPLE_IAP_ISSUER_ID: "a".repeat(8),
      MOTION_APPLE_ROOT_CAS_BASE64: JSON.stringify(["a".repeat(120)]),
    };
    const before = Object.keys(settings).map((name) =>
      [name, Deno.env.get(name)] as const
    );
    const client = AppStoreServerAPIClient.prototype;
    const verifier = SignedDataVerifier.prototype;
    const ask = client.getAllSubscriptionStatuses;
    const check = verifier.verifyAndDecodeTransaction;
    const never = <T>() => new Promise<T>(() => {});
    let asked = 0;
    client.getAllSubscriptionStatuses = () => {
      asked++;
      if (silent === "signature") {
        return Promise.resolve({
          bundleId: "com.yulalab.gravita",
          appAppleId: 6794714365,
          environment: Environment.PRODUCTION,
          data: [{
            lastTransactions: [{ status: 1, signedTransactionInfo: "a" }],
          }],
        });
      }
      if (silent === "sandbox" && asked === 1) {
        return Promise.reject(new APIException(404, 4040010, "not found"));
      }
      return never();
    };
    verifier.verifyAndDecodeTransaction = () => never();
    try {
      for (const [name, value] of Object.entries(settings)) {
        Deno.env.set(name, value);
      }
      const limits = await withShortStoreLimit(() =>
        mustFail(
          lookupApplePurchase({
            originatingAppId: "gravita",
            productId: "com.yulalab.gravita.individual.yearly",
            transactionId: "1",
            verificationData: "",
          }),
          silent,
        )
      );
      if (limits !== 1 || asked !== (silent === "sandbox" ? 2 : 1)) {
        throw Error(`${limits} limits, ${asked} requests`);
      }
    } finally {
      client.getAllSubscriptionStatuses = ask;
      verifier.verifyAndDecodeTransaction = check;
      for (const [name, value] of before) {
        if (value === undefined) Deno.env.delete(name);
        else Deno.env.set(name, value);
      }
    }
  });
}

Deno.test("O2-116: the wait for the Apple library ends, a good answer passes", async () => {
  if (await withinStoreLimit(Promise.resolve(7), 1000) !== 7) {
    throw Error("a good answer passes");
  }
  let late!: (error: Error) => void;
  const silent = new Promise<never>((_, reject) => late = reject);
  await mustFail(withinStoreLimit(silent, 10), "a silent store");
  // An error that comes after the limit is nobody's unhandled rejection.
  late(new Error("too late"));
  await new Promise((resolve) => setTimeout(resolve, 0));
});
