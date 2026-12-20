"use client";

import type { ExceptionPolicy } from "@charthouse/contracts";
import type { ReactNode } from "react";

import { ExceptionPanel } from "@/components/exception-panel";
import { ReleasePanel } from "@/components/release-panel";
import { PanelStack } from "@/components/slide-panel";

const KINDS = ["exception", "release"] as const;

/** Policies › Exceptions panels: an acceptance (`?panel=exception:<id>`) and the release it stacks on top. */
export function ExceptionsPanels({ policy, children }: { policy: ExceptionPolicy; children: ReactNode }) {
  return (
    <PanelStack kinds={KINDS} render={(entry) => (entry.kind === "exception" ? <ExceptionPanel id={entry.id} policy={policy} /> : <ReleasePanel id={entry.id} />)}>
      {children}
    </PanelStack>
  );
}
