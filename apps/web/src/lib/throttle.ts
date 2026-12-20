/**
 * Live refreshes (components/realtime.tsx): a signal refreshes soon (after `leadMs`, so one operation's burst
 * of signals is one refresh), but never sooner than `waitMs` after the previous refresh; signals while one is
 * scheduled join it. A busy fleet then costs a page at most one refetch per `waitMs`, and a quiet one still
 * updates within `leadMs`.
 */
export type Throttle = { trigger(): void; cancel(): void };

export function createThrottle(run: () => void, opts: { leadMs: number; waitMs: number; now?: () => number; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (t: unknown) => void }): Throttle {
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let last = -Infinity;
  let timer: unknown = null;
  return {
    trigger() {
      if (timer !== null) return;
      const delay = Math.max(opts.leadMs, last + opts.waitMs - now());
      timer = setTimer(() => {
        timer = null;
        last = now();
        run();
      }, delay);
    },
    cancel() {
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}
