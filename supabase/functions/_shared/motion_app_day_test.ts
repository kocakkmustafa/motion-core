import { type AppDayClient, noteAppDay } from "./motion_app_day.ts";

const USER = "00000000-0000-4000-8000-0000000000a1";
type Answer = () => unknown;

/** Runs one report against the given answers; returns the calls and log lines. */
async function report(...answers: Answer[]) {
  const calls: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const admin: AppDayClient = {
    rpc(fn, args) {
      if (fn !== "motion_note_app_day") throw new Error(`wrong function ${fn}`);
      calls.push(args);
      const answer = answers[calls.length - 1];
      return {
        abortSignal(signal: AbortSignal) {
          if (!(signal instanceof AbortSignal)) {
            throw new Error("no time limit");
          }
          return answer();
        },
      };
    },
  };
  const original = console.error;
  console.error = (line: string) => void lines.push(line);
  try {
    await noteAppDay(admin, USER, "jablab");
  } finally {
    console.error = original;
  }
  return { apps: calls.map((c) => c.p_app_id), users: calls, lines };
}

const ok: Answer = () => Promise.resolve({ error: null });
const refused: Answer = () => Promise.resolve({ error: { message: USER } });
const broken: Answer = () => {
  throw new TypeError("fetch failed");
};

function same(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
  }
}

Deno.test("O2-054: a stored report is one call for that account and app", async () => {
  const { users, lines } = await report(ok);
  same(users, [{ p_user_id: USER, p_app_id: "jablab" }]);
  same(lines, []);
});

Deno.test("O2-054: a failed report marks the account as not known", async () => {
  for (const failure of [refused, broken]) {
    const { apps, lines } = await report(failure, ok);
    same(apps, ["jablab", "unknown"]);
    same(lines, []);
  }
});

Deno.test("O2-054: two failures end quietly with one log line without user data", async () => {
  for (const failure of [refused, broken]) {
    const { apps, lines } = await report(failure, failure);
    same(apps, ["jablab", "unknown"]);
    same(lines, ['{"event":"motion_app_day_not_stored"}']);
  }
});
