// O2-052 (OST-056 / OST-189): whose right is it? A deleted account, a new
// account on the same device or store account, and the real owner. Whole
// journeys through the production handlers (purchase, membership, deletion,
// Google push) against a small in-memory project that keeps the rules the
// database keeps:
//   * motion_entitlements: primary key (user, app, store, product), unique
//     (store, original_transaction_id), user reference with delete cascade;
//   * a deletion leaves a receipt (SHA-256 of the account id) and ends the
//     account's session;
//   * tables are reached with the server key only; an unknown address, column
//     or filter answers 500 and makes the test red.
// The real database is covered by local/entitlement_owner_local_test.ts. The
// single rules (scope, receipt answers, 409 for a second account) are in
// _shared/motion_ostinato_restore_test.ts and
// local/restore_after_deletion_local_test.ts; here they are only steps of a
// journey. Only Google purchases: an Apple answer is signed by Apple, so whole
// journeys through the handlers need the store sandbox.
//
// O2-048 (OST-084) uses the same project: a test purchase counts only for an
// account with a running review grant, and never longer than the grant.
import { fixtureGoogleServiceAccount, loadHandler } from "./local/support.ts";

const DAY = 24 * 3600 * 1000;
const PRODUCT = "ostinato_individual";
const AUDIENCE = "https://push.example.invalid";
const PUSH_ACCOUNT = "push@fixture.iam.gserviceaccount.com";

function same(actual: unknown, expected: unknown, label: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function b64url(value: string | Uint8Array): string {
  const bytes = typeof value === "string"
    ? new TextEncoder().encode(value)
    : value;
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-")
    .replaceAll("/", "_").replaceAll("=", "");
}

// ------------------------------------------------------ the in-memory project
type Row = Record<string, string>;
type Account = { id: string; marker: string; token: string };
type Purchase = {
  marker: string;
  productId: string;
  state: string;
  expiryTime: string;
  /** Google marks a purchase of a tester with an empty object. */
  test?: boolean;
  trial?: boolean;
  /** Not acknowledged yet: Play pays the money back after three days. */
  pending?: boolean;
};

let live = new Map<string, Account>(); // by session token
let receipts = new Set<string>();
let rows: Row[] = [];
let ledger: Row[] = [];
let ledgerReads = 0;
/** Server-issued review grants: account id -> end. */
let grants = new Map<string, string>();
let grantReads = 0;
let grantFault = false;
/** What Google Play answers per purchase token; no entry = 404. */
let play = new Map<string, Purchase>();
let playLookups = 0;
/** Runs once inside the next Play lookup: something happens meanwhile. */
let meanwhile: (() => Promise<void>) | null = null;
/** Runs once after the next look for the account's row of a product. */
let rowsRead: (() => Promise<void>) | null = null;
/** Runs once after the next look for the row of a purchase. */
let rowSeen: (() => Promise<void>) | null = null;
let deletionFault = false;
/** Accounts with a stated age. */
let ages = new Set<string>();
let ageReads = 0;
let ageFault = false;
let unexpected: string[] = [];

function reset() {
  live = new Map();
  receipts = new Set();
  rows = [];
  ledger = [];
  ledgerReads = 0;
  grants = new Map();
  grantReads = 0;
  grantFault = false;
  play = new Map();
  playLookups = 0;
  meanwhile = null;
  rowsRead = null;
  rowSeen = null;
  deletionFault = false;
  ages = new Set();
  ageReads = 0;
  ageFault = false;
  unexpected = [];
  // The files of one `deno test` run share the environment: start as deployed.
  Deno.env.delete("MOTION_PLUS_TRIAL_OFFER");
  Deno.env.delete("MOTION_PURCHASE_AGE_RULE");
}

async function signUp(): Promise<Account> {
  const id = crypto.randomUUID();
  const account = { id, marker: await sha256Hex(id), token: `session-${id}` };
  live.set(account.token, account);
  return account;
}

function buys(account: Account, productId = PRODUCT): string {
  const token = `play-${crypto.randomUUID()}`;
  play.set(token, {
    marker: account.marker,
    productId,
    state: "SUBSCRIPTION_STATE_ACTIVE",
    expiryTime: new Date(Date.now() + 7 * DAY).toISOString(),
  });
  return token;
}

function isLive(userId: string): boolean {
  return [...live.values()].some((account) => account.id === userId);
}

function databaseError(code: string): Response {
  return Response.json({ code, message: "constraint" }, { status: 409 });
}

const CONTROL_PARAMS = ["select", "order", "limit", "on_conflict", "columns"];
const COLUMNS = [
  "user_id",
  "app_id",
  "store",
  "product_id",
  "original_transaction_id",
  "state",
  "expires_at",
  "verified_at",
];

function known(columns: string[]) {
  for (const column of columns) {
    if (!COLUMNS.includes(column)) throw new Error(`column ${column}`);
  }
}

function filterOf(url: URL): (row: Row) => boolean {
  const tests: ((row: Row) => boolean)[] = [];
  for (const [column, raw] of url.searchParams) {
    if (column === "order") known([raw.split(".")[0]]);
    if (CONTROL_PARAMS.includes(column)) continue;
    known([column]);
    const dot = raw.indexOf(".");
    const operator = raw.slice(0, dot);
    const value = raw.slice(dot + 1);
    if (operator === "eq") tests.push((row) => row[column] === value);
    else if (operator === "in") {
      const wanted = value.slice(1, -1).split(",");
      tests.push((row) => wanted.includes(row[column]));
    } else if (operator === "gte") {
      tests.push((row) => Date.parse(row[column]) >= Date.parse(value));
    } else throw new Error(`filter ${column}=${raw}`);
  }
  return (row) => tests.every((test) => test(row));
}

function entitlements(
  url: URL,
  method: string,
  headers: Headers,
  body: Row,
): Response {
  const prefer = headers.get("prefer") ?? "";
  // The database names the rows it really wrote when it is asked to.
  const wrote = (written: Row[], status: number) =>
    prefer.includes("return=representation")
      ? Response.json(written, { status: status === 204 ? 200 : status })
      : new Response(null, { status });
  const matches = filterOf(url);
  if (method === "GET") {
    const wanted = (url.searchParams.get("select") ?? "").split(",");
    known(wanted);
    return Response.json(
      rows.filter(matches).map((row) =>
        Object.fromEntries(wanted.map((column) => [column, row[column]]))
      ),
    );
  }
  known(Object.keys(body));
  if (method === "PATCH") {
    const written = rows.filter(matches);
    for (const row of written) Object.assign(row, body);
    return wrote(written, 204);
  }
  if (
    method !== "POST" ||
    url.searchParams.get("on_conflict") !== "user_id,app_id,store,product_id"
  ) throw new Error(`entitlements ${method}`);
  if (!isLive(body.user_id)) return databaseError("23503");
  const own = rows.find((row) =>
    ["user_id", "app_id", "store", "product_id"].every((key) =>
      row[key] === body[key]
    )
  );
  if (
    rows.some((row) =>
      row !== own && row.store === body.store &&
      row.original_transaction_id === body.original_transaction_id
    )
  ) return databaseError("23505");
  if (own && prefer.includes("resolution=ignore-duplicates")) {
    return wrote([], 201);
  }
  if (own) Object.assign(own, body);
  else rows.push({ ...body });
  return wrote([body], 201);
}

function deleteUser(id: string): Response {
  const account = [...live.values()].find((entry) => entry.id === id);
  if (!account) return Response.json({ code: 404 }, { status: 404 });
  live.delete(account.token);
  receipts.add(account.marker);
  rows = rows.filter((row) => row.user_id !== id);
  ledger = ledger.filter((row) => row.user_id !== id);
  return Response.json({ id });
}

const pushKey = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);
const pushJwk = {
  ...(await crypto.subtle.exportKey("jwk", pushKey.publicKey)),
  kid: "push-kid",
};

async function answer(
  url: URL,
  method: string,
  headers: Headers,
  body: Row,
): Promise<Response> {
  const path = url.pathname;
  if (url.hostname === "oauth2.googleapis.com") {
    return Response.json({ access_token: "fixture-access", expires_in: 3599 });
  }
  if (url.hostname === "www.googleapis.com") {
    return Response.json({ keys: [pushJwk] });
  }
  if (
    url.hostname === "androidpublisher.googleapis.com" &&
    path.endsWith(":acknowledge")
  ) {
    const token = decodeURIComponent(path.split("/").pop()!)
      .slice(0, -":acknowledge".length);
    if (method !== "POST" || !play.get(token)?.pending) {
      throw new Error("acknowledge");
    }
    play.get(token)!.pending = false;
    return new Response(null, { status: 204 });
  }
  if (url.hostname === "androidpublisher.googleapis.com") {
    playLookups++;
    const token = decodeURIComponent(path.split("/").pop()!);
    const purchase = play.get(token);
    const app = purchase?.productId.split("_")[0];
    if (app && !path.includes(`/applications/com.yulalab.${app}/`)) {
      throw new Error("another app's package");
    }
    // The answer is fixed first: what happens meanwhile makes it an old one.
    const response = purchase
      ? Response.json({
        subscriptionState: purchase.state,
        ...(purchase.test ? { testPurchase: {} } : {}),
        ...(purchase.pending
          ? { acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING" }
          : {}),
        externalAccountIdentifiers: {
          obfuscatedExternalAccountId: purchase.marker,
        },
        lineItems: [{
          productId: purchase.productId,
          expiryTime: purchase.expiryTime,
          offerDetails: {
            basePlanId: "monthly",
            ...(purchase.trial ? { offerTags: ["motion-plus-trial"] } : {}),
          },
        }],
      })
      : new Response(null, { status: 404 });
    const event = meanwhile;
    meanwhile = null;
    if (event) await event();
    return response;
  }
  if (path === "/auth/v1/user") {
    const token = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
    const account = live.get(token);
    return account
      ? Response.json({ id: account.id, aud: "authenticated" })
      : Response.json({ code: 403, error_code: "user_not_found" }, {
        status: 403,
      });
  }
  // Everything below is the server's alone.
  if (headers.get("apikey") !== "fixture-server") throw new Error("not server");
  if (path.startsWith("/auth/v1/admin/users/") && method === "DELETE") {
    // A soft deletion would keep the rows and leave no receipt.
    if (String(body.should_soft_delete) === "true") throw new Error("soft");
    return deletionFault
      ? Response.json({ message: "fault" }, { status: 500 })
      : deleteUser(path.split("/").pop()!);
  }
  if (path.endsWith("/rpc/motion_edge_rate_slot")) return Response.json(0);
  if (path.endsWith("/rpc/motion_note_app_day")) {
    return new Response(null, { status: 204 });
  }
  if (path.endsWith("/rpc/motion_marker_account_deleted")) {
    if (body.p_store !== "google") throw new Error("receipt store");
    return Response.json(receipts.has(body.p_marker));
  }
  if (path.endsWith("/motion_age_declarations")) {
    // Only whether there is one: the age itself is never asked for.
    const asked = url.searchParams.get("user_id") ?? "";
    if (
      method !== "GET" || url.searchParams.get("select") !== "user_id" ||
      !asked.startsWith("eq.")
    ) throw new Error("age declaration");
    ageReads++;
    if (ageFault) {
      return Response.json({ message: "x" }, { status: 400 });
    }
    const userId = asked.slice(3);
    return Response.json(ages.has(userId) ? [{ user_id: userId }] : []);
  }
  if (path.endsWith("/motion_store_review_access")) {
    const asked = url.searchParams.get("user_id") ?? "";
    if (method !== "GET" || !asked.startsWith("eq.")) {
      throw new Error("review access");
    }
    grantReads++;
    if (grantFault) return Response.json({ message: "x" }, { status: 400 });
    const userId = asked.slice(3);
    const end = grants.get(userId);
    return Response.json(
      end
        ? [{ user_id: userId, purpose: "store_review", expires_at: end }]
        : [],
    );
  }
  if (path.endsWith("/motion_trial_ledger")) {
    if (method === "GET") {
      ledgerReads++;
      return Response.json(ledger.filter(filterOf(url)));
    }
    if (method !== "POST") throw new Error("ledger");
    // One row per account; the first record wins.
    if (!headers.get("prefer")?.includes("resolution=ignore-duplicates")) {
      throw new Error("ledger duplicates");
    }
    if (!ledger.some((row) => row.user_id === body.user_id)) ledger.push(body);
    return new Response(null, { status: 201 });
  }
  if (path.endsWith("/motion_entitlements")) {
    if (method === "GET" && url.searchParams.has("product_id") && rowsRead) {
      const seen = entitlements(url, method, headers, body);
      const event = rowsRead;
      rowsRead = null;
      await event();
      return seen;
    }
    if (
      method === "GET" && rowSeen &&
      url.searchParams.has("original_transaction_id")
    ) {
      const seen = entitlements(url, method, headers, body);
      const event = rowSeen;
      rowSeen = null;
      await event();
      return seen;
    }
    return entitlements(url, method, headers, body);
  }
  throw new Error("no such address");
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? "GET";
  const isJson = typeof init?.body === "string" && init.body.startsWith("{");
  try {
    return await answer(
      url,
      method,
      new Headers(init?.headers),
      isJson ? JSON.parse(init!.body as string) : {},
    );
  } catch (error) {
    unexpected.push(`${method} ${url.pathname}: ${(error as Error).message}`);
    return Response.json({ message: "not in the fixture" }, { status: 500 });
  }
}) as typeof fetch;

Deno.env.set("SUPABASE_URL", "http://127.0.0.1:54321");
Deno.env.set("SUPABASE_ANON_KEY", "fixture-public");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-server");
Deno.env.set("MOTION_RTDN_AUDIENCE", AUDIENCE);
Deno.env.set("MOTION_RTDN_PUSH_SERVICE_ACCOUNT", PUSH_ACCOUNT);
Deno.env.set(
  "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
  await fixtureGoogleServiceAccount(),
);

const verifyHandler = await loadHandler(
  () => import("../motion-verify-purchase/index.ts"),
);
const membershipHandler = await loadHandler(
  () => import("../motion-check-membership/index.ts"),
);
const deleteHandler = await loadHandler(
  () => import("../motion-delete-account/index.ts"),
);
const pushHandler = await loadHandler(
  () => import("../motion-store-notifications/index.ts"),
);
const offerHandler = await loadHandler(
  () => import("../motion-offer-eligibility/index.ts"),
);

// ---------------------------------------------------------------- the actions
type Answer = { status: number; body: Record<string, unknown> };

async function call(
  handler: (request: Request) => Response | Promise<Response>,
  path: string,
  token: string,
  body: unknown,
): Promise<Answer> {
  const response = await handler(
    new Request(`http://127.0.0.1/${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() };
}

/** The app sends a store event (purchase, repeat or restore) for checking. */
function sendsPurchase(
  account: Account,
  purchaseToken: string,
  productId = PRODUCT,
  extra: Record<string, unknown> = {},
): Promise<Answer> {
  return call(verifyHandler, "motion-verify-purchase", account.token, {
    originatingAppId: productId.split("_")[0],
    store: "google",
    productId,
    verificationData: purchaseToken,
    ...extra,
  });
}

async function isMember(account: Account, appId = "ostinato") {
  const seen = await call(
    membershipHandler,
    "motion-check-membership",
    account.token,
    { appId },
  );
  same(seen.status, 200, "membership answers");
  return seen.body.active;
}

async function deletesAccount(account: Account) {
  const seen = await call(
    deleteHandler,
    "motion-delete-account",
    account.token,
    { confirmation: "DELETE", expectedUserId: account.id },
  );
  same(seen.status, 200, "the account is deleted");
}

/** Google tells the server that something changed on a purchase. */
async function storePush(purchaseToken: string, app = "ostinato") {
  const seconds = Math.floor(Date.now() / 1000);
  const signed = b64url(
    JSON.stringify({ alg: "RS256", kid: "push-kid", typ: "JWT" }),
  ) + "." + b64url(JSON.stringify({
    iss: "https://accounts.google.com",
    aud: AUDIENCE,
    email: PUSH_ACCOUNT,
    email_verified: true,
    iat: seconds - 10,
    exp: seconds + 3600,
  }));
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pushKey.privateKey,
      new TextEncoder().encode(signed),
    ),
  );
  return await call(
    pushHandler,
    "motion-store-notifications/google",
    `${signed}.${b64url(signature)}`,
    {
      message: {
        data: b64url(JSON.stringify({
          version: "1.0",
          packageName: `com.yulalab.${app}`,
          subscriptionNotification: { purchaseToken },
        })),
      },
    },
  );
}

/** Every stored right as [owner, purchase token, state]. */
function rights(): string[][] {
  return rows.map((
    row,
  ) => [row.user_id, row.original_transaction_id, row.state]);
}

/** Old enough that the membership check asks the store again. */
function letTimePass() {
  for (const row of rows) {
    row.verified_at = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  }
}

async function ownerBuys(account: Account, purchaseToken: string) {
  same((await sendsPurchase(account, purchaseToken)).status, 200, "bought");
  same(rights(), [[account.id, purchaseToken, "active"]], "the buyer's right");
}

const CONFLICT: Answer = {
  status: 409,
  body: { error: "purchase_account_conflict" },
};
const NOT_VERIFIED: Answer = {
  status: 403,
  body: { error: "purchase_not_verified" },
};

function journey(name: string, work: () => Promise<void>, item = "O2-052") {
  Deno.test(`${item}: ${name}`, async () => {
    reset();
    await work();
    same(unexpected, [], "only known calls");
  });
}

// -------------------------------------------------------------- the journeys
journey(
  "after a deletion, signing in with a new account gives no right by itself",
  async () => {
    const old = await signUp();
    const token = buys(old);
    same((await sendsPurchase(old, token)).status, 200, "the owner buys");
    same(await isMember(old), true, "the owner is a member");
    await deletesAccount(old);
    same(rights(), [], "the right goes with the account");

    const fresh = await signUp();
    playLookups = 0;
    same(
      await isMember(fresh),
      false,
      "the new account starts without a right",
    );
    same(playLookups, 0, "and nobody asks the store for it");
    same(rights(), [], "nothing is written");
  },
);

journey(
  "a store push after the deletion gives the right to nobody",
  async () => {
    for (
      const product of [PRODUCT, "ostinato_motion_plus", "jablab_individual"]
    ) {
      reset();
      const app = product.split("_")[0];
      const old = await signUp();
      const token = buys(old, product);
      same(
        (await sendsPurchase(old, token, product)).status,
        200,
        `${product}: bought`,
      );
      await deletesAccount(old);
      const fresh = await signUp();
      playLookups = 0;
      for (const round of ["first", "repeated"]) {
        same(
          await storePush(token, app),
          { status: 200, body: { ok: true, refreshed: 0 } },
          `${product}: ${round} push is accepted and changes nothing`,
        );
      }
      same(playLookups, 0, `${product}: the store is not asked`);
      same(rights(), [], `${product}: no right`);
      same(await isMember(fresh, app), false, `${product}: not a member`);
      same(unexpected, [], `${product}: only known calls`);
    }
  },
);

journey(
  "a pending payment gives a right to nobody; its living buyer gets it once it is paid",
  async () => {
    for (const deleted of [false, true]) {
      reset();
      const label = deleted ? "buyer deleted" : "buyer living";
      const buyer = await signUp();
      const other = await signUp();
      const token = buys(buyer);
      play.get(token)!.state = "SUBSCRIPTION_STATE_PENDING";
      if (deleted) await deletesAccount(buyer);
      for (const account of deleted ? [other] : [buyer, other]) {
        same(
          await sendsPurchase(account, token),
          NOT_VERIFIED,
          `${label}: early`,
        );
      }
      same(
        (await storePush(token)).body.refreshed,
        0,
        `${label}: pending push`,
      );

      play.get(token)!.state = "SUBSCRIPTION_STATE_ACTIVE";
      same((await storePush(token)).body.refreshed, 0, `${label}: paid push`);
      same(rights(), [], `${label}: no right by itself`);
      same(
        await isMember(other),
        false,
        `${label}: the other one is no member`,
      );
      if (!deleted) {
        same(
          await sendsPurchase(other, token),
          NOT_VERIFIED,
          `${label}: other`,
        );
        await ownerBuys(buyer, token);
        same(await isMember(buyer), true, `${label}: the buyer is a member`);
      }
      same(unexpected, [], `${label}: only known calls`);
    }
  },
);

journey(
  "the session of the deleted account can no longer claim or read a right",
  async () => {
    const old = await signUp();
    const token = buys(old);
    await deletesAccount(old);
    same(
      await sendsPurchase(old, token),
      { status: 401, body: { error: "unauthorized" } },
      "a purchase event sent with the old session",
    );
    same(
      (await call(membershipHandler, "motion-check-membership", old.token, {
        appId: "ostinato",
      })).status,
      401,
      "a membership check with the old session",
    );
    same(playLookups, 0, "the store is not asked");
    same(rights(), [], "nothing is written");
  },
);

journey(
  "the account is deleted while its purchase is being checked: no right is left behind",
  async () => {
    const old = await signUp();
    const token = buys(old);
    meanwhile = () => deletesAccount(old);
    same(
      await sendsPurchase(old, token),
      { status: 503, body: { error: "verification_write_failed" } },
      "the check does not succeed for an account that is gone",
    );
    same(rights(), [], "no right without an account");
    const fresh = await signUp();
    same(
      (await sendsPurchase(fresh, token)).status,
      200,
      "a restore still works",
    );
    same(rights(), [[fresh.id, token, "active"]], "one right, one owner");
  },
);

journey(
  "the owner's purchase was never recorded: another account does not get it, the owner does later",
  async () => {
    const owner = await signUp();
    const token = buys(owner); // paid, but the app never reached the server
    const other = await signUp();
    for (
      const [label, extra] of [
        ["plain", {}],
        ["naming the owner in the body", {
          userId: owner.id,
          user_id: owner.id,
          accountMarker: owner.marker,
        }],
      ] as const
    ) {
      same(
        await sendsPurchase(other, token, PRODUCT, extra),
        NOT_VERIFIED,
        `${label}: refused`,
      );
      same(rights(), [], `${label}: nothing written`);
    }
    same(await isMember(other), false, "the other account is not a member");

    same((await sendsPurchase(owner, token)).status, 200, "the owner, later");
    same(rights(), [[owner.id, token, "active"]], "the owner has it");
    same(await isMember(owner), true, "the owner is a member");
    same(await sendsPurchase(other, token), CONFLICT, "now bound to the owner");
    same(rights(), [[owner.id, token, "active"]], "unchanged");
  },
);

journey(
  "a lapsed right still belongs to its living owner and comes back to them",
  async () => {
    for (
      const [storeState, stored] of [
        ["SUBSCRIPTION_STATE_ON_HOLD", "expired"],
        ["SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED", "revoked"],
      ]
    ) {
      reset();
      const owner = await signUp();
      const other = await signUp();
      const token = buys(owner);
      await ownerBuys(owner, token);
      play.get(token)!.state = storeState;
      same((await storePush(token)).body.refreshed, 1, `${stored}: push`);
      same(rights(), [[owner.id, token, stored]], `${stored}: stored`);

      same(await sendsPurchase(other, token), CONFLICT, `${stored}: refused`);
      play.get(token)!.state = "SUBSCRIPTION_STATE_ACTIVE";
      same(
        await sendsPurchase(other, token),
        CONFLICT,
        `${stored}: also refused once the store confirms it again`,
      );
      same(
        (await storePush(token)).body.refreshed,
        1,
        `${stored}: confirmed again`,
      );
      same(rights(), [[owner.id, token, "active"]], `${stored}: the owner's`);
      same(await isMember(owner), true, `${stored}: the owner is a member`);
      same(await isMember(other), false, `${stored}: the other one is not`);
      same(unexpected, [], `${stored}: only known calls`);
    }
  },
);

journey("a deletion that failed leaves the right with its owner", async () => {
  const owner = await signUp();
  const other = await signUp();
  const token = buys(owner);
  await ownerBuys(owner, token);
  deletionFault = true;
  const failed = await call(
    deleteHandler,
    "motion-delete-account",
    owner.token,
    { confirmation: "DELETE" },
  );
  same(
    failed,
    { status: 500, body: { error: "deletion_failed" } },
    "the deletion fails",
  );
  same(await sendsPurchase(other, token), CONFLICT, "nobody else gets it");
  same(rights(), [[owner.id, token, "active"]], "the owner keeps it");
  same(await isMember(owner), true, "and is still a member");
});

journey(
  "after a restore, repeated store events keep the one new owner",
  async () => {
    const old = await signUp();
    const token = buys(old);
    await ownerBuys(old, token);
    await deletesAccount(old);
    const fresh = await signUp();
    const third = await signUp();
    same((await sendsPurchase(fresh, token)).status, 200, "restored");

    for (const round of [1, 2]) {
      same((await storePush(token)).body.refreshed, 1, `push ${round}`);
      same((await sendsPurchase(fresh, token)).status, 200, `repeat ${round}`);
      same(await sendsPurchase(third, token), CONFLICT, `third ${round}`);
      same(rights(), [[fresh.id, token, "active"]], `one owner ${round}`);
    }
    letTimePass();
    playLookups = 0;
    same(await isMember(fresh), true, "still a member after a new store check");
    same(playLookups, 1, "the store was asked again");
    same(await isMember(third), false, "the third account is not");

    // The store ends it: it ends for the owner and opens for nobody.
    play.get(token)!.state = "SUBSCRIPTION_STATE_EXPIRED";
    same((await storePush(token)).body.refreshed, 1, "the end arrives");
    same(rights(), [[fresh.id, token, "expired"]], "ended, same owner");
    same(await isMember(fresh), false, "no longer a member");
    same(await sendsPurchase(third, token), CONFLICT, "still not the third's");
  },
);

journey(
  "the account that restored is deleted too: the right is free again, not inherited",
  async () => {
    const first = await signUp();
    const token = buys(first);
    await ownerBuys(first, token);
    await deletesAccount(first);
    const second = await signUp();
    await ownerBuys(second, token);
    const third = await signUp();
    same(await sendsPurchase(third, token), CONFLICT, "while the second lives");
    await deletesAccount(second);

    same((await storePush(token)).body.refreshed, 0, "a push finds no owner");
    same(await isMember(third), false, "nothing passes by itself");
    same(rights(), [], "nothing is written");
    same((await sendsPurchase(third, token)).status, 200, "a restore works");
    same(rights(), [[third.id, token, "active"]], "one right, one owner");
  },
);

journey(
  "a push that started before the deletion cannot touch the new owner's right",
  async () => {
    for (const old404 of [false, true]) {
      reset();
      const label = old404 ? "old denial" : "old confirmation";
      const old = await signUp();
      const fresh = await signUp();
      const token = buys(old);
      await ownerBuys(old, token);
      const purchase = play.get(token)!;
      if (old404) play.delete(token);
      let written = "";
      meanwhile = async () => {
        play.set(token, purchase);
        await deletesAccount(old);
        same(
          (await sendsPurchase(fresh, token)).status,
          200,
          `${label}: restore`,
        );
        written = JSON.stringify(rows);
      };
      same(
        (await storePush(token)).status,
        200,
        `${label}: the push ends well`,
      );
      same(
        rights(),
        [[fresh.id, token, "active"]],
        `${label}: the new owner's`,
      );
      same(JSON.stringify(rows), written, `${label}: not one field changed`);
      same(unexpected, [], `${label}: only known calls`);
    }
  },
);

// ------------------------------------------------ O2-048: test purchases
function testJourney(name: string, work: () => Promise<void>) {
  journey(name, work, "O2-048");
}

function testBuys(account: Account, productId = PRODUCT): string {
  const token = buys(account, productId);
  play.get(token)!.test = true;
  return token;
}

const inDays = (days: number) =>
  new Date(Date.now() + days * DAY).toISOString();

function reviewer(account: Account, days = 2): string {
  const end = inDays(days);
  grants.set(account.id, end);
  return end;
}

testJourney(
  "a test purchase gives an ordinary account nothing, however often it is sent",
  async () => {
    for (const product of [PRODUCT, "ostinato_motion_plus"]) {
      reset();
      const person = await signUp();
      reviewer(await signUp()); // somebody else's grant
      const token = testBuys(person, product);
      play.get(token)!.trial = true;
      for (const round of ["bought", "repeated", "restored"]) {
        same(
          await sendsPurchase(person, token, product),
          NOT_VERIFIED,
          `${product}: ${round}`,
        );
        // The store renews it and says so.
        play.get(token)!.expiryTime = inDays(30);
        same((await storePush(token)).body.refreshed, 0, `${product}: push`);
      }
      same(rights(), [], `${product}: no right`);
      same(ledger, [], `${product}: the real free trial is not used up`);
      same(await isMember(person), false, `${product}: not a member`);
      grants.set(person.id, inDays(-1));
      same(
        await sendsPurchase(person, token, product),
        NOT_VERIFIED,
        `${product}: a grant that has ended`,
      );
      same(rights(), [], `${product}: still no right`);
      same(unexpected, [], `${product}: only known calls`);
    }
  },
);

testJourney(
  "the review account buys, renews, restores and is refunded while its grant runs",
  async () => {
    const account = await signUp();
    const end = reviewer(account);
    const token = testBuys(account);
    const soon = inDays(1);
    play.get(token)!.expiryTime = soon;
    const bought = await sendsPurchase(account, token);
    same(
      [bought.status, bought.body.state, bought.body.expiresAt],
      [200, "active", soon],
      "bought, with the store's own end",
    );
    same(await isMember(account), true, "a member");

    play.get(token)!.expiryTime = inDays(30);
    same((await storePush(token)).body.refreshed, 1, "the renewal arrives");
    same([rows[0].state, rows[0].expires_at], ["active", end], "renewed");
    const restored = await sendsPurchase(account, token);
    same(
      [restored.status, restored.body.state, restored.body.expiresAt],
      [200, "active", end],
      "restored, never longer than the grant",
    );

    play.get(token)!.state = "SUBSCRIPTION_STATE_EXPIRED";
    play.get(token)!.expiryTime = inDays(-1);
    same((await storePush(token)).body.refreshed, 1, "the refund arrives");
    same(rights(), [[account.id, token, "expired"]], "the test right ended");
  },
);

testJourney(
  "a test trial of the review account does not use up its real trial",
  async () => {
    const account = await signUp();
    reviewer(account);
    const token = testBuys(account, "ostinato_motion_plus");
    play.get(token)!.trial = true;
    same(
      (await sendsPurchase(account, token, "ostinato_motion_plus")).status,
      200,
      "bought",
    );
    same((await storePush(token)).body.refreshed, 1, "push");
    same(ledger, [], "nothing in the trial ledger");
  },
);

testJourney("the test right ends with the grant", async () => {
  for (const ending of ["over", "withdrawn"]) {
    for (const trigger of ["check", "push", "restore"]) {
      reset();
      const label = `${ending}, ${trigger}`;
      const account = await signUp();
      reviewer(account);
      const token = testBuys(account);
      same((await sendsPurchase(account, token)).status, 200, label);
      if (ending === "over") grants.set(account.id, inDays(-1));
      else grants.delete(account.id);
      letTimePass();
      // The store still says "active" and has renewed it for a month.
      play.get(token)!.expiryTime = inDays(30);
      if (trigger === "push") {
        same((await storePush(token)).status, 200, `${label}: push`);
        same(rights()[0][2], "revoked", `${label}: ended`);
      } else if (trigger === "restore") {
        same(await sendsPurchase(account, token), NOT_VERIFIED, label);
      }
      same(await isMember(account), false, `${label}: not a member`);
      same(rights()[0][2], "revoked", `${label}: the stored right ended`);
      letTimePass();
      same(await isMember(account), false, `${label}: and stays so`);
      same(unexpected, [], `${label}: only known calls`);
    }
  }
});

testJourney(
  "a test purchase does not touch a real right; a real purchase replaces a test one",
  async () => {
    const account = await signUp();
    const real = buys(account);
    await ownerBuys(account, real);
    const before = JSON.stringify(rows);
    const test = testBuys(account);
    same(await sendsPurchase(account, test), NOT_VERIFIED, "no grant");
    same(JSON.stringify(rows), before, "the real right, untouched");

    reviewer(account);
    same((await sendsPurchase(account, test)).status, 200, "with a grant");
    same(rights(), [[account.id, real, "active"]], "the real right stays");
    grants.delete(account.id);
    letTimePass();
    same(await isMember(account), true, "paid, so a member after the review");
    same(rights(), [[account.id, real, "active"]], "by the real purchase");

    const other = await signUp();
    reviewer(other);
    const tried = testBuys(other);
    same((await sendsPurchase(other, tried)).status, 200, "tried");
    grants.delete(other.id);
    const paid = buys(other);
    same((await sendsPurchase(other, paid)).status, 200, "then paid");
    same(rights()[1], [other.id, paid, "active"], "the real one counts");
    letTimePass();
    same(await isMember(other), true, "a member");
  },
);

testJourney(
  "a test purchase of a deleted account is no way in for an ordinary account",
  async () => {
    const old = await signUp();
    const token = testBuys(old);
    await deletesAccount(old);
    const person = await signUp();
    same(await sendsPurchase(person, token), NOT_VERIFIED, "restore");
    same(rights(), [], "no right");
    const account = await signUp();
    reviewer(account);
    same((await sendsPurchase(account, token)).status, 200, "in review");
    grants.delete(account.id);
    letTimePass();
    same(await isMember(account), false, "ends with the grant");
  },
);

testJourney(
  "when the grant cannot be read there is no verdict and nothing changes",
  async () => {
    const account = await signUp();
    reviewer(account);
    const token = testBuys(account);
    const unavailable = {
      status: 503,
      body: { error: "verification_write_failed" },
    };
    grantFault = true;
    same(await sendsPurchase(account, token), unavailable, "purchase");
    same(rights(), [], "nothing written");
    grantFault = false;
    same((await sendsPurchase(account, token)).status, 200, "later");
    const before = JSON.stringify(rows);
    grantFault = true;
    same((await storePush(token)).status, 503, "the store repeats the push");
    same(JSON.stringify(rows), before, "unchanged");

    // A real purchase never depends on the grant.
    grantReads = 0;
    const buyer = await signUp();
    const real = buys(buyer);
    same((await sendsPurchase(buyer, real)).status, 200, "a real purchase");
    same((await storePush(real)).body.refreshed, 1, "and its push");
    same(grantReads, 0, "no grant is read for it");
  },
);

// ------------------------------- O2-052: two purchases of the same account
const ENDED = "SUBSCRIPTION_STATE_EXPIRED";

function ends(token: string) {
  play.get(token)!.state = ENDED;
  play.get(token)!.expiryTime = inDays(-1);
}

journey(
  "an old, ended purchase that arrives again does not take the newer right away",
  async () => {
    const owner = await signUp();
    const old = buys(owner);
    same((await sendsPurchase(owner, old)).status, 200, "the first purchase");
    ends(old);
    const newer = buys(owner);
    same((await sendsPurchase(owner, newer)).status, 200, "subscribed again");
    const right = () => rows.map(({ verified_at: _, ...stored }) => stored);
    const before = JSON.stringify(right());
    const seen = await sendsPurchase(owner, old);
    same([seen.status, seen.body.state], [200, "expired"], "same answer");
    same(JSON.stringify(right()), before, "the newer right, untouched");
    same(await isMember(owner), true, "still a member");
    same((await storePush(newer)).body.refreshed, 1, "pushes still arrive");
  },
);

journey(
  "restoring a deleted account's ended purchase does not take an own right away",
  async () => {
    const gone = await signUp();
    const old = buys(gone);
    await deletesAccount(gone);
    ends(old);
    const owner = await signUp();
    const own = buys(owner);
    await ownerBuys(owner, own);
    same((await sendsPurchase(owner, old)).status, 200, "restore");
    same(rights(), [[owner.id, own, "active"]], "the own right stays");
    same(await isMember(owner), true, "still a member");
  },
);

journey(
  "of two running purchases the one the store lets run longer stays",
  async () => {
    for (const longerFirst of [true, false]) {
      reset();
      const label = longerFirst ? "longer first" : "longer second";
      const owner = await signUp();
      const [first, second] = [buys(owner), buys(owner)];
      const longer = longerFirst ? first : second;
      play.get(longer)!.expiryTime = inDays(20);
      for (const token of [first, second, first, second]) {
        const seen = await sendsPurchase(owner, token);
        same([seen.status, seen.body.state], [200, "active"], label);
      }
      same(rights(), [[owner.id, longer, "active"]], label);
      same(unexpected, [], `${label}: only known calls`);
    }
  },
);

journey(
  "a stored right that has ended at the store meanwhile gives way",
  async () => {
    const owner = await signUp();
    const old = buys(owner);
    play.get(old)!.expiryTime = inDays(300);
    await ownerBuys(owner, old);
    play.delete(old); // refunded; the push never came
    const newer = buys(owner);
    same((await sendsPurchase(owner, newer)).status, 200, "bought again");
    same(rights(), [[owner.id, newer, "active"]], "the paid one counts");
  },
);

journey(
  "two purchases checked at the same moment: the better one is stored",
  async () => {
    for (const lateIsNewer of [true, false]) {
      reset();
      const owner = await signUp();
      const old = buys(owner);
      ends(old);
      const newer = buys(owner);
      const [late, quick] = lateIsNewer ? [newer, old] : [old, newer];
      const label = lateIsNewer ? "newer late" : "old late";
      rowsRead = async () => {
        same((await sendsPurchase(owner, quick)).status, 200, label);
      };
      same((await sendsPurchase(owner, late)).status, 200, `${label}: sent`);
      same(rowsRead, null, `${label}: both met`);
      same(rights(), [[owner.id, newer, "active"]], label);
      same(unexpected, [], `${label}: only known calls`);
    }
  },
);

function stored(token: string, values: Row) {
  Object.assign(
    rows.find((row) => row.original_transaction_id === token)!,
    values,
  );
}

const aMinuteAgo = () => new Date(Date.now() - 60_000).toISOString();

journey(
  "a renewing purchase comes before a canceled one that ends later",
  async () => {
    for (const canceledFirst of [true, false]) {
      reset();
      const label = canceledFirst ? "canceled first" : "canceled second";
      const owner = await signUp();
      const canceled = buys(owner);
      play.get(canceled)!.state = "SUBSCRIPTION_STATE_CANCELED";
      play.get(canceled)!.expiryTime = inDays(60);
      const renews = buys(owner);
      play.get(renews)!.expiryTime = inDays(30);
      const order = canceledFirst ? [canceled, renews] : [renews, canceled];
      for (const token of [...order, ...order]) {
        same((await sendsPurchase(owner, token)).status, 200, label);
      }
      same(rights(), [[owner.id, renews, "active"]], label);
    }
  },
);

journey(
  "a right the store has renewed unseen is not taken for an ended one",
  async () => {
    const owner = await signUp();
    const old = buys(owner);
    ends(old);
    const paid = buys(owner);
    await ownerBuys(owner, paid);
    stored(paid, { expires_at: aMinuteAgo() });
    play.get(paid)!.expiryTime = inDays(30);
    same((await sendsPurchase(owner, old)).status, 200, "the old one again");
    same(rights(), [[owner.id, paid, "active"]], "the renewed one stays");
    letTimePass();
    same(await isMember(owner), true, "still a member");
  },
);

journey(
  "a right on hold is not given up for an ended purchase",
  async () => {
    const owner = await signUp();
    const old = buys(owner);
    ends(old);
    const paid = buys(owner);
    await ownerBuys(owner, paid);
    play.get(paid)!.state = "SUBSCRIPTION_STATE_ON_HOLD";
    await storePush(paid);
    same((await sendsPurchase(owner, old)).status, 200, "the old one again");
    same(rights(), [[owner.id, paid, "expired"]], "the one on hold stays");
    play.get(paid)!.state = "SUBSCRIPTION_STATE_ACTIVE";
    play.get(paid)!.expiryTime = inDays(30);
    same((await storePush(paid)).body.refreshed, 1, "paid again");
    letTimePass();
    same(await isMember(owner), true, "a member again");
  },
);

journey(
  "a payment that arrives between the look and the write is not overwritten",
  async () => {
    const owner = await signUp();
    const paid = buys(owner);
    await ownerBuys(owner, paid);
    play.get(paid)!.state = "SUBSCRIPTION_STATE_ON_HOLD";
    await storePush(paid);
    const other = buys(owner);
    play.get(other)!.state = "SUBSCRIPTION_STATE_ON_HOLD";
    // The first look sees "on hold"; then the store reports the payment.
    rowsRead = async () => {
      play.get(paid)!.state = "SUBSCRIPTION_STATE_ACTIVE";
      play.get(paid)!.expiryTime = inDays(30);
      same((await storePush(paid)).body.refreshed, 1, "paid meanwhile");
    };
    same((await sendsPurchase(owner, other)).status, 200, "the other one");
    same(rights(), [[owner.id, paid, "active"]], "the paid one stays");
    // The same between the second look and the write.
    play.get(paid)!.state = "SUBSCRIPTION_STATE_ON_HOLD";
    await storePush(paid);
    rowsRead = () => {
      rowsRead = async () => {
        play.get(paid)!.state = "SUBSCRIPTION_STATE_ACTIVE";
        same((await storePush(paid)).body.refreshed, 1, "paid meanwhile");
      };
      return Promise.resolve();
    };
    same((await sendsPurchase(owner, other)).status, 200, "the other again");
    same(rights(), [[owner.id, paid, "active"]], "the paid one still stays");
  },
);

journey(
  "a new payment does not wait for an answer about another purchase",
  async () => {
    const owner = await signUp();
    const held = buys(owner);
    await ownerBuys(owner, held);
    play.get(held)!.state = "SUBSCRIPTION_STATE_SOMETHING_NEW";
    const old = buys(owner);
    ends(old);
    same((await sendsPurchase(owner, old)).status, 200, "an ended one");
    same(rights(), [[owner.id, held, "active"]], "changes nothing");
    const paid = buys(owner);
    play.get(paid)!.expiryTime = inDays(5);
    same((await sendsPurchase(owner, paid)).status, 200, "paid just now");
    same(rights(), [[owner.id, paid, "active"]], "counts at once");
  },
);

journey(
  "a purchase whose row is taken over during its own check is weighed again",
  async () => {
    const owner = await signUp();
    const longer = buys(owner);
    play.get(longer)!.expiryTime = inDays(60);
    await ownerBuys(owner, longer);
    const other = buys(owner);
    // Right after its row was seen, another purchase of the product stands
    // there (a parallel request that did not know the longer one).
    rowSeen = () => {
      stored(longer, { original_transaction_id: other });
      return Promise.resolve();
    };
    same((await sendsPurchase(owner, longer)).status, 200, "sent again");
    same(rowSeen, null, "both met");
    same(rights(), [[owner.id, longer, "active"]], "the longer one stays");
  },
);

testJourney(
  "a real purchase does not wait for the grant of a test one",
  async () => {
    const account = await signUp();
    reviewer(account);
    same((await sendsPurchase(account, testBuys(account))).status, 200, "test");
    grantFault = true;
    const paid = buys(account);
    same((await sendsPurchase(account, paid)).status, 200, "paid");
    same(rights(), [[account.id, paid, "active"]], "the paid one counts");
  },
);

journey(
  "without an answer about a longer right a canceled purchase does not replace it",
  async () => {
    const owner = await signUp();
    const long = buys(owner);
    play.get(long)!.expiryTime = inDays(300);
    await ownerBuys(owner, long);
    play.get(long)!.state = "SUBSCRIPTION_STATE_SOMETHING_NEW";
    const short = buys(owner);
    play.get(short)!.state = "SUBSCRIPTION_STATE_CANCELED";
    play.get(short)!.expiryTime = inDays(2);
    same((await sendsPurchase(owner, short)).status, 200, "the short one");
    same(rights(), [[owner.id, long, "active"]], "the long one stays");
  },
);

testJourney(
  "a purchase of an earlier review does not keep the next reviewer out",
  async () => {
    const account = await signUp();
    reviewer(account);
    const earlier = testBuys(account);
    same((await sendsPurchase(account, earlier)).status, 200, "last review");
    stored(earlier, { state: "expired", expires_at: inDays(-70) });
    play.get(earlier)!.state = "SUBSCRIPTION_STATE_SOMETHING_NEW";
    const next = testBuys(account);
    same((await sendsPurchase(account, next)).status, 200, "this review");
    same(rights(), [[account.id, next, "active"]], "it counts");
  },
);

testJourney(
  "a test purchase never takes the place of a paid right",
  async () => {
    const account = await signUp();
    const paid = buys(account);
    await ownerBuys(account, paid);
    reviewer(account);
    const test = testBuys(account);
    // Renewed at the store, not seen here yet.
    stored(paid, { expires_at: aMinuteAgo() });
    play.get(paid)!.expiryTime = inDays(30);
    same((await sendsPurchase(account, test)).status, 200, "tried");
    same(rights(), [[account.id, paid, "active"]], "the paid one stays");
    // The store cannot say anything about the paid one now.
    play.get(paid)!.state = "SUBSCRIPTION_STATE_SOMETHING_NEW";
    same((await sendsPurchase(account, test)).status, 503, "tried again");
    same(rights(), [[account.id, paid, "active"]], "and still stays");
    // Its payment is on hold: it may come back.
    play.get(paid)!.state = "SUBSCRIPTION_STATE_ON_HOLD";
    same((await sendsPurchase(account, test)).status, 200, "on hold");
    same(rights(), [[account.id, paid, "expired"]], "not given up either");
  },
);

testJourney("a paid purchase replaces a longer test one", async () => {
  const account = await signUp();
  reviewer(account, 60);
  const test = testBuys(account);
  play.get(test)!.expiryTime = inDays(50);
  same((await sendsPurchase(account, test)).status, 200, "tried");
  const paid = buys(account);
  same((await sendsPurchase(account, paid)).status, 200, "paid");
  same((await sendsPurchase(account, test)).status, 200, "the test again");
  same(rights(), [[account.id, paid, "active"]], "the paid one stays");
});

// ---------------- O2-052: the right of a deleted account moves only on request
// 2.0 says with every purchase whether the person pressed "Restore purchases";
// released versions say nothing and keep their answer.
const BY_ITSELF = { restoreRequested: false };
const BUTTON = { restoreRequested: true };
const RESTORE_NEEDED: Answer = {
  status: 409,
  body: { error: "purchase_restore_required" },
};

journey(
  "a store event by itself moves nothing; the button does; repeats then pass",
  async () => {
    const old = await signUp();
    const token = buys(old);
    await ownerBuys(old, token);
    await deletesAccount(old);
    const person = await signUp();
    for (const round of ["event", "event again"]) {
      same(
        await sendsPurchase(person, token, PRODUCT, BY_ITSELF),
        RESTORE_NEEDED,
        round,
      );
      same(rights(), [], `${round}: nothing is written`);
    }
    same(await isMember(person), false, "not a member by itself");
    same(
      (await sendsPurchase(person, token, PRODUCT, BUTTON)).status,
      200,
      "the button",
    );
    same(rights(), [[person.id, token, "active"]], "moved");
    same(
      (await sendsPurchase(person, token, PRODUCT, BY_ITSELF)).status,
      200,
      "a later event of the own right needs no button",
    );
    same(await isMember(person), true, "a member");
    // Somebody else on the same phone: neither the event nor the button.
    const other = await signUp();
    for (const mark of [BY_ITSELF, BUTTON]) {
      same(await sendsPurchase(other, token, PRODUCT, mark), CONFLICT, "other");
    }
  },
);

journey(
  "an event by itself about a right with no access left is answered as ended",
  async () => {
    // Only a right that gives access can be restored with the button, so the
    // app must be able to finish the others: else the plan is never sold again.
    for (
      const [state, end, answer] of [
        ["SUBSCRIPTION_STATE_EXPIRED", -1, "expired"],
        ["SUBSCRIPTION_STATE_CANCELED", -1, "expired"],
        ["SUBSCRIPTION_STATE_ON_HOLD", -1, "expired"],
        ["SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED", 9, "revoked"],
      ] as const
    ) {
      const old = await signUp();
      const token = buys(old);
      await ownerBuys(old, token);
      await deletesAccount(old);
      const person = await signUp();
      Object.assign(play.get(token)!, { state, expiryTime: inDays(end) });
      const said = await sendsPurchase(person, token, PRODUCT, BY_ITSELF);
      same(said.status, 200, state);
      const body = said.body as Record<string, unknown>;
      same([body.userId, body.state], [person.id, answer], state);
      same(rights(), [], `${state}: nothing is written`);
      same(await isMember(person), false, `${state}: no access`);

      // It comes back: again only the button moves it.
      Object.assign(play.get(token)!, {
        state: "SUBSCRIPTION_STATE_ACTIVE",
        expiryTime: inDays(20),
      });
      same(
        await sendsPurchase(person, token, PRODUCT, BY_ITSELF),
        RESTORE_NEEDED,
        `${state}: back`,
      );
      // Paid until later although it will not renew: there is access to move.
      play.get(token)!.state = "SUBSCRIPTION_STATE_CANCELED";
      same(
        await sendsPurchase(person, token, PRODUCT, BY_ITSELF),
        RESTORE_NEEDED,
        `${state}: canceled, still paid`,
      );
      same(rights(), [], `${state}: still nothing is written`);
    }
  },
);

journey("the mark changes nothing else", async () => {
  // A released version sends no mark: the restore works as before.
  const old = await signUp();
  const token = buys(old);
  await deletesAccount(old);
  const released = await signUp();
  same((await sendsPurchase(released, token)).status, 200, "released version");

  // The own purchase needs no button.
  const buyer = await signUp();
  const own = buys(buyer);
  same(
    (await sendsPurchase(buyer, own, PRODUCT, BY_ITSELF)).status,
    200,
    "own purchase",
  );
  // The button opens no other door: a living owner, Motion+, a test purchase.
  const stranger = await signUp();
  const unrecorded = buys(buyer);
  same(
    await sendsPurchase(stranger, unrecorded, PRODUCT, BUTTON),
    NOT_VERIFIED,
    "a living buyer's purchase",
  );
  const gone = await signUp();
  const plus = buys(gone, "ostinato_motion_plus");
  const test = testBuys(gone);
  await deletesAccount(gone);
  same(
    await sendsPurchase(stranger, plus, "ostinato_motion_plus", BUTTON),
    NOT_VERIFIED,
    "Motion+",
  );
  same(
    await sendsPurchase(stranger, test, PRODUCT, BUTTON),
    NOT_VERIFIED,
    "a test purchase",
  );
  for (const odd of ["true", 1, null, {}]) {
    same(
      await sendsPurchase(buyer, own, PRODUCT, { restoreRequested: odd }),
      { status: 400, body: { error: "invalid_request" } },
      "an unreadable mark",
    );
  }
});

// ------------------------------------------------------------------- O2-051
// The shared Motion+ trial is not on offer (founder decisions 23 and 25), to a
// new account as little as to a returning person, and nothing is kept.
const MOTION_PLUS = "ostinato_motion_plus";
const TRIAL_OFFER = "MOTION_PLUS_TRIAL_OFFER";

async function trialOffered(account: Account): Promise<unknown> {
  const seen = await call(
    membershipHandler,
    "motion-check-membership",
    account.token,
    { appId: "ostinato" },
  );
  same(seen.status, 200, "membership answers");
  return seen.body.motionPlusTrialAvailable;
}

const asksAppleOffer = (account: Account) =>
  call(offerHandler, "motion-offer-eligibility", account.token, {
    appId: "ostinato",
    productId: "com.yulalab.ostinato.motionplus.monthly",
    appTransactionId: "704289572311429985",
  });

/** Runs `work` with a made-up App Store signing key. */
async function withAppleKey(work: () => Promise<void>) {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  const body = btoa(String.fromCharCode(...pkcs8));
  const env = {
    MOTION_APPLE_IAP_PRIVATE_KEY:
      `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`,
    MOTION_APPLE_IAP_KEY_ID: "TESTKEY123",
    MOTION_APPLE_IAP_ISSUER_ID: "00000000-0000-0000-0000-000000000000",
  };
  for (const [name, value] of Object.entries(env)) Deno.env.set(name, value);
  try {
    await work();
  } finally {
    for (const name of Object.keys(env)) Deno.env.delete(name);
  }
}

/** What the App Store is told: `allowIntroductoryOffer` in the signed part. */
function appleDenial(answer: Answer): unknown {
  const jws = String(answer.body.introductoryOfferEligibilityJws);
  const payload = jws.split(".")[1].replaceAll("-", "+").replaceAll("_", "/");
  return JSON.parse(atob(payload)).allowIntroductoryOffer;
}

/** One trial, then the account is deleted. */
async function usesTrialAndDeletes() {
  const old = await signUp();
  const token = buys(old, MOTION_PLUS);
  play.get(token)!.trial = true;
  same((await sendsPurchase(old, token, MOTION_PLUS)).status, 200, "trial");
  same(ledger.map((row) => row.user_id), [old.id], "recorded for the account");
  same(await trialOffered(old), false, "no second trial for the account");
  await deletesAccount(old);
}

journey(
  "a person who used the trial, deleted the account and came back is offered no new trial",
  () =>
    withAppleKey(async () => {
      await usesTrialAndDeletes();
      const fresh = await signUp();
      same(await trialOffered(fresh), false, "Google Play: no trial offer");
      const apple = await asksAppleOffer(fresh);
      same(
        [apple.status, apple.body.trialAvailable, appleDenial(apple)],
        [200, false, false],
        "App Store: no trial, and Apple is told so",
      );
    }),
  "O2-051",
);

journey(
  "nothing about the trial outlives the account, and coming back writes nothing",
  () =>
    withAppleKey(async () => {
      await usesTrialAndDeletes();
      same([ledger, rows], [[], []], "ledger and right went with the account");
      // The deletion receipt every deleted account leaves (a digest of the
      // random id) is all there is; it says nothing about a trial.
      same(receipts.size, 1, "the usual receipt, nothing else");
      const fresh = await signUp();
      await trialOffered(fresh);
      await asksAppleOffer(fresh);
      same([ledger, rows], [[], []], "asking for the offer leaves no record");
      same(receipts.size, 1, "and no second receipt");
    }),
  "O2-051",
);

journey(
  "the offer is on only for the exact setting; off, the ledger is not read",
  async () => {
    try {
      for (const value of ["", "off", "true", "1", "ON", " on"]) {
        Deno.env.set(TRIAL_OFFER, value);
        same(await trialOffered(await signUp()), false, `setting "${value}"`);
      }
      same(ledgerReads, 0, "off: not read");
      Deno.env.set(TRIAL_OFFER, "on");
      same(await trialOffered(await signUp()), true, "on");
      same(ledgerReads, 1, "on: read");
    } finally {
      Deno.env.delete(TRIAL_OFFER);
    }
  },
  "O2-051",
);

journey(
  "a trial that is already running keeps its right while the offer is off",
  async () => {
    const buyer = await signUp();
    const token = buys(buyer, MOTION_PLUS);
    play.get(token)!.trial = true;
    same((await sendsPurchase(buyer, token, MOTION_PLUS)).status, 200, "sent");
    same(await isMember(buyer), true, "a member");
    letTimePass();
    same(await isMember(buyer), true, "still one after the store is asked");
    same(ledger.map((row) => row.user_id), [buyer.id], "recorded once");
  },
  "O2-051",
);

// ------------------------------------------------------------------- O2-046
// The age rule before a NEW purchase (founder decision 15): without a stated
// age no new purchase; a stored right and "Restore purchases" are untouched,
// and a version that does not send the mark is answered as before. Built
// switched off.
const AGE_RULE = "MOTION_PURCHASE_AGE_RULE";
const AGE_NEEDED: Answer = {
  status: 409,
  body: { error: "purchase_age_required" },
};

/** What the app is told before it opens the store's payment sheet. */
async function mayBuy(account: Account): Promise<unknown> {
  const seen = await call(
    membershipHandler,
    "motion-check-membership",
    account.token,
    { appId: "ostinato", newPurchase: true },
  );
  same([seen.status, Object.keys(seen.body)], [200, ["newPurchase"]], "asked");
  return seen.body.newPurchase;
}

/** A purchase Play still waits to have acknowledged. */
function buysJustNow(account: Account, productId = PRODUCT): string {
  const token = buys(account, productId);
  play.get(token)!.pending = true;
  return token;
}

journey(
  "without a stated age a new purchase gives no right and is not acknowledged; stating it is enough",
  async () => {
    Deno.env.set(AGE_RULE, "on");
    for (const product of [PRODUCT, MOTION_PLUS]) {
      const buyer = await signUp();
      same(await mayBuy(buyer), "age_required", `${product}: told before`);
      const token = buysJustNow(buyer, product);
      play.get(token)!.trial = product === MOTION_PLUS;
      const before = [rows.length, ledger.length];
      same(
        await sendsPurchase(buyer, token, product, BY_ITSELF),
        AGE_NEEDED,
        `${product}: refused`,
      );
      same(
        [rows.length, ledger.length],
        before,
        `${product}: nothing is written`,
      );
      same(
        play.get(token)!.pending,
        true,
        `${product}: Play can pay it back`,
      );

      ages.add(buyer.id); // stated; a parent need not have answered
      same(await mayBuy(buyer), "allowed", `${product}: may buy now`);
      same(
        (await sendsPurchase(buyer, token, product, BY_ITSELF)).status,
        200,
        `${product}: the same event is accepted`,
      );
      same(play.get(token)!.pending, false, `${product}: acknowledged`);
      same(await isMember(buyer), true, `${product}: a member`);
    }
  },
  "O2-046",
);

journey(
  "a stored right stays: repeats, renewals, the refresh and a store push",
  async () => {
    const owner = await signUp();
    const token = buys(owner);
    await ownerBuys(owner, token); // before the rule was switched on
    Deno.env.set(AGE_RULE, "on");
    const renewed = new Date(Date.now() + 37 * DAY).toISOString();
    play.get(token)!.expiryTime = renewed;
    const answered = await sendsPurchase(owner, token, PRODUCT, BY_ITSELF);
    same(
      [answered.status, answered.body.expiresAt],
      [200, renewed],
      "a renewal",
    );
    letTimePass();
    same(await isMember(owner), true, "the refresh");
    same((await storePush(token)).body.refreshed, 1, "a push");
    same(rights(), [[owner.id, token, "active"]], "the right is unchanged");
    // An unanswered rule never costs a stored right either.
    ageFault = true;
    same(
      (await sendsPurchase(owner, token, PRODUCT, BY_ITSELF)).status,
      200,
      "the age cannot be read",
    );
  },
  "O2-046",
);

journey(
  "Restore stays: the own purchase and that of a deleted account",
  async () => {
    Deno.env.set(AGE_RULE, "on");
    const old = await signUp();
    const token = buys(old);
    await deletesAccount(old);
    const fresh = await signUp();
    same(
      (await sendsPurchase(fresh, token, PRODUCT, BUTTON)).status,
      200,
      "a deleted account's purchase",
    );
    const own = await signUp();
    same(
      (await sendsPurchase(own, buys(own), PRODUCT, BUTTON)).status,
      200,
      "the own purchase",
    );
    same(ageReads, 0, "no age is read");
  },
  "O2-046",
);

journey(
  "a released version gets the same answers with the rule off and on",
  async () => {
    const answers: unknown[] = [];
    for (const rule of [null, "on"]) {
      reset();
      if (rule) Deno.env.set(AGE_RULE, rule);
      const buyer = await signUp();
      const token = buysJustNow(buyer);
      play.get(token)!.expiryTime = "2099-01-01T00:00:00.000Z";
      const bought = await sendsPurchase(buyer, token); // sends no mark
      const seen = await call(
        membershipHandler,
        "motion-check-membership",
        buyer.token,
        { appId: "ostinato" }, // does not ask
      );
      same(play.get(token)!.pending, false, `${rule}: acknowledged`);
      same(ageReads, 0, `${rule}: no age is read`);
      delete bought.body.userId;
      delete bought.body.lastVerifiedAt;
      answers.push([bought, seen]);
      same(unexpected, [], `${rule}: only known calls`);
    }
    same((answers[0] as Answer[])[0].status, 200, "bought");
    same(answers[1], answers[0], "on");
  },
  "O2-046",
);

journey(
  "when the rule cannot be checked, a new purchase waits and is not refused",
  async () => {
    Deno.env.set(AGE_RULE, "on");
    const buyer = await signUp();
    ages.add(buyer.id);
    const token = buysJustNow(buyer);
    ageFault = true;
    same(await mayBuy(buyer), "unavailable", "no verdict");
    same(
      await sendsPurchase(buyer, token, PRODUCT, BY_ITSELF),
      { status: 503, body: { error: "verification_write_failed" } },
      "try again",
    );
    same([rights(), play.get(token)!.pending], [[], true], "still open");
    ageFault = false;
    same(
      (await sendsPurchase(buyer, token, PRODUCT, BY_ITSELF)).status,
      200,
      "the next try",
    );
  },
  "O2-046",
);

journey(
  "an ended purchase is settled",
  async () => {
    Deno.env.set(AGE_RULE, "on");
    const owner = await signUp();
    const ended = buys(owner);
    play.get(ended)!.state = "SUBSCRIPTION_STATE_EXPIRED";
    play.get(ended)!.expiryTime = new Date(Date.now() - DAY).toISOString();
    const answered = await sendsPurchase(owner, ended, PRODUCT, BY_ITSELF);
    same(
      [answered.status, answered.body.state],
      [200, "expired"],
      "an ended purchase gives no right, so it is not held back",
    );
  },
  "O2-046",
);

journey(
  "the rule is off unless the setting is exact, and off it reads nothing",
  async () => {
    for (const value of [null, "", "off", "true", "1", "ON", " on"]) {
      reset();
      if (value !== null) Deno.env.set(AGE_RULE, value);
      const buyer = await signUp();
      same(await mayBuy(buyer), "allowed", `"${value}": may buy`);
      const token = buysJustNow(buyer);
      same(
        (await sendsPurchase(buyer, token, PRODUCT, BY_ITSELF)).status,
        200,
        `"${value}": bought`,
      );
      same(
        [ageReads, play.get(token)!.pending],
        [0, false],
        `"${value}": nothing read, acknowledged`,
      );
      same(unexpected, [], `"${value}": only known calls`);
    }
  },
  "O2-046",
);

journey(
  "a store reviewer's account is asked like any other",
  async () => {
    Deno.env.set(AGE_RULE, "on");
    const reviewer = await signUp();
    grants.set(reviewer.id, new Date(Date.now() + DAY).toISOString());
    same(await mayBuy(reviewer), "age_required", "not stated");
    const token = testBuys(reviewer);
    same(
      await sendsPurchase(reviewer, token, PRODUCT, BY_ITSELF),
      AGE_NEEDED,
      "a purchase without it",
    );
    ages.add(reviewer.id);
    same(await mayBuy(reviewer), "allowed", "stated");
    same(
      (await sendsPurchase(reviewer, token, PRODUCT, BY_ITSELF)).status,
      200,
      "the same purchase",
    );
  },
  "O2-046",
);

journey(
  "a stored purchase Play still waits for is accepted, and the refresh acknowledges it",
  async () => {
    const owner = await signUp();
    const token = buys(owner);
    await ownerBuys(owner, token);
    play.get(token)!.pending = true; // the first acknowledgement got lost
    Deno.env.set(AGE_RULE, "on");
    same(
      (await sendsPurchase(owner, token, PRODUCT, BY_ITSELF)).status,
      200,
      "accepted",
    );
    letTimePass();
    same(await isMember(owner), true, "a member");
    same(play.get(token)!.pending, false, "acknowledged");
  },
  "O2-046",
);

journey(
  "with the rule on, the other refusals keep their answer and their order",
  async () => {
    Deno.env.set(AGE_RULE, "on");
    const owner = await signUp(); // no age stated anywhere here
    const other = await signUp();
    const token = buys(owner);
    same(
      await sendsPurchase(other, token, PRODUCT, BY_ITSELF),
      NOT_VERIFIED,
      "a living buyer's purchase without a row",
    );
    same((await sendsPurchase(owner, token)).status, 200, "a released version");
    same(
      await sendsPurchase(other, token, PRODUCT, BY_ITSELF),
      CONFLICT,
      "another person's stored purchase",
    );
    same(
      await sendsPurchase(other, testBuys(other), PRODUCT, BY_ITSELF),
      NOT_VERIFIED,
      "a test purchase without a review grant",
    );
    const gone = await signUp();
    const left = buys(gone);
    await deletesAccount(gone);
    same(
      await sendsPurchase(other, left, PRODUCT, BY_ITSELF),
      RESTORE_NEEDED,
      "a deleted account's purchase",
    );
  },
  "O2-046",
);

journey(
  "the question before a purchase does not wait for a store or another purchase",
  async () => {
    const buyer = await signUp();
    const old = buys(buyer);
    await ownerBuys(buyer, old);
    letTimePass();
    play.get(old)!.state = "SUBSCRIPTION_STATE_NEW_AND_UNKNOWN";
    playLookups = 0;
    same(await mayBuy(buyer), "allowed", "rule off");
    Deno.env.set(AGE_RULE, "on");
    ages.add(buyer.id);
    same(await mayBuy(buyer), "allowed", "rule on");
    same(playLookups, 0, "the store is not asked");
  },
  "O2-046",
);
