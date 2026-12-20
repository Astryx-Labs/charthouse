import { describe, expect, test } from "bun:test";

import { createJobRunner, type JobStore } from "./jobs";
import { createMetrics, dbGaugeCollector, metricsAuthorized, routeGroup } from "./metrics";

const counts = { rollouts: [{ state: "running", count: 2 }], scanQueue: [{ kind: "chart_version", count: 3 }], outbox: [{ status: "pending", count: 1 }], clusters: [{ agent: "reporting", count: 4 }] };

describe("metrics", () => {
  test("text exposition: counters, gauges and histograms with escaped labels", () => {
    const m = createMetrics();
    m.httpRequests.inc({ group: "rpc", method: "POST", status: "200" });
    m.httpRequests.inc({ group: "rpc", method: "POST", status: "200" });
    m.httpDuration.observe({ group: "rpc" }, 0.02);
    m.buildInfo.set({ version: 'v"1\\' }, 1);
    const text = m.render();
    expect(text).toContain("# TYPE charthouse_http_requests_total counter");
    expect(text).toContain('charthouse_http_requests_total{group="rpc",method="POST",status="200"} 2');
    expect(text).toContain('charthouse_http_request_duration_seconds_bucket{group="rpc",le="0.01"} 0');
    expect(text).toContain('charthouse_http_request_duration_seconds_bucket{group="rpc",le="0.025"} 1');
    expect(text).toContain('charthouse_http_request_duration_seconds_bucket{group="rpc",le="+Inf"} 1');
    expect(text).toContain('charthouse_http_request_duration_seconds_count{group="rpc"} 1');
    expect(text).toContain('charthouse_build_info{version="v\\"1\\\\"} 1');
    expect(text).toMatch(/^process_resident_memory_bytes \d+$/m);
    expect(text.endsWith("\n")).toBe(true);
  });

  test("route groups are bounded", () => {
    expect(routeGroup("/api/rpc/charts/list")).toBe("rpc");
    expect(routeGroup("/api/v1/charts/list")).toBe("v1");
    expect(routeGroup("/api/agent/report")).toBe("agent");
    expect(routeGroup("/api/auth/sign-in/email")).toBe("auth");
    expect(routeGroup("/api/charts/versions/x/archive")).toBe("download");
    expect(routeGroup("/health")).toBe("probe");
    expect(routeGroup("/whatever/../../etc")).toBe("other");
  });

  test("bearer check: exact token only, nothing without one configured", () => {
    const token = "t".repeat(40);
    expect(metricsAuthorized(`Bearer ${token}`, token)).toBe(true);
    expect(metricsAuthorized(`Bearer ${token}x`, token)).toBe(false);
    expect(metricsAuthorized(undefined, token)).toBe(false);
    expect(metricsAuthorized(`Bearer ${token}`, null)).toBe(false);
    expect(metricsAuthorized("Bearer ", "")).toBe(false);
  });

  test("database gauges are cached, and a failed read keeps the last values", async () => {
    const m = createMetrics();
    let reads = 0;
    let fail = false;
    const collect = dbGaugeCollector(m, async () => {
      reads++;
      if (fail) throw new Error("db down");
      return counts;
    }, 0);
    await collect();
    expect(m.render()).toContain('charthouse_rollouts{state="running"} 2');
    expect(m.render()).toContain('charthouse_scan_queue_depth{kind="chart_version"} 3');
    fail = true;
    const err = console.error;
    console.error = () => {};
    try {
      await collect();
    } finally {
      console.error = err;
    }
    expect(m.collectErrors.get()).toBe(1);
    expect(m.render()).toContain('charthouse_clusters{agent="reporting"} 4');

    const cached = dbGaugeCollector(m, async () => (reads++, counts), 60_000);
    const before = reads;
    await cached();
    await cached();
    expect(reads).toBe(before + 1);
  });

  test("job runs and failures are counted", async () => {
    const m = createMetrics();
    const store: JobStore = { register: async () => {}, claim: async (_job, fn) => (await fn(), true) };
    const runner = createJobRunner({
      store,
      metrics: m,
      autostart: false,
      log: { log: () => {}, error: () => {} },
      jobs: [
        { name: "good", description: "", intervalSeconds: 60, run: async () => "fine" },
        { name: "bad", description: "", intervalSeconds: 60, run: async () => Promise.reject(new Error("nope")) },
      ],
    });
    await runner.tick();
    expect(m.jobRuns.get({ job: "good", status: "ok" })).toBe(1);
    expect(m.jobRuns.get({ job: "bad", status: "failed" })).toBe(1);
    expect(m.render()).toContain('charthouse_job_duration_seconds_count{job="good"} 1');
  });
});
