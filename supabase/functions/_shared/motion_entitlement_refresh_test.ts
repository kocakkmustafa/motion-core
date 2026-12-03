// The shared row refresh used by the membership check and by store server
// notifications: only a store-confirmed claim changes a stored row.
import {
  refreshStoredEntitlement,
  type StoredEntitlement,
  type StoreVerifiers,
} from "./motion_entitlement_refresh.ts";
import type { ProviderVerifiedPurchase } from "./motion_purchase_claim.ts";
import {
  StoreConfigurationError,
  type StoreLookup,
} from "./motion_store_provider.ts";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

const userId = "11111111-1111-4111-8111-111111111111";
const now = new Date("2026-10-25T12:00:00Z");
const row: StoredEntitlement = {
  user_id: userId,
  app_id: "jablab",
  store: "apple",
  product_id: "com.yulalab.jablab.motionplus.monthly",
  original_transaction_id: "2000000000000001",
};

function fakeAdmin(fail = false) {
  const updates: { values: Record<string, unknown>; filters: string[] }[] = [];
  return {
    updates,
    from(_table: "motion_entitlements") {
      const entry = {
        values: {} as Record<string, unknown>,
        filters: [] as string[],
      };
      const chain = {
        update(values: Record<string, unknown>) {
          entry.values = values;
          return chain;
        },
        upsert(values: Record<string, unknown>) {
          entry.values = values;
          entry.filters.push(`ledger:${values.user_id}`);
          updates.push(entry);
          return Promise.resolve({ error: fail ? { message: "db" } : null });
        },
        eq(column: string, value: string) {
          entry.filters.push(`${column}=${value}`);
          if (entry.filters.length === 3) {
            updates.push(entry);
            return Promise.resolve({ error: fail ? { message: "db" } : null });
          }
          return chain;
        },
      };
      return chain;
    },
  };
}

function claim(
  overrides: Partial<ProviderVerifiedPurchase> = {},
): ProviderVerifiedPurchase {
  return {
    store: "apple",
    originatingAppId: "jablab",
    productId: row.product_id,
    accountMarker: userId,
    reference: row.original_transaction_id,
    state: "active",
    expiresAt: "2026-11-25T12:00:00Z",
    ...overrides,
  };
}

function verifiers(
  result: ProviderVerifiedPurchase[] | Error,
): StoreVerifiers & { calls: number } {
  const v = {
    calls: 0,
    apple: () => {
      v.calls++;
      return result instanceof Error
        ? Promise.reject(result)
        : Promise.resolve(result);
    },
    google: () => Promise.reject(new Error("wrong store")),
  };
  return v;
}

Deno.test("a store-confirmed active claim is written and grants", async () => {
  const admin = fakeAdmin();
  const result = await refreshStoredEntitlement(
    admin,
    row,
    now,
    verifiers([claim()]),
  );
  assert(result.ok && result.granting, "granting");
  assert(result.ok && result.appId === "motion_plus", "Motion+ scope");
  assert(admin.updates.length === 1, "one write");
  assert(admin.updates[0].values.state === "active", "active state");
  assert(
    admin.updates[0].filters.join() ===
      `store=apple,original_transaction_id=${row.original_transaction_id},user_id=${userId}`,
    "row scoped write",
  );
});

Deno.test("a missing or foreign transaction is revoked", async () => {
  for (
    const claims of [
      [],
      [claim({ accountMarker: "22222222-2222-4222-8222-222222222222" })],
    ]
  ) {
    const admin = fakeAdmin();
    const result = await refreshStoredEntitlement(
      admin,
      row,
      now,
      verifiers(claims),
    );
    assert(result.ok && !result.granting && result.appId === null, "denied");
    assert(admin.updates[0].values.state === "revoked", "revoked write");
  }
});

Deno.test("store and database failures never write a grant", async () => {
  const cases: [Error | ProviderVerifiedPurchase[], boolean, string][] = [
    [new StoreConfigurationError("missing key"), false, "store_not_configured"],
    [new Error("network"), false, "store_unavailable"],
    [[claim(), claim()], false, "membership_unavailable"],
    [[claim()], true, "membership_unavailable"],
  ];
  for (const [result, dbFails, expected] of cases) {
    const admin = fakeAdmin(dbFails);
    const outcome = await refreshStoredEntitlement(
      admin,
      row,
      now,
      verifiers(result),
    );
    assert(!outcome.ok && outcome.error === expected, expected);
  }
});

Deno.test("an unknown product is rejected before any store call", async () => {
  const v = verifiers([claim()]);
  const result = await refreshStoredEntitlement(
    fakeAdmin(),
    { ...row, product_id: "com.example.other" },
    now,
    v,
  );
  assert(!result.ok && result.error === "membership_unavailable", "rejected");
  assert(v.calls === 0, "no store call");
});

// ---------------------------------------------------------------- OST-118
// A store answer the server does not recognise is NOT a denial: the row stays
// as it is and the caller is told "unknown" (503 + alarm). Only an answer the
// store gave explicitly ("absent", or a claim that does not match) revokes.

function lookupVerifiers(
  result: StoreLookup,
): StoreVerifiers & { calls: number } {
  const v = {
    calls: 0,
    apple: () => {
      v.calls++;
      return Promise.resolve(result);
    },
    google: () => Promise.reject(new Error("wrong store")),
  };
  return v;
}

Deno.test("OST-118: an unrecognised store answer leaves the row unchanged and raises an alarm", async () => {
  const admin = fakeAdmin();
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logged.push(String(args[0]));
  let outcome;
  try {
    outcome = await refreshStoredEntitlement(
      admin,
      row,
      now,
      lookupVerifiers({ kind: "unknown" }),
    );
  } finally {
    console.error = originalError;
  }
  assert(
    !outcome.ok && outcome.error === "store_response_unknown",
    "unknown reported",
  );
  assert(admin.updates.length === 0, "no write: the row is not revoked");
  assert(
    logged.some((l) =>
      l.includes("motion_membership_unknown_provider_response")
    ),
    "alarm",
  );
  assert(
    !logged.join("").includes(row.original_transaction_id) &&
      !logged.join("").includes(userId),
    "the alarm carries no identifiers",
  );
});

Deno.test("OST-118: an explicit 'absent' answer still revokes", async () => {
  const admin = fakeAdmin();
  const result = await refreshStoredEntitlement(
    admin,
    row,
    now,
    lookupVerifiers({ kind: "absent" }),
  );
  assert(result.ok && !result.granting && result.appId === null, "denied");
  assert(admin.updates[0].values.state === "revoked", "revoked write");
});

Deno.test("OST-118: a claims lookup behaves exactly like the legacy claim array", async () => {
  const admin = fakeAdmin();
  const result = await refreshStoredEntitlement(
    admin,
    row,
    now,
    lookupVerifiers({ kind: "claims", claims: [claim()] }),
  );
  assert(result.ok && result.granting, "granting");
  assert(admin.updates[0].values.state === "active", "active write");
  const foreign = fakeAdmin();
  const denied = await refreshStoredEntitlement(
    foreign,
    row,
    now,
    lookupVerifiers({
      kind: "claims",
      claims: [
        claim({ accountMarker: "22222222-2222-4222-8222-222222222222" }),
      ],
    }),
  );
  assert(denied.ok && !denied.granting, "a foreign account marker is denied");
  assert(foreign.updates[0].values.state === "revoked", "revoked write");
});

Deno.test("OST-118: purchases returned without the asked one are unknown, not absent", async () => {
  const admin = fakeAdmin();
  const originalError = console.error;
  console.error = () => {};
  let outcome;
  try {
    outcome = await refreshStoredEntitlement(
      admin,
      row,
      now,
      lookupVerifiers({
        kind: "claims",
        claims: [claim({ reference: "2000000000009999" })],
      }),
    );
  } finally {
    console.error = originalError;
  }
  assert(
    !outcome.ok && outcome.error === "store_response_unknown",
    "unknown, not revoked",
  );
  assert(admin.updates.length === 0, "row untouched");
});

Deno.test("OST-118: re-revoking an already revoked row keeps its expiry", async () => {
  const fresh = fakeAdmin();
  await refreshStoredEntitlement(
    fresh,
    row,
    now,
    lookupVerifiers({ kind: "absent" }),
  );
  assert("expires_at" in fresh.updates[0].values, "first revoke sets expiry");
  const again = fakeAdmin();
  const result = await refreshStoredEntitlement(
    again,
    { ...row, state: "revoked" },
    now,
    lookupVerifiers({ kind: "absent" }),
  );
  assert(result.ok && !result.granting, "still denied");
  assert(again.updates[0].values.state === "revoked", "revoked write");
  assert(
    !("expires_at" in again.updates[0].values),
    "expiry kept: the row does not re-enter the 45-day window",
  );
});

Deno.test("a verified Motion+ free trial is recorded for the account", async () => {
  const admin = fakeAdmin();
  const result = await refreshStoredEntitlement(
    admin,
    row,
    now,
    verifiers([claim({ freeTrial: true })]),
  );
  assert(result.ok && result.trialRecorded, "recorded");
  assert(admin.updates.length === 2, "entitlement + ledger");
  assert(admin.updates[1].filters[0] === `ledger:${userId}`, "ledger write");
});
