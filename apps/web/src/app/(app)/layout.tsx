import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";

import { AppShell } from "@/components/app-shell";
import { RealtimeListener } from "@/components/realtime";
import { listHandbook } from "@/lib/handbook";
import { getSession } from "@/lib/session";
import { getThemeMode } from "@/lib/theme";

import { loadNavBadges } from "./nav-badges";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const [theme, viewer, jar, handbook] = await Promise.all([getThemeMode(), getSession(), cookies(), listHandbook()]);
  // proxy.ts only checks the cookie exists; an expired or revoked session lands here.
  if (!viewer) redirect("/sign-in");
  const badges = viewer.organizationId ? await loadNavBadges() : {};

  return (
    <AppShell
      initialCollapsed={jar.get("sidebar")?.value === "collapsed"}
      theme={theme}
      user={{ name: viewer.user.name, email: viewer.user.email }}
      docs={handbook.map(({ slug, title }) => ({ slug, title }))}
      badges={badges}
      live={!!viewer.organizationId}
      banner={
        !viewer.organizationId && (
          <div role="status" className="border-b border-warn/40 bg-warn/5 px-6 py-2.5 text-center text-sm">
            You&apos;re signed in but not a member of an organization yet, so there&apos;s nothing to show. Ask an admin to invite you.
          </div>
        )
      }
    >
      {/* The tab's one live connection; a new organization opens a new one (the stream is per organization). */}
      {viewer.organizationId && <RealtimeListener key={viewer.organizationId} />}
      {children}
    </AppShell>
  );
}
