// Which key the server functions use (O2-CORE-KEYS): the platform's new named
// keys first, the two old names as the way back, and a key of the new kind only
// in the `apikey` header. Every handler runs in-process against a fetch
// fixture; nothing leaves the machine. All values are made up.
import { createClient } from "npm:@supabase/supabase-js@2.117.1";
import {
  apiKeyHeaders,
  clientOptions,
  publishableKey,
  secretKey,
} from "../_shared/motion_api_keys.ts";

type Handler = (request: Request) => Response | Promise<Response>;

/** Imports a function's entry file and hands back the handler it registers. */
async function loadHandler(load: () => Promise<unknown>): Promise<Handler> {
  const original = Deno.serve;
  let captured: Handler | undefined;
  Deno.serve = ((callback: unknown) => {
    captured = callback as Handler;
    return {} as Deno.HttpServer;
  }) as typeof Deno.serve;
  try {
    await load();
  } finally {
    Deno.serve = original;
  }
  if (!captured) throw new Error("the module did not register a handler");
  return captured;
}

function assertEquals(actual: unknown, expected: unknown, label: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`);
}

const NEW_SECRET = "sb_secret_" + "s".repeat(24);
const OTHER_SECRET = "sb_secret_" + "o".repeat(24);
const NEW_PUBLIC = "sb_publishable_" + "p".repeat(24);
const OLD_SECRET = "old-server-value";
const OLD_PUBLIC = "old-public-value";
const USER = "00000000-0000-4000-8000-0000000000a1";
const TOKEN = "person-session";
const URL_ = "http://127.0.0.1:54321";

const NAMES = [
  "SUPABASE_SECRET_KEYS",
  "SUPABASE_PUBLISHABLE_KEYS",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_ANON_KEY",
];
const list = (values: unknown) => JSON.stringify(values);
const FRESH: Record<string, string> = {
  SUPABASE_SECRET_KEYS: list({ default: NEW_SECRET }),
  SUPABASE_PUBLISHABLE_KEYS: list({ default: NEW_PUBLIC }),
};
const OLD: Record<string, string> = {
  SUPABASE_SERVICE_ROLE_KEY: OLD_SECRET,
  SUPABASE_ANON_KEY: OLD_PUBLIC,
};
const from = (values: Record<string, string>) => (name: string) => values[name];

// ------------------------------------------------------------------- reading

Deno.test("keys: new only, old only, both (the new one wins), none", () => {
  for (
    const [label, env, secret, open] of [
      ["new only", FRESH, NEW_SECRET, NEW_PUBLIC],
      ["old only", OLD, OLD_SECRET, OLD_PUBLIC],
      ["both", { ...OLD, ...FRESH }, NEW_SECRET, NEW_PUBLIC],
      ["none", {}, undefined, undefined],
    ] as const
  ) {
    assertEquals(secretKey(from(env)), secret, `${label}, secret`);
    assertEquals(publishableKey(from(env)), open, `${label}, publishable`);
  }
});

Deno.test("keys: a list that cannot be used falls back to the old name and prints nothing", async () => {
  const lines = await logged(() => {
    for (
      const broken of [
        "",
        "  ",
        "{",
        NEW_SECRET, // the bare value instead of a list
        "null",
        "7",
        list(NEW_SECRET),
        list([NEW_SECRET]),
        "{}",
        list({ default: "" }),
        list({ default: "   " }),
        list({ default: null }),
        list({ default: { value: NEW_SECRET } }),
        list({ default: `${NEW_SECRET}\nx` }), // no header may hold it
      ]
    ) {
      for (
        const [read, names, old] of [
          [secretKey, [NAMES[0], NAMES[2]], OLD_SECRET],
          [publishableKey, [NAMES[1], NAMES[3]], OLD_PUBLIC],
        ] as const
      ) {
        const env = { [names[0]]: broken };
        assertEquals(
          read(from({ ...env, [names[1]]: old })),
          old,
          `fallback for ${broken}`,
        );
        assertEquals(read(from(env)), undefined, `nothing for ${broken}`);
      }
    }
    return Promise.resolve();
  });
  assertEquals(lines, [], "nothing is printed");
});

Deno.test("keys: without the entry default the old name comes first, then any other entry", () => {
  const others = list({ b: OTHER_SECRET, a: NEW_SECRET, _: "" });
  assertEquals(
    secretKey(from({ ...OLD, SUPABASE_SECRET_KEYS: others })),
    OLD_SECRET,
    "the old name",
  );
  assertEquals(
    secretKey(from({ SUPABASE_SECRET_KEYS: others })),
    NEW_SECRET,
    "the first other entry by name",
  );
  assertEquals(
    secretKey(from({
      SUPABASE_SECRET_KEYS: list({ a: OTHER_SECRET, default: NEW_SECRET }),
    })),
    NEW_SECRET,
    "default before another entry",
  );
  assertEquals(
    secretKey(from({
      SUPABASE_SECRET_KEYS: list({ default: ` ${NEW_SECRET}\n` }),
    })),
    NEW_SECRET,
    "white space around a value is not part of it",
  );
});

// ------------------------------------------------------------------- headers

Deno.test("headers: a new key only as apikey, an old one as before", () => {
  assertEquals(apiKeyHeaders(NEW_SECRET), { apikey: NEW_SECRET }, "secret");
  assertEquals(apiKeyHeaders(NEW_PUBLIC), { apikey: NEW_PUBLIC }, "public");
  assertEquals(apiKeyHeaders(OLD_SECRET), {
    apikey: OLD_SECRET,
    Authorization: `Bearer ${OLD_SECRET}`,
  }, "old");
  assertEquals(clientOptions(OLD_SECRET), {
    auth: { persistSession: false, autoRefreshToken: false },
  }, "an old key changes nothing in the client");
});

// ------------------------------------------------------------- fetch fixture

type Seen = { path: string; apikey: string | null; auth: string | null };
let seen: Seen[] = [];

const signer = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);

/** The mark the store keeps for this person, and a made-up store account. */
const MARKER = Array.from(
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(USER)),
  ),
  (byte) => byte.toString(16).padStart(2, "0"),
).join("");
const frame = (word: string) => `-----${word} ${"PRIVATE"} KEY-----`;
const STORE_ACCOUNT = JSON.stringify({
  client_email: "x@example.iam.gserviceaccount.com",
  private_key: frame("BEGIN") +
    btoa(String.fromCharCode(
      ...new Uint8Array(
        await crypto.subtle.exportKey("pkcs8", signer.privateKey),
      ),
    )) + frame("END"),
});

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.host === "www.googleapis.com") {
    const key = await crypto.subtle.exportKey("jwk", signer.publicKey);
    return Response.json({ keys: [{ ...key, kid: "k" }] });
  }
  if (url.host === "oauth2.googleapis.com") {
    return Response.json({ access_token: "store-session" });
  }
  if (url.host === "androidpublisher.googleapis.com") {
    return Response.json({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      externalAccountIdentifiers: { obfuscatedExternalAccountId: MARKER },
      lineItems: [{
        productId: "jablab_motion_plus",
        expiryTime: "2099-01-01T00:00:00Z",
        offerDetails: { basePlanId: "monthly" },
      }],
    });
  }
  if (url.origin !== URL_) throw new Error(`blocked host ${url.host}`);
  seen.push({
    path: url.pathname,
    apikey: request.headers.get("apikey"),
    auth: request.headers.get("authorization"),
  });
  if (url.pathname === "/auth/v1/user") {
    return Response.json({
      id: USER,
      aud: "authenticated",
      email: "a@example.invalid",
      created_at: "2026-10-21T00:00:00Z",
      app_metadata: {},
      user_metadata: {},
    });
  }
  // The first question after the sign-in ends every handler.
  return Response.json({ message: "x" }, { status: 400 });
}) as typeof fetch;

/** Everything printed meanwhile. */
async function logged(run: () => Promise<unknown>): Promise<string[]> {
  const names = ["debug", "error", "info", "log", "warn"] as const;
  const real = { ...console };
  const lines: string[] = [];
  for (const name of names) {
    console[name] = (...parts: unknown[]) =>
      void lines.push(Deno.inspect(parts));
  }
  try {
    await run();
  } finally {
    for (const name of names) console[name] = real[name];
  }
  return lines;
}

/** Runs with exactly these key names set, and puts the old state back. */
async function withKeys(
  values: Record<string, string>,
  run: () => Promise<void>,
): Promise<void> {
  const before = NAMES.map((name) => [name, Deno.env.get(name)] as const);
  for (const name of NAMES) Deno.env.delete(name);
  for (const [name, value] of Object.entries(values)) Deno.env.set(name, value);
  seen = [];
  try {
    await run();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
}

Deno.test("headers: the client keeps a person's token and drops only its own new key", async () => {
  for (const key of [NEW_SECRET, OLD_SECRET]) {
    seen = [];
    const client = createClient(URL_, key, clientOptions(key));
    await client.auth.getUser(TOKEN);
    await client.from("t").select("id");
    await client.rpc("f", {});
    await client.auth.admin.deleteUser(USER);
    const own = key === NEW_SECRET ? null : `Bearer ${key}`;
    assertEquals(seen, [
      { path: "/auth/v1/user", apikey: key, auth: `Bearer ${TOKEN}` },
      { path: "/rest/v1/t", apikey: key, auth: own },
      { path: "/rest/v1/rpc/f", apikey: key, auth: own },
      { path: `/auth/v1/admin/users/${USER}`, apikey: key, auth: own },
    ], key === NEW_SECRET ? "new" : "old");
  }
});

// ------------------------------------------------------- the six functions

for (
  const [name, value] of Object.entries({
    SUPABASE_URL: URL_,
    MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT: STORE_ACCOUNT,
    MOTION_RTDN_AUDIENCE: "audience",
    MOTION_RTDN_PUSH_SERVICE_ACCOUNT: "push@example.invalid",
    MOTION_SMTP_HOST: "127.0.0.1",
    MOTION_SMTP_PORT: "1", // nobody listens: a mail fails at once
    MOTION_SMTP_TLS: "none",
    MOTION_SMTP_USER: "u@example.invalid",
    MOTION_SMTP_PASSWORD: "p",
    MOTION_MAIL_FROM: "Motion <no-reply@example.invalid>",
  })
) Deno.env.set(name, value);

const b64url = (value: string | ArrayBuffer) =>
  btoa(
    typeof value === "string"
      ? value
      : String.fromCharCode(...new Uint8Array(value)),
  ).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function googlePushToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const text = b64url(JSON.stringify({ alg: "RS256", kid: "k", typ: "JWT" })) +
    "." + b64url(JSON.stringify({
      iss: "https://accounts.google.com",
      aud: "audience",
      email: "push@example.invalid",
      email_verified: true,
      iat: now - 10,
      exp: now + 600,
    }));
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signer.privateKey,
    new TextEncoder().encode(text),
  );
  return `${text}.${b64url(signature)}`;
}

type Case = {
  load: () => Promise<unknown>;
  /** Does it ask Auth who the person is, with the publishable key? */
  person: boolean;
  body: unknown;
  path?: string;
  headers?: () => Promise<Record<string, string>> | Record<string, string>;
};

const CASES: Record<string, Case> = {
  "motion-check-membership": {
    load: () => import("../motion-check-membership/index.ts"),
    person: true,
    body: { appId: "jablab" },
  },
  "motion-delete-account": {
    load: () => import("../motion-delete-account/index.ts"),
    person: true,
    body: { confirmation: "DELETE" },
  },
  "motion-offer-eligibility": {
    load: () => import("../motion-offer-eligibility/index.ts"),
    person: true,
    body: {
      appId: "jablab",
      productId: "com.yulalab.jablab.motionplus.monthly",
      appTransactionId: "1",
    },
  },
  "motion-parental-consent": {
    load: () => import("../motion-parental-consent/index.ts"),
    person: true,
    body: { action: "request", parentEmail: "p@example.invalid" },
  },
  "motion-verify-purchase": {
    load: () => import("../motion-verify-purchase/index.ts"),
    person: true,
    body: {
      originatingAppId: "jablab",
      store: "google",
      productId: "jablab_motion_plus",
      verificationData: "purchase",
    },
  },
  "motion-store-notifications": {
    load: () => import("../motion-store-notifications/index.ts"),
    person: false,
    path: "/google",
    body: {
      message: {
        data: b64url(JSON.stringify({
          packageName: "com.yulalab.jablab",
          subscriptionNotification: { purchaseToken: "purchase" },
        })),
      },
    },
    headers: async () => ({
      Authorization: `Bearer ${await googlePushToken()}`,
    }),
  },
};

const handlers = new Map<string, Handler>();
for (const [name, one] of Object.entries(CASES)) {
  handlers.set(name, await loadHandler(one.load));
}

/** One call; what it answered and printed must hold no key. */
async function call(
  name: string,
  one = CASES[name],
): Promise<{ status: number; text: string }> {
  let answer = { status: 0, text: "" };
  const headers = {
    "Content-Type": "application/json",
    ...(one.person ? { Authorization: `Bearer ${TOKEN}` } : {}),
    ...(await one.headers?.()),
  };
  const lines = await logged(async () => {
    const response = await handlers.get(name)!(
      new Request(`http://127.0.0.1/${name}${one.path ?? ""}`, {
        method: "POST",
        headers,
        body: JSON.stringify(one.body),
      }),
    );
    answer = { status: response.status, text: await response.text() };
  });
  for (const key of [NEW_SECRET, NEW_PUBLIC, OLD_SECRET, OLD_PUBLIC]) {
    assertEquals(
      [...lines, answer.text].some((text) => text.includes(key)),
      false,
      `${name}: no answer and no log line holds a key`,
    );
  }
  return answer;
}

for (const [name, one] of Object.entries(CASES)) {
  Deno.test(`${name}: works with the new names alone, with the old ones alone, and prefers the new`, async () => {
    const answers: { status: number; text: string }[] = [];
    for (
      const [label, env, open, secret, bearer] of [
        ["new", FRESH, NEW_PUBLIC, NEW_SECRET, null],
        ["both", { ...OLD, ...FRESH }, NEW_PUBLIC, NEW_SECRET, null],
        ["old", OLD, OLD_PUBLIC, OLD_SECRET, `Bearer ${OLD_SECRET}`],
      ] as const
    ) {
      await withKeys(env, async () => {
        answers.push(await call(name));
        const people = seen.filter((s) => s.path === "/auth/v1/user");
        assertEquals(
          people,
          one.person
            ? [{
              path: "/auth/v1/user",
              apikey: open,
              auth: `Bearer ${TOKEN}`,
            }]
            : [],
          `${label}: the person is asked for with the publishable key`,
        );
        const rest = seen.filter((s) => s.path !== "/auth/v1/user");
        if (rest.length === 0) {
          throw new Error(`${label}: the secret key was never used`);
        }
        for (const { path, apikey, auth } of rest) {
          assertEquals([apikey, auth], [secret, bearer], `${label}: ${path}`);
        }
      });
    }
    assertEquals(answers[1], answers[0], "both answer as the new one alone");
    assertEquals(answers[2], answers[0], "the answer does not depend on it");
  });
}

Deno.test("motion-parental-consent: the parent's link uses the secret key by the same rule", async () => {
  for (
    const [env, secret, bearer] of [
      [FRESH, NEW_SECRET, null],
      [OLD, OLD_SECRET, `Bearer ${OLD_SECRET}`],
    ] as const
  ) {
    await withKeys(env, async () => {
      await call("motion-parental-consent", {
        ...CASES["motion-parental-consent"],
        person: false,
        body: { action: "view", token: "t".repeat(43) },
      });
      assertEquals(seen.length > 0, true, "the link was looked up");
      for (const { path, apikey, auth } of seen) {
        assertEquals([apikey, auth], [secret, bearer], path);
      }
    });
  }
});
