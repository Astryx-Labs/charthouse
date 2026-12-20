import type { VersionSecurity } from "@charthouse/contracts";
import { CVE_COUNT_HINT, countUniqueCves } from "@charthouse/core/cve-counts";
import { plural } from "@charthouse/core/format";
import Link from "next/link";

import { InfoHint } from "@/components/hint";
import { RelativeTime } from "@/components/time";

/** Every finding the API returns for a version; above this the counts say they're partial. */
const LIMIT = 1000;

function Cell({ label, href, children, tone }: { label: string; href: string; children: React.ReactNode; tone?: "breaking" | "warning" }) {
  return (
    <Link href={href} className={`flex min-w-0 flex-col gap-0.5 rounded-lg border px-3.5 py-2.5 hover:bg-hover ${tone === "breaking" ? "border-break/40" : tone === "warning" ? "border-warn/40" : "border-line"}`}>
      <span className="text-[11px] tracking-wide text-muted uppercase">{label}</span>
      <span className="text-sm">{children}</span>
    </Link>
  );
}

/**
 * The chart's newest published version at a glance: unique CVEs (core/cve-counts: each CVE once, at its worst
 * severity; "not affected" decisions left out), image signatures, the latest scan and misconfigurations. Every
 * number comes from the version's scan; nothing is shown before there is one.
 */
export function SecuritySummary({ chartId, version, s }: { chartId: string; version: { id: string; version: string }; s: VersionSecurity | null }) {
  const page = `/charts/${chartId}/versions/${version.id}?view=security`;
  if (!s) return null;
  const scan = s.scan;
  const scanned = scan?.status === "done";
  const cves = countUniqueCves(s.findings.filter((f) => !f.notAffected).map((f) => ({ cve: f.cve, severity: f.severity, kev: f.kev })));
  const partial = s.findingsMatching > s.findings.length;
  return (
    <section aria-label={`Security of ${version.version}`} className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
      <Cell label={`CVEs · ${version.version}`} href={page} tone={cves.kev || cves.critical ? "breaking" : undefined}>
        {!scanned ? (
          <span className="text-muted">not scanned yet</span>
        ) : (
          <span className="inline-flex flex-wrap items-center gap-x-2">
            <span>
              <b className="tabular-nums">{cves.total}</b> unique{partial ? "+" : ""}
            </span>
            {cves.kev > 0 && <span className="text-break">{cves.kev} exploited</span>}
            <span className="text-muted">
              {cves.critical} critical · {cves.high} high
            </span>
            <InfoHint label={`${CVE_COUNT_HINT.version}${partial ? `. Counted from the first ${s.findings.length} findings` : ""}`} />
          </span>
        )}
      </Cell>
      <Cell label="Signatures" href={page} tone={s.images.some((i) => i.signature?.status === "untrusted" || i.signature?.status === "unsigned") ? "warning" : undefined}>
        {s.summary.images === 0 ? (
          <span className="text-muted">no images found in the defaults</span>
        ) : (
          <>
            {s.images.filter((i) => i.signature?.status === "verified").length} of {plural(s.summary.images, "image")} verified
            {s.summary.unsigned > 0 && <span className="text-warn"> · {s.summary.unsigned} unsigned</span>}
            {s.images.some((i) => i.signature?.status === "untrusted") && <span className="text-break"> · {s.images.filter((i) => i.signature?.status === "untrusted").length} untrusted signer</span>}
          </>
        )}
      </Cell>
      <Cell label="Latest scan" href={page} tone={scan?.status === "failed" ? "warning" : undefined}>
        {!scan ? (
          <span className="text-muted">never</span>
        ) : scan.status === "done" ? (
          <RelativeTime iso={scan.finishedAt} />
        ) : scan.status === "not_configured" ? (
          <span className="text-muted">no scanner configured</span>
        ) : (
          <span>{scan.status}</span>
        )}
      </Cell>
      <Cell label="Misconfigurations" href={page} tone={s.summary.misconfigurations > 0 ? "warning" : undefined}>
        {scanned ? <>{plural(s.summary.misconfigurations, "finding")} in the defaults</> : <span className="text-muted">not checked yet</span>}
      </Cell>
    </section>
  );
}

export const SECURITY_LIMIT = LIMIT;
