// Family plan (docs/97-FAMILY-PLAN-CONTRACT.md) on the real local stack: what
// the in-memory project of ../family_plan_test.ts cannot show. Calls at the
// same moment, the real limiter, age rules, cascades and filters. The store is
// a counted stub.
import {
  assertEquals,
  createTestUser,
  deleteTestUser,
  fixtureGoogleServiceAccount,
  installFetchGuard,
  loadHandler,
  localEnv,
  rest,
  type TestUser,
  useHandlerEnv,
} from "./support.ts";

const env = localEnv();
useHandlerEnv(env);
Deno.env.set(
  "MOTION_GOOGLE_PLAY_SERVICE_ACCOUNT",
  await fixtureGoogleServiceAccount(),
);
const guard = installFetchGuard();
const family = await loadHandler(
  () => import("../../motion-family-plan/index.ts"),
);
const verify = await loadHandler(
  () => import("../../motion-verify-purchase/index.ts"),
);
const membership = await loadHandler(
  () => import("../../motion-check-membership/index.ts"),
);

const DAY = 24 * 3600 * 1000;
const ADULT = { birthYearMonth: "1990-05", country: "TR" };
const TEEN = {
  birthYearMonth: `${new Date().getUTCFullYear() - 15}-01`,
  country: "DE",
};

// deno-lint-ignore no-explicit-any
type Seen = { status: number; body: any };

async function call(
  handler: (request: Request) => Promise<Response>,
  user: TestUser,
  body: unknown,
): Promise<Seen> {
  const response = await handler(
    new Request("http://127.0.0.1/", {
      method: "POST",
      headers: { Authorization: `Bearer ${user.accessToken}` },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() };
}

const act = (user: TestUser, action: string, extra = {}) =>
  call(family, user, {
    action,
    appId: "ostinato",
    expectedUserId: user.id,
    ...extra,
  });

async function hasAccess(user: TestUser): Promise<boolean> {
  const seen = await call(membership, user, { appId: "ostinato" });
  assertEquals(seen.status, 200, "membership answers");
  return seen.body.active;
}

const seatsOf = async (owner: TestUser) =>
  await rest(
    env,
    "GET",
    `motion_family_seats?owner_user_id=eq.${owner.id}&order=seat`,
  ) as Record<string, unknown>[];

/** Runs with accounts that are removed again, and the plan switched on. */
function test(
  name: string,
  ages: ({ birthYearMonth: string; country: string } | undefined)[],
  body: (users: TestUser[]) => Promise<void>,
) {
  Deno.test(`family local: ${name}`, async () => {
    Deno.env.set("MOTION_FAMILY_PLAN", "on");
    const users: TestUser[] = [];
    try {
      for (const age of ages) users.push(await createTestUser(env, { age }));
      await body(users);
    } finally {
      Deno.env.delete("MOTION_FAMILY_PLAN");
      for (const user of users) await deleteTestUser(env, user);
    }
  });
}

/** Buys the family plan through the real path; the store knows one purchase. */
async function buys(user: TestUser) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(user.id)),
  );
  const marker = Array.from(digest, (b) => b.toString(16).padStart(2, "0"))
    .join("");
  guard.stub("androidpublisher.googleapis.com", () =>
    Response.json({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      externalAccountIdentifiers: { obfuscatedExternalAccountId: marker },
      lineItems: [{
        productId: "ostinato_family",
        expiryTime: new Date(Date.now() + 30 * DAY).toISOString(),
        offerDetails: { basePlanId: "yearly" },
      }],
    }));
  const seen = await call(verify, user, {
    store: "google",
    originatingAppId: "ostinato",
    productId: "ostinato_family",
    verificationData: `family-${crypto.randomUUID()}`,
  });
  assertEquals([seen.status, seen.body.appId], [200, "ostinato"], "bought");
}

test(
  "the whole way: buy, invite, join, look, remove, leave, deleted accounts",
  [ADULT, ADULT, ADULT],
  async ([owner, ada, ben]) => {
    await buys(owner);
    const first = await act(owner, "invite", { label: "Ada" });
    assertEquals(first.status, 200, "invited");
    assertEquals(await hasAccess(ada), false, "not yet");
    const joined = await act(ada, "join", { code: first.body.invite.code });
    assertEquals(
      [joined.status, joined.body.status.membership.active],
      [200, true],
      "joined",
    );
    assertEquals(await hasAccess(ada), true, "access");
    const second = await act(owner, "invite");
    await act(ben, "join", { code: second.body.invite.code });
    const view = (await act(owner, "status")).body.status.plan;
    assertEquals(
      view.members.map((one: { state: string; label: string | null }) => [
        one.state,
        one.label,
      ]),
      [["joined", "Ada"], ["joined", null]],
      "the owner's list",
    );
    assertEquals(
      (await act(owner, "remove", { seatId: view.members[0].seatId })).status,
      200,
      "removed",
    );
    assertEquals(await hasAccess(ada), false, "no access");
    assertEquals(await hasAccess(ben), true, "the other stays");

    const third = await act(owner, "invite");
    await act(ada, "join", { code: third.body.invite.code });
    assertEquals((await act(ada, "leave")).status, 200, "left");
    assertEquals((await seatsOf(owner)).length, 1, "only ben");
    await deleteTestUser(env, owner);
    assertEquals(await seatsOf(owner), [], "gone with the owner");
    assertEquals(await hasAccess(ben), false, "no plan");
  },
);

test(
  "six invitations at the same moment: three places",
  [ADULT],
  async ([owner]) => {
    await buys(owner);
    const seen = await Promise.all(
      Array.from({ length: 6 }, () => act(owner, "invite")),
    );
    assertEquals(
      seen.map((one) => one.status).sort(),
      [200, 200, 200, 409, 409, 409],
      "three and three",
    );
    assertEquals(
      (await seatsOf(owner)).map((row) => row.seat),
      [1, 2, 3],
      "the places",
    );
  },
);

test(
  "one code, two people at the same moment: one joins",
  [ADULT, ADULT, ADULT],
  async ([owner, ada, ben]) => {
    await buys(owner);
    const { code } = (await act(owner, "invite")).body.invite;
    const seen = await Promise.all([
      act(ada, "join", { code }),
      act(ben, "join", { code }),
    ]);
    assertEquals(
      seen.map((one) => one.body.error ?? "joined").sort(),
      ["invite_not_found", "joined"],
      "one of them",
    );
    assertEquals(
      [await hasAccess(ada), await hasAccess(ben)].sort(),
      [false, true],
      "one has access",
    );
  },
);

test(
  "two codes, one person at the same moment: one place",
  [ADULT, ADULT],
  async ([owner, ada]) => {
    await buys(owner);
    const codes = [
      (await act(owner, "invite")).body.invite.code,
      (await act(owner, "invite")).body.invite.code,
    ];
    const seen = await Promise.all(
      codes.map((code) => act(ada, "join", { code })),
    );
    assertEquals(
      seen.map((one) => one.body.error ?? "joined").sort(),
      ["already_member", "joined"],
      "once",
    );
    assertEquals(
      (await seatsOf(owner)).filter((row) => row.member_user_id === ada.id)
        .length,
      1,
      "one place",
    );
  },
);

test(
  "a teenager joins only after the parent's approval, and nobody without an age",
  [ADULT, TEEN, undefined],
  async ([owner, teen, unknown]) => {
    await buys(owner);
    const { code } = (await act(owner, "invite")).body.invite;
    assertEquals(
      (await act(unknown, "join", { code })).body.error,
      "age_required",
      "no age",
    );
    assertEquals(
      (await act(teen, "join", { code })).body.error,
      "account_restricted",
      "waits for approval",
    );
    await rest(env, "POST", "motion_parental_consents", {
      user_id: teen.id,
      status: "approved",
      parent_email_digest: "fixture",
      expires_at: new Date(Date.now() + DAY).toISOString(),
      decided_at: new Date().toISOString(),
    });
    assertEquals((await act(teen, "join", { code })).status, 200, "approved");
    assertEquals(await hasAccess(teen), true, "access");
  },
);

// The real sign-up of a child whose parent approved on the device.
Deno.test("family local: under 13 neither joins nor invites, with a parent's approval either", async () => {
  Deno.env.set("MOTION_FAMILY_PLAN", "on");
  const users: TestUser[] = [];
  try {
    const owner = await createTestUser(env, { age: ADULT });
    users.push(owner);
    const deviceToken = crypto.randomUUID();
    const digest = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(deviceToken),
      ),
    );
    await rest(env, "POST", "motion_device_consents", {
      device_token_digest: Array.from(
        digest,
        (b) => b.toString(16).padStart(2, "0"),
      ).join(""),
      status: "approved",
      expires_at: new Date(Date.now() + DAY).toISOString(),
      decided_at: new Date().toISOString(),
    });
    const child = await createTestUser(env, {
      age: {
        birthYearMonth: `${new Date().getUTCFullYear() - 10}-01`,
        country: "US",
        deviceToken,
      },
    });
    users.push(child);
    assertEquals(
      await rest(env, "POST", "rpc/motion_account_restricted", {
        p_user_id: child.id,
      }),
      false,
      "the approval counts for the account",
    );

    await buys(owner);
    const { code } = (await act(owner, "invite")).body.invite;
    const joined = await act(child, "join", { code });
    assertEquals(
      [joined.status, joined.body.error],
      [403, "account_restricted"],
      "join",
    );
    assertEquals(await hasAccess(child), false, "no access");
    await buys(child);
    const invited = await act(child, "invite");
    assertEquals(
      [invited.status, invited.body.error],
      [403, "account_restricted"],
      "invite",
    );
    assertEquals(await seatsOf(child), [], "no place");
  } finally {
    Deno.env.delete("MOTION_FAMILY_PLAN");
    for (const user of users) await deleteTestUser(env, user);
  }
});

test(
  "the real limiter: the eleventh wrong code is refused for an hour",
  [ADULT],
  async ([ada]) => {
    for (let i = 0; i < 10; i++) {
      const seen = await act(ada, "join", { code: "0000-0000-0000" });
      assertEquals(seen.body.error, "invite_not_found", `try ${i + 1}`);
    }
    const seen = await act(ada, "join", { code: "0000-0000-0000" });
    assertEquals([seen.status, seen.body.error], [429, "rate_limited"], "");
  },
);
