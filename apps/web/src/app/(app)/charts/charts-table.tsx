import type { ChartSummary } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import { chartPanel } from "@charthouse/core/panel-stack";

import { AppCurrentCount } from "@/components/running-version";
import { PanelLink } from "@/components/slide-panel";
import { Badge, Table, fmtDate } from "@/components/ui";

export type ChartRow = ChartSummary & { deployed: number; releases: number; behindReleases: number; appCurrentReleases: number; running: { version: string; releases: number; behind: boolean; appCurrent: number }[]; behind: boolean };

/**
 * What releases run: "1 of 3 behind · running 0.99.58" when any release is behind the newest (core/chart-currency:
 * releases that are app-current via image automation don't count), and how many are app-current.
 */
function Running({ c }: { c: ChartRow }) {
  if (!c.releases) return <span className="text-muted">not deployed</span>;
  const behind = c.running.filter((v) => v.behind).map((v) => v.version);
  return (
    <div className="space-y-0.5">
      <div className="tabular-nums">
        {plural(c.deployed, "cluster")}
        <span className="text-muted"> · {plural(c.releases, "release")}</span>
      </div>
      {c.behindReleases > 0 ? (
        <Badge tone="warning">
          {c.behindReleases} of {c.releases} behind · running {behind.slice(0, 2).join(", ")}
          {behind.length > 2 ? ` +${behind.length - 2}` : ""}
        </Badge>
      ) : (
        <div className="font-mono text-xs text-muted">running {c.running.map((v) => v.version).slice(0, 2).join(", ")}</div>
      )}
      {c.appCurrentReleases > 0 && <AppCurrentCount count={c.appCurrentReleases} />}
    </div>
  );
}

export function ChartsTable({ charts }: { charts: ChartRow[] }) {
  return (
    <Table head={["Name", "Type", "Latest", "App version", "Source", "Deployed on", "Versions", "CRDs", "Updated"]} minWidth={860} stickyFirst>
      {charts.map((c) => (
        <tr key={c.id} className={`align-top ${c.archived ? "opacity-70" : ""}`}>
          <td>
            <PanelLink entry={chartPanel(c.id)} className="font-medium hover:text-brass">
              {c.name}
            </PanelLink>
            {c.hasDraft && (
              <Badge tone="brass" className="ml-2">
                draft
              </Badge>
            )}
            {c.archived && <Badge className="ml-2">archived</Badge>}
            {c.description && <div className="max-w-sm truncate text-xs text-muted">{c.description}</div>}
          </td>
          <td>
            <Badge>{c.type}</Badge>
          </td>
          <td className="font-mono">{c.latestVersion ?? "—"}</td>
          <td className="font-mono text-muted">{c.latestAppVersion ?? "—"}</td>
          <td>{c.source ? <span className="text-muted">{c.source.name}</span> : <Badge tone="brass">authored</Badge>}</td>
          <td className="whitespace-nowrap">
            <Running c={c} />
          </td>
          <td className="tabular-nums">{c.versionCount}</td>
          <td className="tabular-nums">{c.crdCount}</td>
          <td className="text-muted">{fmtDate(c.updatedAt)}</td>
        </tr>
      ))}
    </Table>
  );
}
