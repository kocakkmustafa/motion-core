// Exercise the production consent handler with a fixture transport; no remote
// accounts. Mail goes over real SMTP to a loopback fake server (plain text is
// allowed only towards loopback). The parent address never reaches storage.
import {
  consentEmail,
  consentLocales,
} from "../_shared/motion_consent_copy.ts";
import {
  deviceConsentEmail,
  deviceConsentLocales,
} from "../_shared/motion_device_consent_copy.ts";
import {
  consentNotices,
  type NoticeMode,
} from "../_shared/motion_consent_notice.ts";
import { deviceConsentDrafts } from "../_shared/motion_device_consent_drafts.ts";
import { FakeSmtp } from "./fake_smtp.ts";
import {
  countedAddress,
  readParentKeys,
} from "../_shared/motion_parent_address.ts";

const teen = "00000000-0000-4000-8000-000000000003";
const TEEN_EMAIL = "teen@example.invalid";
// What Auth answers as the account's own address (O2-056).
let teenEmail = TEEN_EMAIL;
let handler: (request: Request) => Promise<Response>;
let restricted = true;
// O2-057: what motion_account_needs_parent answers; "fault" is an outage.
let needsParent: boolean | "fault" = true;
let needsParentAsked: string[] = [];
const smtp = new FakeSmtp();
const mails = smtp.mails;
let upserts: Record<string, unknown>[] = [];
let updates: Record<string, unknown>[] = [];
let deleted: string[] = [];
let stored: Record<string, unknown> | null = null;
let deviceRows: Record<string, unknown>[] = [];
let decisions: Record<string, unknown>[] = [];
let counters = new Map<string, number>();
let onSlot: (() => void) | undefined;
let authCalls = 0;
let onDevicePatch: (() => void) | undefined;
let releaseDays: unknown[] = [];
let claimCalls: Record<string, unknown>[] = [];
let unclaimCalls: Record<string, unknown>[] = [];
let purgeCalls: string[] = [];
let deleteCalls: string[] = [];
let claimFault = false;
let claimAnswer: string | null = null;
let readFault = false;
let slotFault: string | null = null;
let unclaimFault = 0;
// O2-042: number of coming calls on one parent counter (carry or forget) that
// fail.
let counterFaults = 0;
// Runs right after the claim mirror wrote the row: lets a test play "someone
// else changed the row while the mail was being sent".
let onClaim: (() => void) | undefined;
// O2-041: runs once, right before a guarded update of the account row; the
// other two make the Auth delete or the reads of the device table fail.
let onAccountPatch: (() => void) | undefined;
let accountDeleteFault = false;
// Runs once, while the Auth delete is under way.
let onAccountDelete: (() => void) | undefined;
let deviceReadFault = false;
// Number of coming account row updates that fail, after `patchFaultAfter`.
let patchFaults = 0;
let patchFaultAfter = 0;

// PostgREST filters of the fixture: eq.<v> and gte.<v> on any column.
function matches(row: Record<string, unknown>, url: string): boolean {
  for (const [key, raw] of new URL(url).searchParams) {
    if (raw.startsWith("eq.")) {
      if (String(row[key]) !== raw.slice(3)) return false;
    } else if (raw.startsWith("gte.")) {
      if (!(String(row[key]) >= raw.slice(4))) return false;
    }
  }
  return true;
}

// Slot keys of one request_device call (OST-188, v2): the edge computes the
// address key (HMAC) and the global key (`g:<UTC day>`, the SAME counter the
// 13+ request path takes); the SQL only checks their shape.
function slotKeysOf(body: Record<string, unknown>): string[] {
  return [
    `p:${body.p_parent_digest}`,
    `d:${body.p_device_digest}`,
    ...(body.p_address_key ? [String(body.p_address_key)] : []),
    String(body.p_global_key),
  ];
}

// Mirrors the shape checks of motion_consent_slot_keys_v2 (SQLSTATE 22023).
function badV2Keys(body: Record<string, unknown>): boolean {
  const address = body.p_address_key;
  const global = body.p_global_key;
  return (address !== null && address !== undefined &&
    !/^i:[0-9a-f]{64}$/.test(String(address))) ||
    global !== `g:${body.p_day}`;
}

// Mirrors the state-guarded upsert of the SQL claim.
function claimDeviceRow(body: Record<string, unknown>): string {
  const row = deviceRows.find((r) =>
    r.device_token_digest === body.p_device_digest
  );
  const fresh = {
    status: "pending",
    method: "email_link",
    parent_email_digest: body.p_parent_digest,
    link_digest: body.p_link_digest,
    locale: body.p_locale,
    expires_at: body.p_expires_at,
    requested_at: new Date().toISOString(),
    decided_at: null,
  };
  if (!row) {
    deviceRows.push({
      device_token_digest: body.p_device_digest,
      created_at: new Date().toISOString(),
      requests_today: 1,
      ...fresh,
    });
    return "ok";
  }
  const staleApproval = row.status === "approved" &&
    Date.parse(String(row.created_at)) < Date.now() - 30 * 24 * 60 * 60_000;
  const lapsed = row.status === "expired" || staleApproval ||
    (row.status === "pending" &&
      (String(row.expires_at) < new Date().toISOString() ||
        Date.parse(String(row.requested_at)) <= Date.now() - 10 * 60_000));
  if (!lapsed) {
    return row.status === "pending" ? "too_soon" : String(row.status);
  }
  const restart = row.status === "expired" || staleApproval ||
    String(row.expires_at) < new Date().toISOString();
  Object.assign(row, fresh, {
    requests_today: Number(row.requests_today) + 1,
    ...(restart ? { created_at: new Date().toISOString() } : {}),
  });
  return "ok";
}

let capCalls: Record<string, unknown>[] = [];
let requestHeaders: Record<string, string> = {};

Deno.env.set("SUPABASE_URL", "http://127.0.0.1:54321");
Deno.env.set("SUPABASE_ANON_KEY", "fixture-public");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-server");
Deno.env.set("MOTION_SMTP_HOST", "127.0.0.1");
Deno.env.set("MOTION_SMTP_PORT", String(smtp.port));
Deno.env.set("MOTION_SMTP_TLS", "none");
Deno.env.set("MOTION_SMTP_USER", "consent@example.invalid");
Deno.env.set("MOTION_SMTP_PASSWORD", "fixture-app-password");
Deno.env.set("MOTION_MAIL_FROM", "Motion <no-reply@example.invalid>");
Deno.env.set("MOTION_CONSENT_PAGE_URL", "https://example.invalid/consent");
Deno.serve = ((callback: unknown) => {
  handler = callback as typeof handler;
  return {} as Deno.HttpServer;
}) as typeof Deno.serve;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = init?.method ??
    (input instanceof Request ? input.method : "GET");
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  if (url.endsWith("/auth/v1/user")) {
    authCalls++;
    return Response.json({
      id: teen,
      aud: "authenticated",
      email: teenEmail,
      created_at: "2026-10-21T00:00:00Z",
      app_metadata: {},
      user_metadata: {},
    });
  }
  if (url.includes("/auth/v1/admin/users/" + teen)) {
    if (method === "DELETE") {
      const during = onAccountDelete;
      onAccountDelete = undefined;
      during?.();
      if (accountDeleteFault) {
        return Response.json({ message: "delete fault" }, { status: 500 });
      }
      if (deleted.includes(teen)) {
        return Response.json(
          {
            code: 404,
            error_code: "user_not_found",
            msg: "User not found",
          },
          { status: 404 },
        );
      }
      deleted.push(teen);
      stored = null; // the Auth delete cascades to the consent row
      return Response.json({ id: teen });
    }
    return Response.json({
      id: teen,
      aud: "authenticated",
      email: teenEmail,
      created_at: "2026-10-21T00:00:00Z",
      app_metadata: {},
      user_metadata: {},
    });
  }
  if (url.endsWith("/rest/v1/rpc/motion_consent_mail_slot")) {
    // Mirrors the SQL: all keys or none, day keyed, never decremented.
    if (
      slotFault &&
      (body.p_keys as string[]).some((k) => k.startsWith(slotFault!))
    ) {
      return Response.json({ message: "slot fault" }, { status: 500 });
    }
    const day = body.p_day ?? new Date().toISOString().slice(0, 10);
    const keys: string[] = body.p_keys;
    if (keys.some((k) => (counters.get(`${k}|${day}`) ?? 0) >= body.p_limit)) {
      return Response.json(false);
    }
    for (const k of keys) {
      counters.set(`${k}|${day}`, (counters.get(`${k}|${day}`) ?? 0) + 1);
    }
    onSlot?.();
    return Response.json(true);
  }
  if (url.includes("/rest/v1/rpc/motion_consent_mail_slot_release")) {
    releaseDays.push(body.p_day);
    const day = body.p_day ?? new Date().toISOString().slice(0, 10);
    for (const k of body.p_keys as string[]) {
      const at = `${k}|${day}`;
      counters.set(at, Math.max((counters.get(at) ?? 0) - 1, 0));
    }
    return new Response(null, { status: 204 });
  }
  if (url.includes("/rest/v1/rpc/motion_device_consent_mail_failed_v2")) {
    // Mirrors the SQL: drop the claim of the undelivered link, give back the
    // slots on the day they were reserved, in one transaction.
    if (badV2Keys(body)) {
      return Response.json({ code: "22023" }, { status: 400 });
    }
    releaseDays.push(body.p_day);
    for (const r of deviceRows) {
      if (
        r.device_token_digest === body.p_device_digest &&
        r.link_digest === body.p_link_digest && r.status === "pending"
      ) {
        Object.assign(r, {
          status: "expired",
          link_digest: null,
          parent_email_digest: null,
        });
      }
    }
    for (const k of slotKeysOf(body)) {
      const at = `${k}|${body.p_day}`;
      counters.set(at, Math.max((counters.get(at) ?? 0) - 1, 0));
    }
    return new Response(null, { status: 204 });
  }
  if (url.includes("/rest/v1/rpc/motion_device_consent_request_capped_v2")) {
    // Mirrors the SQL: claim (state guarded) and slots in ONE transaction.
    // A refused claim reserves nothing; a refused slot rolls the claim back.
    capCalls.push(body);
    if (badV2Keys(body)) {
      return Response.json({ code: "22023" }, { status: 400 });
    }
    onSlot?.();
    const before = JSON.parse(JSON.stringify(deviceRows));
    const outcome = claimDeviceRow(body);
    if (outcome !== "ok") return Response.json(outcome);
    const limits: Record<string, number> = {
      p: body.p_parent_limit,
      d: body.p_device_limit,
      i: body.p_address_limit,
      g: body.p_global_limit,
    };
    const keys = slotKeysOf(body);
    if (
      keys.some((k) =>
        (counters.get(`${k}|${body.p_day}`) ?? 0) >= limits[k[0]]
      )
    ) {
      deviceRows = before;
      return Response.json("limit");
    }
    for (const k of keys) {
      counters.set(
        `${k}|${body.p_day}`,
        (counters.get(`${k}|${body.p_day}`) ?? 0) + 1,
      );
    }
    return Response.json("ok");
  }
  if (url.includes("/rest/v1/rpc/motion_consent_request_claim")) {
    // Mirrors the SQL (OST-053): ONE state-guarded upsert on the account row;
    // synchronous, so it is atomic like the row lock. A loser gets the reason.
    claimCalls.push(body);
    if (claimFault) {
      return Response.json({ message: "claim fault" }, { status: 500 });
    }
    if (claimAnswer !== null) return Response.json(claimAnswer);
    const utcDay = new Date().toISOString().slice(0, 10);
    const row = stored;
    const todayCount = row && row.requests_day === utcDay
      ? Number(row.requests_today ?? 0)
      : 0;
    const resendable = row !== null &&
      row.status === "pending" &&
      Date.parse(String(row.requested_at)) <= Date.now() - 10 * 60_000;
    // O2-056: a denial whose link is gone is final; one with a link is not.
    const claimable = row === null ||
      (row.status === "denied" && row.token_digest !== null) ||
      row.status === "expired" || resendable;
    if (claimable && todayCount < body.p_day_limit) {
      const fresh = {
        user_id: body.p_user_id,
        status: "pending",
        parent_email_digest: body.p_parent_digest,
        token_digest: body.p_token_digest,
        manage_digest: body.p_manage_digest,
        locale: body.p_locale,
        requested_at: new Date().toISOString(),
        expires_at: body.p_expires_at,
        decided_at: null,
        requests_today: todayCount + 1,
        requests_day: utcDay,
      };
      upserts.push(fresh);
      stored = { ...fresh };
      onClaim?.();
      return Response.json("ok");
    }
    if (row === null) return Response.json("gone");
    if (row.status === "approved") return Response.json("approved");
    if (row.status === "withdrawn") return Response.json("withdrawn");
    if (row.status === "denied" && row.token_digest === null) {
      return Response.json("denied");
    }
    if (
      row.status === "pending" && !resendable
    ) return Response.json("too_soon");
    return Response.json("daily_limit");
  }
  if (url.includes("/rest/v1/rpc/motion_consent_request_unclaim")) {
    // Mirrors the SQL: only the still pending row that carries this very link
    // digest goes back to the snapshot taken before the claim (no snapshot:
    // nothing to restore).
    unclaimCalls.push(body);
    if (unclaimFault > 0) {
      unclaimFault--;
      return Response.json({ message: "unclaim fault" }, { status: 500 });
    }
    if (
      stored !== null && stored.token_digest === body.p_token_digest &&
      stored.status === "pending"
    ) {
      if (body.p_prev) {
        stored = { ...stored, ...body.p_prev };
        upserts = upserts.filter((u) => u.token_digest !== body.p_token_digest);
      }
    }
    return new Response(null, { status: 204 });
  }
  if (
    url.includes("/rest/v1/motion_consent_mail_counters") &&
    new URL(url).searchParams.get("counter_key")?.startsWith("eq.")
  ) {
    // O2-042: one counter key, every day of it. Like the table's primary key,
    // a rename onto a row that exists is refused as a whole.
    if (counterFaults > 0) {
      counterFaults--;
      return Response.json({ message: "counter fault" }, { status: 500 });
    }
    const from = new URL(url).searchParams.get("counter_key")!.slice(3);
    const hit = [...counters].filter(([at]) => at.split("|")[0] === from);
    const renamed = (at: string) => `${body.counter_key}|${at.split("|")[1]}`;
    if (method === "PATCH" && hit.some(([at]) => counters.has(renamed(at)))) {
      return Response.json({ code: "23505", message: "duplicate" }, {
        status: 409,
      });
    }
    for (const [at, count] of hit) {
      counters.delete(at);
      if (method === "PATCH") counters.set(renamed(at), count);
    }
    return new Response(null, { status: 204 });
  }
  if (
    url.includes("/rest/v1/motion_consent_mail_counters") &&
    method === "DELETE"
  ) {
    // Best-effort retention of the day counters: only the keys of one family
    // older than the given day (counter_key=like.<family>:* and day=lt.<date>).
    const params = new URL(url).searchParams;
    const like = params.get("counter_key") ?? "";
    const before = (params.get("day") ?? "").replace(/^lt\./, "");
    purgeCalls.push(url);
    for (const at of [...counters.keys()]) {
      const [key, day] = at.split("|");
      if (/^like\.[a-z]:\*$/.test(like) && like[5] === key[0] && day < before) {
        counters.delete(at);
      }
    }
    return new Response(null, { status: 204 });
  }
  if (url.includes("/rest/v1/rpc/motion_account_needs_parent")) {
    needsParentAsked.push(String(body.p_user_id));
    return needsParent === "fault"
      ? Response.json({ message: "fault" }, { status: 500 })
      : Response.json(needsParent);
  }
  if (url.includes("/rest/v1/rpc/motion_account_restricted")) {
    return Response.json(restricted);
  }
  if (url.includes("/rest/v1/motion_device_consents")) {
    if (method === "GET") {
      if (deviceReadFault) {
        return Response.json({ message: "read fault" }, { status: 500 });
      }
      return Response.json(deviceRows.filter((r) => matches(r, url)));
    }
    if (method === "POST") {
      const at = deviceRows.findIndex((r) =>
        r.device_token_digest === body.device_token_digest
      );
      if (at >= 0) deviceRows[at] = { ...deviceRows[at], ...body };
      else deviceRows.push({ requests_today: 1, ...body });
      return new Response(null, { status: 201 });
    }
    if (method === "PATCH") {
      onDevicePatch?.();
      const hit = deviceRows.filter((r) => matches(r, url));
      for (const r of hit) Object.assign(r, body);
      return Response.json(hit);
    }
    if (method === "DELETE") {
      deviceRows = deviceRows.filter((r) => !matches(r, url));
      return new Response(null, { status: 204 });
    }
  }
  if (url.includes("/rest/v1/motion_consent_decisions") && method === "POST") {
    decisions.push(body);
    return new Response(null, { status: 201 });
  }
  if (url.includes("/rest/v1/motion_parental_consents")) {
    if (method === "GET") {
      if (readFault) {
        return Response.json({ message: "read fault" }, { status: 500 });
      }
      const match = stored && matches(stored, url) ? stored : null;
      // Like PostgREST, answer only the selected columns (OST-053: the
      // snapshot a failed mail restores must name every column it restores).
      const select = new URL(url).searchParams.get("select");
      const shaped = match && select && select !== "*"
        ? Object.fromEntries(
          select.split(",").filter((c) => c in match).map((c) => [c, match[c]]),
        )
        : match;
      // maybeSingle() reads a plain JSON array and maps [] to null.
      return Response.json(shaped ? [shaped] : []);
    }
    if (method === "POST") {
      upserts.push(body);
      stored = { ...body };
      return new Response(null, { status: 201 });
    }
    if (method === "PATCH") {
      if (patchFaultAfter > 0) patchFaultAfter--;
      else if (patchFaults > 0) {
        patchFaults--;
        return Response.json({ message: "patch fault" }, { status: 500 });
      }
      const hook = onAccountPatch;
      onAccountPatch = undefined;
      hook?.();
      updates.push(body);
      const hit = stored !== null && matches(stored, url);
      if (hit) stored = { ...stored, ...body };
      return Response.json(hit ? [stored] : []);
    }
    if (method === "DELETE") {
      // OST-053: a failed first mail removes the row its own claim created
      // (filters: user_id, token_digest and status=pending).
      deleteCalls.push(url);
      if (unclaimFault > 0) {
        unclaimFault--;
        return Response.json({ message: "delete fault" }, { status: 500 });
      }
      if (stored !== null && matches(stored, url)) {
        upserts = upserts.filter((u) =>
          u.token_digest !== stored!.token_digest
        );
        stored = null;
      }
      return new Response(null, { status: 204 });
    }
  }
  return Response.json({ message: "unexpected " + method + " " + url }, {
    status: 500,
  });
}) as typeof fetch;

await import("../motion-parental-consent/index.ts");

function reset() {
  restricted = true;
  smtp.options = {};
  mails.length = 0;
  upserts = [];
  updates = [];
  deleted = [];
  stored = null;
  deviceRows = [];
  decisions = [];
  counters = new Map();
  onSlot = undefined;
  onClaim = undefined;
  onDevicePatch = undefined;
  onAccountPatch = undefined;
  onAccountDelete = undefined;
  accountDeleteFault = false;
  deviceReadFault = false;
  patchFaults = 0;
  patchFaultAfter = 0;
  releaseDays = [];
  claimCalls = [];
  unclaimCalls = [];
  purgeCalls = [];
  deleteCalls = [];
  claimFault = false;
  claimAnswer = null;
  readFault = false;
  slotFault = null;
  unclaimFault = 0;
  capCalls = [];
  requestHeaders = {};
  Deno.env.delete("MOTION_CONSENT_IP_LIMIT");
  Deno.env.delete("MOTION_CONSENT_GLOBAL_LIMIT");
  Deno.env.delete("MOTION_CONSENT_ADDRESS_CAP");
  Deno.env.delete("MOTION_CONSENT_DIGEST_KEY");
  Deno.env.delete("MOTION_CONSENT_DIGEST_KEY_PREVIOUS");
  Deno.env.delete("MOTION_CONSENT_REFUSAL");
  Deno.env.delete("MOTION_CONSENT_NOTICE");
  Deno.env.delete("MOTION_CONSENT_WITHDRAW");
  needsParent = true;
  needsParentAsked = [];
  counterFaults = 0;
  authCalls = 0;
}

function post(body: unknown, token?: string) {
  return handler(
    new Request("http://local/motion-parental-consent", {
      method: "POST",
      headers: {
        ...requestHeaders,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

async function sha256(value: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(hash)).map((b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

// The digest the server must keep of a parent address, computed here on its
// own; without a key variable the server key signs.
async function keyed(address: string, secret = "fixture-server") {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`consent-parent-v1|${address}`),
  );
  return Array.from(new Uint8Array(mac)).map((b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

function linkToken(): string {
  const text = mails.at(-1)!.text;
  return /#token=([A-Za-z0-9_-]+)/.exec(text)![1];
}

Deno.test("request mails one link and stores only digests", async () => {
  reset();
  const response = await post(
    {
      action: "request",
      parentEmail: " Parent@Example.invalid ",
      locale: "tr",
    },
    "teen-token",
  );
  assert(response.status === 200, `status ${response.status}`);
  assert(mails.length === 1, "one mail");
  assert(mails[0].to === "<parent@example.invalid>", "normalised recipient");
  assert(mails[0].subject.includes("Yula Lab"), "localized subject");
  assert(
    mails[0].text.includes("https://example.invalid/consent#token="),
    "link in fragment",
  );
  const row = upserts[0];
  assert(
    !JSON.stringify(row).includes("parent@example.invalid"),
    "no clear parent email",
  );
  assert(
    row.parent_email_digest === await keyed("parent@example.invalid"),
    "email digest",
  );
  assert(row.token_digest === await sha256(linkToken()), "token digest");
  assert(!JSON.stringify(row).includes(linkToken()), "no clear token");
  assert(row.status === "pending", "pending");
});

Deno.test("request requires a teen bearer and a restricted account", async () => {
  reset();
  let response = await post({
    action: "request",
    parentEmail: "p@example.invalid",
  });
  assert(response.status === 401, "bearer required");
  restricted = false;
  response = await post(
    { action: "request", parentEmail: "p@example.invalid" },
    "teen-token",
  );
  assert(response.status === 409, "consent not required");
  assert(mails.length === 0 && upserts.length === 0, "nothing sent or stored");
});

Deno.test("request rejects own address, bad address and unavailable mail", async () => {
  reset();
  let response = await post(
    { action: "request", parentEmail: "teen@example.invalid" },
    "teen-token",
  );
  assert(response.status === 400, "own address");
  response = await post(
    { action: "request", parentEmail: "nope" },
    "teen-token",
  );
  assert(response.status === 400, "invalid address");
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  const { result, logged } = await capturingErrors(() =>
    post(
      { action: "request", parentEmail: "p@example.invalid" },
      "teen-token",
    )
  );
  assert(result.status === 503, "mail unavailable");
  assert(
    (await result.json()).error === "mail_unavailable",
    "same public error",
  );
  assert(upserts.length === 0, "no pending row without a delivered mail");
  assert(
    JSON.stringify(logged) === JSON.stringify([
      '{"event":"motion_consent_mail_failed","failure":"auth","stage":"auth","code":535}',
    ]),
    `auth failure line ${logged}`,
  );
});

// Every console.error line during [work]; nothing else is captured.
async function capturingErrors<T>(work: () => Promise<T>) {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => logged.push(args.join(" "));
  try {
    return { result: await work(), logged };
  } finally {
    console.error = original;
  }
}

Deno.test("mail failure lines name the class and never a secret", async () => {
  reset();
  const secrets = [
    "p@example.invalid",
    "teen@example.invalid",
    "consent@example.invalid",
    "fixture-app-password",
    "bad credentials",
    "#token=",
  ];
  const cases: [string, () => void, string][] = [
    [
      "config",
      () => Deno.env.delete("MOTION_SMTP_PASSWORD"),
      '{"event":"motion_consent_mail_failed","failure":"config","stage":"config","issue":"missing:MOTION_SMTP_PASSWORD"}',
    ],
    [
      "network",
      () => Deno.env.set("MOTION_SMTP_PORT", "1"),
      '{"event":"motion_consent_mail_failed","failure":"network","stage":"connect"}',
    ],
    [
      "recipient",
      () => smtp.options = { rcptReply: "550 5.1.1 no such user" },
      '{"event":"motion_consent_mail_failed","failure":"recipient","stage":"rcpt","code":550}',
    ],
  ];
  for (const [name, breakIt, line] of cases) {
    reset();
    breakIt();
    try {
      const { result, logged } = await capturingErrors(() =>
        post(
          { action: "request", parentEmail: "p@example.invalid" },
          "teen-token",
        )
      );
      assert(result.status === 503, `${name}: 503`);
      assert(
        (await result.json()).error === "mail_unavailable",
        `${name}: public error`,
      );
      assert(upserts.length === 0, `${name}: no row`);
      assert(
        JSON.stringify(logged) === JSON.stringify([line]),
        `${name}: ${logged}`,
      );
      for (const secret of secrets) {
        assert(!logged.join("\n").includes(secret), `${name}: ${secret}`);
      }
    } finally {
      Deno.env.set("MOTION_SMTP_PASSWORD", "fixture-app-password");
      Deno.env.set("MOTION_SMTP_PORT", String(smtp.port));
    }
  }
});

Deno.test("an app password stored with Google's spaces still logs in", async () => {
  reset();
  Deno.env.set("MOTION_SMTP_PASSWORD", " abcd efgh ijkl mnop\n");
  try {
    const { result, logged } = await capturingErrors(() =>
      post(
        { action: "request", parentEmail: "p@example.invalid" },
        "teen-token",
      )
    );
    assert(result.status === 200, "mail accepted");
    assert(logged.length === 0, "success logs nothing");
    assert(
      mails.at(-1)!.auth === "\0consent@example.invalid\0abcdefghijklmnop",
      "spaces removed before AUTH PLAIN",
    );
  } finally {
    Deno.env.set("MOTION_SMTP_PASSWORD", "fixture-app-password");
  }
});

Deno.test("switched to the backup sender, the parent mail goes out there only", async () => {
  reset();
  const backup = new FakeSmtp();
  const settings = {
    MOTION_MAIL_SENDER: "amazon",
    MOTION_AMAZON_SMTP_HOST: "127.0.0.1",
    MOTION_AMAZON_SMTP_PORT: String(backup.port),
    MOTION_AMAZON_SMTP_TLS: "none",
    MOTION_AMAZON_SMTP_USER: "backup-user",
    MOTION_AMAZON_SMTP_PASSWORD: "backup-fixture",
  };
  const ask = () =>
    capturingErrors(() =>
      post(
        { action: "request", parentEmail: "p@example.invalid" },
        "teen-token",
      )
    );
  try {
    await ask();
    const [usual] = mails;
    for (const [name, value] of Object.entries(settings)) {
      Deno.env.set(name, value);
    }
    reset();
    const { result, logged } = await ask();
    assert(result.status === 200 && logged.length === 0, "accepted");
    assert(mails.length === 0, "nothing at the usual sender");
    assert(backup.mails.length === 1, "one mail at the backup");
    const [mail] = backup.mails;
    assert(mail.auth === "\0backup-user\0backup-fixture", "its own sign-in");
    const withoutToken = (text: string) =>
      text.replace(/#token=\S+/, "#token=");
    assert(
      mail.headers["from"] === usual.headers["from"] &&
        mail.to === usual.to && mail.subject === usual.subject &&
        withoutToken(mail.text) === withoutToken(usual.text),
      "the same mail as before",
    );
    // A refusal there answers as before and does not wake the usual sender.
    reset();
    backup.options = { authReply: "535 Authentication Credentials Invalid" };
    const refused = await ask();
    assert(
      refused.result.status === 503 &&
        (await refused.result.json()).error === "mail_unavailable",
      "503 mail_unavailable",
    );
    assert(
      JSON.stringify(refused.logged) === JSON.stringify([
        '{"event":"motion_consent_mail_failed","failure":"auth","stage":"auth","code":535}',
      ]),
      `${refused.logged}`,
    );
    assert(mails.length === 0 && backup.mails.length === 1, "no second try");
  } finally {
    for (const name of Object.keys(settings)) Deno.env.delete(name);
    await backup.close();
  }
});

Deno.test("a fresh pending request is rate limited", async () => {
  reset();
  await post(
    { action: "request", parentEmail: "p@example.invalid" },
    "teen-token",
  );
  const again = await post(
    { action: "request", parentEmail: "p@example.invalid" },
    "teen-token",
  );
  assert(again.status === 429, `status ${again.status}`);
  assert(mails.length === 1, "no second mail");
});

Deno.test("view masks the teen address; approve consumes the token", async () => {
  reset();
  await post(
    { action: "request", parentEmail: "p@example.invalid" },
    "teen-token",
  );
  const token = linkToken();
  const view = await post({ action: "view", token });
  const summary = await view.json();
  assert(view.status === 200, "view ok");
  assert(summary.teenEmail === "t***@example.invalid", "masked");
  const approve = await post({ action: "decide", token, decision: "approve" });
  assert(approve.status === 200, "approved");
  assert(updates.at(-1)!.status === "approved", "status approved");
  assert(updates.at(-1)!.token_digest === null, "token consumed");
  assert(deleted.length === 0, "account kept");
});

Deno.test("deny deletes the teen account; wrong token is rejected", async () => {
  reset();
  await post(
    { action: "request", parentEmail: "p@example.invalid" },
    "teen-token",
  );
  const bad = await post({
    action: "decide",
    token: "x".repeat(43),
    decision: "deny",
  });
  assert(bad.status === 410, "a wrong link gets the neutral answer");
  assert(deleted.length === 0, "nothing deleted by a wrong token");
  const deny = await post({
    action: "decide",
    token: linkToken(),
    decision: "deny",
  });
  assert(deny.status === 200, "denied");
  assert(deleted.length === 1, "account deleted");
});

Deno.test("expired link cannot decide", async () => {
  reset();
  await post(
    { action: "request", parentEmail: "p@example.invalid" },
    "teen-token",
  );
  stored = { ...stored!, expires_at: "2000-01-01T00:00:00Z" };
  const response = await post({
    action: "decide",
    token: linkToken(),
    decision: "approve",
  });
  assert(response.status === 410, "expired");
  assert(updates.length === 0 && deleted.length === 0, "no decision");
});

Deno.test("fourteen locales fill both placeholders once", () => {
  assert(consentLocales.length === 14, "fourteen locales");
  for (const locale of consentLocales) {
    const filled = consentEmail(locale, {
      link: "L{expiresAt}{refusal}",
      expiresAt: "D",
    }, "kept");
    assert(
      filled.text.includes("L{expiresAt}{refusal}"),
      `${locale} link inserted once`,
    );
    assert(!/\{link\}/.test(filled.text), `${locale} link placeholder`);
    assert(filled.text.includes("D"), `${locale} expiry`);
  }
  assert(
    consentEmail("es-MX", { link: "l", expiresAt: "d" }, "kept").subject ===
      consentEmail("es-419", { link: "l", expiresAt: "d" }, "kept").subject,
    "es variant",
  );
  assert(
    consentEmail("xx", { link: "l", expiresAt: "d" }, "kept").subject ===
      consentEmail("en", { link: "l", expiresAt: "d" }, "kept").subject,
    "fallback",
  );
});

// The language part of the site's address for each catalog language. Typed by
// hand on purpose, like legal_pages_test.dart in motion_account: read on
// yulalab.com on 2026-12-24, every page answers in its own language.
const PRIVACY_PAGES: Record<string, string> = {
  tr: "https://yulalab.com/privacy/motion",
  en: "https://yulalab.com/en/privacy/motion",
  "es-419": "https://yulalab.com/es-419/privacy/motion",
  "pt-BR": "https://yulalab.com/pt-BR/privacy/motion",
  de: "https://yulalab.com/de/privacy/motion",
  fr: "https://yulalab.com/fr/privacy/motion",
  ja: "https://yulalab.com/ja/privacy/motion",
  ar: "https://yulalab.com/ar/privacy/motion",
  it: "https://yulalab.com/it/privacy/motion",
  ko: "https://yulalab.com/ko/privacy/motion",
  id: "https://yulalab.com/id/privacy/motion",
  pl: "https://yulalab.com/pl/privacy/motion",
  hi: "https://yulalab.com/hi/privacy/motion",
  "zh-Hans": "https://yulalab.com/zh-Hans/privacy/motion",
};

Deno.test("O2-030: every mail to a parent links the privacy page of its own language", () => {
  assert(
    Object.keys(PRIVACY_PAGES).sort().join() ===
      [...consentLocales].sort().join(),
    "fourteen languages",
  );
  const links = (text: string) => text.match(/https?:\/\/[\w./-]*\w/g) ?? [];
  const values = { link: "L", expiresAt: "D" };
  const pages: [string, string][] = [
    ...Object.entries(PRIVACY_PAGES),
    // What the function may receive besides the catalog's own tags.
    ["es-MX", PRIVACY_PAGES["es-419"]],
    ["pt-PT", PRIVACY_PAGES["pt-BR"]],
    ["zh-CN", PRIVACY_PAGES["zh-Hans"]],
    ["tr-TR", PRIVACY_PAGES.tr],
    ["nl", PRIVACY_PAGES.en],
  ];
  for (const [locale, page] of pages) {
    for (const mode of NOTICE_MODES) {
      const label = `${locale}/${JSON.stringify(mode)}`;
      const account = links(consentEmail(locale, values, "kept", mode).text);
      assert(
        account.length === (mode.notice ? 2 : 1) &&
          account.every((link) => link === page),
        `account/${label}: ${account}`,
      );
      // The device mail exists in English and Turkish; others read English.
      const device = links(deviceConsentEmail(locale, values, mode).text);
      const own = locale.startsWith("tr") ? PRIVACY_PAGES.tr : PRIVACY_PAGES.en;
      assert(
        device.length === (mode.notice ? 1 : 0) &&
          device.every((link) => link === own),
        `device/${label}: ${device}`,
      );
    }
  }
  // The notice texts of the languages the device mail does not have yet.
  for (const [locale, page] of Object.entries(PRIVACY_PAGES)) {
    const found = links(Object.values(consentNotices[locale]).join("\n"));
    assert(found.join() === page, `notice/${locale}: ${found}`);
  }
});

// Legal pre-review Annex D: after the decline paragraph, every locale says
// deleting the account does not cancel a store subscription and links the
// privacy page. O2-056 added "neither declining"; that wording is ours.
Deno.test("every locale says neither a refusal nor account deletion cancels a store subscription", () => {
  const approved: Record<string, string> = {
    en:
      "The teen may have bought a subscription through the store's family controls (e.g. Ask to Buy, Google Play parental approval). Neither declining nor deleting the account cancels it; you can manage it in the Apple or Google account. Details: https://yulalab.com/en/privacy/motion",
    tr:
      "Genç, mağazanın aile denetimleriyle (ör. Satın Almak İçin Sor, Google Play ebeveyn onayı) abonelik almış olabilir. Ne ret ne de hesabın silinmesi bu aboneliği iptal eder; aboneliği Apple veya Google hesabından yönetebilirsiniz. Ayrıntılar: https://yulalab.com/privacy/motion",
  };
  for (const locale of consentLocales) {
    const paragraphs = consentEmail(
      locale,
      { link: "L", expiresAt: "D" },
      "kept",
    )
      .text.split("\n\n");
    const note = paragraphs.at(-2)!;
    assert(
      paragraphs.length === 7 &&
        paragraphs.at(-1) === "Yula Lab · support@yulalab.com",
      `${locale} paragraph count and footer`,
    );
    assert(
      note.endsWith(PRIVACY_PAGES[locale]) &&
        note.includes("Apple") && note.includes("Google Play"),
      `${locale} store subscription note`,
    );
    // O2-054: no text names a time after which an account would be deleted.
    assert(
      !/30/.test(paragraphs.join("").replace("{expiresAt}", "")) &&
        !paragraphs.at(-3)!.includes("http"),
      `${locale} note follows decline, no deletion after a time`,
    );
    if (locale in approved) {
      assert(note === approved[locale], `${locale} approved wording`);
    }
  }
});

// CORE-04: the YULAlab consent page calls view/decide from the browser.
function fromOrigin(method: string, origin: string | null, body?: unknown) {
  const headers: Record<string, string> = {};
  if (origin !== null) headers.Origin = origin;
  if (method === "OPTIONS") {
    headers["Access-Control-Request-Method"] = "POST";
    headers["Access-Control-Request-Headers"] = "content-type";
  }
  return handler(
    new Request("http://local/motion-parental-consent", {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

// K-3 (27 Oct 2026): exactly the apex and www site are allowed by default.
const SITE_ORIGINS = ["https://yulalab.com", "https://www.yulalab.com"];

Deno.test("preflight from the site origins is allowed without wildcard", async () => {
  Deno.env.delete("MOTION_CONSENT_ALLOWED_ORIGINS");
  for (const origin of SITE_ORIGINS) {
    const response = await fromOrigin("OPTIONS", origin);
    assert(response.status === 204, `${origin} preflight 204`);
    const h = response.headers;
    assert(h.get("Access-Control-Allow-Origin") === origin, "echoed origin");
    assert(
      h.get("Access-Control-Allow-Methods") === "POST, OPTIONS",
      "methods",
    );
    assert(
      h.get("Access-Control-Allow-Headers") ===
        "authorization, x-client-info, apikey, content-type",
      "headers",
    );
    assert(h.get("Access-Control-Max-Age") === "600", "max age");
    assert(h.get("Vary") === "Origin", "vary");
  }
});

Deno.test("site origins read view answers from the default list", async () => {
  reset();
  Deno.env.delete("MOTION_CONSENT_ALLOWED_ORIGINS");
  for (const origin of SITE_ORIGINS) {
    const view = await fromOrigin("POST", origin, {
      action: "view",
      token: "x".repeat(43),
    });
    assert(
      view.headers.get("Access-Control-Allow-Origin") === origin,
      `${origin} view`,
    );
    assert(view.headers.get("Vary") === "Origin", `${origin} vary`);
  }
});

Deno.test("an unlisted origin gets no CORS grant", async () => {
  Deno.env.delete("MOTION_CONSENT_ALLOWED_ORIGINS");
  for (
    const origin of [
      "https://evil.example",
      "http://yulalab.com",
      "https://yulalab.com.evil.example",
      "https://preview.yulalab.com",
      "https://www.yulalab.com:8443",
      "null",
    ]
  ) {
    const pre = await fromOrigin("OPTIONS", origin);
    assert(pre.status === 403, `${origin} preflight refused`);
    assert(
      !pre.headers.has("Access-Control-Allow-Origin"),
      `${origin} no ACAO`,
    );
    const view = await fromOrigin("POST", origin, {
      action: "view",
      token: "x".repeat(43),
    });
    assert(!view.headers.has("Access-Control-Allow-Origin"), `${origin} view`);
    assert(view.headers.get("Vary") === "Origin", `${origin} vary`);
  }
});

Deno.test("view, decide and error answers carry the allowed origin", async () => {
  reset();
  restricted = true;
  Deno.env.set(
    "MOTION_CONSENT_ALLOWED_ORIGINS",
    "https://yulalab.com/, https://preview.example.invalid",
  );
  try {
    await post({
      action: "request",
      parentEmail: "p@example.invalid",
      locale: "en",
    }, "t");
    const token = linkToken();
    for (
      const origin of ["https://yulalab.com", "https://preview.example.invalid"]
    ) {
      const pre = await fromOrigin("OPTIONS", origin);
      assert(pre.status === 204, `${origin} listed`);
    }
    const origin = "https://preview.example.invalid";
    const view = await fromOrigin("POST", origin, { action: "view", token });
    assert(view.status === 200, "view ok");
    assert(view.headers.get("Access-Control-Allow-Origin") === origin, "view");
    assert((await view.json()).status === "pending", "view body intact");
    const bad = await fromOrigin("POST", origin, {
      action: "decide",
      token,
      decision: "maybe",
    });
    assert(bad.status === 400, "invalid decision");
    assert(bad.headers.get("Access-Control-Allow-Origin") === origin, "error");
    const decide = await fromOrigin("POST", origin, {
      action: "decide",
      token,
      decision: "approve",
    });
    assert(decide.status === 200, "decide ok");
    assert(
      decide.headers.get("Access-Control-Allow-Origin") === origin,
      "decide",
    );
    assert((await decide.json()).status === "approved", "decide body intact");
    const gone = await fromOrigin("POST", origin, { action: "view", token });
    assert(
      gone.headers.get("Access-Control-Allow-Origin") === origin,
      "404/410",
    );
  } finally {
    Deno.env.delete("MOTION_CONSENT_ALLOWED_ORIGINS");
  }
});

Deno.test("GET stays 405 and app requests without Origin are unchanged", async () => {
  Deno.env.delete("MOTION_CONSENT_ALLOWED_ORIGINS");
  const get = await fromOrigin("GET", "https://yulalab.com");
  assert(get.status === 405, "GET 405");
  assert(
    get.headers.get("Access-Control-Allow-Origin") === "https://yulalab.com",
    "405 readable by the page",
  );
  const app = await fromOrigin("POST", null, { action: "nope" });
  assert(app.status === 400, "invalid action");
  assert(!app.headers.has("Access-Control-Allow-Origin"), "no ACAO for app");
});

Deno.test("mail is submitted over SMTP with the configured sender", () => {
  // Every mail above went through the real SMTP client to the loopback server.
  assert(smtp.commands.includes("EHLO motion.yulalab.com"), "EHLO seen");
  assert(
    smtp.commands.includes("MAIL FROM:<no-reply@example.invalid>"),
    "envelope sender",
  );
});

// VELI-01 (ADR-008): under-13 device path, no account and no session.
const DEVICE = "d".repeat(43);

function device(
  extra: Record<string, unknown> = {},
  parent = "p@example.invalid",
) {
  return post({
    action: "request_device",
    deviceToken: DEVICE,
    parentEmail: parent,
    locale: "en",
    ...extra,
  });
}

function ago(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

Deno.test("request_device mails one link without a session and stores only digests", async () => {
  reset();
  const response = await device();
  assert(response.status === 200, `status ${response.status}`);
  const answer = await response.json();
  assert(answer.status === "pending" && answer.expiresAt, "pending answer");
  assert(mails.length === 1, "one mail");
  assert(mails[0].to === "<p@example.invalid>", "recipient");
  assert(!mails[0].text.includes(DEVICE), "device token never mailed");
  const row = deviceRows[0];
  const serialized = JSON.stringify(row);
  assert(!serialized.includes("p@example.invalid"), "no clear parent email");
  assert(!serialized.includes(DEVICE), "no raw device token");
  assert(!serialized.includes(linkToken()), "no raw link token");
  assert(row.device_token_digest === await sha256(DEVICE), "device digest");
  assert(
    row.parent_email_digest === await keyed("p@example.invalid"),
    "parent digest",
  );
  assert(row.link_digest === await sha256(linkToken()), "link digest");
  assert(row.status === "pending" && row.method === "email_link", "pending");
  assert(!("user_id" in row), "no account key");
  assert(upserts.length === 0, "account table untouched");
});

Deno.test("request_device validates the token and the address", async () => {
  reset();
  for (const deviceToken of [undefined, "", "short", "!".repeat(43), 5]) {
    const response = await device({ deviceToken });
    assert(response.status === 400, `token ${deviceToken}`);
    assert((await response.json()).error === "invalid_device_token", "error");
  }
  const bad = await device({}, "nope");
  assert(bad.status === 400, "bad address");
  assert((await bad.json()).error === "invalid_parent_email", "address error");
  assert(
    mails.length === 0 && deviceRows.length === 0,
    "nothing sent or stored",
  );
});

Deno.test("request_device fails closed: no row without a delivered mail", async () => {
  reset();
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  const { result } = await capturingErrors(() => device());
  assert(result.status === 503, "mail unavailable");
  assert((await result.json()).error === "mail_unavailable", "public error");
  assert(
    deviceRows.every((r) => r.status !== "pending" && r.link_digest === null),
    "claim dropped, no pending row or link left",
  );
});

Deno.test("request_device: a fresh pending request is too_soon and counts nothing", async () => {
  reset();
  await device();
  const soon = await device();
  assert(soon.status === 429, "too soon");
  assert((await soon.json()).error === "too_soon", "too_soon code");
  assert(mails.length === 1, "no second mail");
  assert(
    counters.get(`d:${await sha256(DEVICE)}|${today()}`) === 1,
    "refusal reserved no slot",
  );
});

Deno.test("device approve keeps the token digest, drops the parent digest, leaves an anonymous trace", async () => {
  reset();
  await device();
  const token = linkToken();
  const view = await post({ action: "view", token });
  const summary = await view.json();
  assert(view.status === 200 && summary.status === "pending", "view");
  assert(summary.subject === "device", "device subject");
  assert(!("teenEmail" in summary), "no teen address for a device");
  const approve = await post({ action: "decide", token, decision: "approve" });
  assert(approve.status === 200, "approved");
  assert((await approve.json()).status === "approved", "approved body");
  const row = deviceRows[0];
  assert(row.status === "approved", "status approved");
  assert(row.parent_email_digest === null, "parent digest removed");
  assert(
    row.link_digest === await sha256(token),
    "link digest kept as manage digest",
  );
  assert(
    row.device_token_digest === await sha256(DEVICE),
    "token digest kept",
  );
  assert(deleted.length === 0, "no account involved");
  assert(
    JSON.stringify(decisions) ===
      JSON.stringify([{ status: "approved", method: "email_link" }]),
    "anonymous trace only",
  );
  const status = await post({ action: "status", deviceToken: DEVICE });
  const body = await status.json();
  assert(body.status === "approved" && body.decidedAt, "device reads approval");
  const again = await device();
  assert(again.status === 409, "approved cannot restart");
  assert((await again.json()).error === "already_approved", "already_approved");
  const replay = await post({ action: "decide", token, decision: "deny" });
  assert(replay.status === 410, "a decided link is closed");
});

Deno.test("device deny wipes parent and link digests; the device reads denied once", async () => {
  reset();
  await device();
  const token = linkToken();
  const deny = await post({ action: "decide", token, decision: "deny" });
  assert(deny.status === 200, "denied");
  assert((await deny.json()).status === "denied", "denied body");
  const row = deviceRows[0];
  assert(row.status === "denied", "status denied");
  assert(row.parent_email_digest === null, "parent digest removed");
  assert(row.link_digest === null, "link digest removed");
  assert(
    row.device_token_digest === await sha256(DEVICE),
    "token digest kept for the device",
  );
  assert(
    JSON.stringify(decisions) ===
      JSON.stringify([{ status: "denied", method: "email_link" }]),
    "anonymous trace only",
  );
  const restart = await device();
  assert(restart.status === 409, "denied cannot restart");
  assert((await restart.json()).error === "already_decided", "already_decided");
  const first = await post({ action: "status", deviceToken: DEVICE });
  assert((await first.json()).status === "denied", "device reads denied");
  assert(deviceRows.length === 0, "token digest gone after the read");
  const second = await post({ action: "status", deviceToken: DEVICE });
  assert((await second.json()).status === "none", "then none");
});

Deno.test("status answers none, pending, expired and rejects a bad token", async () => {
  reset();
  let answer = await (await post({ action: "status", deviceToken: DEVICE }))
    .json();
  assert(answer.status === "none", "none");
  await device();
  answer = await (await post({ action: "status", deviceToken: DEVICE })).json();
  assert(answer.status === "pending" && answer.expiresAt, "pending");
  deviceRows[0].expires_at = "2000-01-01T00:00:00Z";
  answer = await (await post({ action: "status", deviceToken: DEVICE })).json();
  assert(answer.status === "expired", "expired");
  const bad = await post({ action: "status", deviceToken: "x" });
  assert(bad.status === 400, "bad token");
  assert((await bad.json()).error === "invalid_device_token", "bad token code");
});

Deno.test("an expired device link cannot decide and can restart", async () => {
  reset();
  await device();
  const token = linkToken();
  deviceRows[0].expires_at = "2000-01-01T00:00:00Z";
  const response = await post({ action: "decide", token, decision: "approve" });
  assert(response.status === 410, "expired");
  assert(decisions.length === 0, "no decision");
  deviceRows[0].requested_at = ago(11);
  deviceRows[0].created_at = ago(60 * 24 * 20);
  const first = deviceRows[0].created_at;
  deviceRows[0].status = "expired";
  const restart = await device();
  assert(restart.status === 200, "restart");
  assert(deviceRows[0].status === "pending", "pending again");
  assert(deviceRows[0].created_at !== first, "retention clock restarts");
  assert(deviceRows[0].requests_today === 2, "counters kept");
});

Deno.test("withdraw moves an approved account consent to withdrawn", async () => {
  reset();
  await post(
    { action: "request", parentEmail: "p@example.invalid" },
    "teen-token",
  );
  const token = linkToken();
  assert(stored!.manage_digest === await sha256(token), "manage digest stored");
  const early = await post({ action: "withdraw", token });
  assert(early.status === 409, "pending cannot be withdrawn");
  await post({ action: "decide", token, decision: "approve" });
  const response = await post({ action: "withdraw", token });
  assert(response.status === 200, "withdrawn");
  assert((await response.json()).status === "withdrawn", "withdrawn body");
  assert(
    updates.at(-1)!.status === "withdrawn" && updates.at(-1)!.decided_at,
    "row updated",
  );
  assert(decisions.at(-1)!.status === "withdrawn", "anonymous trace");
  const again = await post({ action: "withdraw", token });
  assert((await again.json()).status === "withdrawn", "idempotent");
  const bad = await post({ action: "withdraw", token: "z".repeat(43) });
  assert(bad.status === 404, "unknown link");
});

Deno.test("OST-092: 13+ onaydan sonra veli özeti silinir", async () => {
  reset();
  await post(
    { action: "request", parentEmail: "p@example.invalid" },
    "teen-token",
  );
  assert(
    stored!.parent_email_digest === await keyed("p@example.invalid"),
    "pending row holds the parent digest",
  );
  await post({ action: "decide", token: linkToken(), decision: "approve" });
  assert(
    updates.at(-1)!.parent_email_digest === null,
    "approval clears the parent digest",
  );
  assert(stored!.parent_email_digest === null, "stored digest is gone");
  assert(deviceRows.length === 0, "device table untouched");
});

Deno.test("OST-092: 13+ veli geri çekmesi de özeti null yazar", async () => {
  reset();
  await post(
    { action: "request", parentEmail: "p@example.invalid" },
    "teen-token",
  );
  const token = linkToken();
  await post({ action: "decide", token, decision: "approve" });
  await post({ action: "withdraw", token });
  assert(updates.at(-1)!.status === "withdrawn", "withdrawn");
  assert(
    updates.at(-1)!.parent_email_digest === null,
    "withdrawal clears the parent digest",
  );
  assert(stored!.parent_email_digest === null, "stored digest is gone");
});

Deno.test("the device mail is neutral and falls back to English", () => {
  assert(deviceConsentLocales.join() === "en,tr", "en and tr written");
  for (const locale of ["en", "tr", "de", "xx"]) {
    const filled = deviceConsentEmail(locale, {
      link: "L{expiresAt}",
      expiresAt: "D",
    });
    assert(
      filled.text.includes("L{expiresAt}") && !/\{link\}/.test(filled.text),
      `${locale} link once`,
    );
    assert(!/\bteen\b|Genç/i.test(filled.text), `${locale} no teen wording`);
  }
  assert(
    deviceConsentEmail("de", { link: "l", expiresAt: "d" }).subject ===
      deviceConsentEmail("en", { link: "l", expiresAt: "d" }).subject,
    "fallback",
  );
});

// O2-095-C1: both consent mails exist in the same fourteen languages with the
// same placeholders and paragraphs; twelve device texts are drafts, not in use.
Deno.test("every consent mail has all fourteen languages with the same placeholders", () => {
  const raw = { link: "{link}", expiresAt: "{expiresAt}" };
  const account = Object.fromEntries(
    consentLocales.map((locale) => [locale, consentEmail(locale, raw, "kept")]),
  );
  const written = Object.fromEntries(
    deviceConsentLocales.map((locale) => [
      locale,
      deviceConsentEmail(locale, raw),
    ]),
  );
  for (const locale of Object.keys(deviceConsentDrafts)) {
    assert(!(locale in written), `${locale} is either in use or a draft`);
  }
  const device = { ...written, ...deviceConsentDrafts };
  for (const [name, mails] of Object.entries({ account, device })) {
    assert(
      Object.keys(mails).length === 14 &&
        Object.keys(mails).sort().join() === [...consentLocales].sort().join(),
      `${name}: fourteen languages`,
    );
    const paragraphs = mails.en.text.split("\n\n");
    const thirty = mails.en.text.match(/30/g)?.length ?? 0;
    for (const [locale, mail] of Object.entries(mails)) {
      const label = `${name}/${locale}`;
      assert(
        mail.text.match(/\{[^}]*\}/g)?.join() === "{expiresAt},{link}",
        `${label} placeholders`,
      );
      assert(!/[{}]/.test(mail.subject), `${label} subject placeholder`);
      assert(
        mail.subject.trim() !== "" &&
          (locale === "en" || mail.subject !== mails.en.subject),
        `${label} own subject`,
      );
      assert(
        mail.text.split("\n\n").length === paragraphs.length,
        `${label} paragraphs`,
      );
      assert(
        (mail.text.match(/30/g)?.length ?? 0) === thirty,
        `${label} names the 30 days as often as English`,
      );
      assert(mail.text.endsWith(paragraphs.at(-1)!), `${label} sender line`);
      // O2-095-C3: no app explains the bare name "Motion" to a parent.
      assert(
        mail.subject.includes("Yula Lab") &&
          !/\bMotion\b/.test(mail.subject + mail.text),
        `${label} names Yula Lab, not Motion`,
      );
    }
  }
});

Deno.test("the device mail drafts are not switched on", async () => {
  const values = { link: "l", expiresAt: "d" };
  const english = deviceConsentEmail("en", values);
  assert(Object.keys(deviceConsentDrafts).length === 12, "twelve drafts");
  for (const locale of Object.keys(deviceConsentDrafts)) {
    const sent = deviceConsentEmail(locale, values);
    assert(
      sent.subject === english.subject && sent.text === english.text,
      `${locale} still gets the English mail`,
    );
  }
  // The same through the function itself, so a direct use of the drafts shows.
  for (const locale of ["de", "fr"]) {
    reset();
    assert((await device({ locale })).status === 200, `${locale} mail sent`);
    assert(mails[0].subject === english.subject, `${locale} English subject`);
  }
});

// VELI-01 review fixes: atomic counters, final withdrawal, device withdraw.
Deno.test("mail counters are per parent and per device token, and outlive decisions", async () => {
  reset();
  await device();
  for (let i = 2; i <= 5; i++) {
    deviceRows[0].requested_at = ago(11);
    assert((await device()).status === 200, `request ${i}`);
  }
  deviceRows[0].requested_at = ago(11);
  const sixth = await device();
  assert(sixth.status === 429, "sixth refused");
  assert((await sixth.json()).error === "daily_limit", "daily_limit");
  // Same token redirected to another address is counted on the token key.
  const redirect = await device({}, "other@example.invalid");
  assert(redirect.status === 429, "token redirect counted");
  assert(mails.length === 5, "no sixth mail");
  // A decision or a purge of the consent row does not reset the counters.
  deviceRows = [];
  const rotated = await device({ deviceToken: "g".repeat(43) });
  assert(rotated.status === 429, "parent counter survives row deletion");
  assert(mails.length === 5, "still five mails");
  // A refused reservation counts nothing on the other key (all or nothing).
  const free = await device(
    { deviceToken: "h".repeat(43) },
    "z@example.invalid",
  );
  assert(free.status === 200, "fresh parent and token");
  assert(
    counters.get(`p:${await keyed("p@example.invalid")}|${today()}`) === 5,
    "parent counter stays at five",
  );
});

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

Deno.test("request_device never revives a row decided after the read", async () => {
  for (const decided of ["approved", "denied", "withdrawn"]) {
    reset();
    await device();
    deviceRows[0].requested_at = ago(11);
    onSlot = () => {
      Object.assign(deviceRows[0], {
        status: decided,
        parent_email_digest: null,
      });
    };
    const response = await device();
    onSlot = undefined;
    assert(response.status === 409, `${decided} status ${response.status}`);
    assert(
      (await response.json()).error ===
        (decided === "approved" ? "already_approved" : "already_decided"),
      `${decided} error`,
    );
    assert(deviceRows[0].status === decided, `${decided} row kept`);
    assert(mails.length === 1, `${decided}: the loser sent no mail`);
    assert(
      (counters.get(`d:${await sha256(DEVICE)}|${today()}`) ?? 0) === 1,
      `${decided}: the slot went back`,
    );
  }
});

Deno.test("a withdrawn device row cannot restart", async () => {
  reset();
  await device();
  await post({ action: "decide", token: linkToken(), decision: "approve" });
  await post({ action: "withdraw", token: linkToken() });
  const again = await device();
  assert(again.status === 409, "withdrawn cannot restart");
  assert((await again.json()).error === "already_decided", "already_decided");
});

Deno.test("account request on a withdrawn consent is already_decided", async () => {
  reset();
  stored = {
    user_id: teen,
    status: "withdrawn",
    requested_at: ago(60 * 24),
    requests_today: 1,
    requests_day: "2000-01-01",
  };
  const response = await post(
    { action: "request", parentEmail: "p@example.invalid" },
    "teen-token",
  );
  assert(response.status === 409, `status ${response.status}`);
  assert((await response.json()).error === "already_decided", "error");
  assert(mails.length === 0 && upserts.length === 0, "no mail, no pending row");
});

Deno.test("device withdraw: approved and unconsumed becomes withdrawn, once", async () => {
  reset();
  await device();
  const token = linkToken();
  const early = await post({ action: "withdraw", token });
  assert(early.status === 409, "pending cannot be withdrawn");
  await post({ action: "decide", token, decision: "approve" });
  const response = await post({ action: "withdraw", token });
  assert(response.status === 200, "withdrawn");
  assert((await response.json()).status === "withdrawn", "body");
  assert(deviceRows[0].status === "withdrawn", "row withdrawn");
  const status = await (await post({ action: "status", deviceToken: DEVICE }))
    .json();
  assert(status.status === "withdrawn", "device reads withdrawn");
  const again = await post({ action: "withdraw", token });
  assert((await again.json()).status === "withdrawn", "idempotent");
  assert(
    JSON.stringify(decisions.map((d) => d.status)) ===
      JSON.stringify(["approved", "withdrawn"]),
    "one trace per decision",
  );
});

Deno.test("status: an approval older than 30 days reads expired", async () => {
  reset();
  await device();
  await post({ action: "decide", token: linkToken(), decision: "approve" });
  let answer = await (await post({ action: "status", deviceToken: DEVICE }))
    .json();
  assert(answer.status === "approved", "fresh approval");
  deviceRows[0].created_at = ago(60 * 24 * 31);
  answer = await (await post({ action: "status", deviceToken: DEVICE })).json();
  assert(answer.status === "expired", "31 day approval expired");
});

Deno.test("a double decision leaves one anonymous trace", async () => {
  reset();
  await device();
  const token = linkToken();
  const both = await Promise.all([
    post({ action: "decide", token, decision: "approve" }),
    post({ action: "decide", token, decision: "approve" }),
  ]);
  const codes = both.map((r) => r.status).sort();
  assert(JSON.stringify(codes) === "[200,410]", `codes ${codes}`);
  assert(decisions.length === 1, `traces ${decisions.length}`);
  const late = await post({ action: "decide", token, decision: "deny" });
  assert(late.status === 410, "late decision refused");
  assert(decisions.length === 1, "still one trace");
});

Deno.test("request_device and status ignore the Authorization header", async () => {
  reset();
  const plain = await device();
  const plainBody = await plain.json();
  reset();
  const withHeader = await post({
    action: "request_device",
    deviceToken: DEVICE,
    parentEmail: "p@example.invalid",
    locale: "en",
  }, "some-bearer");
  const headerBody = await withHeader.json();
  assert(withHeader.status === plain.status, "same status");
  assert(
    Object.keys(headerBody).join() === Object.keys(plainBody).join(),
    "same shape",
  );
  const status = await post(
    { action: "status", deviceToken: DEVICE },
    "some-bearer",
  );
  assert((await status.json()).status === "pending", "same status answer");
  assert(
    authCalls === 0,
    "the bearer is never verified or tied to an identity",
  );
});

// Second review round.
Deno.test("an approval older than 30 days lets the device start over", async () => {
  reset();
  await device();
  await post({ action: "decide", token: linkToken(), decision: "approve" });
  const fresh = await device();
  assert(fresh.status === 409, "a live approval still blocks");
  deviceRows[0].created_at = ago(60 * 24 * 31);
  const restart = await device();
  assert(restart.status === 200, `restart ${restart.status}`);
  assert(deviceRows[0].status === "pending", "pending again");
  assert(
    Date.parse(String(deviceRows[0].created_at)) > Date.now() - 60_000,
    "retention clock reset like an expiry",
  );
});

Deno.test("a mail that cannot be sent gives its slot back", async () => {
  reset();
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  for (let i = 0; i < 8; i++) {
    const { result } = await capturingErrors(() => device());
    assert(result.status === 503, `attempt ${i}`);
  }
  const day = new Date().toISOString().slice(0, 10);
  assert(
    (counters.get(`p:${await keyed("p@example.invalid")}|${day}`) ?? 0) === 0,
    "parent slots returned",
  );
  assert(
    (counters.get(`d:${await sha256(DEVICE)}|${day}`) ?? 0) === 0,
    "token slots returned",
  );
  smtp.options = {};
  assert((await device()).status === 200, "mail works once SMTP is back");
});

Deno.test("a too_soon race gives its slot back", async () => {
  reset();
  await device();
  deviceRows[0].requested_at = ago(11);
  onSlot = () => {
    deviceRows[0].requested_at = new Date().toISOString();
  };
  const response = await device();
  onSlot = undefined;
  assert(response.status === 429, "too_soon from the guarded claim");
  assert((await response.json()).error === "too_soon", "code");
  assert(mails.length === 1, "the loser of the race sent no mail");
  const day = new Date().toISOString().slice(0, 10);
  assert(
    counters.get(`d:${await sha256(DEVICE)}|${day}`) === 1,
    "only the first request keeps its slot",
  );
});

Deno.test("withdraw never claims a withdrawal that did not happen", async () => {
  // The device approval is consumed into an account between lookup and update.
  reset();
  await device();
  const token = linkToken();
  await post({ action: "decide", token, decision: "approve" });
  onDevicePatch = () => {
    deviceRows = [];
    stored = {
      user_id: teen,
      status: "approved",
      method: "device_token_email",
      manage_digest: deviceLink,
    };
  };
  const deviceLink = await sha256(token);
  const response = await post({ action: "withdraw", token });
  onDevicePatch = undefined;
  assert(response.status === 200, `status ${response.status}`);
  assert((await response.json()).status === "withdrawn", "withdrawn body");
  assert(stored!.status === "withdrawn", "the account row is withdrawn");
  assert(
    JSON.stringify(decisions.map((d) => d.status)) ===
      JSON.stringify(["approved", "withdrawn"]),
    "one trace for the withdrawal",
  );

  // The row vanished and no account has it: a clear error, never success.
  reset();
  await device();
  const lost = linkToken();
  await post({ action: "decide", token: lost, decision: "approve" });
  onDevicePatch = () => {
    deviceRows = [];
  };
  const gone = await post({ action: "withdraw", token: lost });
  onDevicePatch = undefined;
  assert(gone.status === 404, `gone ${gone.status}`);
  assert(decisions.length === 1, "no withdrawal trace");

  // Account row changed under the update: conflict, no success.
  reset();
  await post(
    { action: "request", parentEmail: "p@example.invalid" },
    "teen-token",
  );
  const t = linkToken();
  await post({ action: "decide", token: t, decision: "approve" });
  stored = { ...stored!, status: "approved" };
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (
      url.includes("/rest/v1/motion_parental_consents") &&
      (init?.method ?? "GET") === "PATCH"
    ) {
      return Promise.resolve(Response.json([]));
    }
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    const conflict = await post({ action: "withdraw", token: t });
    assert(conflict.status === 409, `conflict ${conflict.status}`);
    assert((await conflict.json()).error === "already_decided", "code");
    assert(
      decisions.length === 0 || decisions.at(-1)!.status !== "withdrawn",
      "no trace",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

// Third round: claim first, mail second; keep a slot only when a mail went out.
Deno.test("a mail failure drops the claim and releases the reserved day", async () => {
  reset();
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  const { result } = await capturingErrors(() => device());
  assert(result.status === 503, "mail unavailable");
  assert(
    JSON.stringify(releaseDays) === JSON.stringify([today()]),
    "release names the reserved day",
  );
  assert(
    (counters.get(`d:${await sha256(DEVICE)}|${today()}`) ?? 0) === 0,
    "slot back",
  );
  smtp.options = {};
  assert((await device()).status === 200, "the device can start over at once");
  assert(mails.length === 1, "one mail once SMTP is back");
});

Deno.test("a delivered mail keeps its slot and a lost claim sends nothing", async () => {
  reset();
  assert((await device()).status === 200, "first");
  assert(releaseDays.length === 0, "no release after a delivered mail");
  assert(
    (counters.get(`d:${await sha256(DEVICE)}|${today()}`) ?? 0) === 1,
    "slot kept",
  );
  // Racing request: the claim is refused, no mail, slot returned.
  deviceRows[0].requested_at = ago(11);
  onSlot = () => {
    deviceRows[0].requested_at = new Date().toISOString();
  };
  const lost = await device();
  onSlot = undefined;
  assert(
    lost.status === 429 && mails.length === 1,
    "lost claim, no second mail",
  );
  assert(
    (counters.get(`d:${await sha256(DEVICE)}|${today()}`) ?? 0) === 1,
    "only the delivered mail counts",
  );
});

// ---------------------------------------------------------------------------
// OST-053: the 13+ `request` claims the row BEFORE the mail, and a global and
// a per-address day cap guard the mail. Shared helpers.
const REQUEST = { action: "request", parentEmail: "p@example.invalid" };
const RAW_ADDRESS = "203.0.113.9";

// Each request names another parent, so that these tests meet the ceilings
// they are about and not the one of the parent address (P2-30, below).
let parents = 0;
function postFrom(
  headers: Record<string, string>,
  body: unknown = {
    ...REQUEST,
    parentEmail: `p${++parents}@example.invalid`,
  },
) {
  return handler(
    new Request("http://local/motion-parental-consent", {
      method: "POST",
      headers: { Authorization: "Bearer teen-token", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

function dayOffset(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

/** Counter keys (without the day) that hold a positive count. */
function usedKeys(prefix: string): string[] {
  return [...counters.entries()]
    .filter(([at, count]) => at.startsWith(prefix) && count > 0)
    .map(([at]) => at.split("|")[0]);
}

function globalCount(): number {
  return counters.get(`g:${today()}|${today()}`) ?? 0;
}

Deno.test("OST-053: five parallel requests for one teen send exactly one mail", async () => {
  reset();
  smtp.options = { delayMs: 150 };
  const responses = await Promise.all(
    Array.from({ length: 5 }, () => post(REQUEST, "teen-token")),
  );
  const statuses = responses.map((r) => r.status).sort();
  assert(
    JSON.stringify(statuses) === JSON.stringify([200, 429, 429, 429, 429]),
    `statuses ${statuses}`,
  );
  for (const r of responses.filter((x) => x.status === 429)) {
    assert((await r.json()).error === "too_soon", "the losers get too_soon");
  }
  assert(mails.length === 1, `mails ${mails.length}`);
  assert(upserts.length === 1, "one pending write");
  assert(stored!.requests_today === 1, "the daily counter went up once");
  assert(globalCount() === 1, "the four losers returned their global slot");
});

Deno.test("OST-053: a mail that cannot be sent restores the earlier pending link and the slots", async () => {
  reset();
  stored = {
    user_id: teen,
    status: "pending",
    parent_email_digest: "old-parent-digest",
    token_digest: "old-link-digest",
    manage_digest: "old-link-digest",
    locale: "en",
    requested_at: ago(20),
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    decided_at: null,
    requests_today: 2,
    requests_day: today(),
  };
  const before = { ...stored };
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  const { result } = await capturingErrors(() =>
    postFrom({ "cf-connecting-ip": RAW_ADDRESS })
  );
  assert(result.status === 503, "mail unavailable");
  assert((await result.json()).error === "mail_unavailable", "same error");
  assert(unclaimCalls.length === 1, "the claim was handed back");
  assert(
    JSON.stringify(Object.keys(unclaimCalls[0].p_prev as object).sort()) ===
      JSON.stringify(Object.keys(before).filter((k) => k !== "user_id").sort()),
    "the snapshot carries every restorable column",
  );
  for (const [key, value] of Object.entries(before)) {
    assert(
      stored![key] === value,
      `${key} is back to its value before the request`,
    );
  }
  assert(upserts.length === 0, "no pending write is left");
  assert(
    usedKeys("g:").length === 0 && usedKeys("i:").length === 0,
    "global and address slots are back",
  );
  smtp.options = {};
  assert((await postFrom({})).status === 200, "the resend works at once");
  assert(mails.length === 1, "one mail once SMTP is back");
});

Deno.test("OST-053: a mail failure without an earlier row leaves no row at all and the account can start over", async () => {
  reset();
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  const { result } = await capturingErrors(() => post(REQUEST, "teen-token"));
  assert(result.status === 503, "mail unavailable");
  assert(unclaimCalls.length === 0, "no snapshot to restore");
  assert(deleteCalls.length === 1, "the row this request created was removed");
  const removal = new URL(deleteCalls[0]).searchParams;
  assert(removal.get("user_id") === `eq.${teen}`, "removal names the account");
  assert(
    /^eq\.[0-9a-f]{64}$/.test(removal.get("token_digest") ?? ""),
    "removal names the link digest of this request",
  );
  assert(removal.get("status") === "eq.pending", "removal needs pending");
  assert(stored === null, "as if the request never happened");
  assert(upserts.length === 0, "no pending write is left");
  assert(globalCount() === 0, "slot back");
  smtp.options = {};
  assert((await post(REQUEST, "teen-token")).status === 200, "start over");
  assert(mails.length === 1, "one mail once SMTP is back");
});

Deno.test("OST-053: the global day cap answers 429 daily_limit before any claim or mail", async () => {
  reset();
  counters.set(`g:${today()}|${today()}`, 300);
  const response = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
  assert(response.status === 429, `status ${response.status}`);
  assert((await response.json()).error === "daily_limit", "error name");
  assert(mails.length === 0, "no mail");
  assert(claimCalls.length === 0, "no claim");
  assert(upserts.length === 0 && stored === null, "nothing written");
  assert(usedKeys("i:").length === 0, "no address slot was taken");
  assert(globalCount() === 300, "the cap is not pushed past 300");

  counters.set(`g:${today()}|${today()}`, 299);
  assert((await post(REQUEST, "teen-token")).status === 200, "299 -> last");
  assert(globalCount() === 300, "now full");
  stored = null;
  const next = await post(REQUEST, "teen-token");
  assert(next.status === 429, "the 301st mail is refused");
  assert(mails.length === 1, "only one mail went out");
});

Deno.test("OST-053: no address header means only the global cap applies", async () => {
  reset();
  assert((await post(REQUEST, "teen-token")).status === 200, "ok");
  assert(usedKeys("i:").length === 0, "no address key");
  assert(usedKeys("g:").length === 1, "one global key");
  for (const odd of ["unknown", "1.2.3.4:5060", "", "10.0.0.5", "127.0.0.1"]) {
    stored = null;
    const r = await postFrom({ "x-forwarded-for": odd });
    assert(r.status === 200, `status for "${odd}"`);
  }
  assert(
    usedKeys("i:").length === 0,
    "unusable, private and loopback values are not an address",
  );
});

Deno.test("OST-053: one address is capped at 20 a day; another address is not affected", async () => {
  reset();
  for (let i = 0; i < 20; i++) {
    stored = null;
    const r = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
    assert(r.status === 200, `request ${i + 1} status ${r.status}`);
  }
  stored = null;
  const over = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
  assert(over.status === 429, `21st status ${over.status}`);
  assert((await over.json()).error === "daily_limit", "error name");
  assert(mails.length === 20, `mails ${mails.length}`);
  assert(globalCount() === 20, "the refused request returned its global slot");
  stored = null;
  const other = await postFrom({ "cf-connecting-ip": "203.0.113.10" });
  assert(other.status === 200, "another address is independent");
  assert(usedKeys("i:").length === 2, "two address keys");
});

Deno.test("OST-053: the platform address decides; the client-written left values never do", async () => {
  reset();
  const send = async (headers: Record<string, string>) => {
    stored = null;
    assert((await postFrom(headers)).status === 200, "ok");
  };
  // The right-most value is the one the platform adds; left values are the
  // client's own words and change nothing.
  await send({ "x-forwarded-for": "198.51.100.7, 203.0.113.9" });
  await send({ "x-forwarded-for": "10.9.9.9,   203.0.113.9" });
  assert(usedKeys("i:").length === 1, "same right-most value, one key");
  const [key] = usedKeys("i:");
  assert(
    [...counters.entries()].find(([at]) => at.startsWith(key + "|"))![1] === 2,
    "both requests counted on it",
  );
  await send({ "x-forwarded-for": "203.0.113.9, 198.51.100.77" });
  assert(usedKeys("i:").length === 2, "another right-most value, another key");
  // The gateway's own single-value header wins over any forwarded list.
  await send({
    "cf-connecting-ip": "203.0.113.50",
    "x-forwarded-for": "1.1.1.1, 2.2.2.2",
  });
  await send({ "cf-connecting-ip": "203.0.113.50" });
  assert(usedKeys("i:").length === 3, "the gateway header has its own key");
  const gateway = usedKeys("i:").filter((k) =>
    [...counters.entries()].find(([at]) => at.startsWith(k + "|"))![1] === 2
  );
  assert(gateway.length === 2, "gateway header: two requests on one key");
});

Deno.test("OST-053: the address is never logged, answered or stored in clear", async () => {
  reset();
  const seen: string[] = [];
  const originals = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  const capture = (...args: unknown[]) => {
    seen.push(args.map(String).join(" "));
  };
  console.log =
    console.info =
    console.warn =
    console.error =
      capture;
  console.debug = capture;
  const bodies: string[] = [];
  try {
    bodies.push(
      await (await postFrom({ "cf-connecting-ip": RAW_ADDRESS })).text(),
    );
    stored = null;
    smtp.options = { authReply: "535 5.7.8 bad credentials" };
    bodies.push(
      await (await postFrom({ "cf-connecting-ip": RAW_ADDRESS })).text(),
    );
    smtp.options = {};
    // Third round: the address is at its cap, so the refusal path runs too.
    for (const key of usedKeys("i:")) counters.set(`${key}|${today()}`, 20);
    stored = null;
    bodies.push(
      await (await postFrom({ "cf-connecting-ip": RAW_ADDRESS })).text(),
    );
  } finally {
    Object.assign(console, originals);
  }
  assert(seen.length > 0, "the failed mail logs its own secret-free line");
  const haystacks = [
    ...seen,
    ...bodies,
    JSON.stringify([...counters.keys()]),
    JSON.stringify(stored),
    JSON.stringify(upserts),
    JSON.stringify(claimCalls),
    JSON.stringify(unclaimCalls),
    ...purgeCalls,
    JSON.stringify(mails),
  ];
  for (const text of haystacks) {
    assert(!text.includes(RAW_ADDRESS), "the raw address leaked");
  }
  for (const key of usedKeys("i:")) {
    assert(/^i:[0-9a-f]{64}$/.test(key), `address key shape ${key}`);
  }
});

Deno.test("OST-053: address and parent day counters older than yesterday are removed; other keys stay", async () => {
  reset();
  const old = dayOffset(-3);
  const dayBefore = dayOffset(-2);
  const yesterday = dayOffset(-1);
  counters.set(`i:${"a".repeat(64)}|${old}`, 4);
  counters.set(`i:${"d".repeat(64)}|${dayBefore}`, 4);
  counters.set(`i:${"b".repeat(64)}|${yesterday}`, 4);
  // P2-30: this path writes parent counters itself, so it removes old ones too.
  counters.set(`p:${"c".repeat(64)}|${old}`, 4);
  counters.set(`p:${"e".repeat(64)}|${yesterday}`, 4);
  counters.set(`g:${old}|${old}`, 4);
  assert(
    (await postFrom({ "cf-connecting-ip": RAW_ADDRESS })).status === 200,
    "ok",
  );
  assert(purgeCalls.length >= 1, "the retention call was made");
  assert(!counters.has(`i:${"a".repeat(64)}|${old}`), "old address key gone");
  assert(
    !counters.has(`i:${"d".repeat(64)}|${dayBefore}`),
    "two days old is gone",
  );
  assert(counters.has(`i:${"b".repeat(64)}|${yesterday}`), "yesterday stays");
  assert(!counters.has(`p:${"c".repeat(64)}|${old}`), "old parent key gone");
  assert(
    counters.has(`p:${"e".repeat(64)}|${yesterday}`),
    "yesterday's parent key stays",
  );
  assert(counters.has(`g:${old}|${old}`), "global keys untouched");
});

Deno.test("OST-053: a lost claim sends nothing and gives every slot back", async () => {
  reset();
  onSlot = () => {
    // Another request claimed the row between our slots and our claim.
    stored = {
      user_id: teen,
      status: "pending",
      requested_at: new Date().toISOString(),
      requests_today: 1,
      requests_day: today(),
    };
  };
  const response = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
  onSlot = undefined;
  assert(response.status === 429, `status ${response.status}`);
  assert((await response.json()).error === "too_soon", "too_soon");
  assert(mails.length === 0, "no mail");
  assert(
    usedKeys("g:").length === 0 && usedKeys("i:").length === 0,
    "slots back",
  );
});

Deno.test("OST-053: a failing claim answers 503 and gives every slot back", async () => {
  reset();
  claimFault = true;
  const response = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
  assert(response.status === 503, `status ${response.status}`);
  assert((await response.json()).error === "server_unavailable", "error");
  assert(mails.length === 0, "no mail");
  assert(
    usedKeys("g:").length === 0 && usedKeys("i:").length === 0,
    "slots back",
  );
});

Deno.test("OST-053: refusals that need no mail do not burn a slot", async () => {
  reset();
  stored = {
    user_id: teen,
    status: "approved",
    requested_at: ago(60),
    requests_today: 1,
    requests_day: today(),
  };
  let response = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
  assert(response.status === 409, "already approved");
  stored = {
    user_id: teen,
    status: "pending",
    requested_at: ago(2),
    requests_today: 1,
    requests_day: today(),
  };
  response = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
  assert(response.status === 429, "too soon");
  stored = {
    user_id: teen,
    status: "pending",
    requested_at: ago(20),
    requests_today: 5,
    requests_day: today(),
  };
  response = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
  assert(response.status === 429, "the per-teen day limit still holds");
  assert((await response.json()).error === "daily_limit", "daily_limit");
  assert(
    claimCalls.length === 0 && usedKeys("g:").length === 0 &&
      usedKeys("i:").length === 0,
    "no claim and no slot for any of them",
  );
  assert(mails.length === 0, "no mail");
});

// ---- OST-053, review round 1: address rules, rollback failures, error paths.

async function addressKeyFor(headers: Record<string, string>) {
  reset();
  assert((await postFrom(headers)).status === 200, "ok");
  const keys = usedKeys("i:");
  return keys.length === 1 ? keys[0] : null;
}

Deno.test("OST-053: only public client addresses count; private, loopback and reserved ranges do not", async () => {
  reset();
  const unusable = [
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.1.1",
    "100.64.0.1",
    "100.127.255.255",
    "224.0.0.1",
    "0.1.2.3",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "febf::1",
    "fd00::1",
    "fc00::1",
    "ff02::1",
    "999.1.1.1",
    "1.2.3",
    "2001:db8::1::2",
    "2001:db8:1:2:3:4:5:6:7",
  ];
  for (const value of unusable) {
    stored = null;
    const r = await postFrom({ "cf-connecting-ip": value });
    assert(r.status === 200, `status for ${value}`);
  }
  assert(usedKeys("i:").length === 0, "none of them is a client address");
  const usable = [
    "172.15.255.255",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "192.167.1.1",
    "8.8.8.8",
    "2001:db8::1",
  ];
  let expected = 0;
  for (const value of usable) {
    stored = null;
    assert(
      (await postFrom({ "cf-connecting-ip": value })).status === 200,
      "ok",
    );
    expected++;
    assert(usedKeys("i:").length === expected, `${value} is a client address`);
  }
});

Deno.test("OST-053: an IPv6 client counts per /64; an IPv4-mapped address counts as its IPv4", async () => {
  const base = await addressKeyFor({ "cf-connecting-ip": "2001:db8:1:2::1" });
  assert(base !== null, "a key");
  for (
    const same of [
      "2001:db8:1:2:aaaa:bbbb:cccc:dddd",
      "2001:0DB8:0001:0002:0000:0000:0000:0001",
      "2001:DB8:1:2::",
    ]
  ) {
    assert(
      await addressKeyFor({ "cf-connecting-ip": same }) === base,
      `${same} shares the /64`,
    );
  }
  assert(
    await addressKeyFor({ "cf-connecting-ip": "2001:db8:1:3::1" }) !== base,
    "another /64 has its own key",
  );
  assert(
    await addressKeyFor({ "cf-connecting-ip": "2001:db8:2:2::1" }) !== base,
    "another prefix has its own key",
  );
  const four = await addressKeyFor({ "cf-connecting-ip": RAW_ADDRESS });
  assert(four !== null, "an IPv4 key");
  for (const mapped of [`::ffff:${RAW_ADDRESS}`, `::FFFF:${RAW_ADDRESS}`]) {
    assert(
      await addressKeyFor({ "cf-connecting-ip": mapped }) === four,
      `${mapped} counts as ${RAW_ADDRESS}`,
    );
  }
  assert(
    await addressKeyFor({ "cf-connecting-ip": "::ffff:10.0.0.1" }) === null,
    "a mapped private address is still private",
  );
});

Deno.test("OST-053: the address key is a keyed digest of the day and the address", async () => {
  const key = await addressKeyFor({ "cf-connecting-ip": RAW_ADDRESS });
  const hmac = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("fixture-server"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    hmac,
    new TextEncoder().encode(`consent-ip-v1|${today()}|${RAW_ADDRESS}`),
  );
  const expected = "i:" +
    Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  assert(key === expected, "HMAC-SHA256 with the server key, per UTC day");
  assert(key !== "i:" + await sha256(RAW_ADDRESS), "not a plain digest");
});

Deno.test("OST-053: the address cap can be switched off or changed by environment, a bad value keeps 20", async () => {
  const run = async (value: string | null, requests: number) => {
    reset();
    if (value === null) Deno.env.delete("MOTION_CONSENT_ADDRESS_CAP");
    else Deno.env.set("MOTION_CONSENT_ADDRESS_CAP", value);
    const statuses: number[] = [];
    for (let i = 0; i < requests; i++) {
      stored = null;
      statuses.push(
        (await postFrom({ "cf-connecting-ip": RAW_ADDRESS })).status,
      );
    }
    return statuses;
  };
  try {
    let statuses = await run("0", 25);
    assert(statuses.every((s) => s === 200), "0 switches the address cap off");
    assert(usedKeys("i:").length === 0, "and no address key is kept");
    assert(globalCount() === 25, "the global cap still counts");
    statuses = await run("3", 5);
    assert(
      JSON.stringify(statuses) === JSON.stringify([200, 200, 200, 429, 429]),
      `cap 3: ${statuses}`,
    );
    for (const bad of ["abc", "-1", "1.5", "", "99999", " 3"]) {
      statuses = await run(bad, 21);
      assert(
        statuses.slice(0, 20).every((s) => s === 200) && statuses[20] === 429,
        `"${bad}" keeps the default of 20`,
      );
    }
  } finally {
    Deno.env.delete("MOTION_CONSENT_ADDRESS_CAP");
  }
});

Deno.test("OST-053: a failed hand-back is retried once, then logged without any data", async () => {
  const earlier = () => {
    stored = {
      user_id: teen,
      status: "pending",
      parent_email_digest: "old-parent-digest",
      token_digest: "old-link-digest",
      manage_digest: "old-link-digest",
      locale: "en",
      requested_at: ago(20),
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      decided_at: null,
      requests_today: 2,
      requests_day: today(),
    };
  };
  // One failure: the retry restores the row; nothing extra is logged.
  reset();
  earlier();
  unclaimFault = 1;
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  let run = await capturingErrors(() => postFrom({}));
  assert(run.result.status === 503, "mail unavailable");
  assert(unclaimCalls.length === 2, "one retry");
  assert(stored!.token_digest === "old-link-digest", "restored by the retry");
  assert(
    run.logged.every((line) => !line.includes("unclaim_failed")),
    "no failure line when the retry worked",
  );
  // Two failures: one secret-free line, the answer stays the same.
  reset();
  earlier();
  unclaimFault = 2;
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  run = await capturingErrors(() => postFrom({}));
  assert(run.result.status === 503, "still mail unavailable");
  assert(
    (await run.result.json()).error === "mail_unavailable",
    "same public error",
  );
  assert(unclaimCalls.length === 2, "two attempts, no more");
  const line = run.logged.filter((l) => l.includes("unclaim_failed"));
  assert(
    line.length === 1 &&
      line[0] === '{"event":"motion_consent_unclaim_failed"}',
    `one line without data: ${line}`,
  );
  assert(globalCount() === 0, "the slots still go back");
  // No earlier row: the removal is retried the same way.
  reset();
  deleteCalls = [];
  unclaimFault = 1;
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  run = await capturingErrors(() => post(REQUEST, "teen-token"));
  assert(run.result.status === 503, "mail unavailable");
  assert(deleteCalls.length === 2, "the removal was retried");
  assert(stored === null, "the created row is gone");
});

Deno.test("OST-053: a failed first mail removes only the row its own claim created, never another row", async () => {
  const failFirstMail = async (change: (() => void) | null) => {
    reset();
    onClaim = change ?? undefined;
    smtp.options = { authReply: "535 5.7.8 bad credentials" };
    const { result } = await capturingErrors(() => post(REQUEST, "teen-token"));
    assert(result.status === 503, "mail unavailable");
    assert(deleteCalls.length === 1, "one removal was attempted");
    return stored;
  };
  // Control: nobody touched the row, so the row this claim created goes.
  assert((await failFirstMail(null)) === null, "its own row is removed");
  // The row was decided meanwhile: not pending any more, so it stays.
  let kept = await failFirstMail(() => {
    stored = {
      ...stored!,
      status: "approved",
      decided_at: new Date().toISOString(),
    };
  });
  assert(kept !== null && kept.status === "approved", "a decided row stays");
  // A newer link replaced the claim's link: not this request's row.
  kept = await failFirstMail(() => {
    stored = { ...stored!, token_digest: "newer-link-digest" };
  });
  assert(
    kept !== null && kept.token_digest === "newer-link-digest",
    "a row with another link stays",
  );
  // Another account's row is never matched.
  const other = "00000000-0000-4000-8000-0000000000ff";
  kept = await failFirstMail(() => {
    stored = { ...stored!, user_id: other };
  });
  assert(
    kept !== null && kept.user_id === other,
    "another account's row stays",
  );
  // The same guards on the restore path (an earlier row exists): a row that
  // carries a newer link is not overwritten with the old snapshot.
  reset();
  stored = {
    user_id: teen,
    status: "pending",
    parent_email_digest: "old-parent-digest",
    token_digest: "old-link-digest",
    manage_digest: "old-link-digest",
    locale: "en",
    requested_at: ago(20),
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    decided_at: null,
    requests_today: 2,
    requests_day: today(),
  };
  onClaim = () => {
    stored = { ...stored!, token_digest: "newer-link-digest" };
  };
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  const { result } = await capturingErrors(() => postFrom({}));
  assert(result.status === 503, "mail unavailable");
  assert(unclaimCalls.length === 1, "a restore was attempted");
  assert(
    stored!.token_digest === "newer-link-digest" &&
      stored!.parent_email_digest !== "old-parent-digest",
    "the newer row is not overwritten by the old snapshot",
  );
});

Deno.test("OST-053: with the address cap switched off the answers equal the global cap alone", async () => {
  const observe = async (
    headers: Record<string, string>,
    cap: string | null,
  ) => {
    reset();
    if (cap === null) Deno.env.delete("MOTION_CONSENT_ADDRESS_CAP");
    else Deno.env.set("MOTION_CONSENT_ADDRESS_CAP", cap);
    counters.set(`g:${today()}|${today()}`, 298);
    const seen: [number, string][] = [];
    for (let i = 0; i < 4; i++) {
      stored = null;
      const response = await postFrom(headers);
      const answer = await response.json();
      seen.push([response.status, answer.error ?? answer.status]);
    }
    return {
      seen,
      mails: mails.length,
      global: globalCount(),
      addressKeys: usedKeys("i:").length,
      claims: claimCalls.length,
    };
  };
  try {
    const alone = await observe({}, null);
    assert(
      JSON.stringify(alone.seen) ===
        JSON.stringify([
          [200, "pending"],
          [200, "pending"],
          [429, "daily_limit"],
          [429, "daily_limit"],
        ]),
      `global cap alone: ${JSON.stringify(alone.seen)}`,
    );
    assert(alone.mails === 2 && alone.global === 300, "two mails, 300 used");
    const withAddress: Record<string, string>[] = [
      { "cf-connecting-ip": RAW_ADDRESS },
      { "x-forwarded-for": `198.51.100.7, ${RAW_ADDRESS}` },
    ];
    for (const headers of withAddress) {
      const off = await observe(headers, "0");
      assert(
        JSON.stringify(off) === JSON.stringify(alone),
        `cap off with an address equals the global cap alone: ${
          JSON.stringify(off)
        }`,
      );
    }
  } finally {
    Deno.env.delete("MOTION_CONSENT_ADDRESS_CAP");
  }
});

Deno.test("OST-053: every claim answer maps to the old error names and gives the slots back", async () => {
  const cases: [string, number, string][] = [
    ["approved", 409, "already_approved"],
    ["withdrawn", 409, "already_decided"],
    ["denied", 409, "already_decided"],
    ["too_soon", 429, "too_soon"],
    ["daily_limit", 429, "daily_limit"],
    ["gone", 503, "server_unavailable"],
    ["something else", 503, "server_unavailable"],
  ];
  for (const [answer, status, error] of cases) {
    reset();
    claimAnswer = answer;
    const response = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
    assert(response.status === status, `${answer}: status ${response.status}`);
    assert((await response.json()).error === error, `${answer}: error`);
    assert(mails.length === 0, `${answer}: no mail`);
    assert(
      usedKeys("g:").length === 0 && usedKeys("i:").length === 0,
      `${answer}: slots back`,
    );
    assert(
      unclaimCalls.length === 0 && deleteCalls.length === 0,
      `${answer}: nothing to hand back`,
    );
  }
});

Deno.test("OST-053: a failing row read answers 503 before any slot or claim", async () => {
  reset();
  readFault = true;
  const response = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
  assert(response.status === 503, `status ${response.status}`);
  assert((await response.json()).error === "server_unavailable", "error");
  assert(mails.length === 0 && claimCalls.length === 0, "no claim, no mail");
  assert(
    usedKeys("g:").length === 0 && usedKeys("i:").length === 0,
    "no slot was taken",
  );
});

Deno.test("OST-053: a failing slot call answers 503 and returns what was taken", async () => {
  reset();
  slotFault = "i:";
  let response = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
  assert(response.status === 503, `address slot: status ${response.status}`);
  assert(globalCount() === 0, "the global slot went back");
  assert(mails.length === 0 && claimCalls.length === 0, "no claim, no mail");
  reset();
  slotFault = "g:";
  response = await postFrom({ "cf-connecting-ip": RAW_ADDRESS });
  assert(response.status === 503, `global slot: status ${response.status}`);
  assert(usedKeys("i:").length === 0, "no address slot was taken");
  assert(mails.length === 0 && claimCalls.length === 0, "no claim, no mail");
});

// OST-075 (DEN-GV-01): global and IP-block ceilings, one atomic claim + slots.
function tokenN(n: number): string {
  return n.toString(36).padStart(43, "t");
}

function deviceN(n: number, parent = `p${n}@example.invalid`) {
  return device({ deviceToken: tokenN(n) }, parent);
}

// OST-188: the device path and the 13+ path share ONE global counter
// (`g:<UTC day>`, 300) and ONE address key (HMAC of the platform address, /32
// for IPv4, /64 for IPv6, 20 a day). The database sees keys, never an address.
const ADDRESS_KEY = /^i:[0-9a-f]{64}$/;
const GLOBAL_CEILING = 300;

async function deviceAddressKeyFor(
  headers: Record<string, string>,
): Promise<string | null> {
  reset();
  requestHeaders = headers;
  assert((await device()).status === 200, "ok");
  const key = capCalls[0].p_address_key;
  assert(
    !JSON.stringify(capCalls).includes(Object.values(headers)[0] ?? "\0"),
    "no address in the call",
  );
  return key === null ? null : String(key);
}

Deno.test("request_device reserves slot and claim in one call with the shared ceilings", async () => {
  reset();
  requestHeaders = { "cf-connecting-ip": "203.0.113.77" };
  assert((await device()).status === 200, "mail goes out");
  assert(capCalls.length === 1, "one atomic call");
  const call = capCalls[0];
  assert(call.p_parent_limit === 5 && call.p_device_limit === 5, "5 and 5");
  assert(call.p_address_limit === 20, "address ceiling 20");
  assert(call.p_global_limit === GLOBAL_CEILING, "shared global ceiling 300");
  assert(call.p_day === today(), "reserved day named");
  assert(call.p_global_key === `g:${today()}`, "the 13+ global key");
  assert(ADDRESS_KEY.test(String(call.p_address_key)), "a keyed digest");
  assert(!JSON.stringify(capCalls).includes("203.0.113.77"), "no full IP");
  assert(!JSON.stringify(capCalls).includes("p_ip_prefix"), "no IP block");
  assert(globalCount() === 1, "global slot counted on g:<day>");
});

Deno.test("the device path uses the same address key as the 13+ path", async () => {
  const device32 = await deviceAddressKeyFor({
    "cf-connecting-ip": RAW_ADDRESS,
  });
  const teen = await addressKeyFor({ "cf-connecting-ip": RAW_ADDRESS });
  assert(device32 !== null && device32 === teen, "same HMAC for one address");
  // Same day, same address: one counter row for both paths.
  reset();
  requestHeaders = { "cf-connecting-ip": RAW_ADDRESS };
  assert((await device()).status === 200, "device");
  assert(
    (await postFrom({ "cf-connecting-ip": RAW_ADDRESS })).status === 200,
    "13+",
  );
  assert(usedKeys("i:").length === 1, "one address counter for both paths");
  assert(counters.get(`${device32}|${today()}`) === 2, "counted twice");
});

Deno.test("address rules of the device path: IPv4 /32, IPv6 /64, public addresses only", async () => {
  const same: [string, string][] = [
    ["2001:DB8:1234:5678::1", "2001:db8:1234:5678:ffff::9"],
    ["::ffff:192.0.2.55", "192.0.2.55"],
  ];
  for (const [a, b] of same) {
    assert(
      (await deviceAddressKeyFor({ "cf-connecting-ip": a })) ===
        (await deviceAddressKeyFor({ "cf-connecting-ip": b })),
      `${a} and ${b} are one address`,
    );
  }
  const base = await deviceAddressKeyFor({
    "cf-connecting-ip": "198.51.100.9",
  });
  assert(
    base !== await deviceAddressKeyFor({ "cf-connecting-ip": "198.51.100.10" }),
    "IPv4 is counted per address, not per /24",
  );
  assert(
    await deviceAddressKeyFor({ "cf-connecting-ip": "2001:db8:1:2::1" }) !==
      await deviceAddressKeyFor({ "cf-connecting-ip": "2001:db8:1:3::1" }),
    "another /64 is another key",
  );
  for (
    const unusable of [
      "10.0.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "127.0.0.1",
      "fe80::1",
      "fc00::1",
      "not-an-ip",
      "999.1.1.1",
    ]
  ) {
    assert(
      await deviceAddressKeyFor({ "cf-connecting-ip": unusable }) === null,
      `${unusable}: no address ceiling`,
    );
  }
  // No usable address: the global ceiling and the parent / device ones remain.
  assert(globalCount() === 1, "global slot still taken");
});

Deno.test("the left of x-forwarded-for is the client's word and is ignored; x-real-ip too", async () => {
  const right = await deviceAddressKeyFor({
    "x-forwarded-for": "203.0.113.5, 198.51.100.7",
  });
  const direct = await deviceAddressKeyFor({
    "cf-connecting-ip": "198.51.100.7",
  });
  assert(right !== null && right === direct, "right-most entry counts");
  assert(
    right !== await deviceAddressKeyFor({ "cf-connecting-ip": "203.0.113.5" }),
    "the forged left entry is not used",
  );
  assert(
    await deviceAddressKeyFor({ "x-real-ip": "203.0.113.6" }) === null,
    "x-real-ip is not read",
  );
});

Deno.test("the address ceiling refuses the 21st mail from one address", async () => {
  reset();
  requestHeaders = { "cf-connecting-ip": "203.0.113.10" };
  for (let n = 1; n <= 20; n++) {
    assert((await deviceN(n)).status === 200, `request ${n}`);
  }
  const over = await deviceN(21);
  assert(over.status === 429, "21st refused");
  assert((await over.json()).error === "daily_limit", "generic limit code");
  assert(mails.length === 20, "no 21st mail");
  assert(deviceRows.length === 20, "the refused claim was rolled back");
  assert(globalCount() === 20, "a refused request counts on no key");
  // Another host in the same /24 is another address (narrower than the old
  // /24 block): fine. Another host in a /64 is not.
  requestHeaders = { "cf-connecting-ip": "203.0.113.200" };
  assert((await deviceN(22)).status === 200, "another host");
  requestHeaders = { "cf-connecting-ip": "203.0.113.10" };
  assert((await deviceN(23)).status === 429, "same host still refused");
});

Deno.test("one global counter: 13+ mails and device mails together stop at 300", async () => {
  reset();
  // 297 mails already counted today by either path.
  counters.set(`g:${today()}|${today()}`, GLOBAL_CEILING - 3);
  requestHeaders = { "cf-connecting-ip": "198.51.100.1" };
  assert((await deviceN(1)).status === 200, "device mail 298");
  assert(
    (await postFrom({ "cf-connecting-ip": "198.51.100.2" })).status === 200,
    "13+ mail 299",
  );
  requestHeaders = { "cf-connecting-ip": "198.51.100.3" };
  assert((await deviceN(2)).status === 200, "device mail 300");
  assert(globalCount() === GLOBAL_CEILING, "counter at the ceiling");
  const overDevice = await deviceN(3);
  assert(overDevice.status === 429, "301st device mail refused");
  assert((await overDevice.json()).error === "daily_limit", "generic code");
  // The 13+ path is stopped by the same counter (use a new address and parent).
  reset();
  counters.set(`g:${today()}|${today()}`, GLOBAL_CEILING);
  const overTeen = await postFrom({ "cf-connecting-ip": "198.51.100.9" });
  assert(overTeen.status === 429, "13+ refused at the shared ceiling");
  assert(mails.length === 0, "no mail");
  // Yesterday's global counter is another counter.
  reset();
  counters.set(`g:${dayOffset(-1)}|${dayOffset(-1)}`, GLOBAL_CEILING);
  assert((await device()).status === 200, "a new UTC day starts again");
});

Deno.test("the device path no longer reads MOTION_CONSENT_GLOBAL_LIMIT or _IP_LIMIT", async () => {
  reset();
  Deno.env.set("MOTION_CONSENT_GLOBAL_LIMIT", "3");
  Deno.env.set("MOTION_CONSENT_IP_LIMIT", "2");
  await device();
  assert(capCalls[0].p_global_limit === GLOBAL_CEILING, "common constant");
  assert(capCalls[0].p_address_limit === 20, "common address ceiling");
  Deno.env.delete("MOTION_CONSENT_GLOBAL_LIMIT");
  Deno.env.delete("MOTION_CONSENT_IP_LIMIT");
});

Deno.test("the shared address ceiling follows MOTION_CONSENT_ADDRESS_CAP; 0 switches it off", async () => {
  reset();
  requestHeaders = { "cf-connecting-ip": RAW_ADDRESS };
  Deno.env.set("MOTION_CONSENT_ADDRESS_CAP", "4");
  await device();
  assert(capCalls[0].p_address_limit === 4, "override");
  reset();
  requestHeaders = { "cf-connecting-ip": RAW_ADDRESS };
  Deno.env.set("MOTION_CONSENT_ADDRESS_CAP", "0");
  assert((await device()).status === 200, "served");
  assert(capCalls[0].p_address_key === null, "no address key when off");
  assert(globalCount() === 1, "global ceiling still holds");
  reset();
  Deno.env.set("MOTION_CONSENT_ADDRESS_CAP", "abc");
  requestHeaders = { "cf-connecting-ip": RAW_ADDRESS };
  await device();
  assert(capCalls[0].p_address_limit === 20, "bad value: default");
  Deno.env.delete("MOTION_CONSENT_ADDRESS_CAP");
});

Deno.test("a mail failure gives back all four slots in one call", async () => {
  reset();
  requestHeaders = { "cf-connecting-ip": "203.0.113.30" };
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  const { result } = await capturingErrors(() => device());
  assert(result.status === 503, "mail unavailable");
  for (
    const key of [
      `p:${await keyed("p@example.invalid")}`,
      `d:${await sha256(DEVICE)}`,
      String(capCalls[0].p_address_key),
      `g:${today()}`,
    ]
  ) {
    assert((counters.get(`${key}|${today()}`) ?? 0) === 0, `${key} back`);
  }
  assert(
    deviceRows.every((r) => r.status !== "pending" && r.link_digest === null),
    "claim dropped in the same call",
  );
});

// A forged or missing address header (not verified against the hosted gateway):
// the IP block ceiling is then bypassed by design; the other three must hold.
Deno.test("forged header, a new address per request: the IP ceiling is bypassed, parent, device and global ceilings hold", async () => {
  // Same parent address, a new device token and a new forged address each time:
  // the parent ceiling (5) stops it.
  reset();
  let sent = 0;
  for (let n = 1; n <= 8; n++) {
    requestHeaders = { "cf-connecting-ip": `198.51.${n}.9` };
    const response = await deviceN(n, "victim@example.invalid");
    if (response.status === 200) sent++;
    else assert(response.status === 429, `request ${n}`);
  }
  assert(sent === 5 && mails.length === 5, "parent ceiling: five mails only");
  assert(
    capCalls.every((c) => c.p_address_key !== null),
    "every call named a (forged) address, so the address ceiling never fired",
  );

  // Same device token and parent, a new forged address each time: the device
  // ceiling (5) stops it.
  reset();
  sent = 0;
  for (let n = 1; n <= 8; n++) {
    requestHeaders = { "cf-connecting-ip": `203.0.${n}.9` };
    if (deviceRows[0]) deviceRows[0].requested_at = ago(11);
    const response = await device();
    if (response.status === 200) sent++;
    else assert(response.status === 429, `request ${n}`);
  }
  assert(sent === 5 && mails.length === 5, "device ceiling: five mails only");

  // A new parent, a new device and a new forged address for every request: only
  // the global ceiling stops it (270 of the shared 300 are already used).
  reset();
  counters.set(`g:${today()}|${today()}`, GLOBAL_CEILING - 30);
  sent = 0;
  for (let n = 1; n <= 60; n++) {
    requestHeaders = { "cf-connecting-ip": `192.0.${n}.9` };
    const response = await deviceN(n);
    if (response.status === 200) sent++;
    else assert(response.status === 429, `request ${n}`);
  }
  assert(sent === 30 && mails.length === 30, "global ceiling: thirty mails");
  assert(
    globalCount() === GLOBAL_CEILING,
    "the global counter stops exactly at the ceiling",
  );
});

Deno.test("no address header at all: no IP ceiling, the global, parent and device ceilings still hold", async () => {
  reset();
  // 25 different parents and devices without any header: the IP ceiling (20)
  // would have stopped the 21st if there were an address.
  for (let n = 1; n <= 25; n++) {
    assert((await deviceN(n)).status === 200, `request ${n}`);
  }
  assert(
    capCalls.every((c) => c.p_address_key === null),
    "no address key was named",
  );
  assert(
    !Array.from(counters.keys()).some((k) => k.startsWith("i:")),
    "no address counter exists",
  );
  assert(globalCount() === 25, "the global counter counts");
  // The other ceilings are unchanged without a header.
  for (let n = 1; n <= 5; n++) {
    assert(
      (await deviceN(100 + n, "same@example.invalid")).status === 200,
      `same parent ${n}`,
    );
  }
  assert(
    (await deviceN(106, "same@example.invalid")).status === 429,
    "parent ceiling without a header",
  );
  // 25 + 5 mails counted so far: raise the counter to leave exactly one.
  counters.set(`g:${today()}|${today()}`, GLOBAL_CEILING - 1);
  assert(
    (await deviceN(200)).status === 200 &&
      (await deviceN(201)).status === 429,
    "global ceiling without a header",
  );
});

// ---------------------------------------------------------------------------
// O2-041: a link that cannot be used gives ONE answer whatever the reason, on
// both paths, and changes nothing.
const UNKNOWN_LINK = "x".repeat(43);

async function expectDeadLink(label: string, token: unknown) {
  const world = () =>
    JSON.stringify({
      stored,
      deviceRows,
      decisions,
      deleted,
      counters: [...counters],
      mails: mails.length,
    });
  const before = world();
  for (
    const body of [
      { action: "view", token },
      { action: "decide", token, decision: "approve" },
      { action: "decide", token, decision: "deny" },
    ]
  ) {
    const response = await post(body);
    const name = `${label}: ${body.action} ${body.decision ?? ""}`;
    assert(response.status === 410, `${name} status ${response.status}`);
    const text = await response.text();
    assert(text === '{"status":"expired"}', `${name} body ${text}`);
  }
  assert(world() === before, `${label}: nothing changed`);
}

async function accountLink(): Promise<string> {
  assert((await post(REQUEST, "teen-token")).status === 200, "request");
  return linkToken();
}

async function deviceLinkToken(): Promise<string> {
  assert((await device()).status === 200, "request_device");
  return linkToken();
}

Deno.test("O2-041: an unknown or malformed link gives the neutral answer beside live links", async () => {
  reset();
  await accountLink();
  await deviceLinkToken();
  for (const token of [UNKNOWN_LINK, "short", "", undefined, null, 7, {}]) {
    await expectDeadLink(`token ${JSON.stringify(token)}`, token);
  }
});

Deno.test("O2-041: account path, an expired, used or replaced link gives the neutral answer", async () => {
  reset();
  let token = await accountLink();
  stored = { ...stored!, expires_at: "2000-01-01T00:00:00Z" };
  await expectDeadLink("expired", token);

  reset();
  token = await accountLink();
  await post({ action: "decide", token, decision: "approve" });
  assert(stored!.status === "approved", "approved");
  await expectDeadLink("approved", token);

  reset();
  token = await accountLink();
  await post({ action: "decide", token, decision: "deny" });
  assert(stored === null && deleted.length === 1, "denied: account deleted");
  await expectDeadLink("denied", token);

  reset();
  token = await accountLink();
  stored = { ...stored!, requested_at: ago(11) };
  const newer = await accountLink();
  assert(newer !== token, "a second mail has another link");
  await expectDeadLink("replaced", token);
  const view = await post({ action: "view", token: newer });
  assert(view.status === 200, "the newer link works");
});

Deno.test("O2-041: device path, an expired, used or replaced link gives the neutral answer", async () => {
  reset();
  let token = await deviceLinkToken();
  deviceRows[0].expires_at = "2000-01-01T00:00:00Z";
  await expectDeadLink("expired", token);

  for (const decision of ["approve", "deny"]) {
    reset();
    token = await deviceLinkToken();
    const done = await post({ action: "decide", token, decision });
    assert(done.status === 200, decision);
    await expectDeadLink(decision, token);
  }

  reset();
  token = await deviceLinkToken();
  deviceRows[0].requested_at = ago(11);
  const newer = await deviceLinkToken();
  await expectDeadLink("replaced", token);
  const view = await post({ action: "view", token: newer });
  assert(view.status === 200, "the newer link works");
});

Deno.test("O2-041: a failed lookup is 503, never a dead link", async () => {
  for (const which of ["account", "device"]) {
    reset();
    const token = await deviceLinkToken();
    if (which === "account") readFault = true;
    else deviceReadFault = true;
    for (const action of ["view", "decide"]) {
      const response = await post({ action, token, decision: "approve" });
      assert(response.status === 503, `${which} ${action} ${response.status}`);
      assert(
        (await response.json()).error === "server_unavailable",
        `${which} ${action} code`,
      );
    }
    assert(deviceRows[0].status === "pending", "the link stays open");
  }
});

Deno.test("O2-041: of parallel decisions on one account link exactly one takes effect", async () => {
  for (
    const order of [
      ["approve", "deny"],
      ["deny", "approve"],
      ["approve", "approve"],
      ["deny", "deny"],
    ]
  ) {
    reset();
    const token = await accountLink();
    const answers = await Promise.all(
      order.map((decision) => post({ action: "decide", token, decision })),
    );
    const codes = answers.map((r) => r.status).sort();
    assert(JSON.stringify(codes) === "[200,410]", `${order}: ${codes}`);
    const won = await answers.find((r) => r.status === 200)!.json();
    if (won.status === "approved") {
      assert(deleted.length === 0, `${order}: an approved account is kept`);
      assert(stored!.status === "approved", `${order}: approved`);
    } else {
      assert(deleted.length === 1, `${order}: deleted once`);
      assert(stored === null, `${order}: no row`);
    }
  }
});

Deno.test("O2-041: a link replaced between lookup and decision decides nothing", async () => {
  for (const decision of ["approve", "deny"]) {
    reset();
    let token = await accountLink();
    onAccountPatch = () => {
      stored = { ...stored!, token_digest: "newer-link" };
    };
    const account = await post({ action: "decide", token, decision });
    assert(account.status === 410, `account ${decision} ${account.status}`);
    assert(stored!.status === "pending", "the newer request stays open");
    assert(deleted.length === 0, "no account deleted");

    reset();
    token = await deviceLinkToken();
    onDevicePatch = () => {
      deviceRows[0].link_digest = "newer-link";
    };
    const onDevice = await post({ action: "decide", token, decision });
    assert(onDevice.status === 410, `device ${decision} ${onDevice.status}`);
    assert(deviceRows[0].status === "pending", "the newer request stays open");
    assert(decisions.length === 0, "no trace");
  }
});

Deno.test("O2-041: an account that cannot be deleted leaves the link open for another try", async () => {
  reset();
  const token = await accountLink();
  const before = JSON.stringify(stored);
  accountDeleteFault = true;
  const failed = await post({ action: "decide", token, decision: "deny" });
  assert(failed.status === 503, `status ${failed.status}`);
  assert(JSON.stringify(stored) === before, "the row is as before");
  // The first hand-back fails, the retry succeeds.
  patchFaultAfter = 1;
  patchFaults = 1;
  await post({ action: "decide", token, decision: "deny" });
  assert(JSON.stringify(stored) === before, "the retry opened it again");
  // Both fail: one line without any data, and no approval.
  patchFaultAfter = 1;
  patchFaults = 2;
  const { logged: lines } = await capturingErrors(() =>
    post({ action: "decide", token, decision: "deny" })
  );
  assert(
    JSON.stringify(lines) ===
      JSON.stringify(['{"event":"motion_consent_reopen_failed"}']),
    `lines ${lines}`,
  );
  assert(stored!.status === "denied", "closed, not approved");
  // Nothing resets the row here: the same link finishes the denial, and only
  // the denial.
  const view = await post({ action: "view", token });
  assert(view.status === 200, "the parent can come back to the decision");
  const approve = await post({ action: "decide", token, decision: "approve" });
  assert(approve.status === 410, "a denial cannot turn into an approval");
  assert(stored!.status === "denied", "still denied");
  accountDeleteFault = false;
  const again = await post({ action: "decide", token, decision: "deny" });
  assert(again.status === 200 && deleted.length === 1, "the next try works");
  assert(stored === null, "the account and its row are gone");
});

Deno.test("O2-041: a denial that failed does not open a row that a later denial took over", async () => {
  reset();
  const token = await accountLink();
  accountDeleteFault = true;
  const later = "2099-01-01T00:00:00.000Z";
  onAccountDelete = () => {
    stored = { ...stored!, decided_at: later };
  };
  const { result, logged } = await capturingErrors(() =>
    post({ action: "decide", token, decision: "deny" })
  );
  assert(result.status === 503, `status ${result.status}`);
  assert(logged.length === 1, "one log line");
  assert(
    stored!.status === "denied" && stored!.decided_at === later,
    "the later denial keeps the row",
  );
  // Two denials read the same unfinished one: the second finds it taken.
  stored = { ...stored!, decided_at: ago(1) };
  onAccountPatch = () => {
    stored = { ...stored!, decided_at: later };
  };
  const second = await post({ action: "decide", token, decision: "deny" });
  assert(second.status === 410, `second ${second.status}`);
  assert(deleted.length === 0, "it did not delete");
});

Deno.test("O2-041: an unfinished denial takes no new request for ten minutes, and an expired link does not finish it", async () => {
  reset();
  const token = await accountLink();
  stored = { ...stored!, status: "denied", decided_at: ago(1) };
  const early = await post(REQUEST, "teen-token");
  assert(early.status === 429, `early ${early.status}`);
  assert((await early.json()).error === "too_soon", "too_soon");
  assert(mails.length === 1 && globalCount() === 1, "no mail, no slot");

  const open = stored;
  stored = { ...open, expires_at: "2000-01-01T00:00:00Z" };
  await expectDeadLink("denied and expired", token);

  stored = { ...open, decided_at: ago(11) };
  const later = await post(REQUEST, "teen-token");
  assert(later.status === 200, `later ${later.status}`);
  await expectDeadLink("denied, then replaced", token);
});

Deno.test("O2-041: a link that expires between lookup and decision decides nothing", async () => {
  for (const decision of ["approve", "deny"]) {
    reset();
    let token = await accountLink();
    onAccountPatch = () => {
      stored = { ...stored!, expires_at: "2000-01-01T00:00:00Z" };
    };
    const account = await post({ action: "decide", token, decision });
    assert(account.status === 410, `account ${decision} ${account.status}`);
    assert(stored!.status === "pending" && deleted.length === 0, "unchanged");

    reset();
    token = await deviceLinkToken();
    onDevicePatch = () => {
      deviceRows[0].expires_at = "2000-01-01T00:00:00Z";
    };
    const onDevice = await post({ action: "decide", token, decision });
    assert(onDevice.status === 410, `device ${decision} ${onDevice.status}`);
    assert(deviceRows[0].status === "pending", "unchanged");
  }
});

// O2-041: parallel requests, per path. The database side of the same facts is
// in tests/local/consent_paths_local_test.ts (real Postgres).
Deno.test("O2-041: parallel requests of one device send exactly one mail", async () => {
  reset();
  smtp.options = { delayMs: 150 };
  const responses = await Promise.all(
    Array.from({ length: 5 }, () => device()),
  );
  const statuses = responses.map((r) => r.status).sort();
  assert(
    JSON.stringify(statuses) === JSON.stringify([200, 429, 429, 429, 429]),
    `statuses ${statuses}`,
  );
  for (const r of responses.filter((x) => x.status === 429)) {
    assert((await r.json()).error === "too_soon", "the losers get too_soon");
  }
  assert(mails.length === 1, `mails ${mails.length}`);
  assert(deviceRows.length === 1, "one row");
  assert(globalCount() === 1, "one slot");
});

Deno.test("O2-041: parallel requests never pass the global ceiling, per path", async () => {
  reset();
  smtp.options = { delayMs: 100 };
  counters.set(`g:${today()}|${today()}`, GLOBAL_CEILING - 3);
  const devices = await Promise.all(
    Array.from({ length: 8 }, (_, n) => deviceN(n + 1)),
  );
  assert(
    devices.filter((r) => r.status === 200).length === 3 &&
      devices.filter((r) => r.status === 429).length === 5,
    `device ${devices.map((r) => r.status)}`,
  );
  assert(mails.length === 3 && globalCount() === GLOBAL_CEILING, "three mails");
  assert(deviceRows.length === 3, "refused claims left nothing");

  reset();
  smtp.options = { delayMs: 100 };
  // The fixture knows one teen, and the row claim alone lets one request of one
  // teen through; so the ceiling is already full here. Several teens racing for
  // the last slots are in tests/local/consent_paths_local_test.ts.
  counters.set(`g:${today()}|${today()}`, GLOBAL_CEILING);
  const account = await Promise.all(
    Array.from({ length: 5 }, () => post(REQUEST, "teen-token")),
  );
  for (const r of account) {
    assert(r.status === 429, `account ${r.status}`);
    assert((await r.json()).error === "daily_limit", "the ceiling refused it");
  }
  assert(mails.length === 0 && globalCount() === GLOBAL_CEILING, "no mail");
  assert(stored === null, "no row");
});

// ---------------------------------------------------------------------------
// O2-042: the pending parent address (OST-092, OST-187). Keys are made here.
const testKey = () => crypto.randomUUID() + crypto.randomUUID();
const parentCounters = () =>
  [...counters.keys()].filter((k) => k.startsWith("p:"));

Deno.test("O2-042: one address is one, whatever its letter case or spacing; other people stay apart", () => {
  const same: [string, string][] = [
    [" P.One@Example.invalid\t", "p.one@example.invalid"],
    ["\u00a0p@example.invalid\n", "p@example.invalid"],
    ["p@example.invalid.", "p@example.invalid"],
    ["J.Doe+kid@GMAIL.com", "jdoe@gmail.com"],
    ["jdoe@googlemail.com", "jdoe@gmail.com"],
    // Nothing would be left of the local part: kept as typed.
    ["+x@gmail.com", "+x@gmail.com"],
  ];
  for (const [typed, counted] of same) {
    assert(countedAddress(typed) === counted, `${typed} is ${counted}`);
  }
  // Outside Gmail dots and tags may name different people.
  const apart = [
    "jdoe@example.invalid",
    "j.doe@example.invalid",
    "jdoe+kid@example.invalid",
    "jdoe@mail.example.invalid",
    "jdoe@outlook.com",
    "j.doe@outlook.com",
    "jdoe+kid@outlook.com",
    "jdoe@icloud.com",
    "jdoe+kid@icloud.com",
    "jdoe@gmail.com",
    "jdoe@gmail.com.example.invalid",
  ];
  assert(
    new Set(apart.map(countedAddress)).size === apart.length,
    "different addresses are never merged",
  );
});

Deno.test("O2-042: spellings of one address share the five mails a day; the mail goes where it was typed", async () => {
  reset();
  const spellings = [
    "Jane.Doe@Gmail.com",
    " jane.doe@gmail.com ",
    "JANEDOE@gmail.com",
    "janedoe+a@gmail.com",
    "janedoe@googlemail.com",
  ];
  for (const [n, parent] of spellings.entries()) {
    assert((await deviceN(n + 1, parent)).status === 200, parent);
  }
  assert(
    mails.map((m) => m.to).join() ===
      "<jane.doe@gmail.com>,<jane.doe@gmail.com>,<janedoe@gmail.com>," +
        "<janedoe+a@gmail.com>,<janedoe@googlemail.com>",
    "recipients are only trimmed and lower case",
  );
  const sixth = await deviceN(6, "jane.d.oe@gmail.com");
  assert(sixth.status === 429, "the sixth spelling is refused");
  assert((await sixth.json()).error === "daily_limit", "the known answer");
  assert(parentCounters().length === 1, "one counter");
});

Deno.test("O2-042: the stored digest is keyed on both paths and names no address", async () => {
  reset();
  const key = testKey();
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY", `${key}\n`);
  await post(REQUEST, "teen-token");
  await device();
  const plain = await sha256("p@example.invalid");
  const world = JSON.stringify([stored, deviceRows, [...counters]]);
  assert(!world.includes(plain), "no digest that a list of addresses finds");
  assert(!world.includes("p@example.invalid"), "no address");
  assert(!world.includes(key), "no key");
  assert(
    deviceRows[0].parent_email_digest === await keyed("p@example.invalid", key),
    "device row",
  );
  assert(
    stored!.parent_email_digest ===
      await keyed(countedAddress(String(REQUEST.parentEmail)), key),
    "account row",
  );
});

Deno.test("O2-042: a key that is missing, empty or too short falls back to the server key and is named without its value", async () => {
  const get = (values: Record<string, string>) => (name: string) =>
    values[name];
  const key = testKey();
  assert(readParentKeys("server", get({})).current === "server", "missing");
  const empty = readParentKeys(
    "server",
    get({ MOTION_CONSENT_DIGEST_KEY: " " }),
  );
  assert(empty.current === "server" && !empty.issues.length, "empty");
  const same = readParentKeys(
    "server",
    get({
      MOTION_CONSENT_DIGEST_KEY: key,
      MOTION_CONSENT_DIGEST_KEY_PREVIOUS: key,
    }),
  );
  assert(same.current === key && same.previous === null, "one key twice");
  reset();
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY", "short-value");
  const { result, logged } = await capturingErrors(() => device());
  assert(result.status === 200, "nobody is refused");
  assert(
    logged.join() ===
      '{"event":"motion_consent_key_config","issue":"invalid:MOTION_CONSENT_DIGEST_KEY"}',
    `log ${logged.join()}`,
  );
  assert(
    deviceRows[0].parent_email_digest === await keyed("p@example.invalid"),
    "the server key signs",
  );
});

Deno.test("O2-042: a link sent before a key change opens, decides and is withdrawn after it", async () => {
  // From: the unkeyed digest of the function before this change, the server
  // key, and an own key. To: a new key, with and without the previous one.
  const old = testKey();
  for (const before of ["unkeyed", "server", "own"]) {
    for (const keepPrevious of [true, false]) {
      const label = `${before}, previous ${keepPrevious}`;
      for (const path of ["account", "device"]) {
        reset();
        if (before === "own") Deno.env.set("MOTION_CONSENT_DIGEST_KEY", old);
        const sent = path === "account"
          ? await post(REQUEST, "teen-token")
          : await device();
        assert(sent.status === 200, `${label}: sent`);
        const token = linkToken();
        if (before === "unkeyed") {
          const plain = await sha256("p@example.invalid");
          const row = path === "account" ? stored! : deviceRows[0];
          const was = `p:${row.parent_email_digest}|${today()}`;
          row.parent_email_digest = plain;
          if (counters.delete(was)) counters.set(`p:${plain}|${today()}`, 1);
        }
        Deno.env.set("MOTION_CONSENT_DIGEST_KEY", testKey());
        if (keepPrevious && before === "own") {
          Deno.env.set("MOTION_CONSENT_DIGEST_KEY_PREVIOUS", old);
        }
        assert(
          (await post({ action: "view", token })).status === 200,
          `${label}, ${path}: view`,
        );
        const approve = await post({
          action: "decide",
          token,
          decision: "approve",
        });
        assert(approve.status === 200, `${label}, ${path}: approve`);
        const row = path === "account" ? stored! : deviceRows[0];
        assert(row.parent_email_digest === null, `${label}, ${path}: row`);
        assert(parentCounters().length === 0, `${label}, ${path}: counter`);
        const withdraw = await post({ action: "withdraw", token });
        assert(withdraw.status === 200, `${label}, ${path}: withdraw`);
      }
    }
  }
});

Deno.test("O2-042: after a key change the previous key's mails still count, and nothing stays under it", async () => {
  reset();
  const old = testKey();
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY", old);
  for (let n = 1; n <= 3; n++) await deviceN(n, "p@example.invalid");
  const current = testKey();
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY", current);
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY_PREVIOUS", old);
  assert((await deviceN(4, "P@example.invalid")).status === 200, "fourth");
  assert((await deviceN(5, "p@example.invalid")).status === 200, "fifth");
  assert((await deviceN(6, "p@example.invalid")).status === 429, "sixth");
  assert(
    parentCounters().join() ===
      `p:${await keyed("p@example.invalid", current)}|${today()}`,
    "one counter, under the current key",
  );
  // A link of the previous key whose counter another device's refused request
  // has moved: its approval still leaves nothing.
  reset();
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY", old);
  await deviceN(1, "p@example.invalid");
  const link = linkToken();
  counters.set(
    `p:${await keyed("p@example.invalid", old)}|${today()}`,
    5,
  );
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY", current);
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY_PREVIOUS", old);
  assert((await deviceN(2, "p@example.invalid")).status === 429, "refused");
  await post({ action: "decide", token: link, decision: "approve" });
  assert(deviceRows[0].status === "approved", "approved");
  assert(parentCounters().length === 0, "nothing left under either key");
  // Both keys counted (two function versions during a deploy): the current
  // counter goes on.
  const p = await keyed("q@example.invalid", old);
  const c = await keyed("q@example.invalid", current);
  counters.set(`p:${p}|${today()}`, 1);
  counters.set(`p:${c}|${today()}`, 1);
  assert(
    (await deviceN(7, "q@example.invalid")).status === 200,
    "a counter under both keys refuses nobody",
  );
  assert(counters.get(`p:${c}|${today()}`) === 2, "counted under the current");
  // The database does not answer: 503, no claim, no mail.
  const sent = mails.length;
  counterFaults = 1;
  const down = await deviceN(8, "r@example.invalid");
  assert(down.status === 503, "an outage is an outage");
  assert((await down.json()).error === "server_unavailable", "known answer");
  assert(mails.length === sent, "no mail");
});

Deno.test("O2-042: approval leaves nothing of the parent address; refusal keeps the counter", async () => {
  reset();
  await device();
  const digest = String(deviceRows[0].parent_email_digest);
  counters.set(`p:${digest}|2000-01-01`, 1); // an earlier day of the address
  counters.set(`p:${"0".repeat(64)}|${today()}`, 2); // someone else
  const world = () => JSON.stringify([deviceRows, [...counters], decisions]);
  assert(world().includes(digest), "pending: the digest is there");
  const approve = { action: "decide", token: linkToken(), decision: "approve" };
  assert((await post(approve)).status === 200, "approved");
  assert(!world().includes(digest), "approved: nothing of it is left");
  assert(
    parentCounters().join() === `p:${"0".repeat(64)}|${today()}`,
    "the counter of another address stays",
  );
  assert(
    counters.has(`d:${await sha256(DEVICE)}|${today()}`),
    "device counter",
  );

  reset();
  await device();
  await post({ action: "decide", token: linkToken(), decision: "deny" });
  assert(deviceRows[0].parent_email_digest === null, "refused: row cleared");
  assert(parentCounters().length === 1, "a refusal does not open the quota");
});

Deno.test("O2-042: a refusal works after a key change, on both paths", async () => {
  for (const path of ["account", "device"]) {
    reset();
    Deno.env.set("MOTION_CONSENT_DIGEST_KEY", testKey());
    await (path === "account" ? post(REQUEST, "teen-token") : device());
    Deno.env.set("MOTION_CONSENT_DIGEST_KEY", testKey());
    const deny = await post({
      action: "decide",
      token: linkToken(),
      decision: "deny",
    });
    assert((await deny.json()).status === "denied", `${path}: denied`);
  }
});

Deno.test("O2-042: request and approval write no address, digest or key to the log", async () => {
  const names = ["log", "info", "warn", "error", "debug"] as const;
  const kept = names.map((name) => console[name]);
  const lines: string[] = [];
  for (const name of names) {
    console[name] = (...args: unknown[]) => void lines.push(args.join(" "));
  }
  try {
    for (const path of ["account", "device"]) {
      reset();
      const key = testKey();
      Deno.env.set("MOTION_CONSENT_DIGEST_KEY", key);
      Deno.env.set("MOTION_CONSENT_DIGEST_KEY_PREVIOUS", testKey());
      await (path === "account" ? post(REQUEST, "teen-token") : device());
      const token = linkToken();
      await post({ action: "decide", token, decision: "approve" });
    }
  } finally {
    names.forEach((name, n) => console[name] = kept[n]);
  }
  assert(lines.length === 0, `logged ${lines.length} lines`);
});

Deno.test("O2-042: a counter that cannot be removed is tried twice, logged without data, and the approval stands", async () => {
  for (const faults of [1, 2]) {
    reset();
    await device();
    counterFaults = faults;
    const { result, logged } = await capturingErrors(() =>
      post({ action: "decide", token: linkToken(), decision: "approve" })
    );
    assert(result.status === 200, "approved");
    assert(deviceRows[0].status === "approved", "row approved");
    assert(parentCounters().length === faults - 1, `${faults}: counter`);
    assert(
      logged.join() ===
        (faults === 1 ? "" : '{"event":"motion_consent_forget_failed"}'),
      `log ${logged.join()}`,
    );
  }
});

// ---------------------------------------------------------------------------
// P2-30: the 13+ path counts the mails of one parent address too.

// The fixture knows one teen; without its row it is another account.
function anotherAccount(parentEmail: string): Promise<Response> {
  stored = null;
  return post({ action: "request", parentEmail }, "teen-token");
}

Deno.test("P2-30: one parent address gets five mails a day, whichever accounts ask", async () => {
  reset();
  for (const n of [1, 2, 3, 4, 5]) {
    const sent = await anotherAccount(
      n % 2 ? "Ann.B@gmail.com" : "annb@gmail.com",
    );
    assert(sent.status === 200, `mail ${n}: ${sent.status}`);
  }
  requestHeaders = { "cf-connecting-ip": RAW_ADDRESS };
  const claims = claimCalls.length;
  const sixth = await anotherAccount("annb+x@googlemail.com");
  assert(sixth.status === 429, `sixth ${sixth.status}`);
  assert((await sixth.json()).error === "daily_limit", "the known answer");
  assert(mails.length === 5, "five mails");
  assert(claimCalls.length === claims && stored === null, "no row, no claim");
  assert(globalCount() === 5, "the global slot went back");
  assert(usedKeys("i:").length === 0, "the address slot went back");
  assert(parentCounters().length === 1, "one counter");
  assert((await anotherAccount("other@gmail.com")).status === 200, "others");
});

Deno.test("P2-30: both paths share the five mails of one parent address", async () => {
  reset();
  const parent = "p@example.invalid";
  for (const n of [1, 2, 3]) {
    assert((await deviceN(n, parent)).status === 200, `device ${n}`);
  }
  assert((await anotherAccount(parent)).status === 200, "account, fourth");
  assert((await anotherAccount(parent)).status === 200, "account, fifth");
  assert((await anotherAccount(parent)).status === 429, "account, sixth");
  assert((await deviceN(4, parent)).status === 429, "device, sixth");
  assert(mails.length === 5, "five mails");
});

Deno.test("P2-30: a mail that was not sent and a lost claim give the parent slot back", async () => {
  reset();
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  const { result } = await capturingErrors(() => post(REQUEST, "teen-token"));
  assert(result.status === 503, "mail unavailable");
  assert(claimCalls.length === 1, "it was claimed");
  assert(usedKeys("p:").length === 0, "no mail, no count");
  smtp.options = {};
  claimAnswer = "too_soon";
  assert((await post(REQUEST, "teen-token")).status === 429, "too soon");
  assert(usedKeys("p:").length === 0, "a lost claim counts nothing");
  claimAnswer = null;
  slotFault = "p:";
  const down = await post(REQUEST, "teen-token");
  assert(down.status === 503, "a counter that does not answer");
  assert(globalCount() === 0 && mails.length === 0, "nothing is left");
});

Deno.test("P2-30: an approval removes the parent counter, a refusal keeps it", async () => {
  reset();
  await post(REQUEST, "teen-token");
  assert(usedKeys("p:").length === 1, "counted");
  const digest = String(stored!.parent_email_digest);
  const token = linkToken();
  await post({ action: "decide", token, decision: "approve" });
  assert(stored!.status === "approved", "approved");
  assert(
    !JSON.stringify([stored, [...counters]]).includes(digest),
    "nothing of the address is left",
  );
  for (const refusal of ["delete", "keep"]) {
    reset();
    Deno.env.set("MOTION_CONSENT_REFUSAL", refusal);
    await post(REQUEST, "teen-token");
    const link = linkToken();
    const answer = await post({
      action: "decide",
      token: link,
      decision: "deny",
    });
    assert(answer.status === 200, `${refusal}: refused`);
    assert(usedKeys("p:").length === 1, `${refusal}: the counter stays`);
  }
});

Deno.test("P2-30: a parent counter that cannot be removed does not undo the approval", async () => {
  reset();
  await post(REQUEST, "teen-token");
  counterFaults = 2;
  const { result, logged } = await capturingErrors(() =>
    post({ action: "decide", token: linkToken(), decision: "approve" })
  );
  assert(result.status === 200 && stored!.status === "approved", "approved");
  assert(
    logged.join() === '{"event":"motion_consent_forget_failed"}',
    `log ${logged.join()}`,
  );
});

Deno.test("P2-30: after a key change the 13+ path counts on and the waiting row moves too", async () => {
  reset();
  const parent = "p@example.invalid";
  const [old, current] = [testKey(), testKey()];
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY", old);
  for (let n = 1; n <= 4; n++) await anotherAccount(parent);
  const waiting = linkToken();
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY", current);
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY_PREVIOUS", old);
  // A device moves the counter; the waiting account row goes with it.
  assert((await deviceN(1, parent)).status === 200, "fifth");
  assert((await deviceN(2, parent)).status === 429, "sixth, device");
  const now = await keyed(parent, current);
  assert(stored!.parent_email_digest === now, "the row has the current digest");
  await post({ action: "decide", token: waiting, decision: "approve" });
  assert(stored!.status === "approved", "approved");
  assert(parentCounters().length === 0, "nothing left under either key");

  // The account path moves it as well, and a mail that was not sent restores
  // the earlier row with the digest its counter now has.
  reset();
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY", old);
  await post(REQUEST, "teen-token");
  const earlier = linkToken();
  stored!.requested_at = ago(20);
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY", current);
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY_PREVIOUS", old);
  smtp.options = { authReply: "535 5.7.8 bad credentials" };
  const { result } = await capturingErrors(() => post(REQUEST, "teen-token"));
  assert(result.status === 503, "mail unavailable");
  assert(usedKeys("p:").join() === `p:${now}`, "one counter, current key");
  assert(stored!.token_digest === await sha256(earlier), "the earlier link");
  await post({ action: "decide", token: earlier, decision: "approve" });
  assert(parentCounters().length === 0, "its approval finds the counter");

  // The database does not answer: 503, no slot, no mail.
  reset();
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY", current);
  Deno.env.set("MOTION_CONSENT_DIGEST_KEY_PREVIOUS", old);
  counterFaults = 1;
  const down = await post(REQUEST, "teen-token");
  assert(down.status === 503, "an outage is an outage");
  assert(globalCount() === 0 && mails.length === 0, "no slot, no mail");
});

Deno.test("P2-30: a mail whose reply is lost keeps its link, row and count on both paths", async () => {
  for (const path of ["account", "device"]) {
    reset();
    smtp.options = { afterMessage: "close" };
    const { result, logged } = await capturingErrors(() =>
      path === "account" ? post(REQUEST, "teen-token") : device()
    );
    assert(result.status === 200, `${path}: ${result.status}`);
    assert((await result.json()).status === "pending", `${path}: pending`);
    assert(
      logged.join() ===
        '{"event":"motion_consent_mail_failed","failure":"network","stage":"data"}',
      `${path}: log ${logged.join()}`,
    );
    assert(usedKeys("p:").length === 1, `${path}: the mail counts`);
    assert(globalCount() === 1, `${path}: globally too`);
    // The mail did arrive: its link works.
    smtp.options = {};
    const approve = await post({
      action: "decide",
      token: linkToken(),
      decision: "approve",
    });
    assert((await approve.json()).status === "approved", `${path}: approved`);
  }
});

Deno.test("P2-30: a mail refused after its text is not sent and leaves nothing", async () => {
  for (const path of ["account", "device"]) {
    reset();
    smtp.options = { afterMessage: "554 5.7.1 rejected" };
    const { result } = await capturingErrors(() =>
      path === "account" ? post(REQUEST, "teen-token") : device()
    );
    assert(result.status === 503, `${path}: ${result.status}`);
    assert(
      (await result.json()).error === "mail_unavailable",
      `${path}: the known answer`,
    );
    assert(
      usedKeys("p:").length === 0 && globalCount() === 0,
      `${path}: no count`,
    );
  }
});

// One account request with [own] as the account's address.
async function requestAs(own: string, parentEmail: string): Promise<Response> {
  reset();
  teenEmail = own;
  try {
    return await post({ action: "request", parentEmail }, "teen-token");
  } finally {
    teenEmail = TEEN_EMAIL;
  }
}

Deno.test("O2-056: the account's own address gets the known answer in every spelling", async () => {
  const cases: [string, string][] = [
    ["jane.doe@gmail.com", "jane.doe@gmail.com"],
    ["jane.doe@gmail.com", "JaneDoe@Gmail.com"],
    ["janedoe@gmail.com", "j.a.n.e.doe@gmail.com"],
    ["janedoe@gmail.com", "janedoe+parent@gmail.com"],
    ["janedoe+app@gmail.com", "janedoe@gmail.com"],
    ["janedoe@gmail.com", "jane.doe+parent@googlemail.com"],
    ["jane.doe@googlemail.com", "janedoe@gmail.com"],
    ["janedoe@gmail.com", " janedoe@gmail.com. "],
    ["Teen@Example.invalid", "teen@example.invalid"],
    ["teen@example.invalid", "TEEN@example.invalid."],
  ];
  for (const [own, parentEmail] of cases) {
    const response = await requestAs(own, parentEmail);
    const label = `${own} / ${parentEmail}`;
    assert(response.status === 400, `${label}: ${response.status}`);
    assert(
      (await response.json()).error === "parent_email_is_teen",
      `${label}: the known answer`,
    );
    assert(
      mails.length === 0 && upserts.length === 0 && counters.size === 0,
      `${label}: nothing sent, stored or counted`,
    );
  }
});

Deno.test("O2-056: another person's address passes and gets the mail as typed", async () => {
  const cases: [string, string][] = [
    ["janedoe@gmail.com", "john.doe+home@gmail.com"],
    ["teen@example.invalid", "teen+parent@example.invalid"],
    ["jane.doe@example.invalid", "janedoe@example.invalid"],
    ["janedoe@gmail.com", "janedoe@example.invalid"],
    ["janedoe@gmail.com", "janedoe@gmail.com.example.invalid"],
  ];
  for (const [own, parentEmail] of cases) {
    const response = await requestAs(own, parentEmail);
    const label = `${own} / ${parentEmail}`;
    assert(response.status === 200, `${label}: ${response.status}`);
    assert(
      mails.length === 1 && mails[0].to === `<${parentEmail}>`,
      `${label}: the address as typed`,
    );
  }
});

// O2-056, decision 18: MOTION_CONSENT_REFUSAL=keep. Off (unset) is what every
// test above runs with.
function keepRefused() {
  Deno.env.set("MOTION_CONSENT_REFUSAL", "keep");
}

Deno.test("O2-056: a kept refusal deletes nothing, restricts at once and keeps no digest", async () => {
  reset();
  keepRefused();
  const token = await accountLink();
  assert(stored!.parent_email_digest !== null, "pending: the digest is there");
  const deny = await post({ action: "decide", token, decision: "deny" });
  assert(deny.status === 200, `status ${deny.status}`);
  assert((await deny.json()).status === "denied", "same answer as before");
  assert(deleted.length === 0 && stored !== null, "the account stays");
  assert(stored!.status === "denied", "denied is not an approval");
  assert(typeof stored!.decided_at === "string", "the day of the refusal");
  for (const key of ["token_digest", "manage_digest", "parent_email_digest"]) {
    assert(stored![key] === null, `${key} is gone`);
  }
  assert(
    JSON.stringify(decisions) ===
      JSON.stringify([{ status: "denied", method: "email_link" }]),
    "one anonymous trace",
  );
  const after = JSON.stringify(stored);
  await expectDeadLink("used by a kept refusal", token);
  assert(JSON.stringify(stored) === after, "the used link changes nothing");
});

Deno.test("O2-056: only the exact value keeps the account; anything else is off", async () => {
  for (const value of [null, "", "KEEP", "true", "1", "delete"]) {
    reset();
    if (value !== null) Deno.env.set("MOTION_CONSENT_REFUSAL", value);
    const token = await accountLink();
    const deny = await post({ action: "decide", token, decision: "deny" });
    assert(deny.status === 200, `${value}: status ${deny.status}`);
    assert(deleted.length === 1, `${value}: deletes as before`);
    assert(
      mails[0].text.includes("If you decline, the account is deleted."),
      `${value}: the mail says so`,
    );
  }
});

Deno.test("O2-056: a kept refusal is final: no new request, no mail, no slot", async () => {
  reset();
  keepRefused();
  const token = await accountLink();
  await post({ action: "decide", token, decision: "deny" });
  stored = { ...stored!, decided_at: ago(60 * 24), requests_day: "2000-01-01" };
  const row = JSON.stringify(stored);
  for (const on of [true, false]) {
    if (!on) Deno.env.delete("MOTION_CONSENT_REFUSAL");
    const again = await post(REQUEST, "teen-token");
    assert(again.status === 409, `${on}: status ${again.status}`);
    assert((await again.json()).error === "already_decided", `${on}: error`);
    assert(JSON.stringify(stored) === row, `${on}: the refusal stays`);
    assert(
      mails.length === 1 && globalCount() === 1,
      `${on}: no mail, no slot`,
    );
  }
});

Deno.test("O2-056: a refusal that lands during a new request wins", async () => {
  reset();
  keepRefused();
  const token = await accountLink();
  stored = { ...stored!, requested_at: ago(11) };
  // The parent refuses with the first link after the row was read for a resend.
  onSlot = () => {
    onSlot = undefined;
    stored = {
      ...stored!,
      status: "denied",
      decided_at: ago(0),
      token_digest: null,
      manage_digest: null,
      parent_email_digest: null,
    };
  };
  const again = await post(REQUEST, "teen-token");
  assert(again.status === 409, `status ${again.status}`);
  assert((await again.json()).error === "already_decided", "error");
  assert(stored!.status === "denied", "the refusal stays");
  assert(mails.length === 1 && globalCount() === 1, "no mail, slot back");
  await expectDeadLink("after the refusal", token);
});

Deno.test("O2-056: a kept refusal that cannot be stored is 503 and the link still works", async () => {
  reset();
  keepRefused();
  const token = await accountLink();
  const before = JSON.stringify(stored);
  patchFaults = 1;
  const failed = await post({ action: "decide", token, decision: "deny" });
  assert(failed.status === 503, `status ${failed.status}`);
  assert(JSON.stringify(stored) === before, "nothing changed");
  const again = await post({ action: "decide", token, decision: "deny" });
  assert(again.status === 200, `again ${again.status}`);
  assert(stored!.status === "denied" && deleted.length === 0, "kept");
});

Deno.test("O2-056: a denial left unfinished before the switch is finished without a deletion", async () => {
  reset();
  const token = await accountLink();
  stored = { ...stored!, status: "denied", decided_at: ago(20) };
  keepRefused();
  const request = await post(REQUEST, "teen-token");
  assert(request.status === 409, `request ${request.status}`);
  const approve = await post({ action: "decide", token, decision: "approve" });
  assert(approve.status === 410, "no approval out of a denial");
  const deny = await post({ action: "decide", token, decision: "deny" });
  assert(deny.status === 200, `deny ${deny.status}`);
  assert(deleted.length === 0, "nothing deleted");
  assert(stored!.token_digest === null, "finished");
});

Deno.test("O2-056: a withdrawal deletes nothing, in both positions", async () => {
  for (const on of [false, true]) {
    reset();
    if (on) keepRefused();
    const token = await accountLink();
    await post({ action: "decide", token, decision: "approve" });
    const back = await post({ action: "withdraw", token });
    assert(back.status === 200, `${on}: status ${back.status}`);
    assert(stored!.status === "withdrawn", `${on}: withdrawn`);
    assert(deleted.length === 0, `${on}: the account stays`);
  }
});

Deno.test("O2-056: the device can read a kept refusal again; it stays final", async () => {
  reset();
  keepRefused();
  const token = await deviceLinkToken();
  await post({ action: "decide", token, decision: "deny" });
  for (const time of ["first", "second"]) {
    const read = await post({ action: "status", deviceToken: DEVICE });
    assert((await read.json()).status === "denied", `${time} read`);
  }
  assert(deviceRows.length === 1, "the 30 day clock removes it");
  assert(deviceRows[0].parent_email_digest === null, "no parent digest");
  const restart = await device();
  assert(restart.status === 409, `restart ${restart.status}`);
});

// Per language: refusal kept, refusal deleted, what an ignored mail means.
const REFUSAL_WORDS: Record<string, [string, string, string]> = {
  "en": [
    "If you decline, the account stays limited; this does not delete the account.",
    "If you decline, the account is deleted.",
    "an account that is not approved stays limited.",
  ],
  "tr": [
    "Reddedersen hesap kısıtlı kalır; hesap bununla silinmez.",
    "Reddedersen hesap silinir.",
    "onaylanmayan hesap kısıtlı kalır.",
  ],
  "es-419": [
    "Si rechazas, la cuenta sigue limitada; esto no elimina la cuenta.",
    "Si rechazas, la cuenta se elimina.",
    "una cuenta sin aprobar sigue limitada.",
  ],
  "pt-BR": [
    "Se você recusar, a conta continua limitada; isso não exclui a conta.",
    "Se você recusar, a conta será excluída.",
    "uma conta não aprovada continua limitada.",
  ],
  "de": [
    "Wenn du ablehnst, bleibt das Konto eingeschränkt; gelöscht wird es dadurch nicht.",
    "Wenn du ablehnst, wird das Konto gelöscht.",
    "Ein Konto ohne deine Zustimmung bleibt eingeschränkt.",
  ],
  "fr": [
    "Si tu refuses, le compte reste limité ; cela ne supprime pas le compte.",
    "Si tu refuses, le compte est supprimé.",
    "un compte non approuvé reste limité.",
  ],
  "ja": [
    "拒否した場合、アカウントは制限されたままになります。拒否によってアカウントが削除されることはありません。",
    "拒否した場合、アカウントは削除されます。",
    "承認されていないアカウントは制限されたままになります。",
  ],
  "ar": [
    "إذا رفضت، يبقى الحساب مقيّدًا؛ ولا يؤدي الرفض إلى حذف الحساب.",
    "إذا رفضت، يُحذف الحساب.",
    "يبقى الحساب غير المُوافَق عليه مقيّدًا.",
  ],
  "it": [
    "Se rifiuti, l'account resta limitato; il rifiuto non elimina l'account.",
    "Se rifiuti, l'account viene eliminato.",
    "un account non approvato resta limitato.",
  ],
  "ko": [
    "거절하면 계정은 제한된 상태로 유지되며, 거절만으로 계정이 삭제되지는 않습니다.",
    "거절하면 계정이 삭제됩니다.",
    "승인되지 않은 계정은 제한된 상태로 유지됩니다.",
  ],
  "id": [
    "Jika Anda menolak, akun tetap dibatasi; penolakan tidak menghapus akun.",
    "Jika Anda menolak, akun akan dihapus.",
    "akun yang belum disetujui tetap dibatasi.",
  ],
  "pl": [
    "Jeśli odrzucisz, konto pozostanie ograniczone; odmowa nie usuwa konta.",
    "Jeśli odrzucisz, konto zostanie usunięte.",
    "niezatwierdzone konto pozostaje ograniczone.",
  ],
  "hi": [
    "अस्वीकार करने पर खाता सीमित रहेगा; इससे खाता मिटाया नहीं जाता।",
    "अस्वीकार करने पर खाता मिटा दिया जाएगा।",
    "बिना स्वीकृति वाला खाता सीमित रहता है।",
  ],
  "zh-Hans": [
    "如果你拒绝，该账户将继续受限；拒绝不会删除该账户。",
    "如果你拒绝，该账户将被删除。",
    "未获批准的账户将继续受限。",
  ],
};

Deno.test("O2-056: the approved refusal words of every language stand in the mail", () => {
  assert(Object.keys(REFUSAL_WORDS).length === 14, "fourteen languages");
  for (const locale of consentLocales) {
    const [kept, gone, ignored] = REFUSAL_WORDS[locale];
    const values = { link: "L", expiresAt: "D" };
    for (
      const [mode, yes, no] of [["kept", kept, gone], ["deleted", gone, kept]]
    ) {
      const part = consentEmail(locale, values, mode as "kept" | "deleted")
        .text.split("\n\n").at(-3)!;
      assert(part.startsWith(yes), `${locale} ${mode}`);
      assert(!part.includes(no), `${locale} ${mode}: not the other one`);
      assert(part.endsWith(ignored), `${locale} ${mode}: stays limited`);
    }
  }
});

Deno.test("O2-056: a link keeps what its mail said after the switch is off again", async () => {
  reset();
  keepRefused();
  const token = await accountLink();
  Deno.env.delete("MOTION_CONSENT_REFUSAL");
  const view = await post({ action: "view", token });
  assert((await view.json()).refusal === "kept", "the page is told");
  const deny = await post({ action: "decide", token, decision: "deny" });
  assert(deny.status === 200, `status ${deny.status}`);
  assert(deleted.length === 0 && stored!.status === "denied", "kept");
  assert(stored!.token_digest === null, "finished");

  // The other direction: "deleted" was said, the switch is on: nothing goes.
  reset();
  const other = await accountLink();
  const before = await post({ action: "view", token: other });
  assert((await before.json()).refusal === "deleted", "off: the page is told");
  keepRefused();
  const after = await post({ action: "view", token: other });
  assert((await after.json()).refusal === "kept", "on: the page is told");
  await post({ action: "decide", token: other, decision: "deny" });
  assert(deleted.length === 0 && stored!.status === "denied", "kept too");

  // The page showed "kept" and the switch goes off before the parent decides.
  reset();
  const open = await accountLink();
  keepRefused();
  const shown = (await (await post({ action: "view", token: open })).json())
    .refusal;
  assert(shown === "kept", "the page shows it");
  Deno.env.delete("MOTION_CONSENT_REFUSAL");
  const late = await post({
    action: "decide",
    token: open,
    decision: "deny",
    refusal: shown,
  });
  assert((await late.json()).refusal === "kept", "the answer says it too");
  assert(deleted.length === 0 && stored!.status === "denied", "page kept");
});

Deno.test("O2-056: the mail says what a refusal does, in every language", async () => {
  const values = { link: "L", expiresAt: "D" };
  const seen = new Set<string>();
  for (const locale of consentLocales) {
    const kept = consentEmail(locale, values, "kept").text.split("\n\n");
    const gone = consentEmail(locale, values, "deleted").text.split("\n\n");
    assert(kept.length === gone.length, `${locale} paragraphs`);
    const differs = kept.flatMap((part, i) => part === gone[i] ? [] : [i]);
    assert(
      differs.length === 1 && differs[0] === kept.length - 3,
      `${locale}: only the refusal sentence differs`,
    );
    assert(!/[{}]/.test(kept.join("") + gone.join("")), `${locale} filled`);
    seen.add(kept.at(-3)!);
  }
  assert(seen.size === 14, "each language has its own sentence");
  reset();
  keepRefused();
  await accountLink();
  assert(
    mails[0].text.includes(
      "If you decline, the account stays limited; this does not delete the account.",
    ),
    "the sent mail follows the switch",
  );
});

// O2-057: what the first mail tells the parent, and taking an approval back.
const UNTIL_AGE: Record<string, string> = {
  en: "until the age",
  tr: "yaşa kadar",
  "es-419": "hasta la edad",
  "pt-BR": "até a idade",
  de: "bis zu dem Alter",
  fr: "jusqu’à l’âge",
  ja: "年齢まで",
  ar: "حتى بلوغ السن",
  it: "fino all'età",
  ko: "나이가 될 때까지",
  id: "sampai usia",
  pl: "do czasu osiągnięcia wieku",
  hi: "उस उम्र तक",
  "zh-Hans": "年龄",
};
const NOTICE_MODES: NoticeMode[] = [
  { notice: false, takeBackByLink: false },
  { notice: true, takeBackByLink: false },
  { notice: true, takeBackByLink: true },
  { notice: false, takeBackByLink: true },
];

Deno.test("O2-057: the notice only adds paragraphs, in fourteen languages and both mails", () => {
  assert(
    Object.keys(consentNotices).sort().join() ===
      [...consentLocales].sort().join(),
    "fourteen languages",
  );
  const values = { link: "L", expiresAt: "D" };
  for (const locale of consentLocales) {
    const own = consentNotices[locale];
    for (const [field, text] of Object.entries(own)) {
      assert(
        text.trim() === text && !/[{}]|\n/.test(text) &&
          (locale === "en" ||
            text !== consentNotices.en[field as keyof typeof own]),
        `${locale} ${field}: own text`,
      );
      assert(!/\bMotion\b/.test(text), `${locale} ${field}: Yula Lab`);
    }
    assert(own.who.includes("Yula Lab"), `${locale}: who`);
    assert(own.copy.includes("30"), `${locale}: 30 days for our copy`);
    assert(
      own.effect.includes(UNTIL_AGE[locale]),
      `${locale}: limited only until the age`,
    );
    assert(
      own.takeBackSupport.includes("support@yulalab.com") &&
        own.takeBackSupport.includes("30"),
      `${locale}: the way through support`,
    );
    for (const kind of ["account", "device"] as const) {
      const mail = (mode?: NoticeMode) =>
        (kind === "account"
          ? consentEmail(locale, values, "kept", mode)
          : deviceConsentEmail(locale, values, mode)).text.split("\n\n");
      const words = consentNotices[
        kind === "account" || deviceConsentLocales.includes(locale)
          ? locale
          : "en"
      ];
      const plain = mail();
      for (const mode of NOTICE_MODES) {
        const label = `${kind}/${locale}/${JSON.stringify(mode)}`;
        const got = mail(mode);
        const added = got.filter((part) => !plain.includes(part));
        assert(
          got.filter((part) => plain.includes(part)).join() === plain.join(),
          `${label}: the mail itself is unchanged`,
        );
        const back = mode.takeBackByLink
          ? words.takeBackLink
          : words.takeBackSupport;
        const expected = [
          ...(mode.notice ? [words.who] : []),
          ...(mode.notice || mode.takeBackByLink ? [back] : []),
        ];
        assert(
          added.length === expected.length &&
            added.every((part, i) => part.startsWith(expected[i])),
          `${label}: ${added.length} paragraphs added`,
        );
        const all = added.join();
        assert(
          all.includes(words.source) === (mode.notice && kind === "account"),
          `${label}: where the address came from`,
        );
        assert(
          all.includes(words.oneChild) === (mode.notice && kind === "device"),
          `${label}: one approval, one child`,
        );
        assert(all.includes(words.copy) === mode.notice, `${label}: copy`);
        assert(
          all.includes(words.effect) === (expected.length > 0 && back !== "" &&
            (mode.notice || mode.takeBackByLink)),
          `${label}: what taking back does`,
        );
        const link = got.findIndex((part) => part.endsWith("\nL"));
        if (mode.notice) {
          assert(got[link - 1] === added[0], `${label}: before the link`);
        }
        if (expected.length > 0) {
          assert(got[link + 2] === added.at(-1), `${label}: after the link`);
        }
      }
    }
  }
});

Deno.test("O2-057: the sent mail follows the switches; only the exact values count", async () => {
  const en = consentNotices.en;
  for (
    const [notice, withdraw, who, back] of [
      [null, null, false, null],
      ["true", "on", false, null],
      ["", "", false, null],
      ["on", null, true, en.takeBackSupport],
      ["on", "link", true, en.takeBackLink],
      [null, "link", false, en.takeBackLink],
    ] as const
  ) {
    for (const send of [accountLink, deviceLinkToken]) {
      reset();
      if (notice !== null) Deno.env.set("MOTION_CONSENT_NOTICE", notice);
      if (withdraw !== null) Deno.env.set("MOTION_CONSENT_WITHDRAW", withdraw);
      await send();
      const text = mails[0].text.replaceAll("\r\n", "\n");
      const label = `${send.name} ${notice}/${withdraw}`;
      assert(text.includes(en.who) === who, `${label}: who`);
      for (const sentence of [en.takeBackLink, en.takeBackSupport]) {
        assert(text.includes(sentence) === (sentence === back), label);
      }
    }
  }
});

Deno.test("O2-057: off, an approved link stays a used link", async () => {
  reset();
  const token = await accountLink();
  await post({ action: "decide", token, decision: "approve" });
  await expectDeadLink("approved, switch off", token);
  reset();
  const other = await deviceLinkToken();
  await post({ action: "decide", token: other, decision: "approve" });
  await expectDeadLink("device approved, switch off", other);
});

Deno.test("O2-057: on, the link of the mail shows the approval and takes it back; the records stay", async () => {
  reset();
  Deno.env.set("MOTION_CONSENT_WITHDRAW", "link");
  const token = await accountLink();
  const first = await (await post({ action: "view", token })).json();
  assert(first.status === "pending", "before the decision as always");
  await post({ action: "decide", token, decision: "approve" });
  // Long after the seven days of the decision.
  stored!.expires_at = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const before = JSON.stringify(stored);
  const view = await post({ action: "view", token });
  assert(view.status === 200, `status ${view.status}`);
  const shown = await view.json();
  assert(
    JSON.stringify(Object.keys(shown).sort()) ===
      JSON.stringify(["decidedAt", "locale", "status", "teenEmail"]),
    `fields ${Object.keys(shown)}`,
  );
  assert(shown.status === "approved", "the page can offer it");
  assert(shown.teenEmail === "t***@example.invalid", "masked");
  assert(JSON.stringify(stored) === before, "looking changes nothing");
  // The used link still decides nothing.
  for (const decision of ["approve", "deny"]) {
    const again = await post({ action: "decide", token, decision });
    assert(again.status === 410, `${decision} after the approval`);
  }
  const taken = await post({ action: "withdraw", token });
  assert((await taken.json()).status === "withdrawn", "taken back");
  assert(stored!.status === "withdrawn", "limited again, row kept");
  assert(typeof stored!.decided_at === "string", "with its day");
  assert(deleted.length === 0, "no account is deleted");
  assert(decisions.at(-1)!.status === "withdrawn", "one trace");
  const after = await (await post({ action: "view", token })).json();
  assert(
    after.status === "withdrawn" && !("teenEmail" in after),
    "the page can say that it is done, without the address",
  );
});

Deno.test("O2-057: on, the device link too, until the approval is used or 30 days old", async () => {
  reset();
  Deno.env.set("MOTION_CONSENT_WITHDRAW", "link");
  const token = await deviceLinkToken();
  await post({ action: "decide", token, decision: "approve" });
  const shown = await (await post({ action: "view", token })).json();
  assert(
    shown.status === "approved" && shown.subject === "device",
    "approved device",
  );
  await post({ action: "withdraw", token });
  assert(deviceRows[0].status === "withdrawn", "taken back");
  const after = await (await post({ action: "view", token })).json();
  assert(after.status === "withdrawn", "shown");

  reset();
  Deno.env.set("MOTION_CONSENT_WITHDRAW", "link");
  const old = await deviceLinkToken();
  await post({ action: "decide", token: old, decision: "approve" });
  deviceRows[0].created_at = ago(31 * 24 * 60);
  await expectDeadLink("an approval nobody used", old);
});

Deno.test("O2-057: on, the link ends when the account needs no parent any more", async () => {
  for (const withdrawnFirst of [false, true]) {
    reset();
    Deno.env.set("MOTION_CONSENT_WITHDRAW", "link");
    const token = await accountLink();
    await post({ action: "decide", token, decision: "approve" });
    if (withdrawnFirst) await post({ action: "withdraw", token });
    const before = JSON.stringify([stored, decisions]);
    // An unreadable age is an outage, not an end.
    needsParent = "fault";
    for (const action of ["view", "withdraw"]) {
      const answer = await post({ action, token });
      assert(answer.status === 503, `${action} outage ${answer.status}`);
    }
    needsParent = false;
    await expectDeadLink("grown up", token);
    const late = await post({ action: "withdraw", token });
    assert(
      late.status === 404 && (await late.json()).error === "invalid_link",
      "never says that something became limited",
    );
    assert(JSON.stringify([stored, decisions]) === before, "nothing changed");
    assert(
      needsParentAsked.length > 0 &&
        needsParentAsked.every((id) => id === teen),
      "asked for this account",
    );
  }
  // Switch off: `withdraw` answers as before and does not ask for the age.
  reset();
  const token = await accountLink();
  await post({ action: "decide", token, decision: "approve" });
  needsParent = "fault";
  const off = await post({ action: "withdraw", token });
  assert((await off.json()).status === "withdrawn", "as before");
});

Deno.test("O2-057: on, no other link answers", async () => {
  reset();
  Deno.env.set("MOTION_CONSENT_WITHDRAW", "link");
  const token = await accountLink();
  await post({ action: "decide", token, decision: "approve" });
  for (const bad of [UNKNOWN_LINK, "short", "", 7, null, undefined]) {
    await expectDeadLink(`bad link ${bad}`, bad);
  }
  // A refusal has no way back here, kept or not.
  reset();
  keepRefused();
  Deno.env.set("MOTION_CONSENT_WITHDRAW", "link");
  const refused = await accountLink();
  await post({ action: "decide", token: refused, decision: "deny" });
  await expectDeadLink("kept refusal", refused);
  // An outage is not a used link.
  reset();
  Deno.env.set("MOTION_CONSENT_WITHDRAW", "link");
  readFault = true;
  const outage = await post({ action: "view", token: "y".repeat(43) });
  assert(outage.status === 503, `outage ${outage.status}`);
});

Deno.test({
  name: "close the loopback SMTP server",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () => smtp.close(),
});
