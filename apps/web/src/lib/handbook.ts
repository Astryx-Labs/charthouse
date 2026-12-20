import "server-only";

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { cache } from "react";
import { parse } from "yaml";

/**
 * The handbook: Markdown guides in the repository's docs/handbook, one file
 * per topic with front matter (`title`, `order`). Read from disk at request
 * time (cached per request); next.config.ts traces the directory into the
 * standalone build and the Dockerfile copies it into the build stage.
 */
export type HandbookPage = { slug: string; title: string; order: number; body: string };

const SLUG = /^[a-z0-9][a-z0-9-]*$/;

function handbookDir(): string | null {
  const candidates = [process.env.HANDBOOK_DIR, join(process.cwd(), "docs/handbook"), join(process.cwd(), "../../docs/handbook")];
  return candidates.find((d): d is string => !!d && existsSync(/*turbopackIgnore: true*/ d)) ?? null;
}

function parsePage(slug: string, source: string): HandbookPage {
  const m = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const meta = (m ? (parse(m[1]!) as Record<string, unknown> | null) : null) ?? {};
  const body = m ? m[2]! : source;
  const title = typeof meta.title === "string" ? meta.title : slug;
  const order = typeof meta.order === "number" ? meta.order : 1000;
  // The page title is rendered from front matter; drop a leading H1 that repeats it.
  return { slug, title, order, body: body.replace(/^\s*#\s+[^\n]*\n/, "") };
}

export const listHandbook = cache(async (): Promise<HandbookPage[]> => {
  const dir = handbookDir();
  if (!dir) return [];
  const files = (await readdir(/*turbopackIgnore: true*/ dir)).filter((f) => f.endsWith(".md") && SLUG.test(f.slice(0, -3)));
  const pages = await Promise.all(files.map(async (f) => parsePage(f.slice(0, -3), await readFile(join(/*turbopackIgnore: true*/ dir, f), "utf8"))));
  return pages.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
});

export async function getHandbookPage(slug: string): Promise<HandbookPage | null> {
  if (!SLUG.test(slug)) return null;
  return (await listHandbook()).find((p) => p.slug === slug) ?? null;
}
