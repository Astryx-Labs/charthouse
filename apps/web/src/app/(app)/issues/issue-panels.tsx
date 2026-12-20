"use client";

import type { Issue, IssueList } from "@charthouse/contracts";
import { parseIssuePanelId } from "@charthouse/core/panel-stack";
import Link from "next/link";
import type { ReactNode } from "react";

import { IssueDetail, KIND_LABEL } from "@/components/issues";
import { PanelStack, SlidePanel } from "@/components/slide-panel";

import { IssueTriage } from "./triage";

const KINDS = ["issue"] as const;

function IssuePanel({ id, issue, members, canManage }: { id: string; issue: Issue | undefined; members: IssueList["members"]; canManage: boolean }) {
  if (!issue || !parseIssuePanelId(id)) {
    return (
      <SlidePanel title="Issue" crumbs={<>Issues</>}>
        <p className="text-sm text-muted">
          {parseIssuePanelId(id) ? "This issue isn't in the list right now: it may have resolved on its own, or the filters hide it." : "That issue link isn't valid."}{" "}
          {parseIssuePanelId(id) && (
            <Link href={`/issues?status=all&panel=${encodeURIComponent(`issue:${id}`)}`} className="text-info hover:underline">
              Look in all issues
            </Link>
          )}
        </p>
      </SlidePanel>
    );
  }
  return (
    <SlidePanel
      title={issue.title}
      crumbs={
        <>
          Issues <span aria-hidden="true">/</span> {KIND_LABEL[issue.kind]}
        </>
      }
    >
      <IssueDetail inPanel issue={issue} canManage={canManage} triage={<IssueTriage key={issue.key} issue={issue} members={members} />} />
    </SlidePanel>
  );
}

/** The Issues inbox's panel: one issue (`?panel=issue:<key>`) from the rows the page already has. */
export function IssuePanels({ issues, members, canManage = false, children }: { issues: Issue[]; members: IssueList["members"]; canManage?: boolean; children: ReactNode }) {
  return (
    <PanelStack kinds={KINDS} render={(entry) => <IssuePanel id={entry.id} issue={issues.find((i) => i.key === entry.id)} members={members} canManage={canManage} />}>
      {children}
    </PanelStack>
  );
}
