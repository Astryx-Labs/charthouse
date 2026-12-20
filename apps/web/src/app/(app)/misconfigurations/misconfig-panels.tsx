"use client";

import type { MisconfigRollup } from "@charthouse/contracts";
import type { ReactNode } from "react";

import { ExceptionPanel } from "@/components/exception-panel";
import { MisconfigPanel, type AcceptContext } from "@/components/misconfig-panel";
import { ReleasePanel } from "@/components/release-panel";
import { PanelStack } from "@/components/slide-panel";

const KINDS = ["misconfig", "release", "exception"] as const;

/**
 * The Misconfigurations page's panels: a rule (`?panel=misconfig:<rule>`), an accepted finding
 * (`?panel=exception:<id>`), and the releases they stack on top.
 */
export function MisconfigPanels({ data, accept, children }: { data: Pick<MisconfigRollup, "rules" | "view">; accept: AcceptContext; children: ReactNode }) {
  return (
    <PanelStack
      kinds={KINDS}
      render={(entry, below) =>
        entry.kind === "misconfig" ? (
          <MisconfigPanel id={entry.id} rule={data.rules.find((r) => r.rule === entry.id)} view={data.view} accept={accept} />
        ) : entry.kind === "exception" ? (
          <ExceptionPanel id={entry.id} policy={accept?.policy} />
        ) : (
          <ReleasePanel
            id={entry.id}
            crumbs={
              below?.kind === "misconfig" ? (
                <>
                  <span className="font-mono">{below.id}</span> <span aria-hidden="true">/</span> Where it fails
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
