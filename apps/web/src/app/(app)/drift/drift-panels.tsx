"use client";

import type { ReactNode } from "react";

import { DriftPanel } from "@/components/drift-panel";
import { DriftSettingsPanel } from "@/components/drift-settings-panel";
import { RolloutPanel } from "@/components/rollout-panel";
import { PanelStack } from "@/components/slide-panel";

const KINDS = ["drift", "drift-settings", "rollout"] as const;

/** The Drift page's panels: a release's Review (`?panel=drift:<key>`), drift settings, and the restore rollouts they open. */
export function DriftPanels({ children }: { children: ReactNode }) {
  return (
    <PanelStack kinds={KINDS} render={(entry) => (entry.kind === "drift" ? <DriftPanel id={entry.id} /> : entry.kind === "drift-settings" ? <DriftSettingsPanel id={entry.id} /> : <RolloutPanel rolloutRef={entry.id} />)}>
      {children}
    </PanelStack>
  );
}
