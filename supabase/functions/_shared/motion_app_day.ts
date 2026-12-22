// O2-054: which Motion app an account uses, one row per app with its last day.
//
// The clean-up of unapproved accounts keeps an account that was used in more
// than one app, or whose apps are not known. A report that cannot be stored
// therefore marks the account "unknown", which keeps it. Nothing here may
// change the membership answer. See
// migrations/20261222150000_motion_unconsented_accounts.sql.

/** Longest wait for one report; the membership answer waits for it. */
const APP_DAY_TIMEOUT_MS = 1500;

/** The minimal admin-client surface used here. */
export interface AppDayClient {
  // deno-lint-ignore no-explicit-any
  rpc(fn: "motion_note_app_day", args: Record<string, unknown>): any;
}

async function stored(
  admin: AppDayClient,
  userId: string,
  appId: string,
): Promise<boolean> {
  try {
    const { error } = await admin.rpc("motion_note_app_day", {
      p_user_id: userId,
      p_app_id: appId,
    }).abortSignal(AbortSignal.timeout(APP_DAY_TIMEOUT_MS));
    return !error;
  } catch {
    return false;
  }
}

/** Never throws. Two failures in a row leave one log line without user data. */
export async function noteAppDay(
  admin: AppDayClient,
  userId: string,
  appId: string,
): Promise<void> {
  if (await stored(admin, userId, appId)) return;
  if (await stored(admin, userId, "unknown")) return;
  console.error(JSON.stringify({ event: "motion_app_day_not_stored" }));
}
