import {
  Environment,
  SignedDataVerifier,
} from "npm:@apple/app-store-server-library@3.1.0";
import { motionAppIds } from "./motion_purchase_claim.ts";
import type {
  RefreshResult,
  StoredEntitlement,
} from "./motion_entitlement_refresh.ts";
import {
  appleApps,
  appleRootCertificates,
  StoreConfigurationError,
  withinStoreLimit,
} from "./motion_store_provider.ts";

// Store server notifications (App Store Server Notifications V2, Google Play
// Real-time developer notifications). Every request must prove its origin
// before anything else runs: Apple's JWS chain to the Apple root CAs, or a
// Google-signed OIDC token for the configured push audience and service
// account. A verified notification is only a trigger: the matching stored
// rows are re-verified with the store, never written from the payload.

export type AppleNotice =
  | { kind: "test" }
  | { kind: "transaction"; originalTransactionId: string }
  | { kind: "other" };

export interface NotificationDeps {
  /** Verified notice, or null when the signature/app/environment is invalid. */
  verifyApple(signedPayload: string): Promise<AppleNotice | null>;
  /** Google's current OIDC signing keys (JWKS `keys`). */
  googleKeys(): Promise<JsonWebKey[]>;
  env(name: string): string | undefined;
  /** Rows for one store transaction; null on a database error. */
  findRows(
    store: "apple" | "google",
    originalTransactionId: string,
  ): Promise<StoredEntitlement[] | null>;
  refresh(row: StoredEntitlement, now: Date): Promise<RefreshResult>;
  now(): Date;
}

const MAX_BODY = 256 * 1024;
const GOOGLE_ISSUERS = new Set([
  "https://accounts.google.com",
  "accounts.google.com",
]);
const packageApps = new Set(motionAppIds.map((app) => `com.yulalab.${app}`));

function json(body: unknown, status: number): Response {
  return Response.json(body, { status });
}

function base64UrlBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") +
    "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

function base64UrlJson(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlBytes(value)));
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

// Bounded stream read (OST-200): the read stops at the first byte over the
// ceiling, so an oversized or endless body costs neither memory nor parsing.
async function readBody(request: Request): Promise<unknown> {
  if (!request.body) return JSON.parse("");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY) {
      await reader.cancel();
      throw new Error("too large");
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(joined));
}

// Cheap shape checks (OST-200) that run before any signature work or key
// fetch. They only refuse what can never verify: a compact JWS is three
// base64url segments; Google's push token is an RS256 JWT whose header names a
// key id. Real Apple payloads (a few KB) and Google tokens (about 1 KB) pass.
const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_GOOGLE_TOKEN = 8192;

function looksLikeAppleJws(value: string): boolean {
  return value.length <= MAX_BODY && COMPACT_JWS.test(value);
}

function looksLikeGoogleToken(token: string): boolean {
  if (token.length > MAX_GOOGLE_TOKEN || !COMPACT_JWS.test(token)) return false;
  const header = base64UrlJson(token.split(".")[0]);
  return header !== null && header.alg === "RS256" &&
    typeof header.kid === "string" && header.kid.length > 0;
}

// A ceiling on the requests that passed the shape check and are about to cost
// signature work (per store, fixed window, per instance). The numbers are
// ESTIMATES, not measured: the legitimate load of all five apps is a few
// notifications per second at most and the platform spreads it over instances,
// so 600 a minute leaves a wide margin. The answer is a plain 429 with
// Retry-After, which Apple and Pub/Sub treat as "deliver again later"; nothing
// valid is lost, only delayed, and only while the ceiling is exceeded. The
// state is per instance: it brakes a flood, it is not a hard global cap.
export const NOTIFICATION_CEILING = { limit: 600, windowMs: 60_000 } as const;

type CeilingWindow = { start: number; count: number };

function ceilingRefusal(
  windows: Record<"apple" | "google", CeilingWindow | null>,
  store: "apple" | "google",
  nowMs: number,
): Response | null {
  const { limit, windowMs } = NOTIFICATION_CEILING;
  const current = windows[store];
  if (!current || current.start + windowMs <= nowMs) {
    windows[store] = { start: nowMs, count: 1 };
    return null;
  }
  if (current.count < limit) {
    current.count++;
    return null;
  }
  const seconds = Math.ceil((current.start + windowMs - nowMs) / 1000);
  return Response.json({ error: "rate_limited" }, {
    status: 429,
    headers: {
      "Retry-After": String(Math.min(Math.max(seconds, 1), windowMs / 1000)),
    },
  });
}

/**
 * Verifies a Google-signed OIDC token (RS256) for the Pub/Sub push
 * subscription: issuer, audience, service account e-mail, expiry.
 */
export async function verifyGoogleOidc(
  token: string,
  keys: JsonWebKey[],
  audience: string,
  serviceAccount: string,
  now: Date,
): Promise<boolean> {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const header = base64UrlJson(parts[0]);
  const claims = base64UrlJson(parts[1]);
  if (!header || !claims || header.alg !== "RS256") return false;
  const key = keys.find((candidate) =>
    (candidate as { kid?: string }).kid === header.kid &&
    candidate.kty === "RSA"
  );
  if (!key) return false;
  let valid = false;
  try {
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      { kty: key.kty, n: key.n, e: key.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      base64UrlBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
  } catch {
    return false;
  }
  const seconds = now.getTime() / 1000;
  return valid &&
    typeof claims.iss === "string" && GOOGLE_ISSUERS.has(claims.iss) &&
    claims.aud === audience &&
    claims.email === serviceAccount &&
    claims.email_verified === true &&
    typeof claims.exp === "number" && claims.exp > seconds - 60 &&
    typeof claims.iat === "number" && claims.iat < seconds + 60;
}

async function refreshTransaction(
  deps: NotificationDeps,
  store: "apple" | "google",
  originalTransactionId: string,
): Promise<Response> {
  const rows = await deps.findRows(store, originalTransactionId);
  if (rows === null) return json({ error: "server_unavailable" }, 503);
  const now = deps.now();
  for (const row of rows) {
    const result = await deps.refresh(row, now);
    // A non-2xx answer makes Apple / Pub/Sub retry the delivery later.
    if (!result.ok) return json({ error: result.error }, 503);
    if (!result.trialRecorded) {
      return json({ error: "server_unavailable" }, 503);
    }
  }
  // An unknown transaction is fine: the app's verify call records it.
  return json({ ok: true, refreshed: rows.length }, 200);
}

type Ceilings = Record<"apple" | "google", CeilingWindow | null>;

async function handleApple(
  request: Request,
  deps: NotificationDeps,
  ceilings: Ceilings,
): Promise<Response> {
  let signedPayload: unknown;
  try {
    signedPayload = (await readBody(request) as { signedPayload?: unknown })
      ?.signedPayload;
  } catch {
    return json({ error: "unauthorized" }, 401);
  }
  if (typeof signedPayload !== "string" || !looksLikeAppleJws(signedPayload)) {
    return json({ error: "unauthorized" }, 401);
  }
  const refused = ceilingRefusal(ceilings, "apple", deps.now().getTime());
  if (refused) return refused;
  let notice: AppleNotice | null;
  try {
    notice = await deps.verifyApple(signedPayload);
  } catch (error) {
    return json(
      {
        error: error instanceof StoreConfigurationError
          ? "store_not_configured"
          : "store_unavailable",
      },
      503,
    );
  }
  if (!notice) return json({ error: "unauthorized" }, 401);
  if (notice.kind !== "transaction") return json({ ok: true }, 200);
  return refreshTransaction(deps, "apple", notice.originalTransactionId);
}

async function handleGoogle(
  request: Request,
  deps: NotificationDeps,
  ceilings: Ceilings,
): Promise<Response> {
  const audience = deps.env("MOTION_RTDN_AUDIENCE");
  const serviceAccount = deps.env("MOTION_RTDN_PUSH_SERVICE_ACCOUNT");
  if (!audience || !serviceAccount) {
    return json({ error: "store_not_configured" }, 503);
  }
  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return json({ error: "unauthorized" }, 401);
  }
  const token = authorization.slice("Bearer ".length);
  if (!looksLikeGoogleToken(token)) return json({ error: "unauthorized" }, 401);
  const refused = ceilingRefusal(ceilings, "google", deps.now().getTime());
  if (refused) return refused;
  let keys: JsonWebKey[];
  try {
    keys = await deps.googleKeys();
  } catch {
    return json({ error: "store_unavailable" }, 503);
  }
  const trusted = await verifyGoogleOidc(
    token,
    keys,
    audience,
    serviceAccount,
    deps.now(),
  );
  if (!trusted) return json({ error: "unauthorized" }, 401);
  let notification: Record<string, unknown> | null;
  try {
    const body = await readBody(request) as {
      message?: { data?: unknown };
    };
    const data = body?.message?.data;
    if (typeof data !== "string") throw new Error("no data");
    notification = base64UrlJson(data);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (
    !notification || typeof notification.packageName !== "string" ||
    !packageApps.has(notification.packageName)
  ) return json({ error: "invalid_request" }, 400);
  const subscription = notification.subscriptionNotification as
    | { purchaseToken?: unknown }
    | undefined;
  if (!subscription) return json({ ok: true }, 200); // test / one-time / voided
  const purchaseToken = subscription.purchaseToken;
  if (
    typeof purchaseToken !== "string" || purchaseToken.length === 0 ||
    purchaseToken.length > 4096
  ) {
    return json({ error: "invalid_request" }, 400);
  }
  return refreshTransaction(deps, "google", purchaseToken);
}

export function createNotificationHandler(
  deps: NotificationDeps,
): (request: Request) => Promise<Response> {
  const ceilings: Ceilings = { apple: null, google: null };
  return async (request) => {
    if (request.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405);
    }
    const path = new URL(request.url).pathname;
    if (path.endsWith("/apple")) return handleApple(request, deps, ceilings);
    if (path.endsWith("/google")) return handleGoogle(request, deps, ceilings);
    return json({ error: "not_found" }, 404);
  };
}

/**
 * Production Apple verification: the payload's bundle ID and environment
 * choose the verifier, which then checks the x5c chain against the Apple
 * root CAs and requires the same bundle/app/environment inside the payload.
 * Null is a refusal. When Apple's certificate service does not answer in time
 * this throws, the answer is 503 and Apple sends the notification again.
 */
export async function verifyAppleNotification(
  signedPayload: string,
): Promise<AppleNotice | null> {
  const unverified = base64UrlJson(signedPayload.split(".")[1] ?? "");
  const data = unverified?.data as
    | { bundleId?: unknown; environment?: unknown }
    | undefined;
  const app = Object.values(appleApps).find((candidate) =>
    candidate.bundleId === data?.bundleId
  );
  const environment = data?.environment === Environment.PRODUCTION
    ? Environment.PRODUCTION
    : data?.environment === Environment.SANDBOX
    ? Environment.SANDBOX
    : null;
  if (!app || !environment) return null;
  const verifier = new SignedDataVerifier(
    appleRootCertificates(),
    true,
    environment,
    app.bundleId,
    environment === Environment.PRODUCTION ? app.appAppleId : undefined,
  );
  return withinStoreLimit(appleNotice(verifier, signedPayload));
}

async function appleNotice(
  verifier: SignedDataVerifier,
  signedPayload: string,
): Promise<AppleNotice | null> {
  let decoded;
  try {
    decoded = await verifier.verifyAndDecodeNotification(signedPayload);
  } catch {
    return null;
  }
  if (decoded.notificationType === "TEST") return { kind: "test" };
  const signedTransaction = decoded.data?.signedTransactionInfo;
  if (!signedTransaction) return { kind: "other" };
  try {
    const transaction = await verifier.verifyAndDecodeTransaction(
      signedTransaction,
    );
    return transaction.originalTransactionId
      ? {
        kind: "transaction",
        originalTransactionId: transaction.originalTransactionId,
      }
      : { kind: "other" };
  } catch {
    return null;
  }
}

function hasRsaKey(keys: unknown): boolean {
  return Array.isArray(keys) &&
    keys.some((key) =>
      typeof key === "object" && key !== null && key.kty === "RSA" &&
      typeof key.n === "string" && typeof key.e === "string"
    );
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/**
 * Cache of Google's OIDC signing keys (OST-200). Fresh for an hour; callers
 * that arrive while a fetch is running share it; after a failed fetch the next
 * attempt waits 30 seconds (a Google outage must not turn every request into a
 * fetch); while a refresh fails the last keys keep serving for up to a day
 * (Google rotates keys rarely, and a stale key still verifies what it signed).
 */
export function createGoogleKeyCache(options: {
  fetchKeys: () => Promise<JsonWebKey[]>;
  now: () => number;
  ttlMs?: number;
  staleMs?: number;
  retryAfterFailureMs?: number;
  /** A fetch that has not answered by then fails (default 5 s). */
  fetchTimeoutMs?: number;
}): () => Promise<JsonWebKey[]> {
  const timeout = options.fetchTimeoutMs ?? 5000;
  const ttl = options.ttlMs ?? 60 * 60 * 1000;
  const stale = options.staleMs ?? 24 * 60 * 60 * 1000;
  const backoff = options.retryAfterFailureMs ?? 30 * 1000;
  let cached: { keys: JsonWebKey[]; fetchedAt: number } | null = null;
  let retryAt = 0;
  let inFlight: Promise<JsonWebKey[]> | null = null;
  const lastKeys = () =>
    cached && options.now() - cached.fetchedAt <= stale ? cached.keys : null;
  return () => {
    if (cached && options.now() - cached.fetchedAt < ttl) {
      return Promise.resolve(cached.keys);
    }
    if (inFlight) return inFlight;
    if (options.now() < retryAt) {
      const keys = lastKeys();
      return keys
        ? Promise.resolve(keys)
        : Promise.reject(new Error("Google certificates unavailable"));
    }
    inFlight = withTimeout(options.fetchKeys(), timeout).then((keys) => {
      // An empty list, or one without a usable RSA key, is a failed fetch: it
      // must neither fail every notification for an hour nor replace keys that
      // work. Checked in its own step so the failure handler below sees it.
      if (!hasRsaKey(keys)) throw new Error("Google certificates invalid");
      return keys;
    }).then(
      (keys) => {
        cached = { keys, fetchedAt: options.now() };
        return keys;
      },
      (error) => {
        retryAt = options.now() + backoff;
        const keys = lastKeys();
        if (keys) return keys;
        throw error;
      },
    ).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}

async function fetchGoogleKeysOnce(): Promise<JsonWebKey[]> {
  const response = await fetch("https://www.googleapis.com/oauth2/v3/certs", {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Google certificates unavailable");
  const body = await response.json() as { keys?: JsonWebKey[] };
  if (!Array.isArray(body.keys)) throw new Error("Google certificates invalid");
  return body.keys;
}

export const fetchGoogleKeys: () => Promise<JsonWebKey[]> =
  createGoogleKeyCache({ fetchKeys: fetchGoogleKeysOnce, now: Date.now });
