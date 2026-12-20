"use client";

import type { ClusterDetail } from "@charthouse/contracts";
import { parseReleasePanelId } from "@charthouse/core/panel-stack";
import type { ReactNode } from "react";

import { ReleasePanel } from "@/components/release-panel";
import { PanelStack } from "@/components/slide-panel";

const KINDS = ["release"] as const;

/** The cluster page's slide-in panels: a release opens over the page (`?panel=release:…`). */
export function ClusterPanels({ clusterId, clusterName, releases, children }: { clusterId: string; clusterName: string; releases: ClusterDetail["releases"]; children: ReactNode }) {
  return (
    <PanelStack
      kinds={KINDS}
      render={(entry) => {
        const ref = parseReleasePanelId(entry.id);
        const release = ref && ref.clusterId === clusterId ? releases.find((r) => r.namespace === ref.namespace && r.name === ref.name && r.managedBy === ref.managedBy) : undefined;
        return <ReleasePanel id={entry.id} seed={release ? { release, clusterName } : undefined} />;
      }}
    >
      {children}
    </PanelStack>
  );
}
