// Support for the local-stack baseline tests (OST-CORE-001). These tests run
// the production Edge Function handlers in-process against a REAL local
// Supabase (Auth + PostgREST + Postgres) started by
// tools/local_supabase/run_local_suite.sh; nothing here can reach a remote
// project:
//   * the environment loader accepts only exact loopback URLs on the pinned
//     config.toml ports (same strictness as the Dart local environment guard);
//   * fetch is wrapped: loopback on the pinned ports passes, store hosts are
//     answered by counting stubs, every other host throws.
// Keys come from the process environment only and are never printed or stored.
import { apiKeyHeaders } from "../../_shared/motion_api_keys.ts";
import { FakeSmtp } from "../fake_smtp.ts";

export { FakeSmtp };

const API_PORT = 55321;
const MAIL_PORT = 55324;

export type LocalEnv = {
  apiUrl: string;
  anonKey: string;
  serviceKey: string;
  mailpitUrl: string;
};

function exactLoopback(raw: string, port: number, label: string): string {
  if (
    raw !== `http://127.0.0.1:${port}` && raw !== `http://localhost:${port}`
  ) {
    throw new Error(`${label} must be exactly http://127.0.0.1:${port}`);
  }
  return raw;
}

/** Fails loudly (never skips) when the local stack variables are missing. */
export function localEnv(): LocalEnv {
  const read = (name: string) => Deno.env.get(name)?.trim() ?? "";
  const names = [
    "MOTION_LOCAL_API_URL",
    "MOTION_LOCAL_ANON_KEY",
    "MOTION_LOCAL_SERVICE_ROLE_KEY",
    "MOTION_LOCAL_MAILPIT_URL",
  ];
  if (names.some((name) => read(name) === "")) {
    throw new Error(
      "Local Supabase variables are missing: run these tests through " +
        "tools/local_supabase/run_local_suite.sh (docs/80-YEREL-SUPABASE.md)",
    );
  }
  return {
    apiUrl: exactLoopback(read(names[0]), API_PORT, "MOTION_LOCAL_API_URL"),
    anonKey: read(names[1]),
    serviceKey: read(names[2]),
    mailpitUrl: exactLoopback(
      read(names[3]),
      MAIL_PORT,
      "MOTION_LOCAL_MAILPIT_URL",
    ),
  };
}

/** Environment the production handlers read, pointed at the local stack. */
export function useHandlerEnv(env: LocalEnv): void {
  Deno.env.set("SUPABASE_URL", env.apiUrl);
  // The stack knows both kinds of key; each goes in under its own name.
  for (
    const [key, fresh, old] of [
      [env.anonKey, "SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY"],
      [env.serviceKey, "SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY"],
    ]
  ) {
    const isNew = key.startsWith("sb_");
    Deno.env.delete(isNew ? old : fresh);
    Deno.env.set(
      isNew ? fresh : old,
      isNew ? JSON.stringify({ default: key }) : key,
    );
  }
  // Off by default (O2-051). On here: the tests read from the trial answer
  // whether every row could be verified.
  Deno.env.set("MOTION_PLUS_TRIAL_OFFER", "on");
}

export type Handler = (request: Request) => Promise<Response>;

/**
 * Imports an Edge Function module and returns the handler it registers. The
 * caller passes `() => import("<literal path>")` so Deno resolves the module
 * statically (a computed specifier would need --allow-read).
 */
export async function loadHandler(
  load: () => Promise<unknown>,
): Promise<Handler> {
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

// ---------------------------------------------------------------- fetch guard

// A responder may answer later (a Promise), so a scenario can model store latency.
export type StoreResponder = (
  url: URL,
  init?: RequestInit,
) => Response | Promise<Response>;

export type FetchGuard = {
  /** Calls answered by a store stub, per host. */
  calls: Map<string, number>;
  /** Hosts for which the code tried to leave the machine without a stub. */
  blocked: string[];
  /** Replace the answer for one store host. */
  stub(host: string, responder: StoreResponder): void;
  restore(): void;
};

export const STORE_HOSTS = [
  "oauth2.googleapis.com",
  "androidpublisher.googleapis.com",
  "www.googleapis.com",
  "api.storekit.itunes.apple.com",
  "api.storekit-sandbox.itunes.apple.com",
];

/** Loopback on the pinned ports is real; store hosts are counted stubs. */
export function installFetchGuard(): FetchGuard {
  const realFetch = globalThis.fetch;
  const responders = new Map<string, StoreResponder>();
  const guard: FetchGuard = {
    calls: new Map(),
    blocked: [],
    stub: (host, responder) => responders.set(host, responder),
    restore: () => {
      globalThis.fetch = realFetch;
    },
  };
  for (const host of STORE_HOSTS) {
    responders.set(
      host,
      host === "oauth2.googleapis.com"
        ? () => Response.json({ access_token: "fixture-access" })
        : () =>
          Response.json({ error: "fixture_unavailable" }, { status: 503 }),
    );
  }
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = new URL(
      String(input instanceof Request ? input.url : input),
    );
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
      if (url.port !== String(API_PORT) && url.port !== String(MAIL_PORT)) {
        guard.blocked.push(`${url.hostname}:${url.port}`);
        throw new Error(`blocked loopback port ${url.port}`);
      }
      return realFetch(input, init);
    }
    const responder = responders.get(url.hostname);
    if (!responder) {
      guard.blocked.push(url.hostname);
      throw new Error(`blocked outbound host ${url.hostname}`);
    }
    guard.calls.set(url.hostname, (guard.calls.get(url.hostname) ?? 0) + 1);
    return responder(url, init);
  }) as typeof fetch;
  return guard;
}

// -------------------------------------------------------- local stack helpers

function serviceHeaders(env: LocalEnv): Record<string, string> {
  return {
    ...apiKeyHeaders(env.serviceKey),
    "Content-Type": "application/json",
  };
}

export type TestUser = {
  id: string;
  email: string;
  password: string;
  accessToken: string;
};

const PASSWORD = "LocalOnly!Pass123"; // fixture value for the disposable stack

/** Confirmed Auth user through the admin API, signed in for an access token. */
export async function createTestUser(
  env: LocalEnv,
  options: {
    age?: { birthYearMonth: string; country: string; deviceToken?: string };
  } = {},
): Promise<TestUser> {
  const email = `deno-${Date.now()}-${
    crypto.randomUUID().slice(0, 8)
  }@example.invalid`;
  const created = await fetch(`${env.apiUrl}/auth/v1/admin/users`, {
    method: "POST",
    headers: serviceHeaders(env),
    body: JSON.stringify({
      email,
      password: PASSWORD,
      email_confirm: true,
      user_metadata: options.age
        ? {
          motion_age: {
            birth_year_month: options.age.birthYearMonth,
            country: options.age.country,
            policy_version: "2026-10-21.1",
            device_consent_token: options.age.deviceToken,
          },
        }
        : {},
    }),
  });
  if (created.status !== 200) {
    throw new Error(`admin createUser failed: HTTP ${created.status}`);
  }
  const { id } = await created.json() as { id: string };
  const signedIn = await fetch(
    `${env.apiUrl}/auth/v1/token?grant_type=password`,
    {
      method: "POST",
      headers: { apikey: env.anonKey, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD }),
    },
  );
  if (signedIn.status !== 200) {
    throw new Error(`password sign-in failed: HTTP ${signedIn.status}`);
  }
  const { access_token } = await signedIn.json() as { access_token: string };
  return { id, email, password: PASSWORD, accessToken: access_token };
}

export async function deleteTestUser(
  env: LocalEnv,
  user: TestUser,
): Promise<void> {
  const response = await fetch(`${env.apiUrl}/auth/v1/admin/users/${user.id}`, {
    method: "DELETE",
    headers: serviceHeaders(env),
  });
  await response.body?.cancel();
  // 404 = already gone; anything else would leave a stray user and rows behind.
  if (!response.ok && response.status !== 404) {
    throw new Error(`test user cleanup failed: HTTP ${response.status}`);
  }
}

/** PostgREST call as service_role; returns parsed JSON (or null on 204). */
export async function rest(
  env: LocalEnv,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(`${env.apiUrl}/rest/v1/${path}`, {
    method,
    headers: { ...serviceHeaders(env), Prefer: "return=representation" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status >= 300) {
    const detail = await response.text();
    throw new Error(
      `PostgREST ${method} ${path.split("?")[0]} -> ${response.status}: ${
        detail.slice(0, 200)
      }`,
    );
  }
  return response.status === 204 ? null : await response.json();
}

/** A syntactically valid service account with a throw-away RSA key. */
export async function fixtureGoogleServiceAccount(): Promise<string> {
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
  let binary = "";
  for (const byte of pkcs8) binary += String.fromCharCode(byte);
  const lines = btoa(binary).match(/.{1,64}/g)!.join("\n");
  return JSON.stringify({
    client_email: "fixture@fixture.iam.gserviceaccount.com",
    private_key:
      `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----\n`,
  });
}

export function assertEquals(
  actual: unknown,
  expected: unknown,
  label: string,
) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`);
}
