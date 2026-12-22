// OST-092 / OST-187 (O2-042): what the server keeps of a pending parent
// address. Never the address: one keyed digest (HMAC-SHA256) of its counting
// form. An address has little entropy, so a digest without a key could be
// matched against a list of known addresses; without the key this one cannot.
//
// The link in a mail does NOT depend on this key (it is a random token, stored
// as its own digest), so a key change breaks no link that was already sent.

/** 32 characters or more; entered by the operator, never in the repo. */
export const PARENT_KEY = "MOTION_CONSENT_DIGEST_KEY";
/** The key before the last change; optional. */
export const PARENT_KEY_PREVIOUS = "MOTION_CONSENT_DIGEST_KEY_PREVIOUS";
const MIN_KEY_LENGTH = 32;

export async function hmacHex(key: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const imported = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    imported,
    encoder.encode(message),
  );
  return Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The form of an address that is COUNTED; the mail still goes to the address
 * as it was typed (trimmed, lower case). Exactly these spellings are one:
 *  - white space around the address and letter case;
 *  - one dot at the end of the domain (the same DNS name);
 *  - only at gmail.com and googlemail.com, which are one mailbox space: the
 *    two domains, dots in the local part, and everything from the first `+`.
 * Nothing else is merged: at any other provider `a.b`, `ab` and `ab+x` may be
 * different people. An address with white space inside is not valid at all.
 */
export function countedAddress(email: string): string {
  const typed = email.trim().toLowerCase();
  const at = typed.lastIndexOf("@");
  let local = typed.slice(0, at);
  let domain = typed.slice(at + 1).replace(/\.$/, "");
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") {
    const mailbox = local.split("+")[0].replaceAll(".", "");
    if (mailbox !== "") local = mailbox;
  }
  return `${local}@${domain}`;
}

export type ParentKeys = {
  current: string;
  previous: string | null;
  /** Variable names only, never a value: safe to log. */
  issues: string[];
};

/**
 * Without a usable MOTION_CONSENT_DIGEST_KEY the server key signs (as it does
 * for the client address counters), so the digest is never unkeyed and a
 * deploy before the key is entered refuses nobody.
 */
export function readParentKeys(
  serverKey: string,
  get: (name: string) => string | undefined = (name) => Deno.env.get(name),
): ParentKeys {
  const issues: string[] = [];
  const read = (name: string): string | null => {
    const value = get(name)?.trim() ?? "";
    if (value === "") return null;
    if (value.length >= MIN_KEY_LENGTH) return value;
    issues.push(`invalid:${name}`);
    return null;
  };
  const current = read(PARENT_KEY) ?? serverKey;
  const previous = read(PARENT_KEY_PREVIOUS);
  return { current, previous: previous === current ? null : previous, issues };
}

export function parentDigest(key: string, email: string): Promise<string> {
  return hmacHex(key, `consent-parent-v1|${countedAddress(email)}`);
}
