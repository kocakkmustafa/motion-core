// O2-101 (OST-217): the control of the p95 measurement. While the membership
// calls run, a second thread repeats one fixed round against the same local
// stack: ask Auth who the control person is, two small table reads, a 100 ms
// timer (the modelled store), two small table reads. The shape is that of a
// membership read, but no line of the function runs in it.
//
// A separate thread, because the handler runs inside the test process: code
// that blocks the event loop would otherwise slow the control as well and pass
// for a busy computer. What the control cannot tell apart: a function that
// overloads the database itself slows both. That case ends as BUSY_COMPUTER,
// which is red too, so it can be misnamed but never pass.
import type { LocalEnv, TestUser } from "./support.ts";
import type { ControlSample } from "./p95_verdict.ts";

type Start = {
  apiUrl: string;
  anonKey: string;
  serviceKey: string;
  accessToken: string;
  timerMs: number;
  pauseMs: number;
};

// Runs in the worker. It is sent as source text (a worker loaded from a file
// would need --allow-read, which the suite runner does not grant), so it must
// not use anything from this module.
function controlThread() {
  const scope = globalThis as unknown as {
    onmessage: (event: { data: Start | "stop" }) => void;
    postMessage: (message: unknown) => void;
  };
  let running = true;
  const wait = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
  scope.onmessage = async ({ data }) => {
    if (data === "stop") {
      running = false;
      return;
    }
    const get = async (path: string, key: string, bearer: string) => {
      const response = await fetch(`${data.apiUrl}${path}`, {
        headers: { apikey: key, Authorization: `Bearer ${bearer}` },
        // A request that never answers must not hold up the end of the run.
        signal: AbortSignal.timeout(10_000),
      });
      await response.arrayBuffer();
      return response.status === 200;
    };
    const read = () =>
      get(
        "/rest/v1/motion_entitlements?select=user_id&limit=1",
        data.serviceKey,
        data.serviceKey,
      );
    const samples: { start: number; ms: number; ok: boolean }[] = [];
    while (running) {
      const start = performance.now();
      let ok = false;
      try {
        ok = await get("/auth/v1/user", data.anonKey, data.accessToken);
        ok = await read() && ok;
        ok = await read() && ok;
        await wait(data.timerMs);
        ok = await read() && ok;
        ok = await read() && ok;
      } catch {
        ok = false; // counted by the verdict, never hidden
      }
      samples.push({
        start: performance.timeOrigin + start,
        ms: performance.now() - start,
        ok,
      });
      await wait(data.pauseMs);
    }
    scope.postMessage(samples);
  };
}

/** The clock shared by the calls and the control thread. */
export function sharedNow(): number {
  return performance.timeOrigin + performance.now();
}

/** Starts the control; the returned function ends it and gives its rounds. */
export function startControl(
  env: LocalEnv,
  person: TestUser,
  timerMs: number,
): () => Promise<ControlSample[]> {
  const url = URL.createObjectURL(
    new Blob([`(${controlThread.toString()})()`], { type: "text/javascript" }),
  );
  const worker = new Worker(url, { type: "module" });
  const result = new Promise<ControlSample[]>((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data as ControlSample[]);
    worker.onerror = (event) => {
      event.preventDefault();
      reject(new Error(`control thread: ${event.message}`));
    };
  });
  result.catch(() => {}); // reported when the control is stopped
  const start: Start = {
    apiUrl: env.apiUrl,
    anonKey: env.anonKey,
    serviceKey: env.serviceKey,
    accessToken: person.accessToken,
    timerMs,
    pauseMs: 25,
  };
  worker.postMessage(start);
  return async () => {
    worker.postMessage("stop");
    try {
      return await result;
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  };
}
