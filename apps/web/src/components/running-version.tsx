"use client";

import type { ChartCurrency, RunningImageVersion } from "@charthouse/contracts";
import { APP_CURRENT_IMAGES_ONLY, APP_CURRENT_TOOLTIP, appCurrentLabel, templatesBehindLabel } from "@charthouse/core/chart-currency";
import { adoptHref } from "@charthouse/core/ownership";
import Link from "next/link";

import { Tooltip } from "@/components/tooltip";

const VALUES_NOTE = "Images set by values (e.g. Flux image automation): the running image tags aren't this chart version's defaults.";

function imagesLabel(i: RunningImageVersion): string {
  const list = i.images.join(", ");
  if (i.mixed) return `The release's images run different versions: ${list}`;
  if (i.digestOnly) return `Pinned by digest, no tag to read a version from: ${list}`;
  return `Running: ${list}`;
}

/** The images part: `images v0.99.61`, `images mixed`, `images pinned by digest`, with the images in a tooltip. */
export function ImagesVersion({ images }: { images: RunningImageVersion }) {
  const text = images.version ?? (images.mixed ? "mixed" : images.digestOnly ? "pinned by digest" : "untagged");
  return (
    <Tooltip label={imagesLabel(images)} side="top" wrap>
      <span tabIndex={0} className="rounded-sm underline decoration-line-strong decoration-dotted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-brass">
        images <span className="font-mono">{text}</span>
      </span>
    </Tooltip>
  );
}

/** "set by values": the running image tags aren't the chart version's defaults (explained in the tooltip). */
export function ValuesNote() {
  return (
    <Tooltip label={VALUES_NOTE} side="top" wrap>
      <span tabIndex={0} className="rounded-sm text-xs text-muted underline decoration-line-strong decoration-dotted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-brass">
        set by values
      </span>
    </Tooltip>
  );
}

/**
 * What a release runs: `chart 0.99.58 · images v0.99.61` (just the chart version when the agent reported no
 * images), and "set by values" when the images aren't the chart version's defaults.
 */
export function RunningVersion({ version, images, versionHref, className = "" }: { version: string; images: RunningImageVersion | null; versionHref?: string | null; className?: string }) {
  return (
    <span className={`inline-flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs ${className}`}>
      <span>
        chart{" "}
        {versionHref ? (
          <Link href={versionHref} className="font-mono hover:text-brass">
            {version}
          </Link>
        ) : (
          <span className="font-mono">{version}</span>
        )}
      </span>
      {images && (
        <>
          <span aria-hidden="true" className="text-muted">
            ·
          </span>
          <ImagesVersion images={images} />
          {images.differsFromChartDefaults && <ValuesNote />}
        </>
      )}
    </span>
  );
}

/** "2 app current via image automation" on the Charts list, with why in the tooltip. */
export function AppCurrentCount({ count }: { count: number }) {
  return (
    <Tooltip label={APP_CURRENT_TOOLTIP} side="top" wrap>
      <span tabIndex={0} className="block rounded-sm text-xs text-safe underline decoration-line-strong decoration-dotted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-brass">
        {count} app current via image automation
      </span>
    </Tooltip>
  );
}

/** What a manager can do about a release behind the catalog: plan the upgrade (Charthouse delivers it) or adopt it first. */
export type UpgradeAction = { kind: "plan" | "adopt"; href: string };

/** The planner deep link for one release's upgrade to the newest version. */
export const planUpgradeHref = (chartId: string, toVersionId: string, clusterId: string) => `/rollouts/new?${new URLSearchParams({ chart: chartId, to: toVersionId, cluster: clusterId })}`;

/**
 * The upgrade action for a release, managers only: "Plan upgrade" when Charthouse delivers it, else "Adopt to
 * upgrade…" (the planner holds releases Charthouse doesn't deliver; core/ownership). null: nothing to offer.
 */
export function upgradeAction(input: {
  canManage: boolean;
  deliveredBy: "charthouse" | "gitops" | "outside" | null;
  chartId: string;
  latestVersionId: string | null;
  release: { clusterId: string; namespace: string; name: string; managedBy: "helm" | "flux" | "argocd" };
}): UpgradeAction | null {
  if (!input.canManage) return null;
  if (input.deliveredBy && input.deliveredBy !== "charthouse") return { kind: "adopt", href: adoptHref(input.release) };
  return input.latestVersionId ? { kind: "plan", href: planUpgradeHref(input.chartId, input.latestVersionId, input.release.clusterId) } : null;
}

const ADOPT_NOTE = "Charthouse doesn't deliver this release (your GitOps repo does, or it was installed outside Git), so it won't plan an upgrade over it. Adopt it first: that keeps its name, namespace, chart and values; then upgrade.";

function ActionLink({ action }: { action: UpgradeAction }) {
  if (action.kind === "plan")
    return (
      <Link href={action.href} className="text-brass hover:underline">
        Plan upgrade
      </Link>
    );
  return (
    <Tooltip label={ADOPT_NOTE} side="top" wrap>
      <Link href={action.href} className="text-brass hover:underline">
        Adopt to upgrade…
      </Link>
    </Tooltip>
  );
}

/** Show a currency note for this release: behind the catalog, or app-current via image automation. */
export const showsCurrency = (behind: boolean, currency: ChartCurrency | null | undefined) => behind || currency?.state === "app-current";

/**
 * A release on an older chart version (core/chart-currency):
 * - app-current: "app current via image automation (images v0.99.62) · chart 0.99.58", not behind, no action;
 * - templates-behind: "images current · chart templates behind (0.99.58 → 0.99.62)" and the action;
 * - behind: "behind · latest 0.99.62" and the action ("Plan upgrade", or "Adopt to upgrade…").
 */
export function CurrencyNote({ version, latest, currency, action, className = "" }: { version: string; latest: string; currency: ChartCurrency | null; action: UpgradeAction | null; className?: string }) {
  if (currency?.state === "app-current") {
    const label = currency.basis === "images" ? `${APP_CURRENT_TOOLTIP} ${APP_CURRENT_IMAGES_ONLY}` : APP_CURRENT_TOOLTIP;
    return (
      <span className={`block text-xs ${className}`}>
        <Tooltip label={label} side="top" wrap>
          <span tabIndex={0} className="rounded-sm text-safe underline decoration-line-strong decoration-dotted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-brass">
            {appCurrentLabel(currency, version)}
          </span>
        </Tooltip>
      </span>
    );
  }
  const templates = currency?.state === "templates-behind";
  return (
    <span className={`block text-xs ${className}`}>
      {templates ? (
        <Tooltip label={`The running images already are ${latest}'s, but the newer chart also changes ${currency!.changedFiles.length ? currency!.changedFiles.join(", ") : "templates or defaults"}.`} side="top" wrap>
          <span tabIndex={0} className="rounded-sm text-warn underline decoration-line-strong decoration-dotted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-brass">
            {templatesBehindLabel(version, latest)}
          </span>
        </Tooltip>
      ) : (
        <span className="text-warn">
          behind · latest <span className="font-mono">{latest}</span>
        </span>
      )}
      {action && (
        <>
          {" · "}
          <ActionLink action={action} />
        </>
      )}
    </span>
  );
}
