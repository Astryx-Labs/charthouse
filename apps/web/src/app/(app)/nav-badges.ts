"use server";

import type { NavBadge } from "@/components/nav-links";
import { api } from "@/lib/rpc";

/**
 * Sidebar counts, from two cheap calls: active issues (and the vulnerability issues among them for Vulnerabilities),
 * and drifted releases and CRDs for Drift.
 * Rendered by the (app) layout and re-loaded by the shell on live signals. Goes through the API with the viewer's
 * session (org-scoped there). A failing count must never break every page, so errors just hide the badges.
 */
export async function loadNavBadges(): Promise<Record<string, NavBadge>> {
  try {
    const [c, drift] = await Promise.all([api().issues.counts(), api().drift.counts().catch(() => null)]);
    const urgent = c.critical + c.high > 0;
    const vulns = c.byKind?.vulnerability ?? 0;
    return {
      "/issues": { count: c.total, urgent, label: `${c.total} active issues${urgent ? `, ${c.critical + c.high} critical or high` : ""}` },
      "/vulnerabilities": { count: vulns, urgent: vulns > 0, label: `${vulns} active vulnerability issue${vulns === 1 ? "" : "s"}` },
      ...(drift ? { "/drift": { count: drift.total, urgent: drift.breaking > 0, label: `${drift.total} drifted release${drift.total === 1 ? "" : "s"} or CRD${drift.total === 1 ? "" : "s"}${drift.breaking ? `, ${drift.breaking} breaking` : ""}` } } : {}),
    };
  } catch {
    return {};
  }
}
