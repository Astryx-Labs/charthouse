import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { Markdown } from "@/components/markdown";
import { getHandbookPage, listHandbook } from "@/lib/handbook";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const page = await getHandbookPage((await params).slug);
  return { title: page ? `${page.title} · Docs` : "Docs" };
}

export default async function HandbookPage({ params }: Props) {
  const { slug } = await params;
  const [page, pages] = await Promise.all([getHandbookPage(slug), listHandbook()]);
  if (!page) notFound();
  const i = pages.findIndex((p) => p.slug === slug);
  const prev = pages[i - 1];
  const next = pages[i + 1];

  return (
    <article className="max-w-3xl">
      <h1 className="text-2xl font-semibold tracking-tight">{page.title}</h1>
      <Markdown source={page.body} />
      <nav aria-label="Pages" className="mt-10 flex justify-between gap-4 border-t border-line pt-4 text-sm">
        {prev ? (
          <Link href={`/docs/${prev.slug}`} className="text-fg-2 hover:text-fg">
            ← {prev.title}
          </Link>
        ) : (
          <span />
        )}
        {next && (
          <Link href={`/docs/${next.slug}`} className="text-right text-fg-2 hover:text-fg">
            {next.title} →
          </Link>
        )}
      </nav>
    </article>
  );
}
