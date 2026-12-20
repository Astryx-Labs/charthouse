import { describe, expect, test } from "bun:test";

import { isPinned, MAX_PINS, parsePins, pinHref, relabelPin, serializePins, togglePin, type Pin } from "./pins";

const cluster: Pin = { kind: "cluster", id: "00000000-0000-4000-8000-000000000601", label: "prod-use1-a" };
const rollout: Pin = { kind: "rollout", id: "R-0001", label: "R-0001 podinfo" };

describe("pins", () => {
  test("toggle pins and unpins, and round-trips through storage", () => {
    const pins = togglePin(togglePin([], cluster), rollout);
    expect(pins).toEqual([cluster, rollout]);
    expect(isPinned(pins, { kind: "rollout", id: "R-0001" })).toBe(true);
    expect(parsePins(serializePins(pins))).toEqual(pins);
    expect(togglePin(pins, cluster)).toEqual([rollout]);
  });

  test("drops malformed, unknown and duplicate entries", () => {
    expect(parsePins(null)).toEqual([]);
    expect(parsePins("not json")).toEqual([]);
    expect(parsePins('{"kind":"cluster"}')).toEqual([]);
    const raw = JSON.stringify([cluster, cluster, { kind: "secret", id: "x", label: "x" }, { kind: "chart", id: "../etc", label: "x" }, { kind: "chart", id: "abc", label: "" }, { ...rollout, extra: 1 }]);
    expect(parsePins(raw)).toEqual([cluster, rollout]);
  });

  test("a full list drops the oldest", () => {
    let pins: Pin[] = [];
    for (let i = 0; i < MAX_PINS + 1; i++) pins = togglePin(pins, { kind: "rollout", id: `R-${i}`, label: `R-${i}` });
    expect(pins).toHaveLength(MAX_PINS);
    expect(pins[0]!.id).toBe("R-1");
  });

  test("relabel and hrefs", () => {
    expect(relabelPin([cluster], { ...cluster, label: "prod-a" })[0]!.label).toBe("prod-a");
    expect(pinHref(cluster)).toBe(`/fleet/${cluster.id}`);
    expect(pinHref({ kind: "chart", id: "abc" })).toBe("/charts/abc");
    expect(pinHref(rollout)).toBe("/rollouts/R-0001");
  });
});
