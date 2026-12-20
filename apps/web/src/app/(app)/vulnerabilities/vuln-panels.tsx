"use client";

import type { FleetVulnerability } from "@charthouse/contracts";
import type { ReactNode } from "react";

import { FindingPanel } from "@/components/finding-panel";
import { ReleasePanel } from "@/components/release-panel";
import { PanelStack } from "@/components/slide-panel";

const KINDS = ["cve", "release"] as const;

/** The Vulnerabilities page's panels: a finding (`?panel=cve:…`), and the affected releases it stacks on top. */
export function VulnPanels({ rows, children }: { rows: FleetVulnerability[]; children: ReactNode }) {
  return (
    <PanelStack
      kinds={KINDS}
      render={(entry, below) =>
        entry.kind === "cve" ? (
          <FindingPanel id={entry.id} row={rows.find((r) => r.cve === entry.id)} />
        ) : (
          <ReleasePanel
            id={entry.id}
            crumbs={
              below?.kind === "cve" ? (
                <>
                  <span className="font-mono">{below.id}</span> <span aria-hidden="true">/</span> Affected release
                </>
              ) : undefined
            }
          />
        )
      }
    >
      {children}
    </PanelStack>
  );
}
