import { describe, expect, test } from "bun:test";

import { allowListed, classifyAddress, classifyIP, formatIP, isLocalHostName, parseAllowList, parseCidr, parseIP, parseIPv4, parseIPv6 } from "./net-address";

const ip = (s: string) => parseIP(s)!;
const fmt = (s: string) => formatIP(ip(s));

describe("parseIPv4 (inet_aton forms)", () => {
  test("dotted quad", () => {
    expect([...parseIPv4("127.0.0.1")!]).toEqual([127, 0, 0, 1]);
    expect([...parseIPv4("8.8.8.8")!]).toEqual([8, 8, 8, 8]);
  });
  test("decimal, hex, octal and short forms", () => {
    const cases: [string, string][] = [
      ["2130706433", "127.0.0.1"],
      ["0x7f000001", "127.0.0.1"],
      ["0x7f.1", "127.0.0.1"],
      ["0177.0.0.1", "127.0.0.1"],
      ["0177.1", "127.0.0.1"],
      ["127.1", "127.0.0.1"],
      ["127.0.1", "127.0.0.1"],
      ["0x7F.0x00.0x00.0x01", "127.0.0.1"],
      ["3232235521", "192.168.0.1"],
      ["0xa9.0xfe.0xa9.0xfe", "169.254.169.254"],
      ["2852039166", "169.254.169.254"],
      ["0", "0.0.0.0"],
      ["0x", "0.0.0.0"],
      ["10.0.0.1.", "10.0.0.1"],
    ];
    for (const [raw, want] of cases) expect([raw, fmt(raw)]).toEqual([raw, want]);
  });
  test("not IPv4", () => {
    for (const raw of ["256.0.0.1", "1.2.3.4.5", "4294967296", "1.2.3.0x100", "08.0.0.1", "example.com", "1..2", "", "0x7g.1", "1.2.3.256"]) expect([raw, parseIPv4(raw)]).toEqual([raw, null]);
  });
});

describe("parseIPv6", () => {
  test("forms", () => {
    expect(fmt("::1")).toBe("::1");
    expect(fmt("[::1]")).toBe("::1");
    expect(fmt("fe80::1%eth0")).toBe("fe80::1");
    expect(fmt("2001:db8:0:0:1:0:0:1")).toBe("2001:db8::1:0:0:1");
    expect(fmt("::ffff:127.0.0.1")).toBe("::ffff:7f00:1");
    expect(fmt("0:0:0:0:0:0:0:0")).toBe("::");
  });
  test("invalid", () => {
    for (const raw of ["1::2::3", "12345::", "1:2:3:4:5:6:7:8:9", "::ffff:1.2.3", "::ffff:1.2.3.256", "g::1", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7::8"]) expect([raw, parseIPv6(raw)]).toEqual([raw, null]);
  });
});

describe("classifyIP", () => {
  test("IPv4 blocks", () => {
    const cases: [string, string | null][] = [
      ["127.0.0.1", "loopback"],
      ["127.255.255.254", "loopback"],
      ["10.1.2.3", "private"],
      ["172.16.0.1", "private"],
      ["172.31.255.255", "private"],
      ["172.32.0.1", null],
      ["192.168.1.1", "private"],
      ["169.254.1.1", "link-local"],
      ["169.254.169.254", "metadata"],
      ["100.100.100.200", "metadata"],
      ["100.64.0.1", "cgnat"],
      ["100.127.255.255", "cgnat"],
      ["100.128.0.1", null],
      ["0.0.0.0", "unspecified"],
      ["0.1.2.3", "this-network"],
      ["224.0.0.1", "multicast"],
      ["239.255.255.250", "multicast"],
      ["255.255.255.255", "broadcast"],
      ["240.0.0.1", "reserved"],
      ["192.0.0.170", "ietf-protocol"],
      ["198.18.0.1", "benchmarking"],
      ["8.8.8.8", null],
      ["140.82.113.33", null],
      ["1.1.1.1", null],
    ];
    for (const [raw, want] of cases) expect([raw, classifyIP(ip(raw))]).toEqual([raw, want]);
  });
  test("IPv6 blocks", () => {
    const cases: [string, string | null][] = [
      ["::1", "loopback"],
      ["::", "unspecified"],
      ["fe80::1", "link-local"],
      ["febf::1", "link-local"],
      ["fc00::1", "unique-local"],
      ["fd12:3456::1", "unique-local"],
      ["fd00:ec2::254", "metadata"],
      ["fec0::1", "site-local"],
      ["ff02::1", "multicast"],
      ["2001:db8::1", "documentation"],
      ["2001:0:4136:e378::1", "teredo"],
      ["64:ff9b:1::1", "nat64-local"],
      ["100::1", "discard"],
      ["2606:4700:4700::1111", null],
      ["2a00:1450:4001::200e", null],
    ];
    for (const [raw, want] of cases) expect([raw, classifyIP(ip(raw))]).toEqual([raw, want]);
  });
  test("IPv4 carried in IPv6 is classified as that IPv4 address", () => {
    const cases: [string, string | null][] = [
      ["::ffff:127.0.0.1", "loopback"],
      ["::ffff:7f00:1", "loopback"],
      ["::ffff:10.0.0.1", "private"],
      ["::ffff:169.254.169.254", "metadata"],
      ["::ffff:0:192.168.0.1", "private"],
      ["::127.0.0.1", "loopback"],
      ["::10.0.0.1", "private"],
      ["64:ff9b::10.0.0.1", "private"],
      ["64:ff9b::a9fe:a9fe", "metadata"],
      ["2002:7f00:1::", "loopback"],
      ["2002:c0a8:101::1", "private"],
      ["::ffff:8.8.8.8", null],
      ["64:ff9b::8.8.8.8", null],
      ["2002:808:808::1", null],
    ];
    for (const [raw, want] of cases) expect([raw, classifyIP(ip(raw))]).toEqual([raw, want]);
  });
  test("classifyAddress refuses what it can't parse", () => {
    expect(classifyAddress("not-an-ip")).toBe("reserved");
    expect(classifyAddress("0x7f.1")).toBe("loopback");
    expect(classifyAddress("2130706433")).toBe("loopback");
    expect(classifyAddress("93.184.215.14")).toBeNull();
  });
});

test("isLocalHostName", () => {
  for (const h of ["localhost", "LOCALHOST.", "api.localhost", "metadata.google.internal", "metadata"]) expect([h, isLocalHostName(h)]).toEqual([h, true]);
  for (const h of ["ghcr.io", "localhost.example.com", "notlocalhost"]) expect([h, isLocalHostName(h)]).toEqual([h, false]);
});

describe("allow-list", () => {
  test("parse", () => {
    const { entries, invalid } = parseAllowList(" helm.internal, *.corp.example ,10.20.0.0/16\nfd00::/8, 192.168.1.5, registry.local:5000, [::1], bad/host, 10.0.0.0/33");
    expect(entries.map((e) => (e.kind === "host" ? `${e.wildcard ? "*." : ""}${e.host}` : `${formatIP(e.cidr)}/${e.cidr.bits}`))).toEqual(["helm.internal", "*.corp.example", "10.20.0.0/16", "fd00::/8", "192.168.1.5/32", "registry.local", "::1/128"]);
    expect(invalid).toEqual(["bad/host", "10.0.0.0/33"]);
    expect(parseAllowList(undefined).entries).toEqual([]);
    expect(parseAllowList("").entries).toEqual([]);
  });
  test("CIDRs are written canonically", () => {
    expect(parseCidr("0x7f.1/32")).toBeNull();
    expect(parseCidr("127.0.0.1/8")).not.toBeNull();
  });
  test("match", () => {
    const { entries } = parseAllowList("helm.internal,*.corp.example,10.20.0.0/16,fd00::/8");
    expect(allowListed(entries, "helm.internal", ip("10.9.9.9"))).toBe(true);
    expect(allowListed(entries, "HELM.internal.", ip("10.9.9.9"))).toBe(true);
    expect(allowListed(entries, "x.helm.internal", ip("10.9.9.9"))).toBe(false);
    expect(allowListed(entries, "charts.corp.example", ip("10.9.9.9"))).toBe(true);
    expect(allowListed(entries, "corp.example", ip("10.9.9.9"))).toBe(false);
    expect(allowListed(entries, "evil.example", ip("10.20.3.4"))).toBe(true);
    expect(allowListed(entries, "evil.example", ip("::ffff:10.20.3.4"))).toBe(true);
    expect(allowListed(entries, "evil.example", ip("10.21.0.1"))).toBe(false);
    expect(allowListed(entries, "evil.example", ip("fd12::1"))).toBe(true);
    expect(allowListed(entries, "evil.example", null)).toBe(false);
  });
});
