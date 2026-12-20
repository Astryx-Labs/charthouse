/**
 * Prometheus metrics for the API, in the text exposition format (0.0.4), with
 * no client library: counters, gauges and histograms with labels, rendered on
 * scrape.
 *
 *   GET /metrics   needs `Authorization: Bearer <METRICS_TOKEN>`; 404 when METRICS_TOKEN is unset.
 *                  The web app doesn't proxy it (apps/web only forwards /api/auth, /api/v1, /api/stream,
 *                  /api/hooks and the API docs), so it is reachable on the cluster network only.
 *
 * What's measured (installation-wide; no organization, user or cluster labels, so nothing tenant-specific leaks):
 *   process_*                                  CPU, memory, start time (Bun's process APIs)
 *   charthouse_build_info{version}             1, labelled with the hub version
 *   charthouse_http_requests_total{group,method,status}, charthouse_http_request_duration_seconds{group}
 *                                              by route group (rpc, v1, agent, auth, stream, hooks, download,
 *                                              docs, probe, metrics, other): bounded cardinality
 *   charthouse_job_runs_total{job,status}, charthouse_job_duration_seconds{job}
 *   charthouse_agent_reports_total{result}     ok, invalid, unauthorized
 *   charthouse_notifications_total{result}     sent, retrying, failed (from the notifications job)
 *   charthouse_rollouts{state}, charthouse_scan_queue_depth{kind}, charthouse_notification_outbox{status},
 *   charthouse_clusters{agent}                 read from the database at scrape time (cached 15 s)
 */
import { timingSafeEqual } from "node:crypto";

import type { operations } from "@charthouse/domain";

type Labels = Record<string, string>;

const escape = (v: string) => v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
const labelText = (labels: Labels) => {
  const keys = Object.keys(labels).sort();
  return keys.length ? `{${keys.map((k) => `${k}="${escape(labels[k]!)}"`).join(",")}}` : "";
};
const keyOf = (labels: Labels) => labelText(labels);
const num = (n: number) => (Number.isFinite(n) ? String(n) : n > 0 ? "+Inf" : n < 0 ? "-Inf" : "NaN");

interface Metric {
  name: string;
  render(): string[];
}

export class Counter implements Metric {
  private values = new Map<string, { labels: Labels; value: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  inc(labels: Labels = {}, by = 1) {
    if (by <= 0) return;
    const k = keyOf(labels);
    const v = this.values.get(k) ?? { labels, value: 0 };
    v.value += by;
    this.values.set(k, v);
  }
  get(labels: Labels = {}) {
    return this.values.get(keyOf(labels))?.value ?? 0;
  }
  render() {
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`, ...[...this.values.values()].map((v) => `${this.name}${labelText(v.labels)} ${num(v.value)}`)];
  }
}

export class Gauge implements Metric {
  private values = new Map<string, { labels: Labels; value: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  set(labels: Labels, value: number) {
    this.values.set(keyOf(labels), { labels, value });
  }
  /** Replace every series (for values read in one go, e.g. counts by state). */
  replace(series: { labels: Labels; value: number }[]) {
    this.values = new Map(series.map((s) => [keyOf(s.labels), s]));
  }
  render() {
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`, ...[...this.values.values()].map((v) => `${this.name}${labelText(v.labels)} ${num(v.value)}`)];
  }
}

export class Histogram implements Metric {
  private values = new Map<string, { labels: Labels; counts: number[]; sum: number; count: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets: number[],
  ) {}
  observe(labels: Labels, value: number) {
    const k = keyOf(labels);
    const v = this.values.get(k) ?? { labels, counts: this.buckets.map(() => 0), sum: 0, count: 0 };
    this.buckets.forEach((b, i) => {
      if (value <= b) v.counts[i]!++;
    });
    v.sum += value;
    v.count++;
    this.values.set(k, v);
  }
  render() {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const v of this.values.values()) {
      this.buckets.forEach((b, i) => out.push(`${this.name}_bucket${labelText({ ...v.labels, le: num(b) })} ${v.counts[i]}`));
      out.push(`${this.name}_bucket${labelText({ ...v.labels, le: "+Inf" })} ${v.count}`);
      out.push(`${this.name}_sum${labelText(v.labels)} ${num(v.sum)}`);
      out.push(`${this.name}_count${labelText(v.labels)} ${v.count}`);
    }
    return out;
  }
}

const HTTP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const JOB_BUCKETS = [0.1, 0.5, 1, 5, 15, 30, 60, 120, 300, 600, 1800];

export function createMetrics() {
  const startedAt = Date.now() / 1000;
  const m = {
    httpRequests: new Counter("charthouse_http_requests_total", "HTTP requests by route group, method and status code."),
    httpDuration: new Histogram("charthouse_http_request_duration_seconds", "HTTP request duration (to response headers) by route group.", HTTP_BUCKETS),
    jobRuns: new Counter("charthouse_job_runs_total", "Periodic job runs on this replica by job and outcome (ok, failed)."),
    jobDuration: new Histogram("charthouse_job_duration_seconds", "Periodic job run duration by job.", JOB_BUCKETS),
    agentReports: new Counter("charthouse_agent_reports_total", "Agent reports received by result (ok, unchanged, invalid, unauthorized, busy)."),
    notifications: new Counter("charthouse_notifications_total", "Notification delivery attempts by result (sent, retrying, failed)."),
    rollouts: new Gauge("charthouse_rollouts", "Rollouts by state (all organizations)."),
    scanQueue: new Gauge("charthouse_scan_queue_depth", "Scan work waiting: chart versions queued or running, images pending."),
    outbox: new Gauge("charthouse_notification_outbox", "Notification deliveries in the outbox by status."),
    clusters: new Gauge("charthouse_clusters", "Registered clusters by agent state (reporting, silent over an hour, never reported)."),
    collectErrors: new Counter("charthouse_metrics_collect_errors_total", "Scrapes whose database gauges couldn't be read (the previous values are served)."),
    buildInfo: new Gauge("charthouse_build_info", "Always 1; the hub version is the label."),
  };
  const all: Metric[] = Object.values(m);

  function processLines(): string[] {
    const cpu = process.cpuUsage();
    const mem = process.memoryUsage();
    return [
      "# HELP process_cpu_seconds_total Total user and system CPU time spent in seconds.",
      "# TYPE process_cpu_seconds_total counter",
      `process_cpu_seconds_total ${num((cpu.user + cpu.system) / 1e6)}`,
      "# HELP process_resident_memory_bytes Resident memory size in bytes.",
      "# TYPE process_resident_memory_bytes gauge",
      `process_resident_memory_bytes ${mem.rss}`,
      "# HELP process_heap_bytes JavaScript heap in use, in bytes.",
      "# TYPE process_heap_bytes gauge",
      `process_heap_bytes ${mem.heapUsed}`,
      "# HELP process_start_time_seconds Start time of the process since unix epoch in seconds.",
      "# TYPE process_start_time_seconds gauge",
      `process_start_time_seconds ${num(Math.floor(startedAt))}`,
    ];
  }

  return {
    ...m,
    render(): string {
      return [...processLines(), ...all.flatMap((x) => x.render())].join("\n") + "\n";
    },
  };
}

export type Metrics = ReturnType<typeof createMetrics>;

/** The process-wide registry: the HTTP middleware, the job runner and the agent endpoint record here. */
export const metrics: Metrics = createMetrics();

/** A bounded label for a request path. */
export function routeGroup(path: string): string {
  if (path === "/health" || path === "/ready") return "probe";
  if (path === "/metrics") return "metrics";
  if (path.startsWith("/api/rpc/")) return "rpc";
  if (path.startsWith("/api/v1/")) return "v1";
  if (path.startsWith("/api/agent/")) return "agent";
  if (path.startsWith("/api/auth")) return "auth";
  if (path === "/api/stream") return "stream";
  if (path.startsWith("/api/hooks/")) return "hooks";
  if (path.startsWith("/api/charts/")) return "download";
  if (path === "/api/openapi.json" || path === "/api/reference") return "docs";
  return "other";
}

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
export const methodLabel = (m: string) => (METHODS.has(m) ? m : "OTHER");

/** Constant-time bearer check; false without a configured token. */
export function metricsAuthorized(header: string | undefined | null, token: string | null | undefined): boolean {
  if (!token) return false;
  const got = header?.match(/^Bearer\s+(.+)$/i)?.[1] ?? "";
  const a = Buffer.from(got);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

type OperationalCounts = operations.OperationalCounts;

/** Fill the database gauges from `read`, at most every `ttlMs`; a failed read keeps the last values. */
export function dbGaugeCollector(m: Metrics, read: () => Promise<OperationalCounts>, ttlMs = 15_000) {
  let at = 0;
  let inflight: Promise<void> | null = null;
  return async () => {
    if (Date.now() - at < ttlMs) return;
    inflight ??= (async () => {
      try {
        const c = await read();
        m.rollouts.replace(c.rollouts.map((r) => ({ labels: { state: r.state }, value: r.count })));
        m.scanQueue.replace(c.scanQueue.map((r) => ({ labels: { kind: r.kind }, value: r.count })));
        m.outbox.replace(c.outbox.map((r) => ({ labels: { status: r.status }, value: r.count })));
        m.clusters.replace(c.clusters.map((r) => ({ labels: { agent: r.agent }, value: r.count })));
        at = Date.now();
      } catch (err) {
        m.collectErrors.inc();
        console.error("[metrics] couldn't read database gauges:", (err as Error).message);
      } finally {
        inflight = null;
      }
    })();
    await inflight;
  };
}
