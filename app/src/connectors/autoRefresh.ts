// Renew Google / Microsoft sign-ins when BRAIN2 opens and when a window comes back from the
// background (tray, minimized, hidden), so calendars work right away instead of failing later.

/** A window hidden at least this long refreshes its sign-ins when shown again. */
export const RESHOW_AFTER_MS = 5 * 60 * 1000;

interface VisibilityTarget {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", fn: () => void): void;
  removeEventListener(type: "visibilitychange", fn: () => void): void;
}

/**
 * Calls `refresh` once now and again whenever the page becomes visible after being hidden for at
 * least `reshowAfterMs`. Failures are ignored (the backend marks accounts that need a reconnect).
 * Returns a function that stops listening.
 */
export function startAccountAutoRefresh(
  refresh: () => Promise<unknown>,
  doc: VisibilityTarget = document,
  now: () => number = Date.now,
  reshowAfterMs = RESHOW_AFTER_MS,
): () => void {
  let hiddenAt: number | null = doc.visibilityState === "hidden" ? now() : null;
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    refresh()
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  };
  const onVisibility = () => {
    if (doc.visibilityState === "hidden") {
      if (hiddenAt === null) hiddenAt = now();
      return;
    }
    const since = hiddenAt;
    hiddenAt = null;
    if (since !== null && now() - since >= reshowAfterMs) run();
  };
  run();
  doc.addEventListener("visibilitychange", onVisibility);
  return () => doc.removeEventListener("visibilitychange", onVisibility);
}
