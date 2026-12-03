// OST-056 (H-2): asking the database whether the account a purchase is bound
// to still exists. Anything but a clear 'deleted' never hands a subscription
// to another account.
import { accountMarkerState } from "./motion_account_transfer.ts";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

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

Deno.test("OST-056: the three database answers pass through", async () => {
  for (const state of ["deleted", "exists", "unknown"] as const) {
    const admin = fakeAdmin({ data: state, error: null });
    const result = await accountMarkerState(admin, "apple", "marker-1");
    assert(result === state, `${state} → ${result}`);
    assert(
      admin.calls.length === 1 &&
        admin.calls[0].fn === "motion_account_marker_state" &&
        admin.calls[0].args.p_store === "apple" &&
        admin.calls[0].args.p_marker === "marker-1",
      "one call with the store and the marker",
    );
  }
});

Deno.test("OST-056: a database error or a thrown call is 'error', never 'deleted'", async () => {
  assert(
    await accountMarkerState(
      fakeAdmin({ data: null, error: { message: "db" } }),
      "google",
      "m",
    ) === "error",
    "error answer",
  );
  assert(
    await accountMarkerState(fakeAdmin("throw"), "google", "m") === "error",
    "thrown call",
  );
});

Deno.test("OST-056: an unexpected answer is 'unknown'", async () => {
  for (const data of [null, undefined, "", "DELETED", "maybe", 1, {}, true]) {
    const result = await accountMarkerState(
      fakeAdmin({ data, error: null }),
      "apple",
      "m",
    );
    assert(result === "unknown", `${JSON.stringify(data)} → ${result}`);
  }
});

Deno.test("OST-056: an admin client without rpc, or an empty marker, asks nothing and is 'unknown'", async () => {
  assert(
    await accountMarkerState({}, "apple", "m") === "unknown",
    "no rpc available",
  );
  const admin = fakeAdmin({ data: "deleted", error: null });
  assert(
    await accountMarkerState(admin, "apple", "") === "unknown" &&
      admin.calls.length === 0,
    "an empty marker is never looked up",
  );
});
