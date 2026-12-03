// OST-056 (H-2): restoring an Ostinato subscription whose account was deleted.
// The path exists ONLY for originatingAppId "ostinato" and the Ostinato scope
// (never Motion+, never the frozen four apps); the "deleted" fact comes from
// the server's deletion receipt, never from the client; one subscription
// belongs to one account.
import {
  accountMarkerMismatch,
  decideOstinatoRestore,
  isOstinatoRestoreScope,
  markerAccountDeleted,
  resolveOstinatoRestore,
  restoreWrite,
} from "./motion_ostinato_restore.ts";
import type { ProviderVerifiedPurchase } from "./motion_purchase_claim.ts";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

const alice = "11111111-1111-4111-8111-111111111111"; // deleted old account
const bob = "22222222-2222-4222-8222-222222222222"; // new account
const now = new Date("2026-12-03T12:00:00Z");

function apple(
  overrides: Partial<ProviderVerifiedPurchase> = {},
): ProviderVerifiedPurchase {
  return {
    store: "apple",
    originatingAppId: "ostinato",
    productId: "com.yulalab.ostinato.individual.monthly",
    accountMarker: alice,
    reference: "2000000000000001",
    state: "active",
    expiresAt: "2026-12-24T12:00:00Z",
    ...overrides,
  };
}

function google(
  overrides: Partial<ProviderVerifiedPurchase> = {},
): ProviderVerifiedPurchase {
  return {
    store: "google",
    originatingAppId: "ostinato",
    productId: "ostinato_individual",
    basePlanId: "monthly",
    accountMarker: "a".repeat(64),
    reference: "play-token-1",
    state: "active",
    expiresAt: "2026-12-24T12:00:00Z",
    ...overrides,
  };
}

Deno.test("OST-056: only the Ostinato scope of an Ostinato purchase may be restored", () => {
  assert(isOstinatoRestoreScope(apple()), "apple ostinato individual");
  assert(isOstinatoRestoreScope(google()), "google ostinato individual");
  // Motion+ bought inside Ostinato: not this path.
  assert(
    !isOstinatoRestoreScope(
      apple({ productId: "com.yulalab.ostinato.motionplus.monthly" }),
    ),
    "apple Motion+",
  );
  assert(
    !isOstinatoRestoreScope(
      google({ productId: "ostinato_motion_plus" }),
    ),
    "google Motion+",
  );
  // The frozen four never get this path.
  for (const app of ["gravita", "choreia", "jablab", "lissom"] as const) {
    assert(
      !isOstinatoRestoreScope(
        apple({
          originatingAppId: app,
          productId: `com.yulalab.${app}.individual.monthly`,
        }),
      ),
      `apple ${app}`,
    );
    assert(
      !isOstinatoRestoreScope(
        google({ originatingAppId: app, productId: `${app}_individual` }),
      ),
      `google ${app}`,
    );
  }
  // An unknown product is nothing.
  assert(
    !isOstinatoRestoreScope(apple({ productId: "com.example.other" })),
    "unknown product",
  );
});

Deno.test("OST-056: the marker mismatch is exactly 'bound to another account'", async () => {
  assert(
    await accountMarkerMismatch(apple(), bob),
    "apple: old account's token",
  );
  assert(
    !await accountMarkerMismatch(apple({ accountMarker: bob }), bob),
    "apple: own token",
  );
  assert(
    await accountMarkerMismatch(google(), bob),
    "google: another account's digest",
  );
  // The new account's own Google digest (sha256 of its uuid) is no mismatch.
  const digest = Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bob)),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  assert(
    !await accountMarkerMismatch(google({ accountMarker: digest }), bob),
    "google: own digest",
  );
  // A malformed user id is never a restore candidate.
  assert(!await accountMarkerMismatch(apple(), "not-a-uuid"), "bad user id");
});

Deno.test("OST-056: a restore writes the NEW account's row from the verified purchase", async () => {
  const row = await restoreWrite(apple(), bob, now);
  assert(
    row && row.user_id === bob && row.app_id === "ostinato" &&
      row.state === "active" && row.store === "apple" &&
      row.original_transaction_id === "2000000000000001" &&
      row.product_id === "com.yulalab.ostinato.individual.monthly",
    "apple row",
  );
  const g = await restoreWrite(google(), bob, now);
  assert(
    g && g.user_id === bob && g.original_transaction_id === "play-token-1",
    "google row",
  );
});

Deno.test("OST-056: a restore never waives scope, reference, expiry or state", async () => {
  const refused = [
    apple({ productId: "com.yulalab.ostinato.motionplus.monthly" }),
    apple({
      originatingAppId: "gravita",
      productId: "com.yulalab.gravita.individual.monthly",
    }),
    apple({ reference: "" }),
    apple({ reference: "x".repeat(2049) }),
    apple({ expiresAt: "not-a-date" }),
    apple({ state: "unknown" as never }),
  ];
  for (const purchase of refused) {
    assert(
      await restoreWrite(purchase, bob, now) === null,
      `accepted ${JSON.stringify(purchase)}`,
    );
  }
  assert(await restoreWrite(apple(), "not-a-uuid", now) === null, "bad user");
  const expired = await restoreWrite(
    apple({ expiresAt: "2026-11-01T00:00:00Z" }),
    bob,
    now,
  );
  assert(expired && expired.state === "expired", "expired stays expired");
});

function fakeAdmin(answer: { data: unknown; error: unknown } | "throw") {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    rpc(fn: string, args: Record<string, unknown>) {
      calls.push({ fn, args });
      if (answer === "throw") return Promise.reject(new Error("network"));
      return Promise.resolve(answer);
    },
  };
}

Deno.test("OST-056: the deleted fact comes from the server receipt; anything unclear is an error, never 'deleted'", async () => {
  const yes = fakeAdmin({ data: true, error: null });
  assert(
    await markerAccountDeleted(yes, "apple", alice) === "deleted" &&
      yes.calls.length === 1 &&
      yes.calls[0].fn === "motion_marker_account_deleted" &&
      yes.calls[0].args.p_store === "apple" &&
      yes.calls[0].args.p_marker === alice,
    "true → deleted, one call",
  );
  assert(
    await markerAccountDeleted(
      fakeAdmin({ data: false, error: null }),
      "google",
      "a".repeat(64),
    ) === "not_deleted",
    "false → not_deleted",
  );
  for (
    const answer of [
      { data: null, error: { message: "db" } },
      { data: null, error: null },
      { data: "true", error: null },
      { data: 1, error: null },
      "throw",
    ] as const
  ) {
    assert(
      await markerAccountDeleted(fakeAdmin(answer), "apple", alice) === "error",
      `${JSON.stringify(answer)} must be error`,
    );
  }
  assert(
    await markerAccountDeleted({}, "apple", alice) === "error",
    "an admin client without rpc is an error",
  );
  const empty = fakeAdmin({ data: true, error: null });
  assert(
    await markerAccountDeleted(empty, "apple", "") === "not_deleted" &&
      empty.calls.length === 0,
    "an empty marker is never looked up",
  );
});

Deno.test("OST-056: one subscription, one account (the decision)", () => {
  // Owned by another (live) account → "bound to another account", whatever
  // the receipt says.
  assert(
    decideOstinatoRestore({ owner: alice, userId: bob, deleted: "deleted" }) ===
      "conflict",
    "another owner wins over a stale receipt",
  );
  assert(
    decideOstinatoRestore({ owner: alice, userId: bob, deleted: null }) ===
      "conflict",
    "owner found: the receipt is not even asked",
  );
  // Already ours (a restore that happened before): fine.
  assert(
    decideOstinatoRestore({ owner: bob, userId: bob, deleted: null }) ===
      "restore",
    "own row",
  );
  // No owner: the deleted old account releases it.
  assert(
    decideOstinatoRestore({ owner: null, userId: bob, deleted: "deleted" }) ===
      "restore",
    "deleted → restore",
  );
  assert(
    decideOstinatoRestore({
      owner: null,
      userId: bob,
      deleted: "not_deleted",
    }) ===
      "not_verified",
    "no receipt → as today (403)",
  );
  assert(
    decideOstinatoRestore({ owner: null, userId: bob, deleted: "error" }) ===
      "unavailable",
    "database trouble is a retryable failure",
  );
  assert(
    decideOstinatoRestore({ owner: "error", userId: bob, deleted: null }) ===
      "unavailable",
    "owner lookup failure",
  );
});

// The whole restore step of verify-purchase, with a fake admin client.
function flowAdmin(
  owner: { data: { user_id: string } | null; error: unknown },
  receipt: { data: unknown; error: unknown } | "throw" = {
    data: true,
    error: null,
  },
) {
  const log: string[] = [];
  return {
    log,
    from(table: string) {
      log.push(`from:${table}`);
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: () => Promise.resolve(owner),
      };
      return chain;
    },
    rpc() {
      log.push("rpc");
      return receipt === "throw"
        ? Promise.reject(new Error("net"))
        : Promise.resolve(receipt);
    },
  };
}

Deno.test("OST-056: the restore step - restore, conflict, no receipt, trouble", async () => {
  const restoreCase = flowAdmin({ data: null, error: null });
  const restored = await resolveOstinatoRestore(
    restoreCase,
    apple(),
    bob,
    now,
  );
  assert(
    restored.kind === "row" && restored.row.user_id === bob,
    "no owner + deleted receipt → the new account's row",
  );
  assert(restoreCase.log.includes("rpc"), "the receipt was asked");

  const owned = flowAdmin({ data: { user_id: alice }, error: null });
  const conflict = await resolveOstinatoRestore(owned, apple(), bob, now);
  assert(conflict.kind === "conflict", "another owner → conflict");
  assert(
    !owned.log.includes("rpc"),
    "an owner found: the receipt is not asked",
  );

  const ours = flowAdmin({ data: { user_id: bob }, error: null });
  assert(
    (await resolveOstinatoRestore(ours, apple(), bob, now)).kind === "row",
    "an earlier restore of our own",
  );

  const none = flowAdmin(
    { data: null, error: null },
    { data: false, error: null },
  );
  assert(
    (await resolveOstinatoRestore(none, apple(), bob, now)).kind ===
      "not_verified",
    "no receipt → not verified (403 as today)",
  );
  for (
    const trouble of [
      { data: null, error: { message: "db" } },
      "throw",
    ] as const
  ) {
    const broken = flowAdmin({ data: null, error: null }, trouble);
    assert(
      (await resolveOstinatoRestore(broken, apple(), bob, now)).kind ===
        "unavailable",
      "receipt trouble is retryable",
    );
  }
  const ownerError = flowAdmin({ data: null, error: { message: "db" } });
  assert(
    (await resolveOstinatoRestore(ownerError, apple(), bob, now)).kind ===
      "unavailable",
    "owner lookup trouble",
  );
});

Deno.test("OST-056: the restore step leaves every other purchase alone (no query at all)", async () => {
  const cases = [
    apple({ productId: "com.yulalab.ostinato.motionplus.monthly" }),
    google({ productId: "ostinato_motion_plus" }),
    ...(["gravita", "choreia", "jablab", "lissom"] as const).flatMap((app) => [
      apple({
        originatingAppId: app,
        productId: `com.yulalab.${app}.individual.monthly`,
      }),
      google({ originatingAppId: app, productId: `${app}_individual` }),
    ]),
    // The purchase's own account: nothing to restore.
    apple({ accountMarker: bob }),
  ];
  for (const purchase of cases) {
    const admin = flowAdmin({ data: { user_id: alice }, error: null });
    const outcome = await resolveOstinatoRestore(admin, purchase, bob, now);
    assert(
      outcome.kind === "not_applicable" && admin.log.length === 0,
      `${purchase.originatingAppId}/${purchase.productId}: untouched`,
    );
  }
});
