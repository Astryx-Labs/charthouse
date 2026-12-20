import { describe, expect, test } from "bun:test";

import { createJobRunner, jobsEnabled, type JobDef, type JobOutcome, type JobStore } from "./jobs";

/** One "replica's" view of a shared store: a lock set and per-job state. */
function memoryStore(shared = { locks: new Set<string>(), state: new Map<string, { enabled: boolean; nextRunAt: number; last?: JobOutcome }>() }): JobStore & { shared: typeof shared } {
  return {
    shared,
    async register(jobs) {
      for (const j of jobs) if (!shared.state.has(j.name)) shared.state.set(j.name, { enabled: true, nextRunAt: 0 });
    },
    async claim(job, fn) {
      if (shared.locks.has(job.name)) return false;
      shared.locks.add(job.name);
      try {
        const s = shared.state.get(job.name)!;
        if (!s.enabled || s.nextRunAt > Date.now()) return false;
        s.last = await fn();
        s.nextRunAt = Date.now() + job.intervalSeconds * 1000;
        return true;
      } finally {
        shared.locks.delete(job.name);
      }
    },
  };
}

const quiet = { log: () => {}, error: () => {} };
const job = (name: string, run: JobDef["run"], intervalSeconds = 60): JobDef => ({ name, description: name, intervalSeconds, run });

describe("jobs", () => {
  test("off under NODE_ENV=test or JOBS=off", () => {
    expect(jobsEnabled({ NODE_ENV: "test" })).toBe(false);
    expect(jobsEnabled({ NODE_ENV: "production", JOBS: "off" })).toBe(false);
    expect(jobsEnabled({ NODE_ENV: "production", JOBS: "on" })).toBe(true);
  });

  test("a failing job is recorded and doesn't stop the others", async () => {
    const store = memoryStore();
    let ran = 0;
    const runner = createJobRunner({
      store,
      log: quiet,
      autostart: false,
      jobs: [
        job("boom", async () => {
          throw new Error("registry down");
        }),
        job("fine", async () => {
          ran++;
          return "1 sent";
        }),
      ],
    });
    await runner.tick();
    expect(store.shared.state.get("boom")!.last).toEqual({ status: "failed", message: "registry down" });
    expect(store.shared.state.get("fine")!.last).toEqual({ status: "ok", message: "1 sent" });
    expect(ran).toBe(1);
  });

  test("a job runs again only when due, and not when disabled", async () => {
    const store = memoryStore();
    let ran = 0;
    const runner = createJobRunner({ store, log: quiet, autostart: false, jobs: [job("once", async () => void ran++)] });
    await runner.tick();
    await runner.tick();
    expect(ran).toBe(1);
    store.shared.state.get("once")!.nextRunAt = 0;
    store.shared.state.get("once")!.enabled = false;
    await runner.tick();
    expect(ran).toBe(1);
  });

  test("two replicas sharing the lock run a job once", async () => {
    const shared = memoryStore().shared;
    let ran = 0;
    let release!: () => void;
    const slow = job("slow", () => new Promise<string>((r) => (release = () => r("done"))).then((m) => (ran++, m)));
    const a = createJobRunner({ store: memoryStore(shared), log: quiet, autostart: false, jobs: [slow] });
    const b = createJobRunner({ store: memoryStore(shared), log: quiet, autostart: false, jobs: [slow] });
    const first = a.tick();
    await Bun.sleep(1);
    await b.tick();
    release();
    await first;
    expect(ran).toBe(1);
  });

  test("bad job names are refused", () => {
    expect(() => createJobRunner({ store: memoryStore(), autostart: false, jobs: [job("Bad Name", async () => {})] })).toThrow();
  });
});
