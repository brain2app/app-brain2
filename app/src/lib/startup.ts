// The first requests at startup can race the backend (busy indexing, a keychain/permission prompt, a
// restart): a network error there must not flash "Cannot reach the BRAIN2 backend". Retry quietly
// while the backend is unreachable; HTTP errors are real answers and are not retried.

interface Options {
  timeoutMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export async function untilReachable<T>(fn: () => Promise<T>, opts: Options = {}): Promise<T> {
  const { timeoutMs = 30000, intervalMs = 250 } = opts;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + timeoutMs;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      // fetch() rejects with a TypeError when nothing answered (refused, reset, blocked).
      if (!(e instanceof TypeError) || now() >= deadline) throw e;
      await sleep(intervalMs);
    }
  }
}
