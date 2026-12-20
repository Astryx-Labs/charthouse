/**
 * Vulnerability feeds, mirrored once for the whole installation (public data, not tenant data):
 *
 *   kev        CISA Known Exploited Vulnerabilities (JSON)
 *   epss       FIRST EPSS scores (gzipped CSV)
 *   trivy-db   the scanner's Trivy DB (the scanner downloads it: POST /db/update)
 *
 * Downloads keep a timeout and a size cap, and the EPSS gunzip is bounded. Air-gapped installs point
 * SECURITY_KEV_URL / SECURITY_EPSS_URL at an internal copy, or drop `kev.json` and `epss.csv.gz` (or
 * `epss.csv`) into SECURITY_FEEDS_DIR (a mounted volume) and nothing is downloaded.
 *
 * Findings are enriched with KEV and EPSS when they're read, so a feed update re-ranks every stored finding
 * without rescanning; a Trivy DB update marks stored SBOMs for re-matching (scanning.ts rematchTick).
 */
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { parseEpssCsv, parseKevCatalog } from "@charthouse/core/vulnerabilities";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { inArray } from "drizzle-orm";

import { gunzipLimited } from "./archive";
import { updateScannerDb, type ScannerDeps } from "./scanner-client";

const { kevEntries, epssScores, securityFeeds } = schema;

export const KEV_URL = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";
export const EPSS_URL = "https://epss.empiricalsecurity.com/epss_scores-current.csv.gz";
export const FEED_TIMEOUT_MS = 60_000;
export const MAX_KEV_BYTES = 32 * 1024 * 1024;
export const MAX_EPSS_GZ_BYTES = 32 * 1024 * 1024;
export const MAX_EPSS_CSV_BYTES = 128 * 1024 * 1024;
const BATCH = 5000;

export type FeedOptions = {
  kevUrl?: string | null;
  epssUrl?: string | null;
  /** Read kev.json / epss.csv(.gz) from here instead of downloading. */
  dir?: string | null;
  fetch?: typeof fetch;
};

export type FeedOutcome = { name: "kev" | "epss" | "trivy-db"; ok: boolean; message: string; entries?: number; version?: string | null };

/** GET with a timeout and a hard byte cap (declared and actual). */
export async function fetchCapped(url: string, maxBytes: number, doFetch: typeof fetch = fetch, timeoutMs = FEED_TIMEOUT_MS): Promise<Uint8Array> {
  if (!/^https?:\/\//.test(url)) throw new Error(`${url}: only http(s) URLs (use SECURITY_FEEDS_DIR for files)`);
  const res = await doFetch(url, { headers: { "User-Agent": "charthouse" }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new Error(`${url}: larger than ${maxBytes} bytes`);
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`${url}: larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

async function readFileCapped(path: string, maxBytes: number): Promise<Uint8Array | null> {
  const s = await stat(path).catch(() => null);
  if (!s?.isFile()) return null;
  if (s.size > maxBytes) throw new Error(`${path}: larger than ${maxBytes} bytes`);
  return new Uint8Array(await readFile(path));
}

const isGzip = (b: Uint8Array) => b.byteLength >= 2 && b[0] === 0x1f && b[1] === 0x8b;
const decode = (b: Uint8Array) => new TextDecoder().decode(b);

/** The KEV catalog's bytes and where they came from. */
async function kevSource(opts: FeedOptions): Promise<{ bytes: Uint8Array; source: string }> {
  if (opts.dir) {
    const path = join(opts.dir, "kev.json");
    const bytes = await readFileCapped(path, MAX_KEV_BYTES);
    if (!bytes) throw new Error(`${path} not found (SECURITY_FEEDS_DIR is set, so nothing is downloaded)`);
    return { bytes, source: `file:${path}` };
  }
  const url = opts.kevUrl || KEV_URL;
  return { bytes: await fetchCapped(url, MAX_KEV_BYTES, opts.fetch), source: url };
}

async function epssSource(opts: FeedOptions): Promise<{ text: string; source: string }> {
  let bytes: Uint8Array | null = null;
  let source = "";
  if (opts.dir) {
    for (const name of ["epss.csv.gz", "epss.csv"]) {
      const path = join(opts.dir, name);
      bytes = await readFileCapped(path, name.endsWith(".gz") ? MAX_EPSS_GZ_BYTES : MAX_EPSS_CSV_BYTES);
      if (bytes) {
        source = `file:${path}`;
        break;
      }
    }
    if (!bytes) throw new Error(`${join(opts.dir, "epss.csv.gz")} not found (SECURITY_FEEDS_DIR is set, so nothing is downloaded)`);
  } else {
    const url = opts.epssUrl || EPSS_URL;
    bytes = await fetchCapped(url, MAX_EPSS_GZ_BYTES, opts.fetch);
    source = url;
  }
  // Every gunzip is bounded: a small file can't expand past the CSV cap.
  const text = isGzip(bytes) ? decode(await gunzipLimited(bytes, MAX_EPSS_CSV_BYTES)) : decode(bytes);
  return { text, source };
}

async function recordFeed(db: Db, name: string, out: { ok: boolean; message: string; source?: string | null; version?: string | null; entries?: number | null; document?: string | null }) {
  const now = new Date();
  const base = { status: out.ok ? ("ok" as const) : ("failed" as const), message: out.message.slice(0, 1000), checkedAt: now };
  // A document is only replaced by a newer one (an older scanner that doesn't send it keeps the last).
  const okFields = out.ok ? { source: out.source ?? null, version: out.version ?? null, entries: out.entries ?? null, refreshedAt: now, ...(out.document ? { document: out.document } : {}) } : {};
  await db
    .insert(securityFeeds)
    .values({ name, ...base, ...okFields })
    .onConflictDoUpdate({ target: securityFeeds.name, set: { ...base, ...okFields } });
}

/** Replace the KEV table with the catalog. */
export async function refreshKev(db: Db, opts: FeedOptions = {}): Promise<FeedOutcome> {
  try {
    const { bytes, source } = await kevSource(opts);
    const kev = parseKevCatalog(decode(bytes));
    if (!kev.entries.length) throw new Error("the KEV catalog is empty");
    await db.transaction(async (tx) => {
      await tx.delete(kevEntries);
      for (let i = 0; i < kev.entries.length; i += BATCH) await tx.insert(kevEntries).values(kev.entries.slice(i, i + BATCH));
    });
    const message = `${kev.entries.length} known-exploited CVEs (catalog ${kev.version ?? "unknown version"})`;
    await recordFeed(db, "kev", { ok: true, message, source, version: kev.version ?? kev.released, entries: kev.entries.length });
    return { name: "kev", ok: true, message, entries: kev.entries.length, version: kev.version };
  } catch (err) {
    const message = `KEV: ${(err as Error).message}`;
    await recordFeed(db, "kev", { ok: false, message });
    return { name: "kev", ok: false, message };
  }
}

/** Replace the EPSS table with the day's scores. */
export async function refreshEpss(db: Db, opts: FeedOptions = {}): Promise<FeedOutcome> {
  try {
    const { text, source } = await epssSource(opts);
    const epss = parseEpssCsv(text);
    if (!epss.scores.length) throw new Error("the EPSS file has no scores");
    await db.transaction(async (tx) => {
      await tx.delete(epssScores);
      for (let i = 0; i < epss.scores.length; i += BATCH) await tx.insert(epssScores).values(epss.scores.slice(i, i + BATCH));
    });
    const message = `${epss.scores.length} EPSS scores (${epss.date ?? "undated"}, model ${epss.model ?? "unknown"})`;
    await recordFeed(db, "epss", { ok: true, message, source, version: epss.date, entries: epss.scores.length });
    return { name: "epss", ok: true, message, entries: epss.scores.length, version: epss.date };
  } catch (err) {
    const message = `EPSS: ${(err as Error).message}`;
    await recordFeed(db, "epss", { ok: false, message });
    return { name: "epss", ok: false, message };
  }
}

/** Have the scanner refresh its Trivy DB; records the DB's UpdatedAt as the feed version (stored SBOMs older than it get re-matched). */
export async function refreshTrivyDb(db: Db, scanner: ScannerDeps | null | undefined): Promise<FeedOutcome> {
  const out = await updateScannerDb(scanner);
  // The Sigstore trust root (signature checks) is refreshed with the DB; recorded on its own row.
  if (out.trustRoot) await recordFeed(db, "sigstore", out.trustRoot.ok ? { ok: true, message: "Sigstore trust root (TUF) mirrored", source: "scanner", version: out.trustRoot.updatedAt, document: out.trustRoot.trustedRoot } : { ok: false, message: `Sigstore trust root: ${out.trustRoot.error}` });
  if (!out.ok) {
    await recordFeed(db, "trivy-db", { ok: false, message: out.error });
    return { name: "trivy-db", ok: false, message: out.error };
  }
  const message = `Trivy DB ${out.updatedAt ?? "(no metadata)"}`;
  await recordFeed(db, "trivy-db", { ok: true, message, source: "scanner", version: out.updatedAt });
  return { name: "trivy-db", ok: true, message, version: out.updatedAt };
}

/** The security-feeds job: all three, each on its own (one failing doesn't stop the others). */
export async function feedsTick(db: Db, deps: { scanner: ScannerDeps | null | undefined; feeds?: FeedOptions }): Promise<{ outcomes: FeedOutcome[] }> {
  const outcomes = [await refreshKev(db, deps.feeds), await refreshEpss(db, deps.feeds), await refreshTrivyDb(db, deps.scanner)];
  return { outcomes };
}

export async function listFeeds(db: Db) {
  const rows = await db.select().from(securityFeeds);
  return (["kev", "epss", "trivy-db"] as const).map((name) => {
    const r = rows.find((x) => x.name === name);
    return {
      name,
      status: (r?.status ?? "never") as "ok" | "failed" | "never",
      message: r?.message ?? null,
      source: r?.source ?? null,
      version: r?.version ?? null,
      entries: r?.entries ?? null,
      refreshedAt: r?.refreshedAt?.toISOString() ?? null,
      checkedAt: r?.checkedAt?.toISOString() ?? null,
    };
  });
}

/** KEV and EPSS for a set of CVEs. */
export async function enrichment(db: Db, cves: string[]): Promise<{ kev: Set<string>; epss: Map<string, number> }> {
  const unique = [...new Set(cves)];
  const kev = new Set<string>();
  const epss = new Map<string, number>();
  for (let i = 0; i < unique.length; i += 1000) {
    const chunk = unique.slice(i, i + 1000);
    const k = await db.select({ cve: kevEntries.cve }).from(kevEntries).where(inArray(kevEntries.cve, chunk));
    for (const r of k) kev.add(r.cve);
    const e = await db.select({ cve: epssScores.cve, epss: epssScores.epss }).from(epssScores).where(inArray(epssScores.cve, chunk));
    for (const r of e) epss.set(r.cve, r.epss);
  }
  return { kev, epss };
}
