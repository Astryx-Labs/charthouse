import { describe, expect, test } from "bun:test";

import { canonicalFleetFilter, clusterHealth, matchesFleetFilter, sameFleetFilter, sortFleetRows, type FleetRow } from "./fleet";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const row = (o: Partial<FleetRow> = {}): FleetRow => ({
  id: "a",
  name: "a",
  environment: "prod",
  region: "us-east-1",
  labels: {},
  driver: "flux",
  kubeVersion: "1.33",
  lastSeenAt: "2026-12-03T11:59:00Z",
  releaseCount: 1,
  drift: { in_sync: 3, behind: 0, ahead: 0, modified: 0, untracked: 0 },
  health: "healthy",
  charts: { traefik: "42.0.0" },
  ...o,
});

describe("matchesFleetFilter", () => {
  test("every field narrows", () => {
    const r = row({ labels: { tier: "edge" } });
    expect(matchesFleetFilter(r, {}, NOW)).toBe(true);
    expect(matchesFleetFilter(r, { environment: "prod", driver: "flux", region: "us-east-1", chart: "traefik", health: "healthy" }, NOW)).toBe(true);
    expect(matchesFleetFilter(r, { environment: "staging" }, NOW)).toBe(false);
    expect(matchesFleetFilter(r, { driver: "helm" }, NOW)).toBe(false);
    expect(matchesFleetFilter(r, { chart: "cert-manager" }, NOW)).toBe(false);
    expect(matchesFleetFilter(r, { health: "degraded" }, NOW)).toBe(false);
  });

  test("labels match key=value or just the key", () => {
    const r = row({ labels: { tier: "edge" } });
    expect(matchesFleetFilter(r, { label: "tier=edge" }, NOW)).toBe(true);
    expect(matchesFleetFilter(r, { label: "tier" }, NOW)).toBe(true);
    expect(matchesFleetFilter(r, { label: "tier=core" }, NOW)).toBe(false);
    expect(matchesFleetFilter(r, { label: "team" }, NOW)).toBe(false);
  });

  test("drift is behind, ahead or modified; untracked doesn't count", () => {
    expect(matchesFleetFilter(row({ drift: { in_sync: 1, behind: 0, ahead: 0, modified: 0, untracked: 4 } }), { drift: true }, NOW)).toBe(false);
    expect(matchesFleetFilter(row({ drift: { in_sync: 1, behind: 2, ahead: 0, modified: 0, untracked: 0 } }), { drift: true }, NOW)).toBe(true);
    expect(matchesFleetFilter(row({ drift: { in_sync: 1, behind: 0, ahead: 0, modified: 1, untracked: 0 } }), { drift: true }, NOW)).toBe(true);
  });

  test("silent: never reported or not in the last hour", () => {
    expect(matchesFleetFilter(row(), { silent: true }, NOW)).toBe(false);
    expect(matchesFleetFilter(row({ lastSeenAt: null }), { silent: true }, NOW)).toBe(true);
    expect(matchesFleetFilter(row({ lastSeenAt: "2026-12-03T10:00:00Z" }), { silent: true }, NOW)).toBe(true);
  });

  test("text search: every word must appear in name, environment, region, driver or labels", () => {
    const r = row({ name: "prod-use1-b", labels: { tier: "edge" } });
    expect(matchesFleetFilter(r, { q: "use1 edge" }, NOW)).toBe(true);
    expect(matchesFleetFilter(r, { q: "PROD flux" }, NOW)).toBe(true);
    expect(matchesFleetFilter(r, { q: "euw1" }, NOW)).toBe(false);
  });
});

describe("sortFleetRows", () => {
  const rows = [
    row({ id: "1", name: "c", drift: { in_sync: 0, behind: 7, ahead: 0, modified: 0, untracked: 0 }, health: "healthy" }),
    row({ id: "2", name: "a", drift: { in_sync: 0, behind: 0, ahead: 0, modified: 1, untracked: 0 }, health: "degraded" }),
    row({ id: "3", name: "b", drift: { in_sync: 0, behind: 7, ahead: 0, modified: 0, untracked: 0 }, health: "unknown" }),
  ];
  test("by drift descending, name breaking ties", () => {
    expect(sortFleetRows(rows, "drift", "desc").map((r) => r.name)).toEqual(["b", "c", "a"]);
  });
  test("by name and by health", () => {
    expect(sortFleetRows(rows, "name", "asc").map((r) => r.name)).toEqual(["a", "b", "c"]);
    expect(sortFleetRows(rows, "health", "desc").map((r) => r.name)).toEqual(["a", "b", "c"]);
  });
  test("numeric-aware on versions", () => {
    const r = [row({ name: "y", kubeVersion: "1.33" }), row({ name: "x", kubeVersion: "1.9" })];
    expect(sortFleetRows(r, "kubeVersion", "asc").map((x) => x.name)).toEqual(["x", "y"]);
  });
});

describe("clusterHealth and filters", () => {
  test("worst release wins; no releases is unknown", () => {
    expect(clusterHealth([])).toBe("unknown");
    expect(clusterHealth(["healthy", "healthy"])).toBe("healthy");
    expect(clusterHealth(["healthy", "unknown", "progressing"])).toBe("progressing");
    expect(clusterHealth(["progressing", "degraded", "healthy"])).toBe("degraded");
  });
  test("canonical filters drop empty fields and compare equal", () => {
    expect(canonicalFleetFilter({ q: " ", drift: false, environment: "prod", silent: undefined })).toEqual({ environment: "prod" });
    expect(sameFleetFilter({ drift: true, q: "" }, { drift: true })).toBe(true);
    expect(sameFleetFilter({ drift: true }, {})).toBe(false);
  });
});
