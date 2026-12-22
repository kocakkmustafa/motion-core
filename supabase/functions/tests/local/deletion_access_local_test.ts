// O2-053 (OST-093, OST-190) against the real local stack: who may delete an
// account and who may read the deletion receipt.
// - a deletion needs a live session of the account itself: no session, a
//   project key, an altered token, a signed-out session, another account and an
//   account of another product are all refused, and the account stays;
// - the released clients' deletion request and their session-less receipt read
//   keep today's answers;
// - the receipt records themselves and the server's own receipt functions are
//   closed to every client role.
// Test people are synthetic; everything runs on the disposable local stack.
import {
  assertEquals,
  createTestUser,
  deleteTestUser,
  installFetchGuard,
  loadHandler,
  localEnv,
  rest,
  type TestUser,
  useHandlerEnv,
} from "./support.ts";

const env = localEnv();
useHandlerEnv(env);
installFetchGuard();
const handler = await loadHandler(
  () => import("../../motion-delete-account/index.ts"),
);

function requestDeletion(
  authorization: string | null,
  expectedUserId: string,
  extra: Record<string, unknown> = {},
): Promise<Response> {
  return handler(
    new Request("http://127.0.0.1/motion-delete-account", {
      method: "POST",
      headers: {
        ...(authorization ? { Authorization: authorization } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        confirmation: "DELETE",
        expectedUserId,
        ...extra,
      }),
    }),
  );
}

/** A client call: the public key, and a session only when a token is given. */
function clientCall(
  path: string,
  token: string | null,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<Response> {
  return fetch(`${env.apiUrl}/${path}`, {
    method,
    headers: {
      apikey: env.anonKey,
      Authorization: `Bearer ${token ?? env.anonKey}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** The receipt read of the released clients: a client without a session. */
async function receipt(userId: string): Promise<unknown> {
  const response = await clientCall(
    "rest/v1/rpc/motion_was_account_deleted",
    null,
    { p_user_id: userId },
  );
  assertEquals(response.status, 200, "receipt read");
  return await response.json();
}

async function accountStatus(userId: string): Promise<number> {
  const response = await fetch(`${env.apiUrl}/auth/v1/admin/users/${userId}`, {
    headers: {
      apikey: env.serviceKey,
      Authorization: `Bearer ${env.serviceKey}`,
    },
  });
  await response.body?.cancel();
  return response.status;
}

async function assertStillThere(user: TestUser, label: string) {
  assertEquals(await accountStatus(user.id), 200, `${label}: the account`);
  assertEquals(await receipt(user.id), false, `${label}: no receipt`);
}

async function signInAgain(user: TestUser): Promise<string> {
  const response = await clientCall(
    "auth/v1/token?grant_type=password",
    null,
    { email: user.email, password: user.password },
  );
  assertEquals(response.status, 200, "second sign-in");
  return (await response.json() as { access_token: string }).access_token;
}

/** The same token with one character of its signature changed. */
function altered(token: string): string {
  const at = token.lastIndexOf(".") + 5;
  return token.slice(0, at) + (token[at] === "A" ? "B" : "A") +
    token.slice(at + 1);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.test("O2-053 local: without a live session of the account nothing is deleted", async () => {
  const user = await createTestUser(env);
  try {
    const attempts: [string, string | null][] = [
      ["no session", null],
      ["the public key", `Bearer ${env.anonKey}`],
      ["the server key", `Bearer ${env.serviceKey}`],
      ["an altered token", `Bearer ${altered(user.accessToken)}`],
    ];
    for (const [label, authorization] of attempts) {
      const response = await requestDeletion(authorization, user.id);
      assertEquals(response.status, 401, label);
      assertEquals(
        await response.json(),
        { error: "unauthorized" },
        `${label}: body`,
      );
    }
    await assertStillThere(user, "after the refusals");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("O2-053 local: a signed-out session deletes nothing, the live one still works", async () => {
  const user = await createTestUser(env);
  try {
    const live = await signInAgain(user);
    // scope=local ends only the session of this token, not the other one.
    const out = await clientCall(
      "auth/v1/logout?scope=local",
      user.accessToken,
      {},
    );
    await out.body?.cancel();
    assertEquals(out.status, 204, "sign-out");

    const stale = await requestDeletion(`Bearer ${user.accessToken}`, user.id);
    assertEquals(stale.status, 401, "the signed-out session");
    assertEquals(await stale.json(), { error: "unauthorized" }, "its answer");
    await assertStillThere(user, "after the stale session");

    const done = await requestDeletion(`Bearer ${live}`, user.id);
    assertEquals(done.status, 200, "the live session");
    await done.body?.cancel();
    assertEquals(await accountStatus(user.id), 404, "the account is gone");
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("O2-053 local: another account, also one of another product, deletes nobody else", async () => {
  const user = await createTestUser(env);
  const other = await createTestUser(env);
  try {
    // The second account is a member of another product.
    await rest(env, "POST", "motion_entitlements", {
      user_id: other.id,
      app_id: "gravita",
      store: "google",
      product_id: "gravita_individual",
      original_transaction_id: `o2-053-${crypto.randomUUID()}`,
      state: "active",
      expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
      verified_at: new Date().toISOString(),
    });
    for (const extra of [{}, { appId: "gravita" }, { userId: user.id }]) {
      const response = await requestDeletion(
        `Bearer ${other.accessToken}`,
        user.id,
        extra,
      );
      assertEquals(response.status, 409, `with ${JSON.stringify(extra)}`);
      assertEquals(
        await response.json(),
        { error: "account_changed" },
        "its answer",
      );
    }
    await assertStillThere(user, "the named account");
    await assertStillThere(other, "the asking account");
  } finally {
    await Promise.all([user, other].map((one) => deleteTestUser(env, one)));
  }
});

Deno.test("O2-053 local: the released clients' deletion and receipt read keep their answers", async () => {
  const user = await createTestUser(env);
  try {
    assertEquals(await receipt(user.id), false, "before the deletion");
    const response = await requestDeletion(
      `Bearer ${user.accessToken}`,
      user.id,
    );
    assertEquals(response.status, 200, "deletion");
    assertEquals(
      await response.json(),
      { deleted: true, userId: user.id },
      "deletion answer",
    );
    assertEquals(await receipt(user.id), true, "after the deletion");

    // The dead account's token opens nothing a second time.
    const again = await requestDeletion(`Bearer ${user.accessToken}`, user.id);
    assertEquals(again.status, 401, "the deleted account's token");
    await again.body?.cancel();
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("O2-053 local: no client reads, writes or removes a receipt record", async () => {
  const gone = await createTestUser(env);
  const other = await createTestUser(env);
  try {
    await deleteTestUser(env, gone);
    const digest = await sha256Hex(gone.id);
    const record = `rest/v1/motion_deleted_account_receipts`;
    const row = `${record}?user_id_digest=eq.${digest}`;
    const callers: [string, string | null, number][] = [
      ["without a session", null, 401],
      ["another account", other.accessToken, 403],
    ];
    for (const [who, token, status] of callers) {
      const attempts: [string, Promise<Response>][] = [
        ["list", clientCall(`${record}?select=*`, token)],
        ["read one", clientCall(row, token)],
        [
          "write",
          clientCall(record, token, {
            user_id_digest: await sha256Hex(other.id),
          }),
        ],
        ["remove", clientCall(row, token, undefined, "DELETE")],
      ];
      for (const [what, pending] of attempts) {
        const response = await pending;
        const body = await response.json();
        assertEquals(response.status, status, `${who}: ${what}`);
        assertEquals(body.code, "42501", `${who}: ${what}: permission denied`);
      }
      // The server's own receipt functions.
      for (
        const [name, args] of [
          ["motion_marker_account_deleted", {
            p_store: "google",
            p_marker: digest,
          }],
          ["motion_reapply_deleted_accounts", { p_digests: [digest] }],
          ["motion_purge_old_deletion_receipts", {}],
          ["motion_schedule_receipt_purge", {}],
        ] as const
      ) {
        const response = await clientCall(`rest/v1/rpc/${name}`, token, args);
        const body = await response.json();
        assertEquals(response.status, status, `${who}: ${name}`);
        assertEquals(body.code, "42501", `${who}: ${name}: permission denied`);
      }
    }
    // Nothing above changed a record.
    assertEquals(await receipt(gone.id), true, "the receipt stays");
    assertEquals(await receipt(other.id), false, "none was written");
    assertEquals(await accountStatus(other.id), 200, "the other account");
  } finally {
    await Promise.all([gone, other].map((one) => deleteTestUser(env, one)));
  }
});
