/**
 * IP address classification for the SSRF guard (packages/domain/src/safe-fetch.ts).
 *
 * Pure: parses IPv4/IPv6 literals (including the inet_aton forms URL parsers
 * and resolvers accept: `2130706433`, `0x7f.1`, `0177.0.0.1`), says whether an
 * address is public, and matches the operator allow-list
 * (CHARTHOUSE_FETCH_ALLOW_PRIVATE: host names, `*.suffix` wildcards, CIDRs).
 * No DNS, no network.
 */

export type IpAddress = { family: 4 | 6; bytes: Uint8Array };

/** Why an address is not public; null when it is. */
export type AddressBlock =
  | "unspecified"
  | "this-network"
  | "loopback"
  | "private"
  | "cgnat"
  | "link-local"
  | "metadata"
  | "unique-local"
  | "site-local"
  | "multicast"
  | "broadcast"
  | "reserved"
  | "documentation"
  | "benchmarking"
  | "ietf-protocol"
  | "teredo"
  | "nat64-local"
  | "discard";

/** One IPv4 part as inet_aton reads it: 0x… hex, 0… octal, else decimal. */
function ipv4Part(part: string): number | null {
  if (part === "") return null;
  let n: number;
  if (/^0x[0-9a-f]*$/i.test(part)) n = part.length === 2 ? 0 : parseInt(part.slice(2), 16);
  else if (/^0[0-7]*$/.test(part)) n = part.length === 1 ? 0 : parseInt(part.slice(1), 8);
  else if (/^[1-9][0-9]*$/.test(part)) n = parseInt(part, 10);
  else return null;
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * An IPv4 literal in any form inet_aton accepts (1–4 parts, each decimal,
 * octal or hex; the last part fills the remaining bytes), or null.
 */
export function parseIPv4(raw: string): Uint8Array | null {
  const s = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  const parts = s.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = parts.map(ipv4Part);
  if (nums.some((n) => n === null)) return null;
  const values = nums as number[];
  const last = values[values.length - 1]!;
  const head = values.slice(0, -1);
  if (head.some((n) => n > 255)) return null;
  const lastBytes = 4 - head.length;
  if (last >= 256 ** lastBytes) return null;
  const out = new Uint8Array(4);
  head.forEach((n, i) => (out[i] = n));
  for (let i = 0; i < lastBytes; i++) out[3 - i] = Math.floor(last / 256 ** i) % 256;
  return out;
}

/** An IPv6 literal (optional brackets and %zone; embedded dotted IPv4 tail allowed), or null. */
export function parseIPv6(raw: string): Uint8Array | null {
  let s = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(":")) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const words = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]!;
      if (i === groups.length - 1 && g.includes(".")) {
        if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(g)) return null;
        const octets = g.split(".").map(Number);
        if (octets.some((o) => o > 255)) return null;
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
        out.push(parseInt(g, 16));
      }
    }
    return out;
  };
  const head = words(halves[0]!);
  const tail = halves.length === 2 ? words(halves[1]!) : [];
  if (!head || !tail) return null;
  let all: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    all = [...head, ...new Array<number>(fill).fill(0), ...tail];
  } else {
    if (head.length !== 8) return null;
    all = head;
  }
  const out = new Uint8Array(16);
  all.forEach((w, i) => {
    out[i * 2] = w >> 8;
    out[i * 2 + 1] = w & 0xff;
  });
  return out;
}

/** An IP literal (v4 in any inet_aton form, or v6), or null for a host name. */
export function parseIP(raw: string): IpAddress | null {
  const v6 = parseIPv6(raw);
  if (v6) return { family: 6, bytes: v6 };
  const v4 = parseIPv4(raw);
  return v4 ? { family: 4, bytes: v4 } : null;
}

export function formatIP(ip: IpAddress): string {
  if (ip.family === 4) return [...ip.bytes].join(".");
  const words: string[] = [];
  for (let i = 0; i < 16; i += 2) words.push(((ip.bytes[i]! << 8) | ip.bytes[i + 1]!).toString(16));
  // Compress the longest run of zero words (RFC 5952).
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (words[i] !== "0") {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && words[j] === "0") j++;
    if (j - i > bestLen) [best, bestLen] = [i, j - i];
    i = j;
  }
  if (best < 0) return words.join(":");
  return `${words.slice(0, best).join(":")}::${words.slice(best + bestLen).join(":")}`;
}

const v4 = (a: number, b: number, c: number, d: number) => new Uint8Array([a, b, c, d]);

/** The IPv4 address an IPv6 address carries and is routed as, if any (mapped, compatible, NAT64, 6to4). */
export function embeddedIPv4(bytes: Uint8Array): Uint8Array | null {
  const zero = (from: number, to: number) => bytes.slice(from, to).every((b) => b === 0);
  // ::ffff:a.b.c.d (IPv4-mapped) and ::ffff:0:a.b.c.d (IPv4-translated)
  if (zero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12);
  if (zero(0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && zero(10, 12)) return bytes.slice(12);
  // ::a.b.c.d (IPv4-compatible, deprecated) — but not :: and ::1 themselves
  if (zero(0, 12) && !(zero(12, 15) && (bytes[15] === 0 || bytes[15] === 1))) return bytes.slice(12);
  // 64:ff9b::/96 (well-known NAT64 prefix)
  if (bytes[0] === 0 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zero(4, 12)) return bytes.slice(12);
  // 2002::/16 (6to4): the IPv4 address is bits 16–47
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return bytes.slice(2, 6);
  return null;
}

function inPrefix(bytes: Uint8Array, prefix: Uint8Array, bits: number): boolean {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const mask = 0x80 >> (i & 7);
    if ((bytes[byte]! & mask) !== (prefix[byte]! & mask)) return false;
  }
  return true;
}

const V4_BLOCKS: [Uint8Array, number, AddressBlock][] = [
  [v4(169, 254, 169, 254), 32, "metadata"], // AWS, GCP, Azure, OpenStack, Oracle, DigitalOcean
  [v4(100, 100, 100, 200), 32, "metadata"], // Alibaba Cloud
  [v4(0, 0, 0, 0), 32, "unspecified"],
  [v4(0, 0, 0, 0), 8, "this-network"],
  [v4(10, 0, 0, 0), 8, "private"],
  [v4(100, 64, 0, 0), 10, "cgnat"],
  [v4(127, 0, 0, 0), 8, "loopback"],
  [v4(169, 254, 0, 0), 16, "link-local"],
  [v4(172, 16, 0, 0), 12, "private"],
  [v4(192, 0, 0, 0), 24, "ietf-protocol"],
  [v4(192, 0, 2, 0), 24, "documentation"],
  [v4(192, 88, 99, 0), 24, "reserved"], // deprecated 6to4 relay anycast
  [v4(192, 168, 0, 0), 16, "private"],
  [v4(198, 18, 0, 0), 15, "benchmarking"],
  [v4(198, 51, 100, 0), 24, "documentation"],
  [v4(203, 0, 113, 0), 24, "documentation"],
  [v4(224, 0, 0, 0), 4, "multicast"],
  [v4(255, 255, 255, 255), 32, "broadcast"],
  [v4(240, 0, 0, 0), 4, "reserved"],
];

const v6 = (s: string) => parseIPv6(s)!;
const V6_BLOCKS: [Uint8Array, number, AddressBlock][] = [
  [v6("fd00:ec2::254"), 128, "metadata"], // AWS IMDS over IPv6
  [v6("::"), 128, "unspecified"],
  [v6("::1"), 128, "loopback"],
  [v6("64:ff9b:1::"), 48, "nat64-local"],
  [v6("100::"), 64, "discard"],
  [v6("2001::"), 32, "teredo"],
  [v6("2001::"), 23, "ietf-protocol"],
  [v6("2001:db8::"), 32, "documentation"],
  [v6("3fff::"), 20, "documentation"],
  [v6("fc00::"), 7, "unique-local"],
  [v6("fe80::"), 10, "link-local"],
  [v6("fec0::"), 10, "site-local"],
  [v6("ff00::"), 8, "multicast"],
];

/** Why `ip` must not be fetched from the server (null: a public address). */
export function classifyIP(ip: IpAddress): AddressBlock | null {
  if (ip.family === 4) {
    for (const [prefix, bits, block] of V4_BLOCKS) if (inPrefix(ip.bytes, prefix, bits)) return block;
    return null;
  }
  for (const [prefix, bits, block] of V6_BLOCKS) if (inPrefix(ip.bytes, prefix, bits)) return block;
  const inner = embeddedIPv4(ip.bytes);
  if (inner) return classifyIP({ family: 4, bytes: inner });
  return null;
}

/** classifyIP for a string; an unparseable string is "reserved" (never fetched). */
export function classifyAddress(raw: string): AddressBlock | null {
  const ip = parseIP(raw);
  return ip ? classifyIP(ip) : "reserved";
}

/** Host names that are local by definition, whatever DNS says (RFC 6761, cloud metadata names). */
export function isLocalHostName(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "metadata" || h === "metadata.google.internal" || h === "instance-data" || h === "instance-data.ec2.internal";
}

// ---------------------------------------------------------------------------
// Allow-list

export type Cidr = { family: 4 | 6; bytes: Uint8Array; bits: number };
export type AllowEntry = { kind: "host"; host: string; wildcard: boolean } | { kind: "cidr"; cidr: Cidr };

export function parseCidr(raw: string): Cidr | null {
  const [addr, len, extra] = raw.split("/");
  if (extra !== undefined || !addr) return null;
  // Allow-list CIDRs are written canonically: a dotted quad or an IPv6 literal, not inet_aton shorthand.
  const ip = /^\d{1,3}(\.\d{1,3}){3}$/.test(addr) ? parseIP(addr) : parseIPv6(addr) ? parseIP(addr) : null;
  if (!ip) return null;
  const max = ip.family === 4 ? 32 : 128;
  const bits = len === undefined ? max : /^\d{1,3}$/.test(len) ? Number(len) : NaN;
  if (!Number.isInteger(bits) || bits < 0 || bits > max) return null;
  return { family: ip.family, bytes: ip.bytes, bits };
}

/** IPv4-mapped IPv6 addresses match IPv4 CIDRs (and the other way round). */
export function cidrContains(cidr: Cidr, ip: IpAddress): boolean {
  let addr = ip;
  if (cidr.family === 4 && ip.family === 6) {
    const inner = ip.bytes.slice(0, 10).every((b) => b === 0) && ip.bytes[10] === 0xff && ip.bytes[11] === 0xff ? ip.bytes.slice(12) : null;
    if (!inner) return false;
    addr = { family: 4, bytes: inner };
  }
  if (cidr.family === 6 && ip.family === 4) addr = { family: 6, bytes: new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...ip.bytes]) };
  return inPrefix(addr.bytes, cidr.bytes, cidr.bits);
}

const HOST_RE = /^(\*\.)?[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/;

/**
 * Parse CHARTHOUSE_FETCH_ALLOW_PRIVATE: comma- (or whitespace-) separated host
 * names (`helm.internal`, `*.corp.example` for subdomains), IPs and CIDRs
 * (`10.20.0.0/16`, `fd00::/8`). Ports are ignored (`host:8443` → `host`).
 * Returns the entries and the items it couldn't read.
 */
export function parseAllowList(raw: string | undefined | null): { entries: AllowEntry[]; invalid: string[] } {
  const entries: AllowEntry[] = [];
  const invalid: string[] = [];
  for (const item of (raw ?? "").split(/[\s,]+/).filter(Boolean)) {
    const cidr = parseCidr(item.replace(/^\[(.*)\]$/, "$1"));
    if (cidr) {
      entries.push({ kind: "cidr", cidr });
      continue;
    }
    const host = item.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
    if (HOST_RE.test(host)) entries.push({ kind: "host", host: host.replace(/^\*\./, ""), wildcard: host.startsWith("*.") });
    else invalid.push(item);
  }
  return { entries, invalid };
}

/** Whether the allow-list lets `hostname` (as written in the URL) be fetched at `ip`. */
export function allowListed(entries: readonly AllowEntry[], hostname: string, ip: IpAddress | null): boolean {
  const name = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  return entries.some((e) => {
    if (e.kind === "cidr") return ip !== null && cidrContains(e.cidr, ip);
    return e.wildcard ? name.endsWith(`.${e.host}`) : name === e.host;
  });
}

const BLOCK_LABELS: Record<AddressBlock, string> = {
  unspecified: "an unspecified address",
  "this-network": "a 0.0.0.0/8 address",
  loopback: "a loopback address",
  private: "a private address",
  cgnat: "a carrier-grade NAT address",
  "link-local": "a link-local address",
  metadata: "a cloud metadata address",
  "unique-local": "a private (unique-local) address",
  "site-local": "a site-local address",
  multicast: "a multicast address",
  broadcast: "the broadcast address",
  reserved: "a reserved address",
  documentation: "a documentation-only address",
  benchmarking: "a benchmarking address",
  "ietf-protocol": "an IETF protocol address",
  teredo: "a Teredo tunnel address",
  "nat64-local": "a local-use NAT64 address",
  discard: "a discard-only address",
};

export const describeBlock = (block: AddressBlock) => BLOCK_LABELS[block];
