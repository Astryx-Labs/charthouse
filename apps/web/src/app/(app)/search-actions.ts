"use server";

import type { SearchResults } from "@charthouse/contracts";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type SearchState = { results: SearchResults; error: null } | { results: null; error: string };

/** The command palette's search: the API's org-scoped `search.query`, with the viewer's session. */
export async function searchEverything(query: string): Promise<SearchState> {
  const q = typeof query === "string" ? query.trim().slice(0, 100) : "";
  if (!q) return { results: { charts: [], rollouts: [], crds: [], clusters: [], cves: [], images: [], releases: [], issues: [] }, error: null };
  try {
    return { results: await api().search.query({ query: q, limit: 5 }), error: null };
  } catch (err) {
    return { results: null, error: errorMessage(err) };
  }
}
