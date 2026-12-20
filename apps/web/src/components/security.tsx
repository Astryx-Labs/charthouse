/**
 * Security scanning UI pieces (server components; the forms are in security-controls.tsx).
 *
 *   VersionSecurityPanel   the chart version page's Security tab: mount it as a tab, e.g.
 *                          <VersionSecurityPanel chartVersionId={id} basePath={`/charts/${chartId}/versions/${id}`}
 *                            params={searchParams} canManage={viewer.canManage} />
 *                          (filters are query params on basePath: exploited, fix, new, high, all, against)
 *   SecurityTabLabel       the tab's label with the "N exploited" badge (from `securityTabCount`)
 *   FleetVulnerabilityTable the rollup table on /vulnerabilities
 */
import type { FleetVulnerabilities, FleetVulnerability, PolicyVerdict, SecurityFinding, VersionSecurity, VulnSeverity } from "@charthouse/contracts";
import { CVE_COUNT_HINT } from "@charthouse/core/cve-counts";
import { findingPanel } from "@charthouse/core/panel-stack";
import Link from "next/link";
import type { ReactNode } from "react";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { DRIVER_LABEL } from "./fleet";
import { InfoHint } from "./hint";
import { PanelLink } from "./slide-panel";
import { NotAffectedButton, RescanButton, RevokeButton } from "./security-controls";
import { RelativeTime } from "./time";
import { SignatureBadge } from "./signatures";
import { Badge, ErrorNotice, Panel, Table } from "./ui";

// ---------------------------------------------------------------------------
// Small pieces

const SEV: Record<VulnSeverity, { label: string; dot: string; text: string }> = {
  critical: { label: "Critical", dot: "bg-status-critical", text: "text-break" },
  high: { label: "High", dot: "bg-status-serious", text: "text-warn" },
  medium: { label: "Medium", dot: "bg-status-warning", text: "text-fg-2" },
  low: { label: "Low", dot: "bg-status-neutral", text: "text-muted" },
  unknown: { label: "Unknown", dot: "bg-status-neutral", text: "text-muted" },
};

export function SeverityTag({ severity }: { severity: VulnSeverity }) {
  const s = SEV[severity];
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium ${s.text}`}>
      <i aria-hidden="true" className={`inline-block size-2 rounded-sm ${s.dot}`} />
      {s.label}
    </span>
  );
}

export function KevTag({ was = false }: { was?: boolean }) {
  return (
    <span title="On CISA's Known Exploited Vulnerabilities catalog" className={`rounded px-1.5 py-px text-[10px] font-bold tracking-wide ${was ? "bg-panel-2 text-muted" : "bg-break text-on-accent"}`}>
      {was ? "WAS KEV" : "KEV"}
    </span>
  );
}

const pct = (n: number) => `${n >= 0.1 ? Math.round(n * 100) : Math.round(n * 1000) / 10}%`;

export function EpssBar({ epss }: { epss: number | null }) {
  if (epss === null) return <span className="text-muted">—</span>;
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap" title="FIRST EPSS: chance of exploitation in the next 30 days">
      <span className="inline-block h-1.5 w-16 overflow-hidden rounded bg-line" aria-hidden="true">
        <span className="block h-full bg-status-serious" style={{ width: `${Math.max(2, Math.round(epss * 100))}%` }} />
      </span>
      <span className="tabular-nums">{pct(epss)}</span>
    </span>
  );
}

function Tile({ label, value, hint, tone }: { label: ReactNode; value: ReactNode; hint?: ReactNode; tone?: "breaking" | "safe" }) {
  return (
    <div className={`rounded-lg border p-3.5 ${tone === "breaking" ? "border-break/40 bg-break/5" : "border-line bg-panel"}`}>
      <div className="text-[11px] uppercase tracking-wide text-muted">{label}</div>
      <div className={`mt-0.5 text-2xl font-semibold tabular-nums ${tone === "breaking" ? "text-break" : tone === "safe" ? "text-safe" : ""}`}>{value}</div>
      {hint && <div className="text-xs text-muted">{hint}</div>}
    </div>
  );
}

function Chip({ on, href, children }: { on: boolean; href: string; children: ReactNode }) {
  return (
    <Link href={href} aria-pressed={on} className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${on ? "border-info bg-info/10 text-fg" : "border-line-strong bg-panel text-fg-2 hover:bg-hover"}`}>
      {children}
      {on && <span aria-hidden="true">✕</span>}
    </Link>
  );
}

/** Feed versions that are timestamps (the Trivy DB's UpdatedAt) show as relative times, never raw ISO. */
const isTimestamp = (s: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s);

/** A feed's version: a timestamp as "updated 3 h ago" (absolute local time in the tooltip), anything else as is. */
export function FeedVersion({ version }: { version: string | null }) {
  if (!version) return <>—</>;
  return isTimestamp(version) ? <RelativeTime iso={version} prefix="updated" /> : <>{version}</>;
}

export function FeedLine({ feeds }: { feeds: VersionSecurity["feeds"] }) {
  const by = Object.fromEntries(feeds.map((f) => [f.name, f]));
  const part = (name: string, label: string): ReactNode => {
    const f = by[name];
    if (!f || f.status === "never") return `${label} not mirrored yet`;
    if (f.status === "failed" && !f.refreshedAt) return `${label} failing`;
    return (
      <>
        {label}{" "}
        {f.version ? <FeedVersion version={f.version} /> : <RelativeTime iso={f.refreshedAt} prefix="refreshed" />}
        {f.status === "failed" ? " (last refresh failed)" : ""}
      </>
    );
  };
  const parts = [part("trivy-db", "Trivy DB"), part("kev", "KEV"), part("epss", "EPSS")];
  return (
    <span className="text-xs text-muted">
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && " · "}
          {p}
        </span>
      ))}
    </span>
  );
}

// ---------------------------------------------------------------------------
// The version's Security tab

type Params = Record<string, string | string[] | undefined>;
const flag = (p: Params, k: string) => p[k] === "1";

/** Query params → the API's finding filter. Exploited-or-likely is on by default, as in the design. */
export function securityFilter(p: Params) {
  return {
    exploited: p.exploited !== "0",
    hasFix: flag(p, "fix"),
    newOnly: flag(p, "new"),
    minSeverity: flag(p, "high") ? ("high" as const) : undefined,
    includeNotAffected: flag(p, "all"),
  };
}

function hrefWith(basePath: string, p: Params, key: string, value: string | null) {
  const [path, query] = basePath.split("?");
  const q = new URLSearchParams(query ?? "");
  for (const [k, v] of Object.entries(p)) if (typeof v === "string" && ["exploited", "fix", "new", "high", "all", "against"].includes(k)) q.set(k, v);
  if (value === null) q.delete(key);
  else q.set(key, value);
  const s = q.toString();
  return s ? `${path}?${s}` : path!;
}

/** The tab's label: "Security" plus the exploited count when there is one. */
export function SecurityTabLabel({ exploited }: { exploited: number }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      Security
      {exploited > 0 && <span className="rounded-full bg-break/15 px-1.5 text-[11px] font-medium text-break">{exploited} exploited</span>}
    </span>
  );
}

/** For the tab label without loading the whole panel twice: the exploited (KEV) count, 0 on any error. */
export async function securityTabCount(chartVersionId: string): Promise<number> {
  try {
    return (await api().security.version({ chartVersionId, filter: { exploited: true }, limit: 1 })).summary.kev;
  } catch {
    return 0;
  }
}

function PolicyBanner({ policies, findings }: { policies: PolicyVerdict[]; findings: SecurityFinding[] }) {
  const blocked = policies.filter((p) => p.decision === "block");
  if (!blocked.length) return null;
  const open = policies.filter((p) => p.decision !== "block").map((p) => p.environment);
  const first = findings.find((f) => f.kev) ?? findings[0];
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 rounded-lg border border-break/40 bg-break/5 px-4 py-3 text-sm">
      {first?.kev && <KevTag />}
      <span>
        <strong>
          {blocked.map((b) => b.environment).join(", ")} polic{blocked.length === 1 ? "y blocks" : "ies block"} this version.
        </strong>{" "}
        {blocked[0]!.blocking[0]?.replace(/^[^:]+: /, "")}
        {open.length > 0 && <> {open.join(", ")} can still get it.</>}
      </span>
    </div>
  );
}

export async function VersionSecurityPanel({ chartVersionId, basePath, params = {}, canManage = false }: { chartVersionId: string; basePath: string; params?: Params; canManage?: boolean }) {
  let s: VersionSecurity;
  try {
    s = await api().security.version({ chartVersionId, againstVersionId: typeof params.against === "string" ? params.against : undefined, filter: securityFilter(params), limit: 200 });
  } catch (err) {
    return <ErrorNotice>{errorMessage(err)}</ErrorNotice>;
  }
  const f = securityFilter(params);
  const scan = s.scan;
  const crit = s.summary.critical;
  const imagesByDisplay = new Map(s.images.map((i) => [i.display, i.repository]));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs text-muted">
          {scan ? (scan.status === "done" ? <RelativeTime iso={scan.finishedAt} prefix="Scanned" /> : scan.status === "queued" ? "Scan queued" : scan.status === "running" ? "Scanning…" : scan.status === "not_configured" ? "Scanner not configured" : "Last scan failed") : "Not scanned yet (new versions are picked up within a minute)"}
        </span>
        <FeedLine feeds={s.feeds} />
        <div className="flex-1" />
        {canManage && <RescanButton chartVersionId={chartVersionId} path={basePath} />}
      </div>
      {scan?.message && <div className={`rounded-md border px-4 py-2.5 text-sm ${scan.status === "failed" ? "border-break/40 bg-break/5" : "border-line bg-panel-2 text-fg-2"}`}>{scan.message}</div>}

      <p className="text-xs text-muted">
        <span className="font-medium text-fg-2">Source: chart defaults.</span> Unique CVEs in the images this version&apos;s default values name. What releases actually run (values overrides included) is on each
        release&apos;s panel and on{" "}
        <Link href={`/vulnerabilities?chart=${encodeURIComponent(s.chartVersion.chart)}`} className="text-brass hover:underline">
          Vulnerabilities
        </Link>
        , so the totals can differ.
      </p>

      <PolicyBanner policies={s.policies} findings={s.findings} />

      {s.runningOverrides.length > 0 && (
        <div className="space-y-1 rounded-md border border-brass/40 bg-brass/5 px-4 py-2.5 text-sm">
          {s.runningOverrides.map((o) => (
            <p key={o.environment ?? ""}>
              <span className="font-medium">{o.environment ?? "Clusters with no environment"}</span> runs {o.images.length} image{o.images.length === 1 ? "" : "s"} not in this chart&apos;s defaults
              {o.clusters > 1 ? ` (on ${o.clusters} clusters)` : ""}: <span className="font-mono text-xs">{o.images.join(", ")}</span>
            </p>
          ))}
          <p className="text-xs text-muted">
            The findings below are the defaults&apos; only.{" "}
            <Link href={`/vulnerabilities?chart=${encodeURIComponent(s.chartVersion.chart)}`} className="text-brass hover:underline">
              See what actually runs →
            </Link>
          </p>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-6">
        <Tile label="Images" value={s.summary.images} hint="from rendered manifests" />
        <Tile label="Exploited (KEV)" value={s.summary.kev} hint={s.summary.kev ? (s.summary.kevFixable === s.summary.kev ? "fix available" : `${s.summary.kevFixable} fixable`) : "none known"} tone={s.summary.kev ? "breaking" : undefined} />
        <Tile
          label={
            <span className="inline-flex items-center gap-1">
              Critical · High <InfoHint label={CVE_COUNT_HINT.version} />
            </span>
          }
          value={`${crit} · ${s.summary.high}`}
          hint={`unique CVEs · ${s.summary.mediumLow} medium/low`}
        />
        <Tile
          label={s.comparedTo ? `vs ${s.comparedTo.version}` : "Compared"}
          value={
            s.comparedTo ? (
              <span>
                <span className="text-safe">−{s.comparedTo.fixed}</span> <span className="text-base text-break">+{s.comparedTo.new}</span>
              </span>
            ) : (
              "—"
            )
          }
          hint={s.comparedTo ? "fixed · new" : "first version"}
        />
        <Tile label="Misconfigurations" value={s.summary.misconfigurations} hint="with default values" />
        <Tile label="Signatures" value={<span className="text-base">{s.images.filter((i) => i.signature?.status === "verified").length} of {s.summary.images} verified</span>} hint="against the trust policy" tone={s.summary.images > 0 && s.images.every((i) => i.signature?.status === "verified") ? "safe" : undefined} />
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-[1fr_360px]">
        <Panel
          flush
          title="Vulnerabilities"
          action={
            <div className="flex flex-wrap items-center gap-2">
              <Chip on={f.exploited} href={hrefWith(basePath, params, "exploited", f.exploited ? "0" : null)}>
                Exploited or likely
              </Chip>
              <Chip on={f.hasFix} href={hrefWith(basePath, params, "fix", f.hasFix ? null : "1")}>
                Has a fix
              </Chip>
              {s.comparedTo && (
                <Chip on={f.newOnly} href={hrefWith(basePath, params, "new", f.newOnly ? null : "1")}>
                  New in this version
                </Chip>
              )}
              <Chip on={!!f.minSeverity} href={hrefWith(basePath, params, "high", f.minSeverity ? null : "1")}>
                Severity ≥ high
              </Chip>
              <Chip on={f.includeNotAffected} href={hrefWith(basePath, params, "all", f.includeNotAffected ? null : "1")}>
                Include "not affected"
              </Chip>
            </div>
          }
        >
          {s.findings.length === 0 && s.fixedByThisVersion.length === 0 ? (
            <p className="p-4 text-muted">{s.summary.findings === 0 ? (scan?.status === "done" ? "No known vulnerabilities in this version's images." : "No findings yet.") : "Nothing matches these filters."}</p>
          ) : (
            <Table head={["CVE", "Package", "Severity", "Exploit chance (EPSS)", "Fixed in", "Image", ""]} minWidth={860}>
              {s.findings.map((x) => (
                <tr key={`${x.cve}/${x.pkg}/${x.installed}`} className={`align-top ${x.kev ? "bg-break/5" : ""} ${x.notAffected ? "opacity-70" : ""}`}>
                  <td>
                    <span className="font-mono text-xs">{x.cve}</span> {x.kev && <KevTag />}
                    {x.change === "new" && <div className="text-xs text-break">new in {s.chartVersion.version}</div>}
                    {x.notAffected && <div className="text-xs text-muted" title={x.notAffected.reason}>not affected · {x.notAffected.decidedBy}</div>}
                  </td>
                  <td className="font-mono text-xs">
                    {x.pkg}
                    <div className="text-muted">{x.installed}</div>
                  </td>
                  <td>
                    <SeverityTag severity={x.severity} />
                  </td>
                  <td>
                    <EpssBar epss={x.epss} />
                  </td>
                  <td className="font-mono text-xs">{x.fixedIn ?? <span className="font-sans text-muted">no fix yet</span>}</td>
                  <td className="font-mono text-xs text-muted">{x.images.join(", ")}</td>
                  <td className="text-right">
                    {canManage && !x.notAffected && <NotAffectedButton cve={x.cve} chartId={s.chartVersion.chartId} chart={s.chartVersion.chart} images={x.images.map((i) => imagesByDisplay.get(i)).filter((i): i is string => !!i)} path={basePath} />}
                  </td>
                </tr>
              ))}
              {!f.newOnly &&
                s.fixedByThisVersion.slice(0, 20).map((x) => (
                  <tr key={`fixed/${x.cve}/${x.pkg}`} className="align-top opacity-75">
                    <td>
                      <span className="font-mono text-xs line-through">{x.cve}</span> {x.kev && <KevTag was />}
                      <div className="text-xs text-safe">fixed by this upgrade</div>
                    </td>
                    <td className="font-mono text-xs">{x.pkg}</td>
                    <td>
                      <SeverityTag severity={x.severity} />
                    </td>
                    <td className="text-muted">—</td>
                    <td className="font-mono text-xs">in {s.chartVersion.version}</td>
                    <td className="font-mono text-xs text-muted">{x.images.join(", ")}</td>
                    <td />
                  </tr>
                ))}
            </Table>
          )}
          <div className="border-t border-line px-4 py-2.5 text-xs text-muted">
            Showing {s.findings.length} of {s.findingsMatching} matching ({s.summary.findings} in all{s.summary.notAffected ? `, ${s.summary.notAffected} marked not affected` : ""}). Sorted by risk: KEV, then EPSS, then severity. A "not affected" decision needs a reason and is kept with who decided it.
          </div>
        </Panel>

        <div className="grid gap-4">
          <Panel title="Images in this version">
            {s.images.length === 0 ? (
              <p className="text-muted">No images found.</p>
            ) : (
              <ul className="space-y-2.5">
                {s.images.map((i) => (
                  <li key={i.ref} className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-mono text-xs" title={i.digest ?? i.ref}>
                        {i.display} {i.hook && <span className="font-sans text-muted">hook</span>}
                      </span>
                      {i.counts.critical > 0 && <span className="text-xs text-break">{i.counts.critical}C</span>}
                      {i.counts.high > 0 && <span className="text-xs text-warn">{i.counts.high}H</span>}
                      <SignatureBadge check={i.signature} signed={i.signed} />
                    </div>
                    {i.status !== "scanned" && <div className={`text-xs ${i.status === "pending" ? "text-muted" : "text-break"}`}>{i.error ?? i.status}</div>}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-3 text-xs text-muted">Pinned by digest when scanned, so the scan matches what deploys.</p>
          </Panel>

          <Panel title="Misconfigurations">
            {s.misconfigurations.length === 0 ? (
              <p className="text-muted">{scan?.status === "done" ? "None found with the default values." : "Checked when the version is rendered and scanned."}</p>
            ) : (
              <ul className="space-y-2.5 text-sm">
                {s.misconfigurations.slice(0, 12).map((m, n) => (
                  <li key={n}>
                    <SeverityTag severity={m.severity} /> {m.message}
                    <div className="font-mono text-[11px] text-muted">
                      {m.object.kind}/{m.object.name} · fix: {m.fix}
                    </div>
                  </li>
                ))}
                {s.misconfigurations.length > 12 && <li className="text-xs text-muted">{s.misconfigurations.length - 12} more</li>}
              </ul>
            )}
          </Panel>

          <Panel title="What the policies say">
            {s.policies.length === 0 ? (
              <p className="text-muted">
                No environments yet. <Link href="/settings/security" className="text-brass hover:underline">Set scan policies</Link>.
              </p>
            ) : (
              <ul className="space-y-1.5 text-sm">
                {s.policies.map((p) => (
                  <li key={p.environment} title={[...p.blocking, ...p.warnings].join("\n")}>
                    <span className={p.decision === "block" ? "text-break" : p.decision === "warn" ? "text-warn" : "text-safe"}>{p.decision === "block" ? "✕" : p.decision === "warn" ? "!" : "✓"}</span> <span className="font-mono">{p.environment}</span> · {p.summary}
                    {p.excepted > 0 && <span className="text-muted"> · {p.excepted} not affected</span>}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-3 text-xs text-muted">Applies to every driver: GitOps PRs aren't opened and Helm/Managed commands aren't signed while blocked.</p>
          </Panel>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The fleet rollup

function WhereItRuns({ row }: { row: FleetVulnerability }) {
  return (
    <div>
      <div className="flex flex-wrap gap-1">
        {row.environments.map((e, n) => (
          <Badge key={e.name} tone={n === 0 && row.kev ? "breaking" : "muted"}>
            {e.name} {e.clusters}
          </Badge>
        ))}
      </div>
      <div className="mt-1 text-xs text-muted">{row.drivers.map((d) => `${DRIVER_LABEL[d.driver]} ${d.clusters}`).join(" · ")}</div>
    </div>
  );
}

export function FleetVulnerabilityTable({ data, canManage, path }: { data: FleetVulnerabilities; canManage: boolean; path: string }) {
  if (!data.rows.length) return <p className="p-4 text-muted">Nothing matches. Charts are scanned after import, and clusters report what they run.</p>;
  const plannedFix = new Set<string>();
  return (
    <Table head={["CVE", "Severity · EPSS", "Where it runs", "Comes from", "Fix", ""]} minWidth={980}>
      {data.rows.map((r) => {
        const pre = r.sources.find((s) => s.kind === "running" && s.chartId) ?? r.sources.find((s) => s.kind === "pre-deploy");
        const fixKey = r.fix ? r.fix.chartVersionId : null;
        const sameRollout = fixKey ? plannedFix.has(fixKey) : false;
        if (fixKey) plannedFix.add(fixKey);
        return (
          <tr key={r.cve} className={`align-top ${r.kev ? "bg-break/5" : ""} ${r.notAffected ? "opacity-70" : ""}`}>
            <td>
              <PanelLink entry={findingPanel(r.cve)} className="font-mono text-xs underline decoration-line-strong underline-offset-2 hover:text-brass">
                {r.cve}
              </PanelLink>{" "}
              {r.kev && <KevTag />}
              {r.pkg && (
                <div className="font-mono text-[11px] text-muted">
                  {r.pkg} {r.installed}
                </div>
              )}
              {r.notAffected && <div className="text-xs text-muted">marked not affected</div>}
            </td>
            <td className="whitespace-nowrap">
              <SeverityTag severity={r.severity} /> {r.epss !== null && <span className="text-muted">· {pct(r.epss)}</span>}
            </td>
            <td>
              <WhereItRuns row={r} />
            </td>
            <td className="text-sm">
              {r.sources.slice(0, 3).map((s, n) => (
                <div key={n}>
                  {s.chartId ? (
                    <Link href={`/charts/${s.chartId}`} className="hover:underline">
                      {s.chart} {s.version}
                    </Link>
                  ) : (
                    <span>{s.chart}</span>
                  )}{" "}
                  {s.kind === "running" && <Badge tone="brass">running</Badge>}
                  {s.kind === "pre-deploy" && <Badge>chart defaults</Badge>}
                  {s.kind === "in-cluster" && <Badge tone="info">in-cluster</Badge>}
                  {s.images.length > 0 && <div className="font-mono text-[11px] text-muted">{s.images.slice(0, 2).join(", ")}</div>}
                </div>
              ))}
              {r.sources.length > 3 && <div className="text-xs text-muted">+{r.sources.length - 3} more</div>}
            </td>
            <td className="font-mono text-xs">{r.fix ? r.fix.version : r.fixedIn ? <span title="package fix version">{r.fixedIn}</span> : <span className="font-sans text-muted">no fix yet</span>}</td>
            <td className="text-right">
              {r.fix && !sameRollout ? (
                <Link href={`/rollouts/new?chart=${r.fix.chartId}&to=${r.fix.chartVersionId}`} className="inline-flex min-h-9 items-center whitespace-nowrap rounded-md bg-accent px-3 text-sm font-medium text-on-accent hover:bg-accent/90">
                  Plan rollout of {r.fix.version}
                </Link>
              ) : r.fix ? (
                <span className="text-xs text-muted">same rollout as above</span>
              ) : canManage && !r.notAffected && pre ? (
                <NotAffectedButton label="Mark not affected…" cve={r.cve} chartId={pre?.chartId ?? null} chart={pre?.chart ?? null} images={[]} path={path} />
              ) : null}
            </td>
          </tr>
        );
      })}
    </Table>
  );
}

export { RevokeButton };
