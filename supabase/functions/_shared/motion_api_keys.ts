// The two keys of the server functions, read in one place (O2-CORE-KEYS).
//
// The platform puts both kinds in by itself:
//  - new: SUPABASE_SECRET_KEYS and SUPABASE_PUBLISHABLE_KEYS, each a JSON
//    object {name: key}; the first pair a project makes is called "default";
//  - old: SUPABASE_SERVICE_ROLE_KEY and SUPABASE_ANON_KEY, one JWT each.
// Order: the new entry "default", the old name, any other new entry by name.
// All functions share "default": a name for each function would be nine keys
// to make by hand, and a forgotten one would stop its function.
//
// A list that cannot be used falls through without a word: JSON.parse quotes
// its input in the error text, so neither the text nor the error is printed.

type Get = (name: string) => string | undefined;
const env: Get = (name) => Deno.env.get(name);

function namedKeys(raw: string | undefined): Map<string, string> {
  const keys = new Map<string, string>();
  let list: unknown;
  try {
    list = JSON.parse(raw ?? "");
  } catch {
    return keys;
  }
  if (typeof list !== "object" || list === null || Array.isArray(list)) {
    return keys;
  }
  for (const [name, value] of Object.entries(list).sort()) {
    const key = typeof value === "string" ? value.trim() : "";
    // Anything else could not be sent in a header.
    if (/^[\x21-\x7e]+$/.test(key)) keys.set(name, key);
  }
  return keys;
}

function read(get: Get, list: string, old: string): string | undefined {
  const keys = namedKeys(get(list));
  return keys.get("default") ?? (get(old) || [...keys.values()][0]);
}

/** The key of the server itself: it passes every row rule. */
export function secretKey(get: Get = env): string | undefined {
  return read(get, "SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
}

/** The public key, with which a person's token is checked. */
export function publishableKey(get: Get = env): string | undefined {
  return read(get, "SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
}

/**
 * By the value, not by the setting it came from: the platform may put a new
 * key under an old name.
 */
const isNewKind = (key: string) => /^sb_(secret|publishable)_/.test(key);

/**
 * The headers of a call as the key itself. A key of the new kind is no JWT and
 * goes in `apikey` only; the old kind goes in both, as always.
 */
export function apiKeyHeaders(key: string): Record<string, string> {
  return isNewKind(key)
    ? { apikey: key }
    : { apikey: key, Authorization: `Bearer ${key}` };
}

/**
 * The options of every client here. supabase-js 2.117.1 also sends a key of the
 * new kind as Bearer to the database and to Auth; that header is taken off
 * again. A person's token stays.
 */
export function clientOptions(key: string) {
  const auth = { persistSession: false, autoRefreshToken: false };
  if (!isNewKind(key)) return { auth };
  const withoutKeyAsBearer: typeof fetch = (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (headers.get("Authorization") === `Bearer ${key}`) {
      headers.delete("Authorization");
    }
    return fetch(input, { ...init, headers });
  };
  return { auth, global: { fetch: withoutKeyAsBearer } };
}
