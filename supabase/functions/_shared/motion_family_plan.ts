// Family plan: one store subscription for its owner and up to three others.
// Rules and answers: docs/97-FAMILY-PLAN-CONTRACT.md.
//
// A member's right is never stored. Each time it is asked for, the place leads
// to the owner, and the owner's own family purchase is judged by the same code
// that judges every purchase (evaluateMembership, refreshStoredEntitlement).
// So a refund, a lapse or a change to another plan ends it by itself, and a
// right cannot be handed on: only a purchase of the owner counts, never a
// place that the owner holds somewhere else.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.117.1";
import type { RateLimit } from "./motion_edge_rate_limit.ts";
import { rateLimitRefusal } from "./motion_edge_rate_limit.ts";
import {
  refreshStoredEntitlement,
  stampFailedRetry,
  type StoredEntitlement,
} from "./motion_entitlement_refresh.ts";
import {
  evaluateMembership,
  type MembershipAnswer,
  type MembershipRow,
} from "./motion_membership_rows.ts";
import {
  familyAppIds,
  familyProductIds,
  isMotionAppId,
  type MotionAppId,
  type MotionStore,
} from "./motion_purchase_claim.ts";
import {
  FAMILY_PLACES,
  familySeats,
  FamilyUnavailable,
} from "./motion_family_seats.ts";
import { errorCode } from "./motion_ostinato_progress_table.ts";

export const FAMILY_PLAN_ENV = "MOTION_FAMILY_PLAN";

/** Off for every other value: a deploy alone never opens it. */
export function familyPlanOn(): boolean {
  return Deno.env.get(FAMILY_PLAN_ENV) === "on";
}

// Estimates, like the limits of the other endpoints. The one for `join` is a
// brake on guessing codes (60 random bits), the one for `invite` keeps places
// from being handed round.
export const FAMILY_RATE: RateLimit = {
  endpoint: "family-plan",
  limit: 60,
  windowSeconds: 600,
};
export const FAMILY_JOIN_RATE: RateLimit = {
  endpoint: "family-join",
  limit: 10,
  windowSeconds: 3600,
};
export const FAMILY_INVITE_RATE: RateLimit = {
  endpoint: "family-invite",
  limit: 10,
  windowSeconds: 24 * 3600,
};

const INVITE_DAYS = 7;
const DAY_MS = 24 * 3600 * 1000;
/** As in motion-check-membership: what ended longer ago is not asked about. */
const RECENT_MS = 45 * DAY_MS;

// ------------------------------------------------------------------ the right

type StoreFault = Extract<MembershipAnswer, { ok: false }>["error"];

export type PlanState =
  | { kind: "active"; validUntil: string }
  /** `known`: there is a family purchase that ended or was taken back. */
  | { kind: "inactive"; known: boolean }
  | { kind: "unknown"; error: StoreFault };

function isFamilyProduct(
  store: MotionStore,
  appId: MotionAppId,
  productId: string,
): boolean {
  return familyProductIds(store, appId).includes(productId);
}

/** Does this account's own family purchase give access now? */
export async function familyPlanOf(
  admin: SupabaseClient,
  ownerId: string,
  appId: MotionAppId,
  now: Date,
): Promise<PlanState> {
  const { data, error } = await admin.from("motion_entitlements")
    .select(
      "user_id,app_id,store,product_id,original_transaction_id,state,expires_at,verified_at",
    )
    .eq("user_id", ownerId)
    .eq("app_id", appId)
    .in("product_id", [
      ...familyProductIds("apple", appId),
      ...familyProductIds("google", appId),
    ])
    .gte("expires_at", new Date(now.getTime() - RECENT_MS).toISOString())
    .order("expires_at", { ascending: false })
    .limit(20);
  if (error || !Array.isArray(data)) {
    throw new FamilyUnavailable("plan", errorCode(error));
  }
  const rows = (data as MembershipRow[]).filter((row) =>
    row.user_id === ownerId && isFamilyProduct(row.store, appId, row.product_id)
  );
  // The paid end of each row that gives access: as stored, until the store
  // says something else.
  const ends = new Map(
    rows.filter((row) => row.state === "active" || row.state === "grace")
      .map((row) => [row, row.expires_at]),
  );
  const answer = await evaluateMembership(
    rows,
    appId,
    now,
    async (row) => {
      ends.delete(row);
      const result = await refreshStoredEntitlement(
        admin,
        row as StoredEntitlement,
        now,
      );
      if (!result.ok || !result.granting) return result;
      // The same subscription can be an individual plan by now: then it is the
      // owner's alone.
      if (
        !result.claim ||
        !isFamilyProduct(row.store, appId, result.claim.productId)
      ) return { ...result, granting: false };
      ends.set(row, result.claim.expiresAt);
      return result;
    },
    { touch: (row) => stampFailedRetry(admin, row, now) },
  );
  if (!answer.ok) return { kind: "unknown", error: answer.error };
  if (!answer.active) return { kind: "inactive", known: rows.length > 0 };
  const last = Math.max(...[...ends.values()].map((end) => Date.parse(end)));
  return { kind: "active", validUntil: new Date(last).toISOString() };
}

/** From this age on an account can have a part in a family plan. */
const MINIMUM_AGE = 13;

/**
 * Younger than that on this day (UTC)? Counted like `motion_age_years` in the
 * database: in the month of the birthday the new age does not count yet.
 */
export function isBelowFamilyAge(birthYearMonth: string, now: Date): boolean {
  const [, year, month] = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(birthYearMonth) ??
    [];
  if (!year) throw new FamilyUnavailable("age");
  const years = now.getUTCFullYear() - Number(year) -
    (now.getUTCMonth() + 1 <= Number(month) ? 1 : 0);
  return years < MINIMUM_AGE;
}

/** The stated age; an approval of a parent changes nothing about it. */
async function statedAge(
  admin: SupabaseClient,
  userId: string,
  now: Date,
): Promise<"none" | "below" | "enough"> {
  const { data, error } = await admin.from("motion_age_declarations")
    .select("birth_year_month").eq("user_id", userId);
  if (error || !Array.isArray(data)) {
    throw new FamilyUnavailable("age", errorCode(error));
  }
  if (data.length === 0) return "none";
  return isBelowFamilyAge(String(data[0].birth_year_month), now)
    ? "below"
    : "enough";
}

/** "Waits for a parent's approval", as the database says. */
async function isRestricted(
  admin: SupabaseClient,
  userId: string,
): Promise<boolean> {
  const { data, error } = await admin.rpc("motion_account_restricted", {
    p_user_id: userId,
  });
  if (error || typeof data !== "boolean") {
    throw new FamilyUnavailable("restriction", errorCode(error));
  }
  return data;
}

export type FamilyRight =
  | { kind: "none" | "active" | "inactive" }
  | { kind: "unknown"; error: StoreFault };

/** The membership check's question: access through somebody else's plan? */
export async function familyRight(
  admin: SupabaseClient,
  userId: string,
  appId: MotionAppId,
  now: Date,
): Promise<FamilyRight> {
  if (!familyAppIds.includes(appId)) return { kind: "none" };
  try {
    const seat = await familySeats(admin, appId).ofMember(userId);
    if (!seat) return { kind: "none" };
    if (
      await statedAge(admin, userId, now) === "below" ||
      await isRestricted(admin, userId)
    ) return { kind: "inactive" };
    const plan = await familyPlanOf(admin, seat.owner_user_id, appId, now);
    return plan.kind === "unknown" ? plan : { kind: plan.kind };
  } catch {
    return { kind: "unknown", error: "membership_unavailable" };
  }
}

// ---------------------------------------------------------------- the request

export type FamilyRequest =
  & { appId: MotionAppId; expectedUserId: string }
  & (
    | { action: "status" | "leave" }
    | { action: "invite"; label: string | null }
    | { action: "join"; code: string }
    | { action: "remove"; seatId: string }
  );

/** The fields beside action, appId and expectedUserId. */
const FIELDS: Record<FamilyRequest["action"], string[]> = {
  status: [],
  leave: [],
  invite: ["label"],
  join: ["code"],
  remove: ["seatId"],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseFamilyRequest(raw: string): FamilyRequest | null {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return null;
  }
  const { action, appId, expectedUserId } = body;
  if (typeof action !== "string" || !Object.hasOwn(FIELDS, action)) return null;
  const fields = FIELDS[action as FamilyRequest["action"]];
  const known = ["action", "appId", "expectedUserId", ...fields];
  if (
    Object.keys(body).some((key) => !known.includes(key)) ||
    !isMotionAppId(appId) || !familyAppIds.includes(appId) ||
    typeof expectedUserId !== "string"
  ) return null;
  const common = { appId, expectedUserId };
  if (action === "invite") {
    if (body.label === undefined) return { ...common, action, label: null };
    if (typeof body.label !== "string") return null;
    const label = body.label.trim();
    return label && [...label].length <= 40 && !/[\p{Cc}\p{Cs}]/u.test(label)
      ? { ...common, action, label }
      : null;
  }
  if (action === "join") {
    return typeof body.code === "string" && body.code.length <= 60
      ? { ...common, action, code: body.code }
      : null;
  }
  if (action === "remove") {
    return typeof body.seatId === "string" && UUID.test(body.seatId)
      ? { ...common, action, seatId: body.seatId }
      : null;
  }
  return { ...common, action: action as "status" | "leave" };
}

// ------------------------------------------------------------------- the code

/** No I, L, O or U: read aloud and typed by hand. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Twelve characters of 5 random bits each. */
export function newInviteCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => ALPHABET[byte & 31]).join("")
    .replace(/(.{4})(?=.)/g, "$1-");
}

/** The digest a code is stored under; null for what cannot be a code. */
export async function inviteDigest(typed: string): Promise<string | null> {
  const code = typed.toUpperCase().replace(/[\s-]/g, "").replaceAll("O", "0")
    .replace(/[IL]/g, "1");
  if (code.length !== 12 || [...code].some((c) => !ALPHABET.includes(c))) {
    return null;
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(code),
  );
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

// ---------------------------------------------------------------- the actions

/** A refusal: its code and status, or a finished answer of the limiter. */
export class FamilyRefusal extends Error {
  constructor(
    readonly error: string,
    readonly status: number,
    readonly response?: Response,
  ) {
    super(error);
  }
}

type JoinGate = "allowed" | "age_required" | "account_restricted";

export function familyActions(
  admin: SupabaseClient,
  userId: string,
  appId: MotionAppId,
  now: Date,
) {
  const seats = familySeats(admin, appId);

  /**
   * The age comes first: an approval or a statement that arrives in between
   * can only close this answer, never open it.
   */
  async function gate(): Promise<JoinGate> {
    const age = await statedAge(admin, userId, now);
    if (age === "below" || await isRestricted(admin, userId)) {
      return "account_restricted";
    }
    return age === "none" ? "age_required" : "allowed";
  }

  async function mustPassGate(): Promise<void> {
    const answer = await gate();
    if (answer !== "allowed") throw new FamilyRefusal(answer, 403);
  }

  async function limited(rate: RateLimit): Promise<void> {
    const refused = await rateLimitRefusal(admin, userId, rate);
    if (refused) throw new FamilyRefusal("rate_limited", 429, refused);
  }

  /** A plan that must be known: "unknown" ends the request. */
  async function activePlan(ownerId: string): Promise<boolean> {
    const plan = await familyPlanOf(admin, ownerId, appId, now);
    if (plan.kind !== "unknown") return plan.kind === "active";
    throw new FamilyRefusal(
      plan.error === "membership_unavailable"
        ? "server_unavailable"
        : plan.error,
      503,
    );
  }

  async function ownSubscription(): Promise<boolean> {
    const { data, error } = await admin.from("motion_entitlements")
      .select("store,product_id")
      .eq("user_id", userId)
      .in("app_id", [appId, "motion_plus"])
      .in("state", ["active", "grace"])
      .gt("expires_at", now.toISOString());
    if (error || !Array.isArray(data)) {
      throw new FamilyUnavailable("own", errorCode(error));
    }
    return data.some((row) =>
      !isFamilyProduct(row.store, appId, row.product_id)
    );
  }

  const activeOf = (plan: PlanState) =>
    plan.kind === "unknown" ? null : plan.kind === "active";

  async function status() {
    const [plan, taken, place, join, own] = await Promise.all([
      familyPlanOf(admin, userId, appId, now),
      seats.ofOwner(userId, now),
      seats.ofMember(userId),
      gate(),
      ownSubscription(),
    ]);
    const isOwner = taken.length > 0 || plan.kind !== "inactive" || plan.known;
    return {
      plan: isOwner
        ? {
          active: activeOf(plan),
          validUntil: plan.kind === "active" ? plan.validUntil : null,
          places: FAMILY_PLACES,
          members: taken.map((seat) => ({
            seatId: seat.seat_id,
            state: seat.member_user_id === null ? "invited" : "joined",
            label: seat.label,
            joinedAt: isoOrNull(seat.joined_at),
            inviteExpiresAt: isoOrNull(seat.invite_expires_at),
          })),
        }
        : null,
      membership: place
        ? {
          active: join === "account_restricted" ? false : activeOf(
            await familyPlanOf(admin, place.owner_user_id, appId, now),
          ),
          joinedAt: isoOrNull(place.joined_at),
        }
        : null,
      join,
      ownSubscription: own,
    };
  }

  async function invite(label: string | null) {
    await mustPassGate();
    if (!await activePlan(userId)) {
      throw new FamilyRefusal("no_family_plan", 403);
    }
    let counted = false;
    // A place can be taken by a second call at the same moment: read again.
    for (let attempt = 0; attempt <= FAMILY_PLACES; attempt++) {
      const taken = (await seats.ofOwner(userId, now)).map((one) => one.seat);
      const free = [1, 2, 3].find((seat) => !taken.includes(seat));
      if (!free) throw new FamilyRefusal("places_full", 409);
      if (!counted) await limited(FAMILY_INVITE_RATE);
      counted = true;
      await seats.dropExpired(userId, now);
      const code = newInviteCode();
      const seatId = crypto.randomUUID();
      const expiresAt = new Date(now.getTime() + INVITE_DAYS * DAY_MS);
      const outcome = await seats.addInvite(userId, free, {
        seatId,
        label,
        digest: (await inviteDigest(code))!,
        expiresAt,
      });
      if (outcome === "gone") throw new FamilyRefusal("unauthorized", 401);
      if (outcome === "added") {
        return { seatId, code, expiresAt: expiresAt.toISOString() };
      }
    }
    throw new FamilyUnavailable("invite_race");
  }

  async function join(code: string): Promise<void> {
    await mustPassGate();
    if (await seats.ofMember(userId)) {
      throw new FamilyRefusal("already_member", 409);
    }
    if (await activePlan(userId)) {
      throw new FamilyRefusal("owner_cannot_join", 409);
    }
    await limited(FAMILY_JOIN_RATE);
    const unknownCode = () => new FamilyRefusal("invite_not_found", 404);
    const digest = await inviteDigest(code);
    if (!digest) throw unknownCode();
    const ownerId = await seats.ownerOfInvite(digest, now);
    if (!ownerId) throw unknownCode();
    if (ownerId === userId) throw new FamilyRefusal("owner_cannot_join", 409);
    if (!await activePlan(ownerId)) {
      throw new FamilyRefusal("plan_inactive", 409);
    }
    const outcome = await seats.join(digest, ownerId, userId, now);
    if (outcome === "stale") throw unknownCode();
    if (outcome === "already_member") {
      throw new FamilyRefusal("already_member", 409);
    }
    if (outcome === "gone") throw new FamilyRefusal("unauthorized", 401);
  }

  return {
    /**
     * Once a change is stored the answer says so, whatever happens while the
     * state is read again: `status` is null then and `note` gets the reason.
     * A code that is not handed out now could never be read again.
     */
    async run(request: FamilyRequest, note: (reason: unknown) => void) {
      let made: Awaited<ReturnType<typeof invite>> | undefined;
      if (request.action === "invite") made = await invite(request.label);
      if (request.action === "join") await join(request.code);
      if (request.action === "remove") {
        await seats.remove(userId, request.seatId);
      }
      if (request.action === "leave") await seats.leave(userId);
      let state: Awaited<ReturnType<typeof status>> | null = null;
      try {
        state = await status();
      } catch (reason) {
        if (request.action === "status") throw reason;
        note(reason);
      }
      return { status: state, ...(made ? { invite: made } : {}) };
    },
  };
}

const isoOrNull = (time: string | null) =>
  time === null ? null : new Date(time).toISOString();
