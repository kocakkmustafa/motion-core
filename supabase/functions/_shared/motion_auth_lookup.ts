/**
 * Classifies the result of the function's own Auth lookup (`auth.getUser`).
 *
 * - "ok": Auth named a user (an object with a text `id`, and no error).
 * - "unauthorized": Auth clearly refused the token (one of the statuses in
 *   `REFUSAL_STATUSES`, or no error and no user). The caller answers 401.
 * - "unavailable": Auth did not answer, or answered in a way that says nothing
 *   about the token (unreachable, retryable fetch error, 429, 5xx, any other
 *   4xx such as a gateway 408, a missing or non-HTTP status, a thrown value, a
 *   success answer that is not a user). The caller answers 503 so a transient
 *   Auth failure is never shown as a definite refusal.
 *
 * Unknown cases are "unavailable": 401 only when Auth clearly said the token is
 * bad.
 */
export type AuthLookupOutcome = "ok" | "unauthorized" | "unavailable";

/** The statuses Auth itself uses to refuse a token on the user lookup. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([
  400,
  401,
  403,
  404,
  422,
]);

export function classifyAuthLookup(
  user: unknown,
  error: unknown,
): AuthLookupOutcome {
  if (error === null || error === undefined) {
    if (user === null || user === undefined) return "unauthorized";
    if (typeof user !== "object") return "unavailable";
    const id = (user as { id?: unknown }).id;
    return typeof id === "string" && id.length > 0 ? "ok" : "unavailable";
  }
  if (typeof error !== "object") return "unavailable";
  const failure = error as { name?: unknown; status?: unknown };
  if (failure.name === "AuthRetryableFetchError") return "unavailable";
  const status = failure.status;
  if (typeof status === "number" && REFUSAL_STATUSES.has(status)) {
    return "unauthorized";
  }
  return "unavailable";
}

/**
 * The HTTP status of a failed lookup for the log line, or null when there is
 * none. A number only: no message, no token, nothing about the caller.
 */
export function authLookupStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && Number.isInteger(status) ? status : null;
}
