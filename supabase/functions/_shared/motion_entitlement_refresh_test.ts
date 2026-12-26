// The shared row refresh used by the membership check and by store server
// notifications: only a store-confirmed claim changes a stored row.
import {
  refreshStoredEntitlement,
  type StoredEntitlement,
  type StoreVerifiers,
} from "./motion_entitlement_refresh.ts";
import { storeNewRight } from "./motion_purchase_order.ts";
import { INCOMPLETE_VERIFICATION } from "./motion_membership_ttl.ts";
import {
  expectedAccountMarker,
  type ProviderVerifiedPurchase,
} from "./motion_purchase_claim.ts";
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
          return {
            abortSignal: () =>
              Promise.resolve({ error: fail ? { message: "db" } : null }),
          };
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
  assert(admin.updates.length === 2, "ledger + entitlement");
  assert(
    admin.updates[0].filters[0] === `ledger:${userId}`,
    "the ledger is written before the row",
  );
  assert(
    admin.updates[1].values.verified_at === now.toISOString(),
    "the row answers for the store from now on",
  );
});

Deno.test("O2-047-F: a trial that could not be recorded leaves the verified row due for another check", async () => {
  const table = fakeAdmin();
  const admin = {
    // deno-lint-ignore no-explicit-any
    from(name: "motion_entitlements" | "motion_trial_ledger"): any {
      return name === "motion_trial_ledger"
        ? {
          upsert: () => ({
            abortSignal: () => Promise.resolve({ error: { message: "db" } }),
          }),
        }
        : table.from(name);
    },
  };
  const result = await refreshStoredEntitlement(
    admin,
    row,
    now,
    verifiers([claim({ freeTrial: true })]),
  );
  assert(result.ok && result.granting, "the verified membership still counts");
  assert(result.ok && !result.trialRecorded, "reported as not recorded");
  assert(table.updates.length === 1, "the row is stored");
  const stored = table.updates[0].values;
  assert(stored.state === "active", "with the verified state");
  assert(stored.expires_at === "2026-11-25T12:00:00.000Z", "and expiry");
  assert(
    stored.verified_at === INCOMPLETE_VERIFICATION,
    "but not as freshly verified",
  );
});

// ---------------------------------------------------------------- OST-056
// A stored Ostinato row whose store purchase is bound to a DELETED account
// keeps working for its owner (the restored account). Only app_id
// "ostinato" gets this; the frozen four and Motion+ rows behave exactly as
// before (a marker mismatch revokes and the receipt is never asked).

const oldAccount = "99999999-9999-4999-8999-999999999999";

function rpcAdmin(
  answer: { data: unknown; error: unknown } | "throw",
) {
  const admin = fakeAdmin();
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  return Object.assign(admin, {
    calls,
    rpc(fn: string, args: Record<string, unknown>) {
      calls.push({ fn, args });
      if (answer === "throw") return Promise.reject(new Error("network"));
      return Promise.resolve(answer);
    },
  });
}

const ostinatoRow: StoredEntitlement = {
  user_id: userId,
  app_id: "ostinato",
  store: "apple",
  product_id: "com.yulalab.ostinato.individual.monthly",
  original_transaction_id: "2000000000000777",
};

function ostinatoClaim(overrides: Partial<ProviderVerifiedPurchase> = {}) {
  return claim({
    originatingAppId: "ostinato",
    productId: ostinatoRow.product_id,
    reference: ostinatoRow.original_transaction_id,
    accountMarker: oldAccount,
    ...overrides,
  });
}

Deno.test("OST-056: an Ostinato row bound to a deleted account keeps granting for its owner", async () => {
  const admin = rpcAdmin({ data: true, error: null });
  const result = await refreshStoredEntitlement(
    admin,
    ostinatoRow,
    now,
    verifiers([ostinatoClaim()]),
  );
  assert(result.ok && result.granting, "granting");
  assert(result.ok && result.appId === "ostinato", "Ostinato scope");
  assert(admin.updates[0].values.state === "active", "active write");
  assert(admin.updates[0].values.user_id === userId, "the owner's row");
  assert(
    admin.calls.length === 1 &&
      admin.calls[0].fn === "motion_marker_account_deleted" &&
      admin.calls[0].args.p_marker === oldAccount,
    "the receipt was asked once",
  );
});

Deno.test("OST-056: when the receipt is gone the row is NOT revoked (unchanged + alarm)", async () => {
  const originalError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => logged.push(String(args[0]));
  const admin = rpcAdmin({ data: false, error: null });
  let outcome;
  try {
    outcome = await refreshStoredEntitlement(
      admin,
      ostinatoRow,
      now,
      verifiers([ostinatoClaim()]),
    );
  } finally {
    console.error = originalError;
  }
  assert(
    !outcome.ok && outcome.error === "store_response_unknown",
    "unknown, not a denial",
  );
  assert(admin.updates.length === 0, "no write at all");
  assert(
    logged.some((l) =>
      l.includes("motion_membership_unknown_provider_response")
    ),
    "alarm",
  );
});

Deno.test("OST-056: a database failure on the receipt never revokes either", async () => {
  for (
    const answer of [
      { data: null, error: { message: "db" } },
      "throw",
    ] as const
  ) {
    const admin = rpcAdmin(answer);
    const outcome = await refreshStoredEntitlement(
      admin,
      ostinatoRow,
      now,
      verifiers([ostinatoClaim()]),
    );
    assert(
      !outcome.ok && outcome.error === "membership_unavailable",
      "retryable failure",
    );
    assert(admin.updates.length === 0, "no write");
  }
});

Deno.test("OST-056: an explicit store denial still revokes an Ostinato row", async () => {
  const admin = rpcAdmin({ data: true, error: null });
  const result = await refreshStoredEntitlement(
    admin,
    ostinatoRow,
    now,
    lookupVerifiers({ kind: "absent" }),
  );
  assert(result.ok && !result.granting, "denied");
  assert(admin.updates[0].values.state === "revoked", "revoked");
  assert(
    admin.calls.length === 0,
    "the receipt is not needed for a store denial",
  );
});

Deno.test("OST-056: an Ostinato row with its own marker never asks the receipt", async () => {
  const admin = rpcAdmin({ data: true, error: null });
  const result = await refreshStoredEntitlement(
    admin,
    ostinatoRow,
    now,
    verifiers([ostinatoClaim({ accountMarker: userId })]),
  );
  assert(result.ok && result.granting, "granting");
  assert(admin.calls.length === 0, "no receipt lookup");
});

Deno.test("OST-056: the frozen four and Motion+ rows behave exactly as before (revoke, no receipt lookup)", async () => {
  const cases: StoredEntitlement[] = [
    ...(["gravita", "choreia", "jablab", "lissom"] as const).flatMap((app) => [
      {
        user_id: userId,
        app_id: app,
        store: "apple" as const,
        product_id: `com.yulalab.${app}.individual.monthly`,
        original_transaction_id: `2000000000000${app.length}`,
      },
      {
        user_id: userId,
        app_id: app,
        store: "apple" as const,
        product_id: `com.yulalab.${app}.motionplus.monthly`,
        original_transaction_id: `2000000001000${app.length}`,
      },
    ]),
    // Motion+ bought inside Ostinato.
    {
      user_id: userId,
      app_id: "motion_plus",
      store: "apple" as const,
      product_id: "com.yulalab.ostinato.motionplus.monthly",
      original_transaction_id: "2000000002000001",
    },
  ];
  for (const stored of cases) {
    const origin = stored.product_id.split(".")[2];
    const admin = rpcAdmin({ data: true, error: null });
    const result = await refreshStoredEntitlement(
      admin,
      stored,
      now,
      verifiers([
        claim({
          originatingAppId:
            origin as ProviderVerifiedPurchase["originatingAppId"],
          productId: stored.product_id,
          reference: stored.original_transaction_id,
          accountMarker: oldAccount,
        }),
      ]),
    );
    assert(
      result.ok && !result.granting && result.appId === null,
      `${stored.app_id}/${stored.product_id}: denied as before`,
    );
    assert(
      admin.updates[0].values.state === "revoked",
      `${stored.product_id}: revoked as before`,
    );
    assert(
      admin.calls.length === 0,
      `${stored.product_id}: receipt never asked`,
    );
  }
});

Deno.test("OST-056: the same holds for Google rows of the frozen four and Motion+", async () => {
  const rows: [string, string, string][] = [
    ["gravita", "gravita_individual", "gravita"],
    ["choreia", "choreia_individual", "choreia"],
    ["jablab", "jablab_individual", "jablab"],
    ["lissom", "lissom_individual", "lissom"],
    ["motion_plus", "ostinato_motion_plus", "ostinato"],
  ];
  for (const [appId, productId, origin] of rows) {
    const stored: StoredEntitlement = {
      user_id: userId,
      app_id: appId,
      store: "google",
      product_id: productId,
      original_transaction_id: `play-token-${appId}`,
    };
    const admin = rpcAdmin({ data: true, error: null });
    const result = await refreshStoredEntitlement(admin, stored, now, {
      apple: () => Promise.reject(new Error("wrong store")),
      google: () =>
        Promise.resolve([
          claim({
            store: "google",
            originatingAppId: origin as ProviderVerifiedPurchase[
              "originatingAppId"
            ],
            productId,
            basePlanId: "monthly",
            reference: stored.original_transaction_id,
            accountMarker: "f".repeat(64),
          }),
        ]),
    });
    assert(
      result.ok && !result.granting && result.appId === null,
      `${productId}: denied as before`,
    );
    assert(
      admin.updates[0].values.state === "revoked" && admin.calls.length === 0,
      `${productId}: revoked, receipt never asked`,
    );
  }
});

Deno.test("O2-048: in both stores a stored test purchase counts only within a running review grant", async () => {
  for (const store of ["apple", "google"] as const) {
    const product = store === "apple"
      ? "com.yulalab.ostinato.individual.monthly"
      : "ostinato_individual";
    const stored: StoredEntitlement = {
      user_id: userId,
      app_id: "ostinato",
      store,
      product_id: product,
      original_transaction_id: "2000000000000048",
      state: "active",
    };
    const marker = await expectedAccountMarker(store, userId);
    const bought = (testPurchase: boolean) => [
      claim({
        store,
        originatingAppId: "ostinato",
        productId: product,
        basePlanId: store === "google" ? "monthly" : undefined,
        accountMarker: marker!,
        reference: stored.original_transaction_id,
        expiresAt: "2026-11-25T12:00:00.000Z",
        testPurchase,
      }),
    ];
    const grant = (end: string | null) => ({
      data: end &&
        { user_id: userId, purpose: "store_review", expires_at: end },
      error: null,
    });
    const run = async (
      testPurchase: boolean,
      answer: { data: unknown; error: unknown },
    ) => {
      const admin = fakeAdmin();
      let grantReads = 0;
      const answers = () => Promise.resolve(bought(testPurchase));
      const result = await refreshStoredEntitlement(
        {
          // deno-lint-ignore no-explicit-any
          from(table): any {
            if (table !== "motion_store_review_access") {
              return admin.from("motion_entitlements");
            }
            grantReads++;
            const chain = {
              select: () => chain,
              eq: () => chain,
              maybeSingle: () => Promise.resolve(answer),
            };
            return chain;
          },
        },
        stored,
        now,
        { apple: answers, google: answers },
      );
      return { result, grantReads, values: admin.updates[0]?.values };
    };

    const real = await run(false, grant(null));
    assert(real.result.ok && real.result.granting, `${store}: a real one`);
    assert(real.grantReads === 0, `${store}: needs no grant`);

    const inReview = await run(true, grant("2026-10-30T00:00:00.000Z"));
    assert(inReview.result.ok && inReview.result.granting, `${store}: review`);
    assert(
      inReview.values.expires_at === "2026-10-30T00:00:00.000Z",
      `${store}: ends with the grant`,
    );

    for (const end of [null, "2026-10-25T11:59:59.000Z"]) {
      const over = await run(true, grant(end));
      assert(over.result.ok && !over.result.granting, `${store}: ${end}`);
      assert(over.values.state === "revoked", `${store}: ${end} ends it`);
    }

    const fault = await run(true, { data: null, error: { message: "db" } });
    assert(!fault.result.ok, `${store}: no verdict without the grant`);
    assert(fault.values === undefined, `${store}: the row stays`);
  }
});

// ------------- O2-052: storeNewRight decides about the row it has just read
type Stored = Record<string, string>;

/** `motion_entitlements` in memory; [beforeWrite] runs once, between the
 * decision and the write. */
function memoryTable(rows: Stored[], beforeWrite?: () => void) {
  return {
    from(_table: "motion_entitlements") {
      const filters: [string, string][] = [];
      let values: Stored | null = null;
      let insert = false;
      const hits = () =>
        rows.filter((r) => filters.every(([k, v]) => r[k] === v));
      const chain = {
        select(_columns: string) {
          if (!values) return chain;
          beforeWrite?.();
          beforeWrite = undefined;
          const sameKey = (r: Stored) =>
            ["user_id", "app_id", "store", "product_id"]
              .every((k) => r[k] === values![k]);
          if (insert) {
            const free = !rows.some(sameKey);
            if (free) rows.push({ ...values });
            return Promise.resolve({ data: free ? [{}] : [], error: null });
          }
          const found = hits();
          for (const r of found) Object.assign(r, values);
          return Promise.resolve({ data: found, error: null });
        },
        update(next: Stored) {
          values = next;
          return chain;
        },
        upsert(next: Stored) {
          values = next;
          insert = true;
          return chain;
        },
        eq(column: string, value: string) {
          filters.push([column, value]);
          return chain;
        },
        maybeSingle: () => {
          const found = hits()[0];
          return Promise.resolve({
            data: found ? { ...found } : null,
            error: null,
          });
        },
      };
      return chain;
    },
  };
}

const MONTHLY = "com.yulalab.jablab.motionplus.monthly";
const stored = (reference: string, expires: string, more: Stored = {}) => ({
  user_id: userId,
  app_id: "motion_plus",
  store: "apple",
  product_id: MONTHLY,
  original_transaction_id: reference,
  state: "active",
  expires_at: expires,
  verified_at: now.toISOString(),
  ...more,
});
const ENDS = {
  soon: "2026-11-01T12:00:00Z",
  middle: "2026-11-25T12:00:00Z",
  late: "2026-12-25T12:00:00Z",
};
// deno-lint-ignore no-explicit-any
const asWrite = (value: Stored) => value as any;

Deno.test("O2-052: a stored purchase that turns out to be another product does not keep the new one out", async () => {
  const rows: Stored[] = [stored("1", ENDS.late)];
  const answer = await storeNewRight(
    memoryTable(rows),
    asWrite(stored("2", ENDS.middle)),
    claim({ reference: "2", expiresAt: ENDS.middle }),
    now,
    () => {
      // The store names another product: its row moves to that key.
      rows[0].app_id = "jablab";
      rows[0].product_id = "com.yulalab.jablab.individual.yearly";
      return Promise.resolve({
        ok: true,
        granting: true,
        appId: "jablab",
        claim: claim({ reference: "1", productId: rows[0].product_id }),
        trialRecorded: true,
      });
    },
  );
  assert(answer.ok && !answer.kept, "the new purchase is stored");
  assert(
    rows.map((r) => `${r.app_id}:${r.original_transaction_id}`).join() ===
      "jablab:1,motion_plus:2",
    `both rights: ${JSON.stringify(rows)}`,
  );
});

Deno.test("O2-116: a store that is silent about the held purchase does not keep a real new one out", async () => {
  for (
    const [state, kept] of [["active", false], ["canceled", true]] as const
  ) {
    const rows: Stored[] = [stored("1", ENDS.late)];
    const answer = await storeNewRight(
      memoryTable(rows),
      asWrite(stored("2", ENDS.middle)),
      claim({ reference: "2", expiresAt: ENDS.middle, state }),
      now,
      () => Promise.resolve({ ok: false, error: "store_unavailable" }),
    );
    assert(answer.ok && answer.kept === kept, `${state}: kept ${kept}`);
    // Access stays in both cases.
    assert(
      rows.length === 1 && rows[0].state === "active" &&
        rows[0].original_transaction_id === (kept ? "1" : "2"),
      `${state}: ${JSON.stringify(rows)}`,
    );
  }
});

Deno.test("O2-052: a purchase that took the row between the decision and the write is weighed too", async () => {
  // Same state and end as the one decided about: only the reference differs.
  const expiry: Record<string, string> = { "1": ENDS.soon, "3": ENDS.late };
  const rows: Stored[] = [stored("1", ENDS.soon)];
  const asked: string[] = [];
  const answer = await storeNewRight(
    memoryTable(rows, () => {
      rows[0].original_transaction_id = "3";
    }),
    asWrite(stored("2", ENDS.middle)),
    claim({ reference: "2", expiresAt: ENDS.middle }),
    now,
    (held) => {
      const reference = held.original_transaction_id;
      asked.push(reference);
      rows[0].expires_at = expiry[reference];
      return Promise.resolve({
        ok: true,
        granting: true,
        appId: "motion_plus",
        claim: claim({ reference, expiresAt: expiry[reference] }),
        trialRecorded: true,
      });
    },
  );
  assert(answer.ok && answer.kept, "the longer one stays");
  assert(asked.join() === "1,3", `both were asked about: ${asked}`);
  assert(rows[0].original_transaction_id === "3", "nothing was overwritten");
});
