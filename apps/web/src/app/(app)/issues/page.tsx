import type { IssueList as IssueListData } from "@charthouse/contracts";
import { parseListQuery } from "@charthouse/core/list-filter";
import { ISSUES } from "@charthouse/core/list-pages";
import { issuePanel, withPanelStack } from "@charthouse/core/panel-stack";
import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { FilterBar } from "@/components/filter-bar";
import { IssueList, IssuesEmpty } from "@/components/issues";
import { LiveRefresh } from "@/components/realtime";
import { ViewsMenu } from "@/components/views-menu";
import { ErrorNotice, PageHeader } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { loadViews } from "@/lib/list-views";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { IssuePanels } from "./issue-panels";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Issues" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function IssuesPage({ searchParams }: Props) {
  const sp = await searchParams;
  // Old links select an issue with `?issue=<key>`: it opens as a panel now.
  if (typeof sp.issue === "string" && sp.issue) {
    const { issue, ...rest } = sp;
    const keep = new URLSearchParams(Object.entries(rest).filter((e): e is [string, string] => typeof e[1] === "string" && !!e[1]));
    redirect(`/issues${withPanelStack(keep.toString(), [issuePanel(String(issue).slice(0, 512))])}`);
  }
  const [viewer, views] = await Promise.all([getViewer(), loadViews("issues", sp)]);
  // Open and acknowledged by default: a visible status segment and chip, one click from "All".
  const filter = parseListQuery(ISSUES, sp);

  let data: IssueListData | null = null;
  let error: string | null = null;
  try {
    data = await api().issues.list({ status: "all", filter });
  } catch (err) {
    error = errorMessage(err);
  }
  const issues = data?.issues ?? [];

  return (
    <IssuePanels issues={issues} members={data?.members ?? []} canManage={viewer.canManage}>
    <div className="space-y-5">
      {/* Issues derive from agent reports and rollouts; triage signals "issues". */}
      <LiveRefresh match={{ issues: true, clusters: true, rollouts: true }} />
      <PageHeader
        title="Issues"
        subtitle={
          data
            ? `${data.totals.active} open · ranked by severity, then status, clusters affected and age. Derived from drift, rollouts, agents, policies, commands and automation; they resolve on their own once fixed.`
            : "What needs attention across the fleet."
        }
        actions={<ViewsMenu page="issues" views={views} canShare={viewer.canManage} />}
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}

      {data && (
        <>
          <FilterBar page="issues" facets={data.facets} matching={data.matching ?? issues.length} total={data.totals.all} hasDefaultView={views.some((v) => v.isDefault)} />

          {issues.length === 0 ? (
            <IssuesEmpty filtered={data.totals.all > 0} clearHref="/issues?status=all" />
          ) : (
            <IssueList issues={issues} />
          )}
        </>
      )}
    </div>
    </IssuePanels>
  );
}
