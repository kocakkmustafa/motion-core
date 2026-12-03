// "Recommended minimum version" of an app (OST-204; decision H-24 D).
//
// An ADVISORY, server-supplied value: the app compares it with its own version
// and may show a dismissible prompt. It never blocks anything and never
// touches the membership answer except by adding one optional field.
//
// Source: the function environment variable MOTION_RECOMMENDED_MIN_VERSIONS, a
// JSON object keyed by Motion app id:
//   {"ostinato":{"ios":"2.0.0","android":"2.0.0"},"jablab":{"android":"1.4.0"}}
// Public information, not a secret; production sets it (there is NO default in
// code: without it nothing is added and the answer is the old one).
//
// Value format: "x.y.z" (three numbers, no build suffix, no pre-release, no
// leading zeros), per platform ("ios", "android"); each platform is optional.
// Only the REQUESTED app's entry is read; anything malformed in it adds no
// field at all and writes one log line that names the app and never a value.
// Everything about this field is fail-soft: it must not cost a membership
// answer.
//
// Known limit (H-24 D: no new session-less surface): the value rides on
// check-membership, which needs a signed-in account. A guest (no account)
// never calls it and does not see the prompt; their way to a new version is
// the stores' own updates.

import type { MotionAppId } from "./motion_purchase_claim.ts";

export const MIN_VERSIONS_ENV = "MOTION_RECOMMENDED_MIN_VERSIONS";

export interface RecommendedMinVersion {
  readonly ios?: string;
  readonly android?: string;
}

const VERSION = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;
const PLATFORMS = ["ios", "android"] as const;
// The whole value is a few hundred bytes at most; anything bigger is a mistake.
const MAX_CONFIG_LENGTH = 2000;

function invalid(appId: MotionAppId): null {
  console.error(JSON.stringify({
    event: "motion_min_version_config_invalid",
    appId,
  }));
  return null;
}

/** The recommended minimum for [appId], or null (nothing to add). */
export function recommendedMinVersion(
  env: (name: string) => string | undefined,
  appId: MotionAppId,
): RecommendedMinVersion | null {
  const raw = env(MIN_VERSIONS_ENV);
  if (raw === undefined || raw.trim() === "") return null;
  if (raw.length > MAX_CONFIG_LENGTH) return invalid(appId);
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    return invalid(appId);
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    return invalid(appId);
  }
  if (!Object.hasOwn(config, appId)) return null;
  const entry = (config as Record<string, unknown>)[appId];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return invalid(appId);
  }
  const result: { ios?: string; android?: string } = {};
  for (const platform of PLATFORMS) {
    if (!Object.hasOwn(entry, platform)) continue;
    const value = (entry as Record<string, unknown>)[platform];
    if (typeof value !== "string" || !VERSION.test(value)) {
      return invalid(appId);
    }
    result[platform] = value;
  }
  return result.ios === undefined && result.android === undefined
    ? null
    : result;
}
