import type { Metadata } from "next";
import Link from "next/link";

import { PageHeader } from "@/components/ui";
import { getHubVersion, webVersion } from "@/lib/hub-version";

import { SETTINGS_GROUPS } from "./settings-nav";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsIndexPage() {
  const hub = await getHubVersion();
  const web = webVersion();
  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        subtitle="Organization, integrations, delivery, secrets and data. Credentials are never stored here: integrations name a Kubernetes secret or a GitHub App installation."
      />
      {SETTINGS_GROUPS.map((g) => {
        const id = `settings-${g.label.toLowerCase()}`;
        return (
          <section key={g.label} aria-labelledby={id}>
            <h2 id={id} className="mb-2 text-xs font-medium tracking-wider text-muted uppercase">
              {g.label}
            </h2>
            <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {g.links.map((l) => (
                <li key={l.href}>
                  <Link href={l.href} className="block h-full rounded-lg border border-line bg-panel p-4 hover:border-line-strong hover:bg-hover">
                    <div className="font-medium">{l.label}</div>
                    <p className="mt-1 text-muted">{l.description}</p>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      <p className="text-xs text-muted">
        Charthouse {hub ?? "version unknown"}
        {hub?.endsWith("-dev") ? " (local build)" : ""}
        {web && web !== hub ? ` · web ${web}` : ""}. Agents report their own version; one more than a minor version behind this, or newer, is flagged on the cluster and in Issues.{" "}
        <Link href="/docs/operations#upgrading-agents" className="text-brass hover:underline">
          Upgrading agents
        </Link>
      </p>
    </div>
  );
}
