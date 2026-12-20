"use client";

import type { ReactNode } from "react";

import { ReleasePanel } from "@/components/release-panel";
import { PanelStack } from "@/components/slide-panel";

import { ClusterPanel } from "./cluster-panel";

const KINDS = ["cluster", "release"] as const;

/** The topology map's panels: a cluster (`?panel=cluster:<id>`), and the releases it stacks on top. */
export function TopologyPanels({ names, children }: { names: Record<string, string>; children: ReactNode }) {
  return (
    <PanelStack
      kinds={KINDS}
      render={(entry, below) =>
        entry.kind === "cluster" ? (
          <ClusterPanel id={entry.id} seedName={names[entry.id]} />
        ) : (
          <ReleasePanel
            id={entry.id}
            crumbs={
              below?.kind === "cluster" ? (
                <>
                  {names[below.id] ?? "Cluster"} <span aria-hidden="true">/</span> Release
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
