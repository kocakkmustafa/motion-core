import { Buffer } from "node:buffer";
import {
  APIException,
  AppStoreServerAPIClient,
  Environment,
  ReceiptUtility,
  SignedDataVerifier,
  type StatusResponse,
} from "npm:@apple/app-store-server-library@3.1.0";
import {
  type MotionAppId,
  type ProviderState,
  type ProviderVerifiedPurchase,
  purchaseScope,
} from "./motion_purchase_claim.ts";

// App Store IDs were read back from App Store Connect on 2026-09-24. Store
// responses are also checked against the corresponding bundle and app ID.
export const appleApps: Record<
  MotionAppId,
  { bundleId: string; appAppleId: number }
> = {
  ostinato: { bundleId: "com.yulalab.ostinato", appAppleId: 6794717868 },
  gravita: { bundleId: "com.yulalab.gravita", appAppleId: 6794714365 },
  choreia: { bundleId: "com.yulalab.choreia", appAppleId: 6794721329 },
  jablab: { bundleId: "com.yulalab.jablab", appAppleId: 6794715669 },
  lissom: { bundleId: "com.yulalab.lissom", appAppleId: 6794715023 },
};

export interface StoreEvidence {
  originatingAppId: MotionAppId;
  productId: string;
  verificationData: string;
  transactionId?: string;
}

export class StoreConfigurationError extends Error {}

/** How long one lookup at a store may take, all its requests together (O2-116,
 * release condition B25). A store that does not answer is a failed lookup,
 * never a missing purchase: the row that was asked about stays as it is. A new
 * purchase does not wait for an answer about the one it may replace
 * (`motion_purchase_order.ts`), and another active row still counts. */
export const STORE_REQUEST_TIMEOUT_MS = 8000;

/** For the Apple library, which takes no abort signal: the wait ends, a late
 * answer is not used. */
export async function withinStoreLimit<T>(
  work: Promise<T>,
  limitMs = STORE_REQUEST_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("store request timed out")),
          limitMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function requiredEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new StoreConfigurationError(`${name} is missing`);
  return value;
}

export function appleRootCertificates(): Buffer[] {
  let encoded: unknown;
  try {
    encoded = JSON.parse(requiredEnv("MOTION_APPLE_ROOT_CAS_BASE64"));
  } catch {
    throw new StoreConfigurationError("Apple root certificates are invalid");
  }
  if (
    !Array.isArray(encoded) || encoded.length < 1 || encoded.length > 8 ||
    encoded.some((item) => typeof item !== "string" || item.length < 100)
  ) throw new StoreConfigurationError("Apple root certificates are invalid");
  return encoded.map((item) => Buffer.from(item, "base64"));
}

function appleClient(appId: MotionAppId, environment: Environment) {
  return new AppStoreServerAPIClient(
    requiredEnv("MOTION_APPLE_IAP_PRIVATE_KEY").replaceAll("\\n", "\n"),
    requiredEnv("MOTION_APPLE_IAP_KEY_ID"),
    requiredEnv("MOTION_APPLE_IAP_ISSUER_ID"),
    appleApps[appId].bundleId,
    environment,
  );
}

function appleState(status: number | undefined): ProviderState | null {
  switch (status) {
    case 1:
      return "active";
    case 2:
      return "expired";
    case 3:
      return "hold";
    case 4:
      return "grace";
    case 5:
      return "revoked";
    default:
      return null;
  }
}

export async function appleStatusWithFallback<T>(
  request: (environment: Environment) => Promise<T>,
): Promise<{ environment: Environment; status: T }> {
  try {
    return {
      environment: Environment.PRODUCTION,
      status: await request(Environment.PRODUCTION),
    };
  } catch (error) {
    // Apple recommends a sandbox lookup only for a transaction that the
    // production environment does not contain. Other faults must surface.
    if (
      !(error instanceof APIException) || error.httpStatusCode !== 404 ||
      error.apiError !== 4040010
    ) throw error;
  }
  return {
    environment: Environment.SANDBOX,
    status: await request(Environment.SANDBOX),
  };
}

// OST-118: what a store lookup answered. `absent` is the store itself saying
// the purchase does not exist (or the evidence cannot name one); only that may
// revoke a stored row. `unknown` is an answer this server does not recognise
// (odd shape, unexpected state, nothing usable left after the scope filter):
// the caller keeps the row and reports the lookup as unavailable.
export type StoreLookup =
  | { kind: "claims"; claims: ProviderVerifiedPurchase[] }
  | { kind: "absent" }
  | { kind: "unknown" };

const LOOKUP_UNKNOWN: StoreLookup = { kind: "unknown" };
const LOOKUP_ABSENT: StoreLookup = { kind: "absent" };

function lookupFromClaims(claims: ProviderVerifiedPurchase[]): StoreLookup {
  return claims.length > 0 ? { kind: "claims", claims } : LOOKUP_UNKNOWN;
}

/** Apple "transaction id not found" (HTTP 404, error 4040010) only. */
export function isAppleTransactionNotFound(error: unknown): boolean {
  return error instanceof APIException && error.httpStatusCode === 404 &&
    error.apiError === 4040010;
}

export async function verifyApplePurchase(
  evidence: StoreEvidence,
): Promise<ProviderVerifiedPurchase[]> {
  // The purchase endpoint keeps its old contract: "transaction not found"
  // stays a thrown lookup failure there (a just-bought transaction may not be
  // visible to Apple yet; the client retries a 503 but may treat a 403 as final).
  const found = await appleLookup(evidence, false);
  return found.kind === "claims" ? found.claims : [];
}

/** The membership refresh: Apple's "transaction not found" is a clear 'absent'. */
export function lookupApplePurchase(
  evidence: StoreEvidence,
): Promise<StoreLookup> {
  return appleLookup(evidence, true);
}

/** One limit for both environments and the signature check, which asks Apple
 * whether a certificate was withdrawn. */
function appleLookup(
  evidence: StoreEvidence,
  notFoundIsAbsent: boolean,
): Promise<StoreLookup> {
  return withinStoreLimit(appleLookupSteps(evidence, notFoundIsAbsent));
}

async function appleLookupSteps(
  evidence: StoreEvidence,
  notFoundIsAbsent: boolean,
): Promise<StoreLookup> {
  const app = appleApps[evidence.originatingAppId];
  let transactionId = evidence.transactionId;
  if (!transactionId && evidence.verificationData) {
    try {
      transactionId = new ReceiptUtility().extractTransactionIdFromAppReceipt(
        evidence.verificationData,
      ) ?? undefined;
    } catch {
      return LOOKUP_ABSENT;
    }
  }
  if (!transactionId || !/^\d{1,32}$/.test(transactionId)) return LOOKUP_ABSENT;

  let looked;
  try {
    looked = await appleStatusWithFallback(
      (target) =>
        appleClient(evidence.originatingAppId, target)
          .getAllSubscriptionStatuses(transactionId),
    );
  } catch (error) {
    // Neither environment holds the transaction: the store says it is gone.
    if (notFoundIsAbsent && isAppleTransactionNotFound(error)) {
      return LOOKUP_ABSENT;
    }
    throw error;
  }
  const { environment, status } = looked;
  if (
    status.bundleId !== app.bundleId ||
    status.environment !== environment ||
    (environment === Environment.PRODUCTION &&
      status.appAppleId !== app.appAppleId)
  ) return LOOKUP_UNKNOWN;

  const verifier = new SignedDataVerifier(
    appleRootCertificates(),
    true,
    environment,
    app.bundleId,
    environment === Environment.PRODUCTION ? app.appAppleId : undefined,
  );
  return lookupFromClaims(
    await appleClaims(
      status.data,
      environment,
      evidence.originatingAppId,
      verifier,
    ),
  );
}

/** The purchases in one App Store status answer; `verifier` checks Apple's
 * signature on every part that is used. */
export async function appleClaims(
  data: StatusResponse["data"],
  environment: Environment,
  originatingAppId: MotionAppId,
  verifier: Pick<
    SignedDataVerifier,
    "verifyAndDecodeTransaction" | "verifyAndDecodeRenewalInfo"
  >,
): Promise<ProviderVerifiedPurchase[]> {
  const claims: ProviderVerifiedPurchase[] = [];
  for (const group of data ?? []) {
    for (const item of group.lastTransactions ?? []) {
      const state = appleState(item.status);
      if (!state || !item.signedTransactionInfo) continue;
      const transaction = await verifier.verifyAndDecodeTransaction(
        item.signedTransactionInfo,
      );
      if (
        !transaction.originalTransactionId ||
        transaction.originalTransactionId !== item.originalTransactionId ||
        !transaction.productId ||
        !purchaseScope(
          "apple",
          originatingAppId,
          transaction.productId,
        ) ||
        !transaction.appAccountToken
      ) continue;
      let expiry = transaction.expiresDate;
      if (state === "grace") {
        if (!item.signedRenewalInfo) continue;
        const renewal = await verifier.verifyAndDecodeRenewalInfo(
          item.signedRenewalInfo,
        );
        if (
          renewal.originalTransactionId !== transaction.originalTransactionId
        ) {
          continue;
        }
        expiry = renewal.gracePeriodExpiresDate;
      }
      if (typeof expiry !== "number" || !Number.isFinite(expiry)) continue;
      claims.push({
        store: "apple",
        originatingAppId,
        productId: transaction.productId,
        accountMarker: transaction.appAccountToken,
        reference: transaction.originalTransactionId,
        state: transaction.revocationDate ? "revoked" : state,
        expiresAt: new Date(expiry).toISOString(),
        // Introductory offer (offerType 1) taken as a free trial.
        freeTrial: transaction.offerType === 1 &&
          String(transaction.offerDiscountType) === "FREE_TRIAL",
        // Everything outside production is a test purchase (O2-048).
        testPurchase: environment !== Environment.PRODUCTION,
      });
    }
  }
  return claims;
}

// OST-119: Play refunds a subscription that is not acknowledged within three
// days. Only a purchase that still entitles access is acknowledged.
const GOOGLE_ACKNOWLEDGEABLE_STATES = new Set<ProviderState>([
  "active",
  "grace",
  "canceled",
]);

// Best effort: a failed acknowledge must never turn a verified purchase into a
// denial, and nothing about the token is logged. The next lookup sees the
// purchase still pending and tries again.
async function acknowledgeGooglePurchase(
  packageName: string,
  token: string,
  accessToken: string,
  claims: ProviderVerifiedPurchase[],
): Promise<void> {
  for (const productId of new Set(claims.map((claim) => claim.productId))) {
    try {
      const response = await fetch(
        `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/purchases/subscriptions/${
          encodeURIComponent(productId)
        }/tokens/${encodeURIComponent(token)}:acknowledge`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: "{}",
          // A hung acknowledge must not stall (and time out) the lookup.
          signal: AbortSignal.timeout(3000),
        },
      );
      await response.body?.cancel();
    } catch {
      // Swallowed on purpose; see above.
    }
  }
}

interface GoogleServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

function base64Url(input: Uint8Array): string {
  return btoa(String.fromCharCode(...input)).replaceAll("+", "-")
    .replaceAll("/", "_").replaceAll("=", "");
}

function googleServiceAccount(): GoogleServiceAccount {
  let value: unknown;
  try {
    value = JSON.parse(requiredEnv("MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT"));
  } catch {
    throw new StoreConfigurationError("Google service account is invalid");
  }
  if (
    typeof value !== "object" || value === null ||
    !("client_email" in value) || !("private_key" in value) ||
    typeof value.client_email !== "string" ||
    typeof value.private_key !== "string" ||
    !value.client_email.endsWith(".iam.gserviceaccount.com") ||
    !value.private_key.includes("BEGIN PRIVATE KEY")
  ) throw new StoreConfigurationError("Google service account is invalid");
  return value as GoogleServiceAccount;
}

// OST-054: the Google access token is cached per isolate (module level) for
// the service account that asked, until five minutes before it expires, and
// one in-flight request is shared by concurrent lookups. Only an answer that
// carries a usable `expires_in` is kept; a failed request is never cached (the
// shared promise is dropped once it settles, so the next lookup asks again).
const GOOGLE_TOKEN_MARGIN_SECONDS = 300;
let cachedGoogleToken:
  | { account: string; token: string; validUntilMs: number }
  | null = null;
let googleTokenRequest: { account: string; promise: Promise<string> } | null =
  null;

async function googleAccessToken(): Promise<string> {
  const account = googleServiceAccount();
  if (
    cachedGoogleToken && cachedGoogleToken.account === account.client_email &&
    cachedGoogleToken.validUntilMs > Date.now()
  ) return cachedGoogleToken.token;
  if (
    googleTokenRequest && googleTokenRequest.account === account.client_email
  ) {
    return googleTokenRequest.promise;
  }
  const promise: Promise<string> = requestGoogleAccessToken(account).finally(
    () => {
      if (googleTokenRequest?.promise === promise) googleTokenRequest = null;
    },
  );
  googleTokenRequest = { account: account.client_email, promise };
  return promise;
}

async function requestGoogleAccessToken(
  account: GoogleServiceAccount,
): Promise<string> {
  const requestedAtMs = Date.now();
  const header = base64Url(new TextEncoder().encode(JSON.stringify({
    alg: "RS256",
    typ: "JWT",
  })));
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = base64Url(new TextEncoder().encode(JSON.stringify({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: "https://oauth2.googleapis.com/token",
    iat: issuedAt,
    exp: issuedAt + 300,
  })));
  const signingInput = `${header}.${payload}`;
  const pem = account.private_key.replaceAll("\\n", "\n")
    .replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(pem), (letter) => letter.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(signingInput),
    ),
  );
  const assertion = `${signingInput}.${base64Url(signature)}`;
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    signal: AbortSignal.timeout(STORE_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error("Google OAuth token request failed");
  const body: unknown = await response.json();
  if (
    typeof body !== "object" || body === null ||
    !("access_token" in body) || typeof body.access_token !== "string"
  ) throw new Error("Google OAuth token response is invalid");
  const expiresIn = (body as { expires_in?: unknown }).expires_in;
  if (
    typeof expiresIn === "number" && Number.isFinite(expiresIn) &&
    expiresIn > GOOGLE_TOKEN_MARGIN_SECONDS
  ) {
    cachedGoogleToken = {
      account: account.client_email,
      token: body.access_token,
      validUntilMs: requestedAtMs +
        (expiresIn - GOOGLE_TOKEN_MARGIN_SECONDS) * 1000,
    };
  }
  return body.access_token;
}

function googleState(value: unknown): ProviderState | null {
  switch (value) {
    case "SUBSCRIPTION_STATE_ACTIVE":
      return "active";
    case "SUBSCRIPTION_STATE_IN_GRACE_PERIOD":
      return "grace";
    case "SUBSCRIPTION_STATE_CANCELED":
      return "canceled";
    case "SUBSCRIPTION_STATE_EXPIRED":
      return "expired";
    case "SUBSCRIPTION_STATE_ON_HOLD":
    case "SUBSCRIPTION_STATE_PAUSED":
      return "hold";
    case "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED":
      return "revoked";
    default:
      return null;
  }
}

/** Play tag on the developer-determined Motion+ trial offer (CORE-09). */
export const MOTION_PLUS_TRIAL_OFFER_TAG = "motion-plus-trial";

// A purchase in (or bought through) a free-trial phase: the offer carries the
// Motion trial tag, or Play reports the free-trial offer phase (field placement
// differs between Play API notes, so both the line item and the purchase are
// read; confirmed only in sandbox).
export function googleFreeTrial(
  record: Record<string, unknown>,
  line: Record<string, unknown>,
): boolean {
  const offer = line.offerDetails as { offerTags?: unknown } | undefined;
  const tags = Array.isArray(offer?.offerTags) ? offer.offerTags : [];
  const phase = (line.offerPhase ?? record.offerPhase) as
    | Record<string, unknown>
    | undefined;
  return tags.includes(MOTION_PLUS_TRIAL_OFFER_TAG) ||
    (typeof phase === "object" && phase !== null && "freeTrial" in phase);
}

export async function verifyGooglePurchase(
  evidence: StoreEvidence,
  options?: GoogleLookupOptions,
): Promise<ProviderVerifiedPurchase[]> {
  const found = await lookupGooglePurchase(evidence, options);
  return found.kind === "claims" ? found.claims : [];
}

export interface GoogleLookupOptions {
  /** False: a pending purchase is not acknowledged (O2-046), so Play pays it
   * back after three days unless a later lookup acknowledges it. */
  acknowledge?: boolean;
}

export async function lookupGooglePurchase(
  evidence: StoreEvidence,
  { acknowledge = true }: GoogleLookupOptions = {},
): Promise<StoreLookup> {
  const token = evidence.verificationData;
  if (!token || token.length > 4096) return LOOKUP_ABSENT;
  const packageName = `com.yulalab.${evidence.originatingAppId}`;
  // Runs from here on, so the access token and the purchase share it.
  const limit = AbortSignal.timeout(STORE_REQUEST_TIMEOUT_MS);
  const accessToken = await googleAccessToken();
  const url =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/purchases/subscriptionsv2/tokens/${
      encodeURIComponent(token)
    }`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: limit,
  });
  if (response.status === 404) return LOOKUP_ABSENT;
  if (!response.ok) throw new Error("Google purchase lookup failed");
  const data: unknown = await response.json();
  if (typeof data !== "object" || data === null) return LOOKUP_UNKNOWN;
  const record = data as Record<string, unknown>;
  const state = googleState(record.subscriptionState);
  const external = record.externalAccountIdentifiers;
  if (
    !state || typeof external !== "object" || external === null ||
    !Array.isArray(record.lineItems)
  ) return LOOKUP_UNKNOWN;
  const accountMarker = (external as Record<string, unknown>)
    .obfuscatedExternalAccountId;
  if (typeof accountMarker !== "string") return LOOKUP_UNKNOWN;
  const claims: ProviderVerifiedPurchase[] = [];
  for (const raw of record.lineItems) {
    if (typeof raw !== "object" || raw === null) continue;
    const line = raw as Record<string, unknown>;
    const offer = line.offerDetails;
    if (typeof offer !== "object" || offer === null) continue;
    const basePlanId = (offer as Record<string, unknown>).basePlanId;
    if (
      typeof line.productId !== "string" ||
      typeof line.expiryTime !== "string" ||
      // A garbled date is an unrecognised answer, not a denial (OST-118).
      !Number.isFinite(Date.parse(line.expiryTime)) ||
      typeof basePlanId !== "string" ||
      !purchaseScope(
        "google",
        evidence.originatingAppId,
        line.productId,
        basePlanId,
      )
    ) continue;
    claims.push({
      store: "google",
      originatingAppId: evidence.originatingAppId,
      productId: line.productId,
      basePlanId,
      accountMarker,
      reference: token,
      state,
      expiresAt: line.expiryTime,
      freeTrial: googleFreeTrial(record, line),
      // Play sends this (empty) object only for a test purchase (O2-048).
      testPurchase: record.testPurchase !== undefined &&
        record.testPurchase !== null,
    });
  }
  if (
    acknowledge &&
    record.acknowledgementState === "ACKNOWLEDGEMENT_STATE_PENDING" &&
    GOOGLE_ACKNOWLEDGEABLE_STATES.has(state)
  ) {
    await acknowledgeGooglePurchase(packageName, token, accessToken, claims);
  }
  return lookupFromClaims(claims);
}
