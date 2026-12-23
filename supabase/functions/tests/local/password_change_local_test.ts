// O2-060 (OST-093) against the real local stack, where a password change needs
// a recent sign-in (`secure_password_change = true` in config.toml): the two
// ways people really change it, right after a sign-in and from the reset link,
// stay open. The refusal of a session older than 24 hours needs a session
// aged in the database: supabase/tests/secure_password_change_local.py.
import {
  assertEquals,
  createTestUser,
  deleteTestUser,
  localEnv,
} from "./support.ts";

const env = localEnv();
const NEXT = "LocalOnly!Next456"; // fixture value for the disposable stack

async function auth(
  method: "POST" | "PUT",
  path: string,
  body: unknown,
  options: { key?: string; token?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const key = options.key ?? env.anonKey;
  const response = await fetch(`${env.apiUrl}/auth/v1/${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${options.token ?? key}`,
      "Content-Type": "application/json",
      "X-Supabase-Api-Version": "2024-01-01",
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function signInStatus(email: string, password: string): Promise<number> {
  return (await auth("POST", "token?grant_type=password", { email, password }))
    .status;
}

Deno.test("a password changes right after a sign-in", async () => {
  const user = await createTestUser(env);
  try {
    const changed = await auth("PUT", "user", { password: NEXT }, {
      token: user.accessToken,
    });
    assertEquals(changed.status, 200, "change");
    assertEquals(await signInStatus(user.email, NEXT), 200, "new password");
    assertEquals(
      await signInStatus(user.email, user.password),
      400,
      "old password",
    );
  } finally {
    await deleteTestUser(env, user);
  }
});

Deno.test("a password changes from the reset link", async () => {
  const user = await createTestUser(env);
  try {
    const link = await auth("POST", "admin/generate_link", {
      type: "recovery",
      email: user.email,
    }, { key: env.serviceKey });
    assertEquals(link.status, 200, "reset link");
    const session = await auth("POST", "verify", {
      type: "recovery",
      token_hash: link.body.hashed_token,
    });
    assertEquals(session.status, 200, "link opened");
    const changed = await auth("PUT", "user", { password: NEXT }, {
      token: session.body.access_token as string,
    });
    assertEquals(changed.status, 200, "change");
    assertEquals(await signInStatus(user.email, NEXT), 200, "new password");
  } finally {
    await deleteTestUser(env, user);
  }
});
