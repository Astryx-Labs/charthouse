import type { Metadata } from "next";
import Link from "next/link";

import { ErrorNotice, PageHeader } from "@/components/ui";
import { listHandbook } from "@/lib/handbook";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Docs" };

/** First paragraph of a page, for the index. */
const lede = (body: string) =>
  (body
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .find((b) => b && !/^[#>|`\-*!]/.test(b)) ?? "")
    .replace(/\s+/g, " ")
    .replace(/[*`]/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");

export default async function DocsIndex() {
  const pages = await listHandbook();
  return (
    <div className="space-y-6">
      <PageHeader title="Handbook" subtitle="Installing, configuring and running Charthouse." />
      {!pages.length && <ErrorNotice>The handbook wasn&apos;t found (docs/handbook). Set HANDBOOK_DIR if it lives elsewhere.</ErrorNotice>}
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
        {pages.map((p) => (
          <li key={p.slug}>
            <Link href={`/docs/${p.slug}`} className="block h-full rounded-lg border border-line bg-panel p-4 hover:border-line-strong hover:bg-hover">
              <div className="font-medium">{p.title}</div>
              <p className="mt-1 line-clamp-3 text-sm text-muted">{lede(p.body)}</p>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
