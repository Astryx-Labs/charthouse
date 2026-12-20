"use client";

/**
 * The slide-in panels of the list pages that open charts, CRDs and rollouts (Charts, Overview, CRDs, Rollouts),
 * plus the release and CVE panels those stack on top. Each page lists only the kinds it opens.
 */

import type { ReactNode } from "react";

import { ChartPanel } from "@/components/chart-panel";
import { CrdPanel } from "@/components/crd-panel";
import { FindingPanel } from "@/components/finding-panel";
import { ReleasePanel } from "@/components/release-panel";
import { RolloutPanel } from "@/components/rollout-panel";
import { PanelStack } from "@/components/slide-panel";

const CHART_KINDS = ["chart", "release", "cve"] as const;
const CRD_KINDS = ["crd", "release"] as const;
const ROLLOUT_KINDS = ["rollout", "release"] as const;

const below = (kind: string | undefined, label: string) => (kind ? <>{label} <span aria-hidden="true">/</span> Release</> : undefined);

/** Charts list and Overview: `?panel=chart:<id>`, names known from the page so the title shows before data loads. */
export function ChartPanels({ names, children }: { names?: Record<string, string>; children: ReactNode }) {
  return (
    <PanelStack
      kinds={CHART_KINDS}
      render={(entry, under) =>
        entry.kind === "chart" ? <ChartPanel id={entry.id} name={names?.[entry.id]} /> : entry.kind === "cve" ? <FindingPanel id={entry.id} /> : <ReleasePanel id={entry.id} crumbs={below(under?.kind === "chart" ? "chart" : undefined, names?.[under?.id ?? ""] ?? "Chart")} />
      }
    >
      {children}
    </PanelStack>
  );
}

/** CRDs list: `?panel=crd:<name>`. */
export function CrdPanels({ children }: { children: ReactNode }) {
  return (
    <PanelStack kinds={CRD_KINDS} render={(entry, under) => (entry.kind === "crd" ? <CrdPanel name={entry.id} /> : <ReleasePanel id={entry.id} crumbs={below(under?.kind === "crd" ? "crd" : undefined, under?.id ?? "CRD")} />)}>
      {children}
    </PanelStack>
  );
}

/** Rollouts list: `?panel=rollout:<ref>`. */
export function RolloutPanels({ children }: { children: ReactNode }) {
  return (
    <PanelStack kinds={ROLLOUT_KINDS} render={(entry, under) => (entry.kind === "rollout" ? <RolloutPanel rolloutRef={entry.id} /> : <ReleasePanel id={entry.id} crumbs={below(under?.kind === "rollout" ? "rollout" : undefined, under?.id ?? "Rollout")} />)}>
      {children}
    </PanelStack>
  );
}
