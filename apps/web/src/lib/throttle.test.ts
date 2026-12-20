import { describe, expect, test } from "bun:test";

import { createThrottle } from "./throttle";

/** A fake clock: timers fire when time is advanced past them. */
function clock() {
  let t = 0;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let ids = 0;
  return {
    now: () => t,
    setTimer: (fn: () => void, ms: number) => {
      const id = ++ids;
      timers.push({ at: t + ms, fn, id });
      return id;
    },
    clearTimer: (id: unknown) => {
      timers = timers.filter((x) => x.id !== id);
    },
    advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const next = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((x) => x !== next);
        t = next.at;
        next.fn();
      }
      t = end;
    },
  };
}

describe("createThrottle", () => {
  test("leading after leadMs, then at most once per waitMs however many signals arrive", () => {
    const c = clock();
    const runs: number[] = [];
    const th = createThrottle(() => runs.push(c.now()), { leadMs: 300, waitMs: 5000, ...c });
    th.trigger();
    th.trigger();
    c.advance(299);
    expect(runs).toEqual([]);
    c.advance(1);
    expect(runs).toEqual([300]);
    // A signal every 100 ms for 12 s: refreshes at most every 5 s.
    for (let i = 0; i < 120; i++) {
      th.trigger();
      c.advance(100);
    }
    expect(runs).toEqual([300, 5300, 10300]);
    c.advance(10_000);
    expect(runs).toEqual([300, 5300, 10300, 15300]);
  });

  test("a quiet page refreshes within leadMs again once waitMs has passed", () => {
    const c = clock();
    const runs: number[] = [];
    const th = createThrottle(() => runs.push(c.now()), { leadMs: 300, waitMs: 5000, ...c });
    th.trigger();
    c.advance(10_000);
    th.trigger();
    c.advance(300);
    expect(runs).toEqual([300, 10_300]);
  });

  test("cancel drops the scheduled refresh", () => {
    const c = clock();
    const runs: number[] = [];
    const th = createThrottle(() => runs.push(c.now()), { leadMs: 300, waitMs: 5000, ...c });
    th.trigger();
    th.cancel();
    c.advance(1000);
    expect(runs).toEqual([]);
  });
});
