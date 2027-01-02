// The only code that names the table of the family plan's places. The service
// role passes over row level security, so THIS module keeps people apart: every
// statement names the owner, the member or the digest of a code it was given,
// and every row that comes back is checked against it.
// Rules: docs/97-FAMILY-PLAN-CONTRACT.md. Limits that must hold whatever runs
// at the same moment (three places, one place per person, a code used once)
// are keys and single statements of the database, not checks made here.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.117.1";

const TABLE = "motion_family_seats";
const COLUMNS =
  "owner_user_id,app_id,seat,seat_id,label,invite_expires_at,member_user_id,joined_at";

/** Places beside the owner; the check on `seat` holds the same number. */
export const FAMILY_PLACES = 3;

export interface Seat {
  owner_user_id: string;
  app_id: string;
  seat: number;
  seat_id: string;
  label: string | null;
  invite_expires_at: string | null;
  member_user_id: string | null;
  joined_at: string | null;
}

export interface NewInvite {
  seatId: string;
  label: string | null;
  digest: string;
  expiresAt: Date;
}

/** No usable answer of the database. Carries a step and an error code only. */
export class FamilyUnavailable extends Error {
  constructor(readonly step: string, readonly code: string | null = null) {
    super("family_unavailable");
  }
}

export function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9]{1,10}$/.test(code)
    ? code
    : null;
}

export function familySeats(admin: SupabaseClient, appId: string) {
  const table = () => admin.from(TABLE);

  function checked(
    step: string,
    data: unknown,
    error: unknown,
    mine: (row: Seat) => boolean,
  ): Seat[] {
    if (error) throw new FamilyUnavailable(step, errorCode(error));
    if (
      !Array.isArray(data) ||
      data.some((row) => row?.app_id !== appId || !mine(row))
    ) throw new FamilyUnavailable(step);
    return data as Seat[];
  }

  return {
    /** The taken places of an owner; an invitation that ran out is none. */
    async ofOwner(ownerId: string, now: Date): Promise<Seat[]> {
      const { data, error } = await table().select(COLUMNS)
        .eq("owner_user_id", ownerId).eq("app_id", appId).order("seat");
      return checked("owner", data, error, (r) => r.owner_user_id === ownerId)
        .filter((row) =>
          row.member_user_id !== null ||
          Date.parse(row.invite_expires_at ?? "") > now.getTime()
        );
    },

    async ofMember(memberId: string): Promise<Seat | null> {
      const { data, error } = await table().select(COLUMNS)
        .eq("member_user_id", memberId).eq("app_id", appId);
      return checked(
        "member",
        data,
        error,
        (r) => r.member_user_id === memberId,
      )[0] ?? null;
    },

    /** The owner behind a code that can still be used. */
    async ownerOfInvite(digest: string, now: Date): Promise<string | null> {
      const { data, error } = await table().select(COLUMNS)
        .eq("invite_digest", digest).eq("app_id", appId)
        .is("member_user_id", null)
        .gt("invite_expires_at", now.toISOString());
      return checked("code", data, error, (r) => r.member_user_id === null)[0]
        ?.owner_user_id ?? null;
    },

    /** "taken": another call took this place first; read again. */
    async addInvite(
      ownerId: string,
      seat: number,
      invite: NewInvite,
    ): Promise<"added" | "taken" | "gone"> {
      const { error } = await table().insert({
        owner_user_id: ownerId,
        app_id: appId,
        seat,
        seat_id: invite.seatId,
        label: invite.label,
        invite_digest: invite.digest,
        invite_expires_at: invite.expiresAt.toISOString(),
      });
      if (!error) return "added";
      if (error.code === "23505") return "taken";
      if (error.code === "23503") return "gone";
      throw new FamilyUnavailable("invite", errorCode(error));
    },

    /** Frees the places of invitations that ran out. */
    async dropExpired(ownerId: string, now: Date): Promise<void> {
      const { error } = await table().delete()
        .eq("owner_user_id", ownerId).eq("app_id", appId)
        .is("member_user_id", null)
        .lte("invite_expires_at", now.toISOString());
      if (error) throw new FamilyUnavailable("expired", errorCode(error));
    },

    /**
     * Turns an open invitation into the place of one person, in ONE statement:
     * of two people with the same code one joins, and a code that was taken
     * back in the meantime is "stale".
     */
    async join(
      digest: string,
      ownerId: string,
      memberId: string,
      now: Date,
    ): Promise<"joined" | "stale" | "already_member" | "gone"> {
      const { data, error } = await table().update({
        member_user_id: memberId,
        joined_at: now.toISOString(),
        invite_digest: null,
        invite_expires_at: null,
      })
        .eq("invite_digest", digest).eq("app_id", appId)
        .eq("owner_user_id", ownerId).neq("owner_user_id", memberId)
        .is("member_user_id", null)
        .gt("invite_expires_at", now.toISOString())
        .select(COLUMNS);
      if (error?.code === "23505") return "already_member";
      if (error?.code === "23503") return "gone";
      const rows = checked(
        "join",
        data,
        error,
        (r) => r.member_user_id === memberId,
      );
      return rows.length === 1 ? "joined" : "stale";
    },

    async remove(ownerId: string, seatId: string): Promise<void> {
      const { error } = await table().delete()
        .eq("owner_user_id", ownerId).eq("app_id", appId)
        .eq("seat_id", seatId);
      if (error) throw new FamilyUnavailable("remove", errorCode(error));
    },

    async leave(memberId: string): Promise<void> {
      const { error } = await table().delete()
        .eq("member_user_id", memberId).eq("app_id", appId);
      if (error) throw new FamilyUnavailable("leave", errorCode(error));
    },
  };
}
