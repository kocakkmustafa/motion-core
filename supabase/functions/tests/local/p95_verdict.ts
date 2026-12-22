// O2-101 (OST-217): what a p95 figure of the membership read is allowed to say.
//
// Pure: it reads the recorded calls and the recorded control, nothing else.
// Four verdicts, and only FAST is a pass:
//   NOT_A_MEASUREMENT  the calls did not do the work (refused, answered from
//                      the stored row, errors), or people shared an account or
//                      a session, or the control is missing. Checked FIRST: a
//                      refusal is quick, so its p95 must never be read as one.
//   FAST               p95 is within the limit. Load can only make a call
//                      slower, so this holds on a busy computer too.
//   SLOW_CODE          p95 is over the limit and the control does not explain it.
//   BUSY_COMPUTER      p95 is over the limit, and so was the computer: nothing is
//                      proven about the code, for or against. RED as well.
//
// The control (p95_control.ts) is a fixed series of small requests to the same
// local stack that contains no code of the function, recorded while the calls
// run. What a round takes beyond its time on a calm computer (a fixed figure,
// not the median of the same run: load that lasts all run would hide in that)
// is what the computer cost. No call is ever removed from the p95, whatever
// the control says.

export type CallSample = {
  /** The simulated person who made the call. */
  person: number;
  /** Account and session as the access token names them. */
  account: string;
  session: string;
  /** Start on the clock shared with the control, and duration (ms). */
  start: number;
  ms: number;
  status: number;
  active: boolean;
  /** The answer says that no stored row failed to verify. */
  allVerified: boolean;
  /** Store lookups ANSWERED during this call, and how many it needed. */
  lookups: number;
  expectedLookups: number;
};

export type ControlSample = { start: number; ms: number; ok: boolean };

export type Rules = {
  limitMs: number;
  /** One store round trip; no full answer can be quicker. */
  storeMs: number;
  /** One control round on a calm computer. */
  controlCalmMs: number;
  minCalls: number;
  minPeople: number;
  minControls: number;
};

export type AnswerKind =
  | "full"
  | "refused"
  | "cached"
  | "partial"
  | "early"
  | "error";

/** A control round this close to its calm time is ordinary jitter. */
const CONTROL_JITTER_MS = 50;
/** Timers may round down by a moment. */
const TIMER_SLACK_MS = 2;

export type Verdict = {
  verdict: "FAST" | "SLOW_CODE" | "BUSY_COMPUTER" | "NOT_A_MEASUREMENT";
  reasons: string[];
  kinds: Record<AnswerKind, number>;
  p50: number;
  p95: number;
  max: number;
  /** Calls over the limit, in how many separate moments, and how many of them
   * the control does not explain. */
  overLimit: number;
  moments: number;
  unexplained: number;
  controls: number;
  controlP50: number;
  controlP95: number;
  controlMax: number;
};

/** Same rule as membership_p95_local_test.ts: of 100 values the 96th. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

export function answerKind(call: CallSample, storeMs: number): AnswerKind {
  if (call.status === 429) return "refused";
  if (call.status !== 200 || !call.active) return "error";
  if (call.lookups === 0) return "cached";
  if (call.lookups !== call.expectedLookups || !call.allVerified) {
    return "partial";
  }
  // Quicker than the store: the answer did not wait for it.
  return call.ms < storeMs - TIMER_SLACK_MS ? "early" : "full";
}

type Span = { start: number; ms: number };

function overlap(a: Span, b: Span): boolean {
  return a.start < b.start + b.ms && b.start < a.start + a.ms;
}

/** Calls that overlap in time count as one moment: one pause of the computer
 * slows everything in flight and is one event, not several. */
export function countMoments(calls: Span[]): number {
  let moments = 0;
  let end = -Infinity;
  for (const call of [...calls].sort((a, b) => a.start - b.start)) {
    if (call.start >= end) moments++;
    end = Math.max(end, call.start + call.ms);
  }
  return moments;
}

export function judge(
  calls: CallSample[],
  controls: ControlSample[],
  rules: Rules,
): Verdict {
  const kinds: Record<AnswerKind, number> = {
    full: 0,
    refused: 0,
    cached: 0,
    partial: 0,
    early: 0,
    error: 0,
  };
  for (const call of calls) kinds[answerKind(call, rules.storeMs)]++;
  const times = calls.map((call) => call.ms);
  const controlTimes = controls.map((control) => control.ms);
  const over = calls.filter((call) => call.ms > rules.limitMs);
  // A slow call is explained when a control round in flight at the same moment
  // lost at least the time by which the call missed the limit.
  const unexplained =
    over.filter((call) =>
      !controls.some((control) =>
        overlap(call, control) &&
        control.ms - rules.controlCalmMs >=
          Math.max(CONTROL_JITTER_MS, call.ms - rules.limitMs)
      )
    ).length;
  const result: Verdict = {
    verdict: "FAST",
    reasons: [],
    kinds,
    p50: percentile(times, 0.5),
    p95: percentile(times, 0.95),
    max: Math.max(0, ...times),
    overLimit: over.length,
    moments: countMoments(over),
    unexplained,
    controls: controls.length,
    controlP50: percentile(controlTimes, 0.5),
    controlP95: percentile(controlTimes, 0.95),
    controlMax: Math.max(0, ...controlTimes),
  };

  const invalid: string[] = [];
  if (calls.length < rules.minCalls) {
    invalid.push(`${calls.length} calls, at least ${rules.minCalls} needed`);
  }
  for (
    const kind of [
      "refused",
      "cached",
      "partial",
      "early",
      "error",
    ] as const
  ) {
    if (kinds[kind] > 0) {
      invalid.push(`${kinds[kind]} of ${calls.length} calls are "${kind}"`);
    }
  }
  if (calls.some((call) => call.expectedLookups < 1)) {
    invalid.push("a call had no store lookup to make");
  }
  if (calls.some((call) => !Number.isFinite(call.ms) || call.ms <= 0)) {
    invalid.push("a call has no usable time");
  }
  const people = new Set(calls.map((call) => call.person)).size;
  const accounts = new Set(calls.map((call) => call.account)).size;
  const sessions = new Set(calls.map((call) => call.session)).size;
  const identities = new Set(
    calls.map((call) => `${call.person} ${call.account} ${call.session}`),
  ).size;
  if (people < rules.minPeople) {
    invalid.push(`${people} people, at least ${rules.minPeople} needed`);
  }
  if (
    accounts !== people || sessions !== people || identities !== people ||
    calls.some((call) => call.account === "" || call.session === "")
  ) {
    invalid.push(
      `${people} people used ${accounts} accounts and ${sessions} sessions: each needs one of their own`,
    );
  }
  if (controls.length < rules.minControls) {
    invalid.push(
      `${controls.length} control rounds, at least ${rules.minControls} needed`,
    );
  }
  const brokenControls = controls.filter((control) => !control.ok).length;
  if (brokenControls > 0) {
    invalid.push(`${brokenControls} control rounds failed`);
  }
  if (invalid.length > 0) {
    return { ...result, verdict: "NOT_A_MEASUREMENT", reasons: invalid };
  }

  if (result.p95 <= rules.limitMs) return result;
  const missed = `p95 ${result.p95.toFixed(0)} ms, limit ${rules.limitMs} ms`;
  if (result.controlP95 > rules.limitMs) {
    return {
      ...result,
      verdict: "BUSY_COMPUTER",
      reasons: [
        missed,
        `the control alone has a p95 of ${result.controlP95.toFixed(0)} ms`,
      ],
    };
  }
  // Would the p95 still miss the limit if only the unexplained calls were slow?
  const stillSlow = unexplained >
    calls.length - 1 - Math.floor(0.95 * calls.length);
  return {
    ...result,
    verdict: stillSlow ? "SLOW_CODE" : "BUSY_COMPUTER",
    reasons: [
      missed,
      `${unexplained} of ${over.length} slow calls (${result.moments} moments) are not explained by the control`,
    ],
  };
}

/** One line per run; every figure is printed, also those of a red run. */
export function describe(label: string, v: Verdict): string {
  const ms = (value: number) => value.toFixed(0);
  const kinds = Object.entries(v.kinds).filter(([, n]) => n > 0)
    .map(([kind, n]) => `${kind} ${n}`).join(", ");
  return [
    `${label}: ${v.verdict}`,
    `answers: ${kinds || "none"}`,
    `p50 ${ms(v.p50)} p95 ${ms(v.p95)} max ${ms(v.max)} ms`,
    `over limit ${v.overLimit} in ${v.moments} moments, unexplained ${v.unexplained}`,
    `control ${v.controls}x p50 ${ms(v.controlP50)} p95 ${
      ms(v.controlP95)
    } max ${ms(v.controlMax)} ms`,
    ...v.reasons,
  ].join(" | ");
}
