import { createClient } from "npm:@supabase/supabase-js@2.117.1";
import {
  clientOptions,
  publishableKey,
  secretKey,
} from "../_shared/motion_api_keys.ts";
import { consentEmail } from "../_shared/motion_consent_copy.ts";
import type { NoticeMode } from "../_shared/motion_consent_notice.ts";
import { deviceConsentEmail } from "../_shared/motion_device_consent_copy.ts";
import {
  payloadTooLarge,
  readBoundedText,
} from "../_shared/motion_body_limit.ts";
import { allowedOrigins, preflight, withCors } from "../_shared/motion_cors.ts";
import {
  countedAddress,
  hmacHex,
  parentDigest,
  type ParentKeys,
  readParentKeys,
} from "../_shared/motion_parent_address.ts";
import {
  readSmtpConfig,
  type SmtpConfigRead,
  type SmtpOutcome,
  submitSmtpMail,
} from "../_shared/motion_smtp.ts";

// Parental/guardian consent for a Motion teen account below its country's
// digital-consent age. Three actions:
//   request (teen bearer token): mail one approval link to the parent.
//   view (token): masked request summary for the consent page (with
//   MOTION_CONSENT_WITHDRAW also for an approval that can be taken back).
//   decide (token): approve opens account features. deny: see
//   keepsRefusedAccount below; by default it still deletes the account.
// Under-13 device path (no account, no session; VELI-01 / ADR-008):
//   request_device {deviceToken, parentEmail, locale}: mail one link.
//   status {deviceToken}: the device reads none/pending/approved/denied/expired.
//   withdraw {token}: the parent withdraws an approved account consent.
// view/decide also accept a device link. Only digests are stored; the parent
// digest goes when the parent decides. A denial leaves the token digest until
// the device reads it (with keepsRefusedAccount: until the 30 day clock) and
// one anonymous decision row.
// The parent address is never stored in clear, only as a KEYED digest while the
// request is pending (_shared/motion_parent_address.ts); an approval removes
// it, its day counter included. The link token is stored only as digest.
// Mail goes out through the one sender in _shared/motion_smtp.ts (Google, or
// the backup when it is switched on). Without its complete configuration the
// request fails closed with mail_unavailable. A failed mail logs one
// secret-free line (failure class, stage, reply code or the missing variable's
// name); the response stays 503 mail_unavailable, except when only the reply
// to a complete message was lost (sendMail).
// The consent page calls view/decide from the browser: origins listed in
// MOTION_CONSENT_ALLOWED_ORIGINS (default https://yulalab.com and
// https://www.yulalab.com) get CORS.

const MAX_BODY_BYTES = 8 * 1024;
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESEND_AFTER_MS = 10 * 60 * 1000;
// Per account, per device and per parent address. The mails of one parent
// address are counted together, whichever path and whichever accounts ask.
const MAX_REQUESTS_PER_DAY = 5;
const DEVICE_TOKEN = /^[A-Za-z0-9_-]{43,128}$/;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,63}$/;
// OST-188: the device path takes the 13+ path's ceilings (one global counter
// `g:<UTC day>`, one address key per client address: see MAX_GLOBAL_REQUESTS_
// PER_DAY, platformAddress and addressCounterKey below). The device-only
// ceilings, MOTION_CONSENT_GLOBAL_LIMIT / MOTION_CONSENT_IP_LIMIT and the /24
// block helper of OST-075 are gone; the OST-075 SQL functions stay (additive).

// O2-056, decision 18: what a parent's refusal does. Switched OFF by default.
//   off (unset or any other value): the refusal deletes the account, as before.
//   "keep": the refusal deletes nothing. The account, which all five apps
//   share, stays and stays restricted; the refusal is final, like a withdrawal;
//   the device path keeps its answer until the 30 day clock.
// The mail says what the switch does, and a link whose mail said "kept" keeps
// that promise after the switch is off again: such a link starts with
// KEPT_LINK, and only its digest is stored, so the mark cannot be changed.
// A link that said "deleted" deletes nothing either once the switch is on, and
// a page that showed "kept" (the `refusal` of view, sent back with the
// decision) is never made a liar by a switch that went off meanwhile.
// Order: migration 20261222170000, this function everywhere, then the switch.
// An older version of this function does not know KEPT_LINK: do not go back to
// it while such a link is open (TOKEN_TTL_MS after the last one).
const KEPT_LINK = "kept-";
function keepsRefusedAccount(): boolean {
  return Deno.env.get("MOTION_CONSENT_REFUSAL") === "keep";
}
function keepsAfterRefusal(linkToken: string): boolean {
  return keepsRefusedAccount() || linkToken.startsWith(KEPT_LINK);
}

// O2-057: two more switches, both OFF by default.
//   MOTION_CONSENT_NOTICE=on: the mail tells the parent who we are, where the
//   address came from and how long it is kept.
//   MOTION_CONSENT_WITHDRAW=link: the link of the mail also takes an approval
//   back. `view` then answers for a link that was approved or withdrawn instead
//   of calling it used, and the mail says so. The action `withdraw` itself is
//   not switched. Needs a consent page that knows the two answers, and
//   migrations 20261222180000 (does the account still need a parent; without
//   it a decided link answers 503) and 20261222190000 (day of the approval).
function noticeMode(): NoticeMode {
  return {
    notice: Deno.env.get("MOTION_CONSENT_NOTICE") === "on",
    takeBackByLink: Deno.env.get("MOTION_CONSENT_WITHDRAW") === "link",
  };
}

async function digest(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!local || !domain) return "***";
  return `${local[0]}***@${domain}`;
}

type Env = {
  url: string;
  publishable: string;
  serviceKey: string;
  parentKeys: ParentKeys;
  smtp: SmtpConfigRead;
  pageUrl: string;
};

function readEnv(): Env | null {
  const url = Deno.env.get("SUPABASE_URL");
  const publishable = publishableKey();
  const serviceKey = secretKey();
  if (!url || !publishable || !serviceKey) return null;
  return {
    url,
    publishable,
    serviceKey,
    parentKeys: readParentKeys(serviceKey),
    smtp: readSmtpConfig(),
    pageUrl: Deno.env.get("MOTION_CONSENT_PAGE_URL") ??
      "https://yulalab.com/motion/consent",
  };
}

// Never the address, subject, link or SMTP reply text: only the outcome.
export function mailFailureLog(
  outcome: Exclude<SmtpOutcome, { ok: true }>,
  issue?: string,
): string {
  return JSON.stringify({
    event: "motion_consent_mail_failed",
    failure: outcome.failure,
    stage: outcome.stage,
    ...(outcome.code === undefined ? {} : { code: outcome.code }),
    ...(issue === undefined ? {} : { issue }),
  });
}

// False only when the mail did not go out. A mail that was handed over whole
// and whose reply was lost may be in the parent's inbox (P2-30): it counts as
// sent, so that its link works, and it still logs the line of a failed mail.
async function sendMail(
  env: Env,
  to: string,
  subject: string,
  text: string,
): Promise<boolean> {
  if (!env.smtp.config) {
    console.error(
      mailFailureLog(
        { ok: false, failure: "config", stage: "config" },
        env.smtp.issue,
      ),
    );
    return false;
  }
  const outcome = await submitSmtpMail(env.smtp.config, { to, subject, text });
  if (outcome.ok) return true;
  console.error(mailFailureLog(outcome));
  return outcome.unconfirmed === true;
}

// OST-053 / OST-188: day caps on the request mails of BOTH paths (the 13+
// `request` and the account-less `request_device`). One global key
// (`g:<UTC day>`) and one key per client address (`i:<keyed digest>`) in the
// append-only day counters (migration 20261202120000, device path v2 in
// 20261204120000).
// The caps stop mail bombing of third-party inboxes and protect the sender
// account's own daily SMTP quota; a spent global cap also refuses honest
// requests until the next UTC day, which is the accepted price.
const MAX_GLOBAL_REQUESTS_PER_DAY = 300;
const MAX_ADDRESS_REQUESTS_PER_DAY = 20;

// Address counters are kept for the UTC day and the day before it only (a
// release must still find the row it reserved across midnight).
const ADDRESS_COUNTER_KEEP_MS = 24 * 60 * 60 * 1000;

// A public IPv4 address, normalised; null for anything else. "This network",
// loopback, private, link-local, shared (carrier-grade NAT) and multicast or
// reserved ranges are never a client address.
function publicIpv4(value: string): string | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  const [a, b] = parts;
  if (parts.some((part) => part > 255)) return null;
  const reserved = a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  return reserved ? null : parts.join(".");
}

// The /64 prefix (four 4-digit groups) of a public IPv6 address; null for
// anything else. A /128 key would let one subscriber's /64 dodge the cap.
function publicIpv6Prefix(value: string): string | null {
  if (!/^[0-9a-f:]{3,39}$/.test(value)) return null;
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] === "" ? [] : halves[0].split(":");
  const tail = halves.length === 2 && halves[1] !== ""
    ? halves[1].split(":")
    : [];
  if (halves.length === 2 && head.length + tail.length > 7) return null;
  const groups = halves.length === 2
    ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail]
    : head;
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) {
    return null;
  }
  const prefix = groups.slice(0, 4).map((g) => g.padStart(4, "0"));
  const first = parseInt(groups[0], 16);
  // Unspecified and loopback (no prefix), unique-local (fc00::/7), link-local
  // (fe80::/10) and multicast (ff00::/8).
  if (
    prefix.every((g) => g === "0000") || (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00
  ) return null;
  return prefix.join(":");
}

// The address the PLATFORM saw, never one the client wrote. Order: the
// gateway's single-value `cf-connecting-ip`; else the RIGHT-MOST entry of
// `x-forwarded-for` (what the nearest proxy appended: the entries to its left
// are the client's own words and are ignored). An IPv4-mapped IPv6 address
// counts as its IPv4; any other IPv6 address as its /64. Anything that is not
// a public address counts as "no address": only the global cap then applies.
// NOT verified against the hosted Supabase gateway (see the PR).
function platformAddress(headers: Headers | undefined): string | null {
  if (!headers) return null;
  const candidates = [
    headers.get("cf-connecting-ip"),
    headers.get("x-forwarded-for")?.split(",").at(-1),
  ];
  for (const raw of candidates) {
    const value = raw?.trim().toLowerCase();
    if (!value) continue;
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
    const usable = mapped
      ? publicIpv4(mapped[1])
      : publicIpv4(value) ?? publicIpv6Prefix(value);
    if (usable) return usable;
  }
  return null;
}

// Per-address day cap: 20 by default; MOTION_CONSENT_ADDRESS_CAP (digits,
// at most four) changes it and 0 switches it off, so the cap can be relaxed
// without a deploy if the gateway's address header turns out to be shared.
// Anything else keeps the default.
function addressRequestCap(): number {
  const raw = Deno.env.get("MOTION_CONSENT_ADDRESS_CAP");
  return raw !== undefined && /^\d{1,4}$/.test(raw)
    ? Number(raw)
    : MAX_ADDRESS_REQUESTS_PER_DAY;
}

// Counter key of an address: a keyed digest (HMAC-SHA256 with the server key
// from the process environment, per UTC day), never the address. Nothing in
// the code, the log or the table can be turned back into the address, and a
// day's key says nothing about the next day's.
async function addressCounterKey(
  env: Env,
  address: string,
  day: string,
): Promise<string> {
  return "i:" +
    await hmacHex(env.serviceKey, `consent-ip-v1|${day}|${address}`);
}

// The digest of a parent address under the current key. An unusable key
// variable is named in the log (its name, never a value).
async function currentParentDigest(env: Env, email: string): Promise<string> {
  for (const issue of env.parentKeys.issues) {
    console.error(
      JSON.stringify({ event: "motion_consent_key_config", issue }),
    );
  }
  return await parentDigest(env.parentKeys.current, email);
}

// After a key change: what the previous key counted for this address goes on
// under the current key, so the address is still counted once. The waiting
// requests of the address move with the counter (rows first: a broken call is
// finished by the next one), so that their approval still finds it. False: the
// database did not answer.
async function carryParentCounter(
  env: Env,
  admin: Admin,
  email: string,
  current: string,
): Promise<boolean> {
  if (env.parentKeys.previous === null) return true;
  const previous = await parentDigest(env.parentKeys.previous, email);
  for (
    const table of ["motion_device_consents", "motion_parental_consents"]
  ) {
    const { error: rowError } = await admin
      .from(table)
      .update({ parent_email_digest: current })
      .eq("parent_email_digest", previous)
      .eq("status", "pending");
    if (rowError) return false;
  }
  const { error } = await admin
    .from("motion_consent_mail_counters")
    .update({ counter_key: `p:${current}` })
    .eq("counter_key", `p:${previous}`);
  // 23505: both keys counted today (old and new function side by side during a
  // deploy). The current counter goes on alone; the old one goes with its day.
  return !error || error.code === "23505";
}

// The parent approved: the day counter is the last thing that carries the
// digest of the address, so it goes too. The price: each approval by the
// parent starts that address's five a day again; without an approval nothing
// does. One retry, then one data-free log line; the counter then goes with the
// clean-up of old days. Short time limits: the parent waits for the answer.
async function forgetParentCounter(
  admin: Admin,
  digestOfParent: string,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { error } = await admin
      .from("motion_consent_mail_counters")
      .delete()
      .eq("counter_key", `p:${digestOfParent}`)
      .abortSignal(AbortSignal.timeout(3000));
    if (!error) return;
  }
  console.error(JSON.stringify({ event: "motion_consent_forget_failed" }));
}

// Best effort retention of the counters this path writes per address and per
// parent (the general purge job is not scheduled yet): only `i:` and `p:` keys
// older than yesterday go.
async function purgeOldCounters(
  admin: Admin,
  now: number,
): Promise<void> {
  const before = new Date(now - ADDRESS_COUNTER_KEEP_MS).toISOString()
    .slice(0, 10);
  for (const family of ["i:*", "p:*"]) {
    await admin
      .from("motion_consent_mail_counters")
      .delete()
      .like("counter_key", family)
      .lt("day", before);
  }
}

// 13+ account request. Order (OST-053): restriction check -> read-only checks
// (they burn no slot) -> global, address and parent slots -> ONE guarded claim
// of the account row in the database -> mail -> a mail that cannot be sent
// hands the claim back (the row returns to what it was) and returns the slots.
// A request that loses a race never sends a mail and gets its slots back.
async function handleRequest(
  env: Env,
  authorization: string | null,
  body: Record<string, unknown>,
  headers?: Headers,
): Promise<Response> {
  if (!authorization?.startsWith("Bearer ")) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const parentEmail = typeof body.parentEmail === "string"
    ? body.parentEmail.trim().toLowerCase()
    : "";
  const locale = typeof body.locale === "string" &&
      /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(body.locale)
    ? body.locale
    : "en";
  if (!EMAIL.test(parentEmail)) {
    return Response.json({ error: "invalid_parent_email" }, { status: 400 });
  }
  const auth = createClient(
    env.url,
    env.publishable,
    clientOptions(env.publishable),
  );
  const token = authorization.slice("Bearer ".length);
  const { data, error } = await auth.auth.getUser(token);
  if (error || !data.user) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const teen = data.user;
  // Compared in the counted form; the mail still goes to the address as typed.
  if (
    teen.email && countedAddress(teen.email) === countedAddress(parentEmail)
  ) {
    return Response.json({ error: "parent_email_is_teen" }, { status: 400 });
  }
  const admin = createClient(
    env.url,
    env.serviceKey,
    clientOptions(env.serviceKey),
  );
  const { data: restricted, error: restrictedError } = await admin.rpc(
    "motion_account_restricted",
    { p_user_id: teen.id },
  );
  if (restrictedError) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (restricted !== true) {
    return Response.json({ error: "consent_not_required" }, { status: 409 });
  }
  // After a key change the counter and the waiting rows of this parent move
  // first, so that the snapshot below already carries the current digest.
  const parentKeyed = await currentParentDigest(env, parentEmail);
  if (!(await carryParentCounter(env, admin, parentEmail, parentKeyed))) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  // The row as it is now: the quick refusals below and the snapshot that a
  // failed mail restores. The claim in the database stays the judge.
  const { data: existing, error: readError } = await admin
    .from("motion_parental_consents")
    // One literal: the client types the row from it.
    .select(
      "status,requested_at,requests_today,requests_day,parent_email_digest,token_digest,manage_digest,locale,expires_at,decided_at",
    )
    .eq("user_id", teen.id)
    .maybeSingle();
  if (readError) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const requestsToday = existing?.requests_day === today
    ? Number(existing.requests_today ?? 0)
    : 0;
  if (existing?.status === "approved") {
    return Response.json({ error: "already_approved" }, { status: 409 });
  }
  // A withdrawn consent is final (database trigger too): no new pending. So is
  // a kept refusal, whose link is gone.
  if (
    existing?.status === "withdrawn" ||
    (existing?.status === "denied" &&
      (keepsRefusedAccount() || existing.token_digest === null))
  ) {
    return Response.json({ error: "already_decided" }, { status: 409 });
  }
  if (
    existing?.status === "pending" &&
    now - Date.parse(existing.requested_at) < RESEND_AFTER_MS
  ) {
    return Response.json({ error: "too_soon" }, { status: 429 });
  }
  // Here a row that says `denied` belongs to a denial whose account delete has not
  // finished. No new mail while it may still be running.
  if (
    existing?.status === "denied" && existing.decided_at !== null &&
    now - Date.parse(existing.decided_at) < RESEND_AFTER_MS
  ) {
    return Response.json({ error: "too_soon" }, { status: 429 });
  }
  if (requestsToday >= MAX_REQUESTS_PER_DAY) {
    return Response.json({ error: "daily_limit" }, { status: 429 });
  }

  // Slots: global first, then the client address (when the platform gave one),
  // then the parent address (P2-30), on the counter of the device path.
  // Each cap has its own limit, so each is one call; a refusal returns what
  // was already taken. Day-keyed like the device path (up to twice a cap
  // across midnight).
  const address = platformAddress(headers);
  const wanted = [{ key: `g:${today}`, limit: MAX_GLOBAL_REQUESTS_PER_DAY }];
  const addressCap = addressRequestCap();
  if (address && addressCap > 0) {
    wanted.push({
      key: await addressCounterKey(env, address, today),
      limit: addressCap,
    });
  }
  wanted.push({ key: `p:${parentKeyed}`, limit: MAX_REQUESTS_PER_DAY });
  const held: string[] = [];
  // Best effort, atomic in the database, on the day it was reserved.
  const releaseSlots = async () => {
    if (held.length === 0) return;
    await admin.rpc("motion_consent_mail_slot_release", {
      p_keys: held,
      p_day: today,
    });
  };
  for (const { key, limit } of wanted) {
    const { data: slot, error: slotError } = await admin.rpc(
      "motion_consent_mail_slot",
      { p_keys: [key], p_limit: limit, p_day: today },
    );
    if (slotError) {
      await releaseSlots();
      return Response.json({ error: "server_unavailable" }, { status: 503 });
    }
    if (slot !== true) {
      await releaseSlots();
      return Response.json({ error: "daily_limit" }, { status: 429 });
    }
    held.push(key);
  }
  try {
    await purgeOldCounters(admin, now);
  } catch {
    // retention is best effort; the request goes on
  }

  const keep = keepsRefusedAccount();
  const linkToken = (keep ? KEPT_LINK : "") + randomToken();
  const linkDigest = await digest(linkToken);
  const expiresAt = new Date(now + TOKEN_TTL_MS).toISOString();
  const { data: outcome, error: claimError } = await admin.rpc(
    "motion_consent_request_claim",
    {
      p_user_id: teen.id,
      p_parent_digest: parentKeyed,
      p_token_digest: linkDigest,
      p_manage_digest: linkDigest,
      p_locale: locale,
      p_expires_at: expiresAt,
      p_day_limit: MAX_REQUESTS_PER_DAY,
    },
  );
  if (claimError) {
    await releaseSlots();
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (outcome !== "ok") {
    // No mail has gone out: the slots go back.
    await releaseSlots();
    if (outcome === "approved") {
      return Response.json({ error: "already_approved" }, { status: 409 });
    }
    if (outcome === "withdrawn" || outcome === "denied") {
      return Response.json({ error: "already_decided" }, { status: 409 });
    }
    if (outcome === "too_soon") {
      return Response.json({ error: "too_soon" }, { status: 429 });
    }
    if (outcome === "daily_limit") {
      return Response.json({ error: "daily_limit" }, { status: 429 });
    }
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  // Fragment: the token never reaches a web server access log.
  const link = `${env.pageUrl}#token=${linkToken}`;
  const copy = consentEmail(
    locale,
    {
      link,
      expiresAt: expiresAt.slice(0, 10),
    },
    keep ? "kept" : "deleted",
    noticeMode(),
  );
  if (!(await sendMail(env, parentEmail, copy.subject, copy.text))) {
    // Never delivered: the row goes back to what it was before the request
    // (an earlier pending link stays valid) and the slots return. With no
    // earlier row, the row this very claim created is removed (guarded by its
    // link digest and status): as if the request never happened. One retry; a
    // second failure leaves one data-free log line.
    for (let attempt = 0; attempt < 2; attempt++) {
      const { error: handBackError } = existing
        ? await admin.rpc("motion_consent_request_unclaim", {
          p_user_id: teen.id,
          p_token_digest: linkDigest,
          p_prev: existing,
        })
        : await admin
          .from("motion_parental_consents")
          .delete()
          .eq("user_id", teen.id)
          .eq("token_digest", linkDigest)
          .eq("status", "pending");
      if (!handBackError) break;
      if (attempt === 1) {
        console.error(
          JSON.stringify({ event: "motion_consent_unclaim_failed" }),
        );
      }
    }
    await releaseSlots();
    return Response.json({ error: "mail_unavailable" }, { status: 503 });
  }
  return Response.json({ status: "pending", expiresAt });
}

function adminClient(env: Env) {
  return createClient(env.url, env.serviceKey, clientOptions(env.serviceKey));
}

// O2-041: ONE neutral answer of view and decide for every link that cannot be
// used (unknown, malformed, expired, replaced by a newer mail, already
// decided). It names no reason, and nothing changes.
function deadLink(): Response {
  return Response.json({ status: "expired" }, { status: 410 });
}

// null: no row carries this link. "unavailable": the lookup itself failed; a
// good link must not be called dead because of an outage.
async function findByToken(env: Env, linkToken: unknown) {
  if (typeof linkToken !== "string" || linkToken.length < 32) return null;
  const admin = adminClient(env);
  const hashed = await digest(linkToken);
  const { data, error } = await admin
    .from("motion_parental_consents")
    .select("user_id,status,expires_at,locale,decided_at,parent_email_digest")
    .eq("token_digest", hashed)
    .maybeSingle();
  if (error) return "unavailable";
  if (data) return { admin, hashed, row: data, device: null };
  const { data: device, error: deviceError } = await admin
    .from("motion_device_consents")
    .select(
      "device_token_digest,status,expires_at,locale,parent_email_digest,decided_at,created_at",
    )
    .eq("link_digest", hashed)
    .maybeSingle();
  if (deviceError) return "unavailable";
  return device ? { admin, hashed, row: null, device } : null;
}

async function handleView(
  env: Env,
  body: Record<string, unknown>,
): Promise<Response> {
  const found = await findByToken(env, body.token);
  if (found === "unavailable") {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (!found) return viewDecided(env, body.token);
  const { admin, row, device } = found;
  if (device) {
    if (
      noticeMode().takeBackByLink &&
      (device.status === "withdrawn" ||
        (device.status === "approved" &&
          // Same 30 day window as motion_consume_device_consent.
          Date.parse(device.created_at) >= Date.now() - RETENTION_MS))
    ) {
      return Response.json({
        status: device.status,
        subject: "device",
        decidedAt: device.decided_at,
        locale: device.locale,
      });
    }
    if (
      device.status !== "pending" || Date.parse(device.expires_at) < Date.now()
    ) {
      return deadLink();
    }
    return Response.json({
      status: "pending",
      subject: "device",
      expiresAt: device.expires_at,
      locale: device.locale,
    });
  }
  // `denied`: the account still exists, so the denial is not finished; the
  // parent must be able to come back to it (handleDecide refuses an approval).
  if (
    (row.status !== "pending" && row.status !== "denied") ||
    Date.parse(row.expires_at) < Date.now()
  ) {
    return deadLink();
  }
  const { data } = await admin.auth.admin.getUserById(row.user_id);
  return Response.json({
    status: "pending",
    teenEmail: maskEmail(data.user?.email ?? ""),
    // What a refusal through this link does, for the page's own words.
    refusal: keepsAfterRefusal(String(body.token)) ? "kept" : "deleted",
    expiresAt: row.expires_at,
    locale: row.locale,
  });
}

// O2-057: true while the account is of an age that needs a parent. After that
// the link of the mail ends: it must neither show an address of a grown-up nor
// say "withdrawn" where nothing becomes limited. null: could not be read.
async function needsParent(
  admin: Admin,
  userId: string,
): Promise<boolean | null> {
  const { data, error } = await admin.rpc("motion_account_needs_parent", {
    p_user_id: userId,
  });
  return error || typeof data !== "boolean" ? null : data;
}

// O2-057: an approval removes the link digest, but the same link still manages
// the account (`manage_digest`) as long as the account needs a parent: the
// parent can come back and take the approval back. Off: the neutral answer, as
// for every used link.
async function viewDecided(env: Env, linkToken: unknown): Promise<Response> {
  if (
    !noticeMode().takeBackByLink || typeof linkToken !== "string" ||
    linkToken.length < 32
  ) return deadLink();
  const admin = adminClient(env);
  const { data, error } = await admin
    .from("motion_parental_consents")
    .select("user_id,status,locale,decided_at")
    .eq("manage_digest", await digest(linkToken))
    .maybeSingle();
  if (error) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (!data || (data.status !== "approved" && data.status !== "withdrawn")) {
    return deadLink();
  }
  const needed = await needsParent(admin, data.user_id);
  if (needed === null) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (!needed) return deadLink();
  const { data: account } = await admin.auth.admin.getUserById(data.user_id);
  return Response.json({
    status: data.status,
    ...(data.status === "approved"
      ? { teenEmail: maskEmail(account.user?.email ?? "") }
      : {}),
    decidedAt: data.decided_at,
    locale: data.locale,
  });
}

type Admin = ReturnType<typeof adminClient>;

// Anonymous trace (status + week + method, no key). Written only after the
// state change took effect, so a double decision leaves one row. A failed
// trace is logged without any secret; the decision itself stands.
async function recordDecision(
  admin: Admin,
  status: "approved" | "denied" | "withdrawn",
) {
  const { error } = await admin
    .from("motion_consent_decisions")
    .insert({ status, method: "email_link" });
  if (error) {
    console.error(JSON.stringify({ event: "motion_consent_trace_failed" }));
  }
}

async function decideDevice(
  admin: Admin,
  device: { device_token_digest: string; parent_email_digest: string | null },
  linkDigest: string,
  decision: "approve" | "deny",
): Promise<Response> {
  const approved = decision === "approve";
  const { data, error } = await admin
    .from("motion_device_consents")
    .update({
      status: approved ? "approved" : "denied",
      parent_email_digest: null,
      ...(approved ? {} : { link_digest: null }),
      decided_at: new Date().toISOString(),
    })
    .eq("device_token_digest", device.device_token_digest)
    // This very link: a newer mail may have replaced it since the lookup.
    .eq("link_digest", linkDigest)
    .eq("status", "pending")
    .gte("expires_at", new Date().toISOString())
    .select("device_token_digest");
  if (error) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (!data || data.length === 0) return deadLink();
  await recordDecision(admin, approved ? "approved" : "denied");
  // A refusal keeps the counter: it is what stops the next mail.
  if (approved && device.parent_email_digest !== null) {
    await forgetParentCounter(admin, device.parent_email_digest);
  }
  return Response.json({ status: approved ? "approved" : "denied" });
}

// The account could not be deleted: the link opens again so that the parent can
// repeat the decision. One retry; if the row did not open, one data-free log
// line. The account then stays restricted (`denied` is not an approval) and the
// same link can still finish the denial (handleDecide). `decidedAt` is the mark
// of this very denial: a row that a later one took over is not opened.
async function reopenLink(
  admin: Admin,
  userId: string,
  linkDigest: string,
  decidedAt: string,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data, error } = await admin
      .from("motion_parental_consents")
      .update({ status: "pending", decided_at: null })
      .eq("user_id", userId)
      .eq("token_digest", linkDigest)
      .eq("status", "denied")
      .eq("decided_at", decidedAt)
      .select("user_id");
    if (error) continue;
    if (data && data.length > 0) return;
    break; // the row is gone or is no longer ours: nothing to open
  }
  console.error(JSON.stringify({ event: "motion_consent_reopen_failed" }));
}

async function handleDecide(
  env: Env,
  body: Record<string, unknown>,
): Promise<Response> {
  const decision = body.decision;
  if (decision !== "approve" && decision !== "deny") {
    return Response.json({ error: "invalid_decision" }, { status: 400 });
  }
  const found = await findByToken(env, body.token);
  if (found === "unavailable") {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (!found) return deadLink();
  const { admin, hashed, row, device } = found;
  if (device) {
    if (
      device.status !== "pending" || Date.parse(device.expires_at) < Date.now()
    ) {
      return deadLink();
    }
    return decideDevice(admin, device, hashed, decision);
  }
  // A finished denial leaves no row, or a row without a link. A `denied` row
  // that still carries this link is a denial whose account delete was cut off:
  // the same decision finishes it.
  const unfinished = row.status === "denied" && decision === "deny";
  if (
    (row.status !== "pending" && !unfinished) ||
    Date.parse(row.expires_at) < Date.now()
  ) {
    return deadLink();
  }
  // Both decisions first take the row with ONE guarded update: this link, not
  // expired, in the state just read. Of parallel decisions exactly one takes
  // effect; the others change nothing.
  if (decision === "approve") {
    const { data: taken, error } = await admin
      .from("motion_parental_consents")
      .update({
        status: "approved",
        token_digest: null,
        parent_email_digest: null,
        decided_at: new Date().toISOString(),
      })
      .eq("user_id", row.user_id)
      .eq("token_digest", hashed)
      .eq("status", "pending")
      .gte("expires_at", new Date().toISOString())
      .select("user_id");
    if (error) {
      return Response.json({ error: "server_unavailable" }, { status: 503 });
    }
    if (!taken || taken.length === 0) return deadLink();
    // A refusal keeps the counter: it is what stops the next mail.
    if (row.parent_email_digest !== null) {
      await forgetParentCounter(admin, row.parent_email_digest);
    }
    return Response.json({ status: "approved" });
  }
  // A kept refusal is this one update: the account stays restricted, because
  // `denied` is not an approval, and the row keeps no digest of the parent.
  // Otherwise the denial removes the teen account entirely: the Auth delete
  // cascades product rows and writes the anonymous deletion receipt.
  const keep = keepsAfterRefusal(String(body.token)) ||
    body.refusal === "kept";
  const decidedAt = new Date().toISOString();
  const take = admin
    .from("motion_parental_consents")
    .update({
      status: "denied",
      decided_at: decidedAt,
      ...(keep
        ? { token_digest: null, manage_digest: null, parent_email_digest: null }
        : {}),
    })
    .eq("user_id", row.user_id)
    .eq("token_digest", hashed)
    .eq("status", row.status)
    .gte("expires_at", decidedAt);
  // Taking over an unfinished denial: only the one that was read.
  const { data: taken, error: takeError } =
    await (unfinished ? take.eq("decided_at", row.decided_at) : take)
      .select("user_id");
  if (takeError) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (!taken || taken.length === 0) return deadLink();
  if (keep) {
    await recordDecision(admin, "denied");
    return Response.json({ status: "denied", refusal: "kept" });
  }
  let failure: { code?: string } | null;
  try {
    failure = (await admin.auth.admin.deleteUser(row.user_id)).error;
  } catch {
    failure = {};
  }
  // A parallel denial of the same link deleted the account first.
  if (failure?.code === "user_not_found") return deadLink();
  if (failure) {
    await reopenLink(admin, row.user_id, hashed, decidedAt);
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  return Response.json({ status: "denied" });
}

// request_device, status and withdraw ignore the Authorization header: the
// child has no session, nothing here is logged, and no request is tied to an
// identity (a stray bearer neither helps nor hurts).
async function handleRequestDevice(
  env: Env,
  request: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const parentEmail = typeof body.parentEmail === "string"
    ? body.parentEmail.trim().toLowerCase()
    : "";
  const locale = typeof body.locale === "string" &&
      /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(body.locale)
    ? body.locale
    : "en";
  if (!EMAIL.test(parentEmail)) {
    return Response.json({ error: "invalid_parent_email" }, { status: 400 });
  }
  if (
    typeof body.deviceToken !== "string" || !DEVICE_TOKEN.test(body.deviceToken)
  ) {
    return Response.json({ error: "invalid_device_token" }, { status: 400 });
  }
  const admin = adminClient(env);
  const deviceDigest = await digest(body.deviceToken);
  const parentKeyed = await currentParentDigest(env, parentEmail);
  const { data: existing, error: readError } = await admin
    .from("motion_device_consents")
    .select("status,requested_at,expires_at,created_at")
    .eq("device_token_digest", deviceDigest)
    .maybeSingle();
  if (readError) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  const now = Date.now();
  // An approval nobody used within 30 days is dead (consume refuses it): the
  // device may start over, like after an expiry.
  const staleApproval = existing?.status === "approved" &&
    Date.parse(existing.created_at) < now - RETENTION_MS;
  if (existing?.status === "approved" && !staleApproval) {
    return Response.json({ error: "already_approved" }, { status: 409 });
  }
  if (existing?.status === "denied" || existing?.status === "withdrawn") {
    return Response.json({ error: "already_decided" }, { status: 409 });
  }
  if (
    existing?.status === "pending" &&
    now - Date.parse(existing.requested_at) < RESEND_AFTER_MS
  ) {
    return Response.json({ error: "too_soon" }, { status: 429 });
  }
  // One database transaction (motion_device_consent_request_capped_v2): CLAIM
  // the row (state guarded; same-device requests serialise on it, so the 10
  // minute rule has no race) and reserve the day's mail slots; a refused slot
  // rolls the claim back, a refused claim reserves nothing. Only then the mail
  // goes out; a mail that cannot be sent drops the claim and gives all slots
  // back in one more call (motion_device_consent_mail_failed_v2). A slot is
  // kept exactly when a mail went out.
  // Slots, per UTC day, in day counters that no refusal or purge of a consent
  // row touches (an approval removes the parent's own): five per parent address
  // (counted as countedAddress spells it), five per device token
  // (a token redirected to other addresses is counted on the token key), and,
  // SHARED with the 13+ path (OST-188), one global counter `g:<day>` (300) and
  // one counter per client address (the HMAC key of platformAddress: IPv4 per
  // address, IPv6 per /64; 20; none when the platform gave no public address).
  // The database sees the two keys, never an address. Day-keyed, so up to
  // twice across midnight.
  const slotDay = new Date(now).toISOString().slice(0, 10);
  const address = platformAddress(request.headers);
  const addressCap = addressRequestCap();
  const addressKey = address !== null && addressCap > 0
    ? await addressCounterKey(env, address, slotDay)
    : null;
  if (!(await carryParentCounter(env, admin, parentEmail, parentKeyed))) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  const linkToken = randomToken();
  const linkDigest = await digest(linkToken);
  const expiresAt = new Date(now + TOKEN_TTL_MS).toISOString();
  const { data: outcome, error: claimError } = await admin.rpc(
    "motion_device_consent_request_capped_v2",
    {
      p_device_digest: deviceDigest,
      p_parent_digest: parentKeyed,
      p_link_digest: linkDigest,
      p_locale: locale,
      p_expires_at: expiresAt,
      p_address_key: addressKey,
      p_global_key: `g:${slotDay}`,
      p_day: slotDay,
      p_parent_limit: MAX_REQUESTS_PER_DAY,
      p_device_limit: MAX_REQUESTS_PER_DAY,
      p_address_limit: addressCap,
      p_global_limit: MAX_GLOBAL_REQUESTS_PER_DAY,
    },
  );
  if (claimError) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (outcome !== "ok") {
    // Nothing was claimed or reserved, no mail has gone out. The limit answer
    // is the same for every ceiling: it names no key and no identity.
    if (outcome === "limit") {
      return Response.json({ error: "daily_limit" }, { status: 429 });
    }
    if (outcome === "approved") {
      return Response.json({ error: "already_approved" }, { status: 409 });
    }
    if (outcome === "denied" || outcome === "withdrawn") {
      return Response.json({ error: "already_decided" }, { status: 409 });
    }
    if (outcome === "too_soon") {
      return Response.json({ error: "too_soon" }, { status: 429 });
    }
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  const link = `${env.pageUrl}#token=${linkToken}`;
  const copy = deviceConsentEmail(locale, {
    link,
    expiresAt: expiresAt.slice(0, 10),
  }, noticeMode());
  if (!(await sendMail(env, parentEmail, copy.subject, copy.text))) {
    // Never delivered: drop the claim of this link and return the slots.
    await admin.rpc("motion_device_consent_mail_failed_v2", {
      p_device_digest: deviceDigest,
      p_link_digest: linkDigest,
      p_parent_digest: parentKeyed,
      p_address_key: addressKey,
      p_global_key: `g:${slotDay}`,
      p_day: slotDay,
    });
    return Response.json({ error: "mail_unavailable" }, { status: 503 });
  }
  return Response.json({ status: "pending", expiresAt });
}

async function handleStatus(
  env: Env,
  body: Record<string, unknown>,
): Promise<Response> {
  if (
    typeof body.deviceToken !== "string" || !DEVICE_TOKEN.test(body.deviceToken)
  ) {
    return Response.json({ error: "invalid_device_token" }, { status: 400 });
  }
  const admin = adminClient(env);
  const deviceDigest = await digest(body.deviceToken);
  const { data, error } = await admin
    .from("motion_device_consents")
    .select("status,expires_at,decided_at,created_at")
    .eq("device_token_digest", deviceDigest)
    .maybeSingle();
  if (error) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (!data) return Response.json({ status: "none" });
  const decidedAt = data.decided_at ? { decidedAt: data.decided_at } : {};
  if (data.status === "denied") {
    // Off: read once, the token digest goes now. A reply lost on the way would
    // lose the refusal with it, so "keep" leaves the row to the 30 day clock.
    if (!keepsRefusedAccount()) {
      await admin
        .from("motion_device_consents")
        .delete()
        .eq("device_token_digest", deviceDigest)
        .eq("status", "denied");
    }
    return Response.json({ status: "denied", ...decidedAt });
  }
  if (data.status === "withdrawn") {
    return Response.json({ status: "withdrawn", ...decidedAt });
  }
  if (data.status === "approved") {
    // Same 30 day window as motion_consume_device_consent.
    if (Date.parse(data.created_at) < Date.now() - RETENTION_MS) {
      return Response.json({ status: "expired" });
    }
    return Response.json({ status: "approved", ...decidedAt });
  }
  const lapsed = data.status === "expired" ||
    Date.parse(data.expires_at) < Date.now();
  if (lapsed) return Response.json({ status: "expired" });
  return Response.json({ status: "pending", expiresAt: data.expires_at });
}

async function handleWithdraw(
  env: Env,
  body: Record<string, unknown>,
): Promise<Response> {
  if (typeof body.token !== "string" || body.token.length < 32) {
    return Response.json({ error: "invalid_link" }, { status: 404 });
  }
  const admin = adminClient(env);
  const manage = await digest(body.token);
  // Two passes: a device approval can be consumed into an account between
  // the lookup and the update; the second pass then finds the account row.
  for (let pass = 0; pass < 2; pass++) {
    const account = await withdrawAccount(admin, manage);
    if (account) return account;
    const device = await withdrawDevice(admin, manage);
    if (device !== "raced") return device;
  }
  return Response.json({ error: "already_decided" }, { status: 409 });
}

// null: no account row for this manage digest.
async function withdrawAccount(
  admin: Admin,
  manage: string,
): Promise<Response | null> {
  const { data, error } = await admin
    .from("motion_parental_consents")
    .select("user_id,status")
    .eq("manage_digest", manage)
    .maybeSingle();
  if (error) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (!data) return null;
  if (noticeMode().takeBackByLink) {
    const needed = await needsParent(admin, data.user_id);
    if (needed === null) {
      return Response.json({ error: "server_unavailable" }, { status: 503 });
    }
    if (!needed) {
      return Response.json({ error: "invalid_link" }, { status: 404 });
    }
  }
  if (data.status === "withdrawn") {
    return Response.json({ status: "withdrawn" });
  }
  if (data.status !== "approved") {
    return Response.json({ error: "not_approved" }, { status: 409 });
  }
  const { data: changed, error: updateError } = await admin
    .from("motion_parental_consents")
    .update({
      status: "withdrawn",
      parent_email_digest: null,
      decided_at: new Date().toISOString(),
    })
    .eq("user_id", data.user_id)
    .eq("status", "approved")
    .select("user_id");
  if (updateError) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (!changed || changed.length === 0) {
    // Changed under us: never claim a withdrawal that did not happen.
    return Response.json({ error: "already_decided" }, { status: 409 });
  }
  await recordDecision(admin, "withdrawn");
  return Response.json({ status: "withdrawn" });
}

// The parent withdraws before the child finished sign-up: the approved device
// row becomes withdrawn and can no longer be consumed (consume takes approved
// only); it is removed with the 30 day clock. "raced": the row vanished or
// changed under the update (e.g. consumed into an account): look again.
async function withdrawDevice(
  admin: Admin,
  linkDigest: string,
): Promise<Response | "raced"> {
  const { data, error } = await admin
    .from("motion_device_consents")
    .select("device_token_digest,status,created_at")
    .eq("link_digest", linkDigest)
    .maybeSingle();
  if (error) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (!data) return Response.json({ error: "invalid_link" }, { status: 404 });
  if (data.status === "withdrawn") {
    return Response.json({ status: "withdrawn" });
  }
  if (data.status !== "approved") {
    return Response.json({ error: "not_approved" }, { status: 409 });
  }
  const { data: changed, error: updateError } = await admin
    .from("motion_device_consents")
    .update({ status: "withdrawn", decided_at: new Date().toISOString() })
    .eq("device_token_digest", data.device_token_digest)
    .eq("status", "approved")
    .select("device_token_digest");
  if (updateError) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  if (!changed || changed.length === 0) return "raced";
  await recordDecision(admin, "withdrawn");
  return Response.json({ status: "withdrawn" });
}

Deno.serve(async (request: Request) => {
  const allowed = allowedOrigins(
    Deno.env.get("MOTION_CONSENT_ALLOWED_ORIGINS"),
  );
  if (request.method === "OPTIONS") return preflight(request, allowed);
  return withCors(request, await handle(request), allowed);
});

async function handle(request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ error: "method_not_allowed" }, { status: 405 });
  }
  const env = readEnv();
  if (!env) {
    return Response.json({ error: "server_unavailable" }, { status: 503 });
  }
  // Every action's real body (a token, an e-mail address, a locale) is far
  // below this; the ceiling is per request, whatever the action (OST-199).
  let raw: string | null;
  try {
    raw = await readBoundedText(request, MAX_BODY_BYTES);
  } catch {
    // A broken stream (dropped connection) answers as an unreadable body.
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  if (raw === null) return payloadTooLarge();
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  const payload = body as Record<string, unknown>;
  switch (payload.action) {
    case "request":
      return handleRequest(
        env,
        request.headers.get("Authorization"),
        payload,
        request.headers,
      );
    case "view":
      return handleView(env, payload);
    case "decide":
      return handleDecide(env, payload);
    case "request_device":
      return handleRequestDevice(env, request, payload);
    case "status":
      return handleStatus(env, payload);
    case "withdraw":
      return handleWithdraw(env, payload);
    default:
      return Response.json({ error: "invalid_action" }, { status: 400 });
  }
}
