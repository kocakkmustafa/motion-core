// Family plan (docs/97-FAMILY-PLAN-CONTRACT.md): whole journeys through the
// production handlers (buy, invite, join, membership check, remove, leave,
// delete, restore) against a small in-memory project that keeps the rules the
// database keeps: keys, the three places, one place per person, cascades. An
// unknown address, column or filter answers 500 and makes the test red. What
// only the real database can show (two calls at the same moment) is in
// local/family_plan_local_test.ts. Only Google purchases run through the
// handlers: an Apple answer is signed by Apple.
import {
  familyPlanOf,
  inviteDigest,
  isBelowFamilyAge,
} from "../_shared/motion_family_plan.ts";
import {
  entitlementWriteFromProvider,
  familyProductIds,
  motionAppIds,
  originatingAppForStoredProduct,
  purchaseScope,
} from "../_shared/motion_purchase_claim.ts";
import {
  assertEquals as same,
  fixtureGoogleServiceAccount,
  loadHandler,
} from "./local/support.ts";

const DAY = 24 * 3600 * 1000;
const FAMILY = "ostinato_family";
const SINGLE = "ostinato_individual";

// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;
type Person = { id: string; token: string; marker: string };
type Purchase = {
  marker: string;
  productId: string;
  state: string;
  expiryTime: string;
};

let people: Person[];
let receipts: Set<string>;
let rights: Json[];
let seats: Json[];
/** Month of birth by account. */
let ages: Map<string, string>;
let restricted: Set<string>;
let play: Map<string, Purchase>;
let playDown: boolean;
let playLookups: number;
/** Addresses (end of the path) that answer with an error. */
let broken: Set<string>;
let calls: string[];
let slots: Map<string, number>;
let logs: string[];
let unexpected: string[];
/** Runs once, before the next call whose "METHOD table" is this. */
let before: [string, () => void | Promise<void>] | null;

function reset() {
  people = [];
  receipts = new Set();
  rights = [];
  seats = [];
  ages = new Map();
  restricted = new Set();
  play = new Map();
  playDown = false;
  playLookups = 0;
  broken = new Set();
  calls = [];
  slots = new Map();
  logs = [];
  unexpected = [];
  before = null;
  Deno.env.set("MOTION_FAMILY_PLAN", "on");
  Deno.env.delete("MOTION_PURCHASE_AGE_RULE");
  Deno.env.delete("MOTION_PLUS_TRIAL_OFFER");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

// ------------------------------------------------------ the in-memory project
const RIGHT = [
  "user_id",
  "app_id",
  "store",
  "product_id",
  "original_transaction_id",
  "state",
  "expires_at",
  "verified_at",
];
const SEAT = [
  "owner_user_id",
  "app_id",
  "seat",
  "seat_id",
  "label",
  "invite_digest",
  "invite_expires_at",
  "member_user_id",
  "joined_at",
];

const refusal = (code: string) =>
  Response.json({ code, message: "constraint" }, { status: 409 });
const isLive = (id: unknown) => people.some((one) => one.id === id);

function filterOf(url: URL, columns: string[]): (row: Json) => boolean {
  const tests: ((row: Json) => boolean)[] = [];
  for (const [column, raw] of url.searchParams) {
    if (
      ["select", "order", "limit", "on_conflict", "columns"].includes(column)
    ) {
      continue;
    }
    if (!columns.includes(column)) throw new Error(`column ${column}`);
    const [, op, value] = /^(\w+)\.(.*)$/.exec(raw)!;
    const time = Date.parse(value);
    const at = (row: Json) => Date.parse(row[column]);
    if (op === "eq") tests.push((row) => String(row[column]) === value);
    else if (op === "neq") tests.push((row) => String(row[column]) !== value);
    else if (op === "is" && value === "null") {
      tests.push((row) => row[column] === null);
    } else if (op === "in") {
      const wanted = value.slice(1, -1).split(",").map((one) =>
        one.replace(/^"|"$/g, "")
      );
      tests.push((row) => wanted.includes(row[column]));
    } else if (op === "gt") tests.push((row) => at(row) > time);
    else if (op === "gte") tests.push((row) => at(row) >= time);
    else if (op === "lte") tests.push((row) => at(row) <= time);
    else throw new Error(`filter ${column}=${raw}`);
  }
  return (row) => tests.every((test) => test(row));
}

/** What the database refuses about a place, other rows included. */
function seatFault(row: Json): string | null {
  const open = row.member_user_id === null && row.joined_at === null &&
    row.invite_digest !== null && row.invite_expires_at !== null;
  const joined = row.member_user_id !== null && row.joined_at !== null &&
    row.invite_digest === null && row.invite_expires_at === null;
  if (![1, 2, 3].includes(row.seat) || (!open && !joined)) return "23514";
  const others = seats.filter((one) => one !== row);
  const twice = (...columns: string[]) =>
    others.some((one) =>
      columns.every((column) =>
        row[column] !== null && one[column] === row[column]
      )
    );
  if (
    twice("owner_user_id", "app_id", "seat") || twice("seat_id") ||
    twice("invite_digest") || twice("member_user_id", "app_id")
  ) return "23505";
  return isLive(row.owner_user_id) &&
      (row.member_user_id === null || isLive(row.member_user_id))
    ? null
    : "23503";
}

function table(
  name: string,
  url: URL,
  method: string,
  prefer: string,
  body: Json,
): Response {
  const isSeats = name === "motion_family_seats";
  const columns = isSeats ? SEAT : RIGHT;
  const all = isSeats ? seats : rights;
  for (const column of Object.keys(body)) {
    if (!columns.includes(column)) throw new Error(`column ${column}`);
  }
  const matches = filterOf(url, columns);
  const picked = (rows: Json[]) => {
    const wanted = (url.searchParams.get("select") ?? "").split(",");
    if (wanted.some((column) => !columns.includes(column))) {
      throw new Error(`select ${wanted}`);
    }
    return rows.map((row) =>
      Object.fromEntries(wanted.map((column) => [column, row[column]]))
    );
  };
  const wrote = (rows: Json[]) =>
    prefer.includes("return=representation")
      ? Response.json(picked(rows))
      : new Response(null, { status: 204 });
  if (method === "GET") {
    const found = all.filter(matches);
    if (isSeats) found.sort((a, b) => a.seat - b.seat);
    return Response.json(picked(found));
  }
  if (method === "PATCH") {
    const found = all.filter(matches);
    for (const row of found) {
      const old = { ...row };
      Object.assign(row, body);
      const fault = isSeats ? seatFault(row) : null;
      if (fault) {
        Object.assign(row, old);
        return refusal(fault);
      }
    }
    return wrote(found);
  }
  if (method === "DELETE" && isSeats) {
    if ([...url.searchParams].length < 2) throw new Error("a wide delete");
    seats = seats.filter((row) => !matches(row));
    return wrote([]);
  }
  if (method !== "POST") throw new Error(method);
  if (isSeats) {
    const row = {
      member_user_id: null,
      joined_at: null,
      label: null,
      ...body,
    };
    const fault = seatFault(row);
    if (fault) return refusal(fault);
    seats.push(row);
    return wrote([row]);
  }
  if (
    rights.some((row) =>
      row.store === body.store &&
      row.original_transaction_id === body.original_transaction_id
    )
  ) return refusal("23505");
  rights.push({ ...body });
  return wrote([body]);
}

async function answer(
  url: URL,
  method: string,
  headers: Headers,
  body: Json,
): Promise<Response> {
  const path = url.pathname;
  const name = path.split("/").pop()!;
  calls.push(`${method} ${name}`);
  if (before?.[0] === `${method} ${name}`) {
    const event = before[1];
    before = null;
    await event();
  }
  if (url.hostname === "oauth2.googleapis.com") {
    return Response.json({ access_token: "fixture-access", expires_in: 3599 });
  }
  if (url.hostname === "androidpublisher.googleapis.com") {
    playLookups++;
    if (playDown) return Response.json({}, { status: 503 });
    const purchase = play.get(decodeURIComponent(name));
    if (!purchase) return new Response(null, { status: 404 });
    return Response.json({
      subscriptionState: purchase.state,
      externalAccountIdentifiers: {
        obfuscatedExternalAccountId: purchase.marker,
      },
      lineItems: [{
        productId: purchase.productId,
        expiryTime: purchase.expiryTime,
        offerDetails: { basePlanId: "monthly" },
      }],
    });
  }
  // Not 5xx: the database client would repeat the read for seconds.
  if (broken.has(name)) {
    return Response.json({ code: "XX000" }, { status: 400 });
  }
  if (path === "/auth/v1/user") {
    const token = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
    const one = people.find((person) => person.token === token);
    return one
      ? Response.json({ id: one.id, aud: "authenticated" })
      : Response.json({ code: 403, error_code: "user_not_found" }, {
        status: 403,
      });
  }
  if (headers.get("apikey") !== "fixture-server") throw new Error("not server");
  if (path.startsWith("/auth/v1/admin/users/") && method === "DELETE") {
    const gone = people.find((one) => one.id === name)!;
    people = people.filter((one) => one !== gone);
    receipts.add(gone.marker);
    rights = rights.filter((row) => row.user_id !== name);
    seats = seats.filter((row) =>
      row.owner_user_id !== name && row.member_user_id !== name
    );
    return Response.json({ id: name });
  }
  switch (name) {
    case "motion_edge_rate_slot": {
      const key = `${body.p_user_id} ${body.p_endpoint}`;
      const used = (slots.get(key) ?? 0) + 1;
      slots.set(key, used);
      return Response.json(used > body.p_limit ? body.p_window_seconds : 0);
    }
    case "motion_note_app_day":
      return new Response(null, { status: 204 });
    case "motion_marker_account_deleted":
      return Response.json(receipts.has(body.p_marker));
    case "motion_account_restricted":
      return Response.json(restricted.has(body.p_user_id));
    case "motion_age_declarations": {
      if (url.searchParams.get("select") !== "birth_year_month") {
        throw new Error("age");
      }
      const id = (url.searchParams.get("user_id") ?? "").slice(3);
      return Response.json(
        ages.has(id) ? [{ birth_year_month: ages.get(id) }] : [],
      );
    }
    case "motion_store_review_access":
      return Response.json([]);
    case "motion_entitlements":
    case "motion_family_seats":
      return table(name, url, method, headers.get("prefer") ?? "", body);
  }
  throw new Error("no such address");
}

reset();
Deno.env.set("SUPABASE_URL", "http://127.0.0.1:55321");
for (const name of ["SUPABASE_SECRET_KEYS", "SUPABASE_PUBLISHABLE_KEYS"]) {
  Deno.env.delete(name);
}
Deno.env.set("SUPABASE_ANON_KEY", "fixture-public");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-server");
Deno.env.set(
  "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
  await fixtureGoogleServiceAccount(),
);
const familyHandler = await loadHandler(
  () => import("../motion-family-plan/index.ts"),
);
const membershipHandler = await loadHandler(
  () => import("../motion-check-membership/index.ts"),
);
const purchaseHandler = await loadHandler(
  () => import("../motion-verify-purchase/index.ts"),
);
const deleteHandler = await loadHandler(
  () => import("../motion-delete-account/index.ts"),
);

function test(name: string, body: () => Promise<void>) {
  Deno.test(`family: ${name}`, async () => {
    const realFetch = globalThis.fetch;
    const realError = console.error;
    const keys = ["SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"];
    const kept = keys.map((key) => Deno.env.get(key));
    reset();
    Deno.env.set("SUPABASE_URL", "http://127.0.0.1:55321");
    Deno.env.set("SUPABASE_ANON_KEY", "fixture-public");
    Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-server");
    console.error = (line: string) => void logs.push(line);
    globalThis.fetch =
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          String(input instanceof Request ? input.url : input),
        );
        const method = init?.method ?? "GET";
        const text = typeof init?.body === "string" ? init.body : "";
        try {
          return await answer(
            url,
            method,
            new Headers(init?.headers),
            text.startsWith("{") ? JSON.parse(text) : {},
          );
        } catch (error) {
          unexpected.push(`${method} ${url}: ${(error as Error).message}`);
          return Response.json({ message: "not in the fixture" }, {
            status: 400,
          });
        }
      }) as typeof fetch;
    try {
      await body();
      same(unexpected, [], "nothing unknown was asked");
      for (const secret of [...people.map((one) => one.id), "@", "Ada"]) {
        same(logs.some((line) => line.includes(secret)), false, "a log line");
      }
    } finally {
      globalThis.fetch = realFetch;
      console.error = realError;
      Deno.env.delete("MOTION_FAMILY_PLAN");
      keys.forEach((key, i) =>
        kept[i] === undefined
          ? Deno.env.delete(key)
          : Deno.env.set(key, kept[i]!)
      );
    }
  });
}

// -------------------------------------------------------------------- people
async function signUp(age = true): Promise<Person> {
  const id = crypto.randomUUID();
  const one = { id, token: `session-${id}`, marker: await sha256Hex(id) };
  people.push(one);
  if (age) ages.set(id, "1990-05");
  return one;
}

const bornYearsAgo = (years: number) =>
  `${new Date().getUTCFullYear() - years}-01`;

type Seen = { status: number; body: Json; headers: Headers };

async function call(
  handler: (request: Request) => Promise<Response>,
  person: Person | null,
  body: unknown,
  method = "POST",
): Promise<Seen> {
  const response = await handler(
    new Request("http://127.0.0.1/", {
      method,
      headers: person ? { Authorization: `Bearer ${person.token}` } : {},
      ...(method === "GET"
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }),
  );
  return {
    status: response.status,
    body: await response.json(),
    headers: response.headers,
  };
}

const act = (person: Person, action: string, extra: Json = {}) =>
  call(familyHandler, person, {
    action,
    appId: "ostinato",
    expectedUserId: person.id,
    ...extra,
  });

async function buys(person: Person, productId = FAMILY): Promise<string> {
  const token = `play-${crypto.randomUUID()}`;
  play.set(token, {
    marker: person.marker,
    productId,
    state: "SUBSCRIPTION_STATE_ACTIVE",
    expiryTime: new Date(Date.now() + 30 * DAY).toISOString(),
  });
  const seen = await sends(person, token);
  same(seen.status, 200, "the purchase is verified");
  return token;
}

const sends = (person: Person, token: string, extra: Json = {}) =>
  call(purchaseHandler, person, {
    store: "google",
    originatingAppId: "ostinato",
    productId: play.get(token)!.productId,
    verificationData: token,
    ...extra,
  });

async function checks(person: Person, appId = "ostinato"): Promise<Seen> {
  return await call(membershipHandler, person, { appId });
}

async function hasAccess(person: Person): Promise<boolean> {
  const seen = await checks(person);
  same(seen.status, 200, "membership answers");
  return seen.body.active;
}

async function refused(
  work: Promise<Seen>,
  status: number,
  error: string,
  label = error,
) {
  const seen = await work;
  same([seen.status, seen.body], [status, { error }], label);
}

async function codeFrom(owner: Person, label?: string): Promise<string> {
  const seen = await act(owner, "invite", label ? { label } : {});
  same(seen.status, 200, "invited");
  return seen.body.invite.code;
}

async function joins(owner: Person, label?: string): Promise<Person> {
  const person = await signUp();
  const seen = await act(person, "join", {
    code: await codeFrom(owner, label),
  });
  same(seen.status, 200, "joined");
  return person;
}

/** Old enough that the store is asked again. */
function letTimePass() {
  for (const row of rights) {
    row.verified_at = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  }
}

// ------------------------------------------------------------------- journeys
test("four people have access, each on their own account, and a fifth has none", async () => {
  const owner = await signUp();
  await buys(owner);
  const members = [
    await joins(owner, "  Ada  "),
    await joins(owner),
    await joins(owner),
  ];
  for (const one of [owner, ...members]) {
    same(await hasAccess(one), true, "access");
  }
  same((await checks(members[0])).body, {
    active: true,
    anyActive: true,
    motionPlusTrialAvailable: false,
    familyMember: true,
  }, "the member's answer");
  same("familyMember" in (await checks(owner)).body, false, "the owner's");
  await refused(act(owner, "invite"), 409, "places_full");
  const fifth = await signUp();
  same(await hasAccess(fifth), false, "the fifth");
  same(
    rights.map((row) => [row.user_id, row.product_id]),
    [[owner.id, FAMILY]],
    "the only right is the owner's",
  );

  const { status } = (await act(owner, "status")).body;
  same(status.plan.active, true, "plan");
  same(
    status.plan.validUntil,
    new Date(rights[0].expires_at).toISOString(),
    "paid until",
  );
  same(status.plan.places, 3, "places");
  same(
    status.plan.members.map((one: Json) => [one.state, one.label]),
    [["joined", "Ada"], ["joined", null], ["joined", null]],
    "the places",
  );
  same(status.membership, null, "the owner is no member");
  const text = JSON.stringify(status);
  for (const one of members) {
    same(text.includes(one.id), false, "no account id of a member");
  }
  const seen = (await act(members[0], "status")).body.status;
  same([seen.plan, seen.membership.active], [null, true], "the member's view");
  same(JSON.stringify(seen).includes(owner.id), false, "no id of the owner");
});

test("a code works once, also typed by hand, and only as a digest in the store", async () => {
  const owner = await signUp();
  await buys(owner);
  const code = await codeFrom(owner);
  same(
    /^([0-9A-HJKMNP-TV-Z]{4}-){2}[0-9A-HJKMNP-TV-Z]{4}$/.test(code),
    true,
    code,
  );
  same(JSON.stringify(seats).includes(code), false, "not stored");
  same(seats[0].invite_digest, await inviteDigest(code), "its digest is");
  const ada = await signUp();
  const typed = ` ${code.toLowerCase().replaceAll("-", " ")} `
    .replaceAll("0", "o").replaceAll("1", "l");
  same((await act(ada, "join", { code: typed })).status, 200, "joined");
  await refused(act(ada, "join", { code }), 409, "already_member", "again");
  await refused(
    act(await signUp(), "join", { code }),
    404,
    "invite_not_found",
    "used",
  );
  for (
    const wrong of ["", "0000-0000-0000", "UUUU-UUUU-UUUU", "x".repeat(60)]
  ) {
    await refused(
      act(await signUp(), "join", { code: wrong }),
      404,
      "invite_not_found",
      wrong,
    );
  }
});

test("a removed member loses access at once and the code stays used", async () => {
  const owner = await signUp();
  await buys(owner);
  const ada = await joins(owner, "Ada");
  const ben = await joins(owner);
  const [first] = (await act(owner, "status")).body.status.plan.members;
  // Somebody else cannot remove it.
  const stranger = await signUp();
  await buys(stranger);
  await act(stranger, "remove", { seatId: first.seatId });
  await act(ben, "remove", { seatId: first.seatId });
  same(await hasAccess(ada), true, "only the owner removes");
  const seen = await act(owner, "remove", { seatId: first.seatId });
  same(
    [seen.status, seen.body.status.plan.members.length],
    [200, 1],
    "removed",
  );
  same(await hasAccess(ada), false, "no access");
  same(await hasAccess(ben), true, "the other stays");
  same((await act(ada, "status")).body.status.membership, null, "no place");
  same(
    (await act(owner, "remove", { seatId: first.seatId })).status,
    200,
    "again is fine",
  );
  same(
    (await act(ada, "join", { code: await codeFrom(owner) })).status,
    200,
    "a new invitation brings them back",
  );
});

test("an invitation taken back or run out is worth nothing and frees its place", async () => {
  const owner = await signUp();
  await buys(owner);
  const first = await act(owner, "invite");
  await act(owner, "remove", { seatId: first.body.invite.seatId });
  const ada = await signUp();
  await refused(
    act(ada, "join", { code: first.body.invite.code }),
    404,
    "invite_not_found",
    "taken back",
  );
  const late = await codeFrom(owner);
  const [row] = seats;
  const days = (Date.parse(row.invite_expires_at) - Date.now()) / DAY;
  same(days > 6.9 && days <= 7, true, "seven days");
  row.invite_expires_at = new Date(Date.now() - 1000).toISOString();
  await refused(
    act(ada, "join", { code: late }),
    404,
    "invite_not_found",
    "run out",
  );
  same((await act(owner, "status")).body.status.plan.members, [], "not listed");
  for (let i = 0; i < 3; i++) await codeFrom(owner);
  await refused(act(owner, "invite"), 409, "places_full");
});

test("leaving frees the place; a member can neither invite nor remove", async () => {
  const owner = await signUp();
  await buys(owner);
  const ada = await joins(owner);
  await refused(act(ada, "invite"), 403, "no_family_plan");
  const seen = await act(ada, "leave");
  same([seen.status, seen.body.status.membership], [200, null], "left");
  same(await hasAccess(ada), false, "no access");
  same((await act(ada, "leave")).status, 200, "again is fine");
  same(seats, [], "the place is free");
  same(await hasAccess(owner), true, "the owner's own right stays");
});

test("a refund of the owner ends every member's access, a renewal brings it back", async () => {
  const owner = await signUp();
  const token = await buys(owner);
  const ada = await joins(owner);
  const purchase = play.get(token)!;
  purchase.state = "SUBSCRIPTION_STATE_EXPIRED";
  purchase.expiryTime = new Date(Date.now() - 1000).toISOString();
  letTimePass();
  same(await hasAccess(ada), false, "the plan ended: asked by the member");
  same(rights[0].state, "expired", "and written on the owner's right");
  const view = (await act(owner, "status")).body.status.plan;
  same(
    [view.active, view.validUntil, view.members.length],
    [false, null, 1],
    "",
  );
  same((await act(ada, "status")).body.status.membership.active, false, "");
  await refused(act(owner, "invite"), 403, "no_family_plan");

  purchase.state = "SUBSCRIPTION_STATE_ACTIVE";
  purchase.expiryTime = new Date(Date.now() + 30 * DAY).toISOString();
  letTimePass();
  same(await hasAccess(ada), true, "renewed: no new invitation needed");

  play.delete(token); // the store does not know it any more
  letTimePass();
  same(await hasAccess(ada), false, "taken back");
  same(rights[0].state, "revoked", "revoked");
  const asked = playLookups;
  same(await hasAccess(ada), false, "still");
  same(playLookups, asked, "a revoked purchase is not asked about every time");
});

test("a plan changed to an individual one is the owner's alone", async () => {
  const owner = await signUp();
  const token = await buys(owner);
  const ada = await joins(owner);
  play.get(token)!.productId = SINGLE;
  letTimePass();
  // The store says it while the member asks: the stored product is the old one.
  // A claim of another product than the one asked about is still this purchase.
  same(await hasAccess(ada), false, "the member");
  letTimePass();
  same(await hasAccess(owner), true, "the owner");
  same(rights[0].product_id, SINGLE, "the right follows the store");
  await refused(act(owner, "invite"), 403, "no_family_plan");
});

test("individual and Motion+ subscriptions open no places", async () => {
  for (const productId of [SINGLE, "ostinato_motion_plus"]) {
    const one = await signUp();
    await buys(one, productId);
    await refused(act(one, "invite"), 403, "no_family_plan", productId);
    const seen = (await act(one, "status")).body.status;
    same([seen.plan, seen.ownSubscription], [null, true], productId);
  }
  same(seats, [], "no place");
});

test("a right is not handed on: an owner's place elsewhere gives their group nothing", async () => {
  const top = await signUp();
  await buys(top);
  const middle = await signUp();
  const token = await buys(middle);
  const last = await joins(middle);
  await refused(
    act(middle, "join", { code: await codeFrom(top) }),
    409,
    "owner_cannot_join",
  );
  play.get(token)!.state = "SUBSCRIPTION_STATE_EXPIRED";
  play.get(token)!.expiryTime = new Date(Date.now() - 1000).toISOString();
  letTimePass();
  same(
    (await act(middle, "join", { code: await codeFrom(top) })).status,
    200,
    "after their own plan ended",
  );
  same(await hasAccess(middle), true, "a member now");
  same(await hasAccess(last), false, "but their group has nothing");
  await refused(act(middle, "invite"), 403, "no_family_plan");
});

test("nobody joins their own plan or an ended one, and the code stays good", async () => {
  const owner = await signUp();
  const token = await buys(owner);
  const code = await codeFrom(owner);
  await refused(act(owner, "join", { code }), 409, "owner_cannot_join");
  const purchase = play.get(token)!;
  const end = purchase.expiryTime;
  purchase.state = "SUBSCRIPTION_STATE_EXPIRED";
  purchase.expiryTime = new Date(Date.now() - 1000).toISOString();
  letTimePass();
  await refused(
    act(owner, "join", { code }),
    409,
    "owner_cannot_join",
    "ended",
  );
  const ada = await signUp();
  await refused(act(ada, "join", { code }), 409, "plan_inactive");
  purchase.state = "SUBSCRIPTION_STATE_ACTIVE";
  purchase.expiryTime = end;
  letTimePass();
  same((await act(ada, "join", { code })).status, 200, "renewed");
});

test("one place per person, and a code of two people goes to one", async () => {
  const one = await signUp();
  const two = await signUp();
  await buys(one);
  await buys(two);
  const ada = await joins(one);
  const other = await codeFrom(two);
  await refused(act(ada, "join", { code: other }), 409, "already_member");

  // The same again, decided by the database: the place appears in between.
  const ben = await signUp();
  const race = await codeFrom(one);
  before = ["PATCH motion_family_seats", async () => {
    Object.assign(
      seats.find((row) => row.invite_digest && row.owner_user_id === one.id)!,
      {
        member_user_id: ben.id,
        joined_at: new Date().toISOString(),
        invite_digest: null,
        invite_expires_at: null,
      },
    );
    await Promise.resolve();
  }];
  await refused(
    act(ben, "join", { code: other }),
    409,
    "already_member",
    "race",
  );
  const cem = await signUp();
  await refused(act(cem, "join", { code: race }), 404, "invite_not_found");

  const open = await codeFrom(one);
  before = ["PATCH motion_family_seats", () => {
    seats = seats.filter((row) => row.owner_user_id !== one.id);
  }];
  await refused(
    act(cem, "join", { code: open }),
    404,
    "invite_not_found",
    "taken back in between",
  );
});

test("two invitations at the same moment take two places, never a fourth", async () => {
  const owner = await signUp();
  await buys(owner);
  await codeFrom(owner);
  const meanwhile = (seat: number) => () =>
    void seats.push({
      ...seats[0],
      seat,
      seat_id: crypto.randomUUID(),
      invite_digest: `d${seat}`,
    });
  before = ["POST motion_family_seats", meanwhile(2)];
  await codeFrom(owner);
  same(seats.map((row) => row.seat), [1, 2, 3], "the next free one");
  seats.pop();
  before = ["POST motion_family_seats", meanwhile(3)];
  await refused(act(owner, "invite"), 409, "places_full");
});

test("age: a stated one and no open approval before inviting and joining", async () => {
  const owner = await signUp();
  await buys(owner);
  const code = await codeFrom(owner);
  const teen = await signUp(false);
  await refused(act(teen, "join", { code }), 403, "age_required");
  same((await act(teen, "status")).body.status.join, "age_required", "said");
  ages.set(teen.id, bornYearsAgo(15));
  restricted.add(teen.id);
  await refused(act(teen, "join", { code }), 403, "account_restricted");
  same((await act(teen, "status")).body.status.join, "account_restricted", "");
  restricted.delete(teen.id);
  same((await act(teen, "join", { code })).status, 200, "approved");
  same(await hasAccess(teen), true, "access");

  restricted.add(teen.id); // the approval is withdrawn
  same(await hasAccess(teen), false, "paused");
  const view = (await act(teen, "status")).body.status;
  same([view.membership.active, view.join], [false, "account_restricted"], "");
  restricted.delete(teen.id);
  same(await hasAccess(teen), true, "and back");
  restricted.add(teen.id);
  same((await act(teen, "leave")).status, 200, "leaving is always possible");

  restricted.add(owner.id);
  await refused(act(owner, "invite"), 403, "account_restricted", "the owner");
});

// `restricted` stays empty here: the database calls an account whose parent
// approved not restricted, whatever its age.
test("age: under 13 does not join, with a parent's approval either", async () => {
  const owner = await signUp();
  await buys(owner);
  const code = await codeFrom(owner);
  const child = await signUp(false);
  ages.set(child.id, bornYearsAgo(10));
  await refused(act(child, "join", { code }), 403, "account_restricted");
  same((await act(child, "status")).body.status.join, "account_restricted", "");
  same(seats[0].member_user_id, null, "the place is still free");
  same(await hasAccess(child), false, "no access");

  // A place from before the stated age was corrected gives nothing either.
  ages.set(child.id, bornYearsAgo(15));
  same((await act(child, "join", { code })).status, 200, "old enough");
  ages.set(child.id, bornYearsAgo(10));
  same(await hasAccess(child), false, "no access through the place");
  same((await act(child, "status")).body.status.membership.active, false, "");
  same((await act(child, "leave")).status, 200, "leaving is always possible");
});

test("age: under 13 does not invite, with a parent's approval either", async () => {
  const child = await signUp(false);
  ages.set(child.id, bornYearsAgo(10));
  await buys(child);
  await refused(act(child, "invite"), 403, "account_restricted");
  same(seats, [], "no place is taken");
});

test("age: 13 counts from the month after the birthday month, in UTC", () => {
  const below = (born: string, day: string) =>
    isBelowFamilyAge(born, new Date(day));
  same(below("2014-01", "2027-01-31T23:59:59Z"), true, "the birthday month");
  same(below("2014-01", "2027-02-01T00:00:00Z"), false, "the month after");
  same(below("2013-12", "2027-01-01T00:00:00Z"), false, "over the new year");
  same(below("2014-12", "2027-12-31T23:59:59Z"), true, "December");
  return Promise.resolve();
});

test("accounts that are deleted: a member, the owner, and the restore", async () => {
  const owner = await signUp();
  const token = await buys(owner);
  const ada = await joins(owner);
  const ben = await joins(owner);
  const deletes = (one: Person) =>
    call(deleteHandler, one, { confirmation: "DELETE" });
  same((await deletes(ada)).status, 200, "a member");
  same(seats.length, 1, "their place is free");
  await refused(act(ada, "status"), 401, "unauthorized");

  same((await deletes(owner)).status, 200, "the owner");
  same([seats, rights], [[], []], "the group is gone");
  same(await hasAccess(ben), false, "no plan, no access");

  const again = await signUp();
  same(
    (await sends(again, token, { restoreRequested: false })).body.error,
    "purchase_restore_required",
    "not by itself",
  );
  same(
    (await sends(again, token, { restoreRequested: true })).status,
    200,
    "the button brings the plan to the new account",
  );
  same(
    (await act(ben, "join", { code: await codeFrom(again) })).status,
    200,
    "",
  );
  letTimePass();
  same(await hasAccess(ben), true, "the restored plan carries its group");
  const other = await signUp();
  same((await sends(other, token)).status, 409, "a second owner is refused");
  same((await sends(ben, token)).status, 409, "a member too");
});

// ----------------------------------------------------- not knowing is no "no"
test("the store cannot be asked: no answer is invented, and the list still opens", async () => {
  const owner = await signUp();
  await buys(owner);
  const ada = await joins(owner);
  const code = await codeFrom(owner);
  letTimePass();
  playDown = true;
  await refused(checks(ada), 503, "store_unavailable");
  await refused(act(owner, "invite"), 503, "store_unavailable");
  await refused(
    act(await signUp(), "join", { code }),
    503,
    "store_unavailable",
  );
  const view = (await act(owner, "status")).body.status.plan;
  same(
    [view.active, view.validUntil, view.members.length],
    [null, null, 2],
    "",
  );
  same((await act(ada, "status")).body.status.membership.active, null, "");
  const [first] = view.members;
  same(
    (await act(owner, "remove", { seatId: first.seatId })).status,
    200,
    "removing needs no store",
  );
  same(await hasAccess(ada), false, "and counts");
});

test("a person's own right needs nothing of the plan; a fault of their own row does not hide it", async () => {
  const owner = await signUp();
  await buys(owner);
  const ada = await joins(owner);
  await buys(ada, SINGLE);
  same((await act(ada, "status")).body.status.ownSubscription, true, "told");
  calls = [];
  const own = await checks(ada);
  same([own.body.active, "familyMember" in own.body], [true, false], "own");
  same(calls.includes("GET motion_family_seats"), false, "no look at the plan");

  // Her own row cannot be checked, the owner's was checked just now.
  rights.find((row) => row.user_id === ada.id)!.verified_at = new Date(
    Date.now() - DAY,
  ).toISOString();
  playDown = true;
  same((await checks(ada)).body, {
    active: true,
    anyActive: true,
    motionPlusTrialAvailable: false,
    familyMember: true,
  }, "access through the plan");
});

test("a database that does not answer is 503 everywhere, with a line that names nobody", async () => {
  const owner = await signUp();
  await buys(owner);
  const ada = await joins(owner, "Ada");
  const fresh = await signUp();
  const code = await codeFrom(owner);
  for (
    const name of [
      "motion_family_seats",
      "motion_account_restricted",
      "motion_entitlements",
      "motion_age_declarations",
    ]
  ) {
    broken = new Set([name]);
    await refused(act(fresh, "status"), 503, "server_unavailable", name);
    if (name === "motion_family_seats") {
      await refused(act(fresh, "leave"), 503, "server_unavailable", name);
    } else {
      // Leaving itself went through; only the look afterwards did not.
      const left = await act(fresh, "leave");
      same([left.status, left.body], [200, { status: null }], name);
    }
    await refused(
      act(fresh, "join", { code }),
      503,
      "server_unavailable",
      name,
    );
    await refused(checks(ada), 503, "membership_unavailable", name);
  }
  broken = new Set();
  same(
    logs.every((line) =>
      Object.keys(JSON.parse(line)).join() === "event,step,code"
    ),
    true,
    "only event, step and code",
  );
  same(seats.length, 2, "nothing changed");
});

test("a change that is stored is never answered as if nothing happened", async () => {
  const owner = await signUp();
  await buys(owner);
  const ada = await signUp();
  for (
    const name of [
      "motion_age_declarations",
      "motion_account_restricted",
      "motion_entitlements",
    ]
  ) {
    /** The write goes through, and from then on this part does not answer. */
    const breaksAt = (write: string) => {
      logs = [];
      before = [`${write} motion_family_seats`, () => void broken.add(name)];
    };
    const seenOnce = (seen: Seen, label: string) => {
      broken = new Set();
      same([seen.status, seen.body.status], [200, null], `${label}: ${name}`);
      same(logs.length, 1, "one line for the operator");
      same(Object.keys(JSON.parse(logs[0])).join(), "event,step,code", "line");
    };
    breaksAt("POST");
    const invited = await act(owner, "invite");
    seenOnce(invited, "invite");
    same(seats.length, 1, "the place is taken");

    breaksAt("PATCH");
    const joined = await act(ada, "join", { code: invited.body.invite.code });
    seenOnce(joined, "join with the code of that answer");
    same(joined.body, { status: null }, "nothing else");
    same(await hasAccess(ada), true, "the place counts");
    const { status } = (await act(owner, "status")).body;
    same(status.plan.members[0].seatId, invited.body.invite.seatId, "the seat");

    breaksAt("DELETE");
    seenOnce(await act(ada, "leave"), "leave");
    same(seats, [], "left");
    await codeFrom(owner);
    breaksAt("DELETE");
    seenOnce(
      await act(owner, "remove", { seatId: seats[0].seat_id }),
      "remove",
    );
    same(seats, [], "removed");
  }
});

// ------------------------------------------------------------ the switch, form
test("switched off: no answer, and the membership check asks nothing new", async () => {
  const owner = await signUp();
  await buys(owner);
  const ada = await joins(owner);
  for (const value of ["", "true", "ON"]) {
    Deno.env.set("MOTION_FAMILY_PLAN", value);
    await refused(act(owner, "status"), 503, "family_off", value);
    calls = [];
    same((await checks(ada)).body, {
      active: false,
      anyActive: false,
      motionPlusTrialAvailable: false,
    }, "as before the family plan");
    same(
      calls.some((one) => /family|restricted/.test(one)),
      false,
      "no new question",
    );
    same(await hasAccess(owner), true, "who paid keeps the right");
  }
});

test("the other four apps have no family plan", async () => {
  const owner = await signUp();
  await buys(owner);
  const ada = await joins(owner);
  for (const appId of motionAppIds.filter((id) => id !== "ostinato")) {
    for (const store of ["apple", "google"] as const) {
      same(familyProductIds(store, appId), [], appId);
    }
    same(
      [
        purchaseScope("google", appId, `${appId}_family`, "monthly"),
        purchaseScope("apple", appId, `com.yulalab.${appId}.family.monthly`),
        originatingAppForStoredProduct("google", `${appId}_family`),
      ],
      [null, null, null],
      appId,
    );
    await refused(act(owner, "status", { appId }), 400, "invalid_request");
    calls = [];
    const seen = await checks(ada, appId);
    same(
      [seen.body.active, calls.includes("GET motion_family_seats")],
      [false, false],
      appId,
    );
  }
});

test("products: both stores, both periods, the app's own scope, nothing like them", async () => {
  const now = new Date();
  for (const period of ["monthly", "yearly"]) {
    const apple = `com.yulalab.ostinato.family.${period}`;
    same(purchaseScope("apple", "ostinato", apple), "ostinato", apple);
    same(originatingAppForStoredProduct("apple", apple), "ostinato", apple);
    same(purchaseScope("google", "ostinato", FAMILY, period), "ostinato", "");
  }
  same(originatingAppForStoredProduct("google", FAMILY), "ostinato", "google");
  for (
    const [store, app, id, plan] of [
      ["google", "ostinato", FAMILY, undefined],
      ["google", "ostinato", FAMILY, "weekly"],
      ["google", "gravita", FAMILY, "monthly"],
      ["apple", "gravita", "com.yulalab.ostinato.family.monthly", undefined],
      ["apple", "ostinato", FAMILY, undefined],
      ["apple", "ostinato", "com.yulalab.ostinato.family.weekly", undefined],
    ] as const
  ) same(purchaseScope(store, app, id, plan), null, `${app} ${id} ${plan}`);
  const id = crypto.randomUUID();
  const write = await entitlementWriteFromProvider(
    {
      store: "apple",
      originatingAppId: "ostinato",
      productId: "com.yulalab.ostinato.family.yearly",
      accountMarker: id,
      reference: "1",
      state: "active",
      expiresAt: new Date(now.getTime() + DAY).toISOString(),
    },
    id,
    now,
  );
  same(
    [write?.app_id, write?.state],
    ["ostinato", "active"],
    "the owner's row",
  );
});

test("the plan is judged by the asked account's own family rows only", async () => {
  const owner = await signUp();
  const asked: string[] = [];
  const row = {
    user_id: "somebody-else",
    app_id: "ostinato",
    store: "google",
    product_id: FAMILY,
    original_transaction_id: "t",
    state: "active",
    expires_at: new Date(Date.now() + DAY).toISOString(),
    verified_at: new Date().toISOString(),
  };
  const query: Json = new Proxy({}, {
    get: (_, name) =>
      name === "then"
        ? (done: (value: unknown) => void) => done({ data: [row], error: null })
        : (...args: unknown[]) => {
          asked.push(`${String(name)} ${args.join()}`);
          return query;
        },
  });
  const plan = await familyPlanOf(
    // deno-lint-ignore no-explicit-any
    { from: () => query } as any,
    owner.id,
    "ostinato",
    new Date(),
  );
  same(
    plan,
    { kind: "inactive", known: false },
    "a foreign row counts nothing",
  );
  same(asked.includes(`eq user_id,${owner.id}`), true, "asked for the owner");
});

test("requests out of form, a changed account, and answers nobody may keep", async () => {
  const one = await signUp();
  const good = { action: "status", appId: "ostinato", expectedUserId: one.id };
  const wrong: unknown[] = [
    "",
    "[]",
    "null",
    "{",
    { ...good, action: "constructor" },
    { ...good, action: 1 },
    { ...good, appId: "motion_plus" },
    { ...good, more: 1 },
    { ...good, code: "x" },
    { ...good, expectedUserId: undefined },
    { ...good, action: "remove" },
    { ...good, action: "remove", seatId: "1" },
    { ...good, action: "join" },
    { ...good, action: "join", code: "x".repeat(61) },
    { ...good, action: "invite", label: "" },
    { ...good, action: "invite", label: "  " },
    { ...good, action: "invite", label: null },
    { ...good, action: "invite", label: "a".repeat(41) },
    { ...good, action: "invite", label: "a\u0000b" },
    { ...good, action: "invite", label: "a\ud800" },
  ];
  for (const body of wrong) {
    slots = new Map();
    await refused(
      call(familyHandler, one, body),
      400,
      "invalid_request",
      JSON.stringify(body),
    );
  }
  await refused(
    act(one, "leave", { expectedUserId: crypto.randomUUID() }),
    409,
    "account_changed",
  );
  await refused(
    call(familyHandler, one, `"${"x".repeat(1100)}"`),
    413,
    "payload_too_large",
  );
  await refused(call(familyHandler, null, good), 401, "unauthorized");
  await refused(
    call(familyHandler, { ...one, token: "nobody" }, good),
    401,
    "unauthorized",
  );
  await refused(
    call(familyHandler, one, good, "GET"),
    405,
    "method_not_allowed",
  );
  const seen = await act(one, "status");
  same(seen.headers.get("Cache-Control"), "no-store", "not kept");
  same(seen.body, {
    status: {
      plan: null,
      membership: null,
      join: "allowed",
      ownSubscription: false,
    },
  }, "an account without any of it");
  await buys(one);
  const label = "\u{1F3B8}".repeat(40);
  const invited = await act(one, "invite", { label });
  same(invited.body.status.plan.members[0].label, label, "40 characters");
});

test("limits: guessing codes, handing places round, and too many calls", async () => {
  const owner = await signUp();
  await buys(owner);
  const ada = await signUp();
  for (let i = 0; i < 10; i++) {
    await refused(
      act(ada, "join", { code: "0000-0000-0000" }),
      404,
      "invite_not_found",
    );
  }
  const code = await codeFrom(owner);
  const late = await act(ada, "join", { code });
  same(
    [late.status, late.body.error, late.headers.get("Retry-After")],
    [429, "rate_limited", "3600"],
    "a good code after ten wrong ones",
  );
  for (let i = 1; i < 10; i++) {
    for (const row of [...seats]) {
      await act(owner, "remove", { seatId: row.seat_id });
    }
    await codeFrom(owner);
  }
  const eleventh = await act(owner, "invite");
  same(
    [eleventh.status, eleventh.headers.get("Retry-After")],
    [429, "86400"],
    "",
  );
  // A full plan is said before a try is counted.
  const busy = await signUp();
  await buys(busy);
  for (let i = 0; i < 3; i++) await codeFrom(busy);
  for (let i = 0; i < 10; i++) {
    await refused(act(busy, "invite"), 409, "places_full");
  }
  for (let i = 0; i < 60; i++) {
    same((await act(ada, "status")).status, i < 49 ? 200 : 429, `call ${i}`);
  }
});
