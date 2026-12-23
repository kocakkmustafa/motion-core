// O2-107: who a store test purchase may count for, with and without the trial
// setting. The grant itself: motion_review_access_test.ts.
import type { ProviderVerifiedPurchase } from "./motion_purchase_claim.ts";
import { admitPurchase, TEST_PURCHASES_ENV } from "./motion_test_purchase.ts";

const madeUp = "0a220000-0107-4000-8000-000000000001";
const real = "5f0c1f6e-3a52-4c0e-9d5e-6a1f0c2b7d11";
const now = new Date("2026-12-23T12:00:00Z");
const bought = (testPurchase?: boolean): ProviderVerifiedPurchase => ({
  store: "google",
  originatingAppId: "ostinato",
  productId: "ostinato_individual",
  accountMarker: "",
  reference: "made-up",
  state: "active",
  expiresAt: "2027-01-23T12:00:00.000Z",
  testPurchase,
});

function assertEquals(got: unknown, want: unknown, about = "") {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
  if (a !== b) throw new Error(`${about} got ${a}, want ${b}`);
}

/** Answers "no grant" and counts how often it is asked. */
function noGrants() {
  const table = {
    asked: 0,
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => {
            table.asked++;
            return Promise.resolve({ data: null, error: null });
          },
        }),
      }),
    }),
  };
  return table;
}
const trial = "a".repeat(20);
const live = "b".repeat(20);
const on = `made-up:${trial}`;
const env =
  (value?: string, url: string | null = `https://${trial}.supabase.co`) =>
  (name: string) =>
    name === TEST_PURCHASES_ENV
      ? value
      : name === "SUPABASE_URL"
      ? url ?? undefined
      : undefined;

Deno.test("the setting of the trial project is off in every other project", async () => {
  for (
    const url of [
      `https://${live}.supabase.co`,
      `http://${trial}.supabase.co`,
      `https://${trial}.supabase.co.example.com`,
      `https://${trial}.supabase.co/`,
      "http://kong:8000",
      "",
      null,
    ]
  ) {
    for (const value of [on, "made-up", "made-up:", "made-up:undefined"]) {
      assertEquals(
        await admitPurchase(
          noGrants(),
          bought(true),
          madeUp,
          now,
          env(value, url),
        ),
        { kind: "refused" },
        `${url} ${value}`,
      );
    }
  }
});

Deno.test("without the setting a made-up account needs a grant like any other", async () => {
  for (
    const value of [
      undefined,
      "",
      "off",
      "on",
      "all",
      "made-up",
      "made-up:",
      `Made-up:${trial}`,
      ` ${on}`,
      `${on}\n`,
      `${on},${live}`,
      `made-up:${live}`,
    ]
  ) {
    const admin = noGrants();
    assertEquals(
      await admitPurchase(admin, bought(true), madeUp, now, env(value)),
      { kind: "refused" },
      String(value),
    );
    assertEquals(admin.asked, 1);
  }
});

Deno.test("with it the made-up account keeps the end that the store names", async () => {
  const purchase = bought(true);
  assertEquals(
    await admitPurchase(noGrants(), purchase, madeUp, now, env(on)),
    { kind: "admitted", purchase },
  );
});

Deno.test("with it no other account gets anything", async () => {
  for (
    const id of [
      real,
      "0a220000-0107-4000-9000-000000000001",
      "0a220000-01a7-4000-8000-000000000001",
      `${madeUp}0`,
      `x${madeUp}`,
      `${madeUp}\n`,
    ]
  ) {
    const admin = noGrants();
    assertEquals(
      await admitPurchase(admin, bought(true), id, now, env(on)),
      { kind: "refused" },
      id,
    );
    assertEquals(admin.asked, 1);
  }
});

Deno.test("a paid purchase is not looked at", async () => {
  const purchase = bought(false);
  assertEquals(
    await admitPurchase(noGrants(), purchase, real, now, env(on)),
    { kind: "admitted", purchase },
  );
});
