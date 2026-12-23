// The functions of this tree with a made-up store and a made-up mail server
// (O2-105). The local edge runtime cannot reach a store, so purchases, trials and
// a parent's mail need this: the real handlers run here in-process against the
// real local database, every other path goes on to the local stack unchanged.
// 127.0.0.1 only; support.ts refuses every other host. Started by
// final_rehearsal.py:
//   deno run --allow-env --allow-net=127.0.0.1 tools/final_rehearsal/service_stand_in.ts
import {
  FakeSmtp,
  fixtureGoogleServiceAccount,
  type Handler,
  installFetchGuard,
  loadHandler,
  localEnv,
  useHandlerEnv,
} from "../../supabase/functions/tests/local/support.ts";

const PORT = 55399;
const DAY = 24 * 3600 * 1000;
const env = localEnv();
useHandlerEnv(env);
const smtp = new FakeSmtp();
for (
  const [name, value] of Object.entries({
    MOTION_SMTP_HOST: "127.0.0.1",
    MOTION_SMTP_PORT: String(smtp.port),
    MOTION_SMTP_TLS: "none",
    MOTION_SMTP_USER: "consent@example.invalid",
    MOTION_SMTP_PASSWORD: "fixture-app-password",
    MOTION_MAIL_FROM: "Motion <no-reply@example.invalid>",
    MOTION_CONSENT_PAGE_URL: "https://example.invalid/consent",
    MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT: await fixtureGoogleServiceAccount(),
    MOTION_APPLE_IAP_PRIVATE_KEY: await madeUpAppleKey(),
    MOTION_APPLE_IAP_KEY_ID: "TESTKEY123",
    MOTION_APPLE_IAP_ISSUER_ID: "00000000-0000-0000-0000-000000000000",
  })
) Deno.env.set(name, value);

/** A new key at every start; it signs only what the test client reads. */
async function madeUpAppleKey(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const der = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  const label = "PRIVATE KEY-----";
  return `-----BEGIN ${label}\n${
    btoa(String.fromCharCode(...der))
  }\n-----END ${label}\n`;
}

const guard = installFetchGuard();

/** A purchase token names its buyer: buy_<account id>_<number>. */
guard.stub("androidpublisher.googleapis.com", async (url) => {
  const buyer = /buy_([0-9a-f-]{36})_/.exec(url.pathname)?.[1];
  const app = /\/applications\/com\.yulalab\.([a-z]+)\//.exec(url.pathname)
    ?.[1];
  if (!buyer || !app) return new Response("{}", { status: 404 });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(buyer),
  );
  return Response.json({
    subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
    externalAccountIdentifiers: {
      obfuscatedExternalAccountId: Array.from(
        new Uint8Array(digest),
        (b) => b.toString(16).padStart(2, "0"),
      ).join(""),
    },
    lineItems: [{
      productId: `${app}_individual`,
      expiryTime: new Date(Date.now() + 30 * DAY).toISOString(),
      offerDetails: { basePlanId: "monthly" },
    }],
  });
});

const verifyPurchase = await loadHandler(
  () => import("../../supabase/functions/motion-verify-purchase/index.ts"),
);
const checkMembership = await loadHandler(
  () => import("../../supabase/functions/motion-check-membership/index.ts"),
);
const offerEligibility = await loadHandler(
  () => import("../../supabase/functions/motion-offer-eligibility/index.ts"),
);
const parentalConsent = await loadHandler(
  () => import("../../supabase/functions/motion-parental-consent/index.ts"),
);
// A control of the rehearsal: a service that renames one field of its answer.
const renamed: Handler = async (request) => {
  const answer = await verifyPurchase(request);
  const { lastVerifiedAt, ...rest } = await answer.json();
  return Response.json({ ...rest, checkedAt: lastVerifiedAt }, {
    status: answer.status,
  });
};
const functions = new Map<string, Handler>([
  [
    "/functions/v1/motion-verify-purchase",
    Deno.env.get("REHEARSAL_BREAK") === "purchase-answer"
      ? renamed
      : verifyPurchase,
  ],
  ["/functions/v1/motion-check-membership", checkMembership],
  ["/functions/v1/motion-offer-eligibility", offerEligibility],
  ["/functions/v1/motion-parental-consent", parentalConsent],
]);

/** The secret of the newest link that was mailed to this address. */
function parentLink(to: string): Response {
  const mail = smtp.mails.findLast((one) => one.to.includes(to));
  const token = /#token=([A-Za-z0-9_-]+)/.exec(mail?.text ?? "")?.[1];
  return token ? new Response(token) : new Response("", { status: 404 });
}

async function passOn(request: Request, url: URL): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("accept-encoding");
  const answer = await fetch(`${env.apiUrl}${url.pathname}${url.search}`, {
    method: request.method,
    headers,
    body: request.body ? await request.arrayBuffer() : undefined,
    redirect: "manual",
  });
  const back = new Headers(answer.headers);
  back.delete("content-encoding");
  back.delete("content-length");
  return new Response(answer.body, { status: answer.status, headers: back });
}

Deno.serve(
  { hostname: "127.0.0.1", port: PORT, onListen: () => console.log("ready") },
  async (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/stand-in/parent-link") {
      return parentLink(url.searchParams.get("to") ?? "?");
    }
    const handler = functions.get(url.pathname);
    return handler ? await handler(request) : await passOn(request, url);
  },
);
