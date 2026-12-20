/**
 * Periodic jobs, run inside the API process.
 *
 * Every API replica runs the same loop: each tick (15 s) it walks the job list
 * in order and, for each job, reserves one connection from the pool and tries
 * the session-level `pg_try_advisory_lock(hashtext('charthouse:job:<name>'))`
 * on it. Only the replica that gets the lock looks at the job's row in
 * `job_state`; if the job is enabled and `next_run_at` has come, it runs it,
 * then records the outcome and the next run, and finally unlocks and releases
 * the connection. No transaction stays open while the job runs (long scans or
 * backups used to hold one and could hit `idle_in_transaction_session_timeout`
 * on a shared Postgres); the reserved connection is pinged every minute so an
 * `idle_session_timeout` doesn't drop it either. If the process dies, Postgres
 * ends its session and the lock goes with it, so a crashed run is simply retried.
 *
 * - Off when NODE_ENV=test or JOBS=off (`jobsEnabled`).
 * - A failing job is logged and recorded (Settings → Automation); it never
 *   crashes the API or stops the other jobs.
 * - Jobs run one after another, so the loop holds at most one extra database
 *   connection at a time (the reserved lock connection; the job's own work uses the pool).
 *
 * Adding a job (e.g. the image-watch poller): append a JobDef to the list
 * passed to startJobs in index.ts, typically in `standardJobs`
 * (automation-jobs.ts):
 *
 *   { name: "image-watch", description: "Poll watched images for new tags", intervalSeconds: 300,
 *     run: async () => { const out = await images.pollWatches(db, deps); return `${out.built} built`; } }
 *
 * `run` returns a short summary for the automation page, or throws.
 * Webhook-triggered work stays in its HTTP handler; it can call
 * `runJobSoon(db, name)` (domain automation) to bring a job's next run forward.
 */
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { metrics as defaultMetrics, type Metrics } from "./metrics";

export type JobDef = {
  /** Stable id: lowercase and dashes. Also the lock key. */
  name: string;
  description: string;
  intervalSeconds: number;
  /** A one-line summary of what happened, or throw. */
  run: () => Promise<string | void>;
};

export type JobOutcome = { status: "ok" | "failed"; message: string };

/** Where job state and locks live. Postgres in production; tests pass a fake. */
export type JobStore = {
  register(jobs: JobDef[]): Promise<void>;
  /** Run `fn` holding the job's lock, if the job is enabled and due. False when it didn't run here. */
  claim(job: JobDef, fn: () => Promise<JobOutcome>): Promise<boolean>;
};

export const TICK_MS = 15_000;

export function jobsEnabled(env: { NODE_ENV: string; JOBS?: string }): boolean {
  return env.NODE_ENV !== "test" && env.JOBS !== "off";
}

export function postgresJobStore(db: Db): JobStore {
  const { jobState } = schema;
  return {
    async register(jobs) {
      for (const j of jobs) {
        await db
          .insert(jobState)
          .values({ name: j.name, description: j.description, intervalSeconds: j.intervalSeconds })
          .onConflictDoUpdate({ target: jobState.name, set: { description: j.description, intervalSeconds: j.intervalSeconds } });
      }
    },
    async claim(job, fn) {
      return withSessionLock(db.$client, `charthouse:job:${job.name}`, async () => {
        const [state] = await db.select().from(jobState).where(eq(jobState.name, job.name));
        const now = new Date();
        if (!state || !state.enabled || state.nextRunAt.getTime() > now.getTime()) return false;
        const out = await fn();
        await db
          .update(jobState)
          .set({ lastStartedAt: now, lastFinishedAt: new Date(), lastStatus: out.status, lastMessage: out.message.slice(0, 1000), nextRunAt: new Date(now.getTime() + job.intervalSeconds * 1000) })
          .where(eq(jobState.name, job.name));
        return true;
      });
    },
  };
}

/** The part of a postgres.js client the lock needs: a dedicated connection out of the pool. */
export type LockClient = Pick<Db["$client"], "reserve">;

export const LOCK_KEEPALIVE_MS = 60_000;

/**
 * Run `fn` holding the session-level advisory lock `key` on a dedicated connection, outside any
 * transaction. Returns false without running `fn` when another session holds it. The lock is released
 * and the connection returned to the pool in `finally`, whatever `fn` does.
 */
export async function withSessionLock(client: LockClient, key: string, fn: () => Promise<boolean>, keepaliveMs = LOCK_KEEPALIVE_MS): Promise<boolean> {
  const conn = await client.reserve();
  let locked = false;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  try {
    const rows = await conn<{ locked: boolean }[]>`select pg_try_advisory_lock(hashtext(${key})) as locked`;
    locked = !!rows[0]?.locked;
    if (!locked) return false;
    keepalive = setInterval(() => {
      Promise.resolve(conn`select 1`).then(undefined, () => {});
    }, keepaliveMs);
    return await fn();
  } finally {
    if (keepalive) clearInterval(keepalive);
    try {
      if (locked) await conn`select pg_advisory_unlock(hashtext(${key}))`;
    } finally {
      conn.release();
    }
  }
}

export type JobRunner = { tick(): Promise<void>; stop(): void };

/** Start the loop. Returns a handle to stop it (SIGTERM) or tick by hand (tests). */
export function createJobRunner(opts: { store: JobStore; jobs: JobDef[]; tickMs?: number; log?: Pick<Console, "log" | "error">; autostart?: boolean; metrics?: Metrics }): JobRunner {
  const log = opts.log ?? console;
  const reg = opts.metrics ?? defaultMetrics;
  const names = new Set<string>();
  for (const j of opts.jobs) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(j.name) || names.has(j.name)) throw new Error(`Bad or duplicate job name: ${j.name}`);
    names.add(j.name);
  }
  let registered = false;
  let busy = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      if (!registered) {
        await opts.store.register(opts.jobs);
        registered = true;
      }
      for (const job of opts.jobs) {
        if (stopped) break;
        try {
          await opts.store.claim(job, async () => {
            const started = performance.now();
            let out: JobOutcome;
            try {
              out = { status: "ok", message: (await job.run()) || "ok" };
            } catch (err) {
              log.error(`[jobs] ${job.name} failed:`, err);
              out = { status: "failed", message: (err as Error)?.message ?? String(err) };
            }
            reg.jobRuns.inc({ job: job.name, status: out.status });
            reg.jobDuration.observe({ job: job.name }, (performance.now() - started) / 1000);
            return out;
          });
        } catch (err) {
          // The lock or state row couldn't be read (database down, not migrated yet): try again next tick.
          log.error(`[jobs] ${job.name}: couldn't claim:`, err);
        }
      }
    } catch (err) {
      log.error("[jobs] couldn't register jobs:", err);
    } finally {
      busy = false;
    }
  }

  if (opts.autostart !== false) {
    timer = setInterval(() => void tick(), opts.tickMs ?? TICK_MS);
    void tick();
  }
  return {
    tick,
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}

/** index.ts: start the standard jobs unless NODE_ENV=test or JOBS=off. */
export function startJobs(env: { NODE_ENV: string; JOBS?: string }, db: Db, jobs: JobDef[]): JobRunner | null {
  if (!jobsEnabled(env)) return null;
  console.log(`[jobs] ${jobs.map((j) => j.name).join(", ")}`);
  return createJobRunner({ store: postgresJobStore(db), jobs });
}
