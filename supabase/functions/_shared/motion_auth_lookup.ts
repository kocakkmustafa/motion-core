/**
 * Classifies the result of the function's own Auth lookup (`auth.getUser`).
 *
 * - "ok": Auth named a user.
 * - "unauthorized": Auth clearly refused the token (a 4xx other than 429, or
 *   no error and no user). The caller answers 401.
 * - "unavailable": Auth did not answer, or answered in a way that says nothing
 *   about the token (unreachable, retryable fetch error, 429, 5xx, a missing or
 *   non-HTTP status, a thrown value). The caller answers 503 so a transient
 *   Auth failure is never shown as a definite refusal.
 *
 * Unknown cases are "unavailable": 401 only when Auth clearly said the token is
 * bad.
 */
export type AuthLookupOutcome = "ok" | "unauthorized" | "unavailable";

export function classifyAuthLookup(
  user: unknown,
  error: unknown,
): AuthLookupOutcome {
  if (error === null || error === undefined) {
    return typeof user === "object" && user !== null ? "ok" : "unauthorized";
  }
  if (typeof error !== "object") return "unavailable";
  const failure = error as { name?: unknown; status?: unknown };
  if (failure.name === "AuthRetryableFetchError") return "unavailable";
  const status = failure.status;
  if (typeof status !== "number" || !Number.isInteger(status)) {
    return "unavailable";
  }
  if (status >= 400 && status < 500 && status !== 429) return "unauthorized";
  return "unavailable";
}
