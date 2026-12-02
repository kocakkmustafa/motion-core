// Baseline of motion-parental-consent `request` TODAY, against the real local
// stack (OST-CORE-001). OST-053 (daily caps) is built on top of these facts:
//   * a restricted 13+ account (declared age under the country's threshold)
//     with ONE `request` -> 200 {status:"pending"}, exactly ONE mail to the
//     parent address (loopback fake SMTP), ONE pending row, and the parent
//     address itself never stored (only digests);
//   * an immediate second request -> 429 too_soon, no second mail;
//   * unauthenticated -> 401; an unrestricted adult -> 409 consent_not_required.
import {
  assertEquals,
  createTestUser,
  deleteTestUser,
  FakeSmtp,
  installFetchGuard,
  loadHandler,
  localEnv,
  rest,
  useHandlerEnv,
} from "./support.ts";

const env = localEnv();
useHandlerEnv(env);
const smtp = new FakeSmtp();
Deno.env.set("MOTION_SMTP_HOST", "127.0.0.1");
Deno.env.set("MOTION_SMTP_PORT", String(smtp.port));
Deno.env.set("MOTION_SMTP_TLS", "none");
Deno.env.set("MOTION_SMTP_USER", "consent@example.invalid");
Deno.env.set("MOTION_SMTP_PASSWORD", "fixture-app-password");
Deno.env.set("MOTION_MAIL_FROM", "Motion <no-reply@example.invalid>");
Deno.env.set("MOTION_CONSENT_PAGE_URL", "https://example.invalid/consent");
const guard = installFetchGuard();
const handler = await loadHandler(
  () => import("../../motion-parental-consent/index.ts"),
);

function yearMonth(yearsAgo: number, extraMonths = 0): string {
  const now = new Date();
  const total = now.getUTCFullYear() * 12 + now.getUTCMonth() -
    (yearsAgo * 12 + extraMonths);
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  return `${year}-${String(month).padStart(2, "0")}`;
}

function requestConsent(
  token: string | null,
  parent: string,
): Promise<Response> {
  return handler(
    new Request("http://127.0.0.1/motion-parental-consent", {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        action: "request",
        parentEmail: parent,
        locale: "en",
      }),
    }),
  );
}

Deno.test("consent request: one request -> one mail, one pending row, no address stored", async () => {
  const teen = await createTestUser(env, {
    age: { birthYearMonth: yearMonth(14, 2), country: "DE" },
  });
  const parent = `parent-${crypto.randomUUID().slice(0, 8)}@example.invalid`;
  try {
    const before = smtp.mails.length;
    const first = await requestConsent(teen.accessToken, parent);
    assertEquals(first.status, 200, "first request status");
    const body = await first.json() as { status: string; expiresAt: string };
    assertEquals(body.status, "pending", "first request body");
    assertEquals(smtp.mails.length - before, 1, "mails after one request");
    assertEquals(
      smtp.mails[before].to.includes(parent),
      true,
      "mail recipient",
    );

    const rows = await rest(
      env,
      "GET",
      `motion_parental_consents?user_id=eq.${teen.id}&select=*`,
    ) as Record<string, unknown>[];
    assertEquals(rows.length, 1, "consent rows");
    assertEquals(rows[0].status, "pending", "row status");
    assertEquals(
      JSON.stringify(rows[0]).includes(parent),
      false,
      "address not stored",
    );

    const second = await requestConsent(teen.accessToken, parent);
    assertEquals(second.status, 429, "immediate second request");
    assertEquals(await second.json(), { error: "too_soon" }, "second body");
    assertEquals(
      smtp.mails.length - before,
      1,
      "mails after a rejected second request",
    );
    assertEquals(guard.blocked, [], "no unexpected outbound host");
  } finally {
    await deleteTestUser(env, teen);
  }
});

Deno.test("consent request: unauthenticated -> 401, unrestricted adult -> 409", async () => {
  const before = smtp.mails.length;
  const anonymous = await requestConsent(null, "parent@example.invalid");
  assertEquals(anonymous.status, 401, "no Authorization header");
  await anonymous.body?.cancel();
  const adult = await createTestUser(env, {
    age: { birthYearMonth: yearMonth(30), country: "DE" },
  });
  try {
    const response = await requestConsent(
      adult.accessToken,
      "parent@example.invalid",
    );
    assertEquals(response.status, 409, "adult status");
    assertEquals(
      await response.json(),
      { error: "consent_not_required" },
      "adult body",
    );
    assertEquals(smtp.mails.length - before, 0, "no mail for rejects");
  } finally {
    await deleteTestUser(env, adult);
  }
});

// Closing the listener cancels its pending accept(), which Deno's resource and
// op sanitizers would report as a leak of the very server this test shuts
// down on purpose; every other test above keeps both sanitizers on.
Deno.test({
  name: "consent request: fake SMTP closed",
  fn: () => smtp.close(),
  sanitizeOps: false,
  sanitizeResources: false,
});
