"use client";

import type { InventoryImage } from "@charthouse/contracts";
import type { ReactNode } from "react";

import { FindingPanel } from "@/components/finding-panel";
import { ImagePanel } from "@/components/image-panel";
import { ReleasePanel } from "@/components/release-panel";
import { PanelStack } from "@/components/slide-panel";

const KINDS = ["image", "release", "cve"] as const;

/** The Images page's panels: an image (`?panel=image:<digest>`), and the releases and CVEs it stacks on top. */
export function ImagePanels({ images, children }: { images: InventoryImage[]; children: ReactNode }) {
  return (
    <PanelStack
      kinds={KINDS}
      render={(entry, below) =>
        entry.kind === "image" ? (
          <ImagePanel id={entry.id} image={images.find((i) => i.key === entry.id)} />
        ) : entry.kind === "cve" ? (
          <FindingPanel id={entry.id} />
        ) : (
          <ReleasePanel
            id={entry.id}
            crumbs={
              below?.kind === "image" ? (
                <>
                  Images <span aria-hidden="true">/</span> Runs in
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
